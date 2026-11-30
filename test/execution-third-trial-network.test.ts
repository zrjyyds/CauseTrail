import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { Agent, ProxyAgent } from 'undici'
import { createTrialNetworkRoute, parseTrialNetwork } from '../src/multi-agent/trial-network-route.js'
import { TRIAL_LIMITS, createTrialPlanning, createTrialProviders, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { createTrialFailureTelemetry } from '../src/multi-agent/trial-failure-telemetry.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { ToolRegistry } from '../src/tool.js'

for (const configuration of [undefined, { mode: 'HTTP_CONNECT', proxyUrl: 'socks5://127.0.0.1:7897' },
  { mode: 'HTTP_CONNECT', proxyUrl: 'http://user:PRIVATE_PROXY_PASSWORD@127.0.0.1:7897' },
  { mode: 'HTTP_CONNECT', proxyUrl: 'http://127.0.0.1:7897/?secret=PRIVATE_PROXY_PASSWORD' },
  { mode: 'HTTP_CONNECT', proxyUrl: 'https://127.0.0.1:7897' }, { mode: 'PAC', proxyUrl: 'http://127.0.0.1/config.pac' },
  { mode: 'DIRECT', dispatcher: 'untrusted' }, { mode: 'HTTP_CONNECT', proxyUrl: 'http://remote.invalid:7897' }]) {
  test('reject incompatible or credential-bearing proxy configuration ' + JSON.stringify(configuration?.mode), () => {
    assert.throws(() => parseTrialNetwork(configuration), error => {
      assert.ok(error instanceof Error)
      assert.ok(!error.message.includes('PRIVATE_PROXY_PASSWORD'))
      assert.match(error.message, /^TRIAL_NETWORK_CONFIGURATION_/)
      return true
    })
  })
}

for (const mode of ['HTTP_CONNECT', 'DIRECT'] as const) test('explicit private dispatcher for ' + mode, async () => {
  let observed: RequestInit & { dispatcher?: unknown } = {}, target: unknown
  const mockFetch: typeof fetch = async (url, init) => { target = url; observed = init ?? {}; return new Response('{}') }
  const route = await createTrialNetworkRoute(mockFetch, mode === 'HTTP_CONNECT'
    ? { mode, proxyUrl: 'http://127.0.0.1:7897' } : { mode })
  try {
    const controller = new AbortController()
    await route.fetchImpl(CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.allowedEndpoint,
      { method: 'POST', redirect: 'error', signal: controller.signal })
    assert.equal(target, 'https://yunbay.xyz/v1/responses')
    assert.equal(observed.redirect, 'error'); assert.equal(observed.signal, controller.signal)
    assert.ok(observed.dispatcher instanceof (mode === 'HTTP_CONNECT' ? ProxyAgent : Agent))
  } finally { route.dispose() }
})

test('TLS disable switch fails closed before dispatch', async context => {
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  context.after(() => { if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous })
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  await assert.rejects(createTrialNetworkRoute(async () => { throw Error('MUST_NOT_SEND') }, { mode: 'DIRECT' }), /TLS_VERIFICATION_REQUIRED/)
})

test('actual internal timer callback marks its source before signal abort', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const telemetry = createTrialFailureTelemetry()
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const adapter = new OpenAIResponsesRealAdapter({ config: {
    protocol: 'openai-responses', baseUrl: 'https://yunbay.xyz/v1', apiKey: 'TEST_ONLY', model: 'gpt-6.1-sol',
    requestTimeoutMs: TRIAL_LIMITS.timeoutMs, maxOutputTokens: 4096, maxRetries: 0, stream: false,
    streamIncludeUsage: false, mcpServers: {}, sourcePath: 'TEST_ONLY' }, tools: new ToolRegistry([]),
    onInternalTimeout: () => telemetry.abortSource('SUPERVISOR', 'INTERNAL_TRANSPORT_TIMEOUT'),
    fetchImpl: async (_url, init) => { entered(); return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => {
        const error = new DOMException('TEST_ONLY', 'AbortError')
        telemetry.fail('SUPERVISOR', error, init!.signal!); reject(error)
      }, { once: true })
    }) } })
  telemetry.begin('SUPERVISOR'); telemetry.attempted('SUPERVISOR'); telemetry.transport('SUPERVISOR')
  const pending = adapter.next([{ role: 'user', content: 'TEST_ONLY' }])
  const rejected = assert.rejects(pending)
  await started
  context.mock.timers.tick(TRIAL_LIMITS.timeoutMs - 1)
  assert.equal(telemetry.snapshot().SUPERVISOR.abortSource, null)
  context.mock.timers.tick(1)
  await rejected
  const state = telemetry.snapshot().SUPERVISOR
  assert.equal(state.abortSource, 'INTERNAL_TRANSPORT_TIMEOUT')
  assert.equal(state.category, 'PROVIDER_TIMEOUT'); assert.equal(state.deadlineReached, false)
})

test('caller abort and outer deadline are distinct and never become internal timeout', () => {
  for (const source of ['CALLER_ABORT', 'OUTER_TRIAL_DEADLINE'] as const) {
    const telemetry = createTrialFailureTelemetry(), controller = new AbortController()
    telemetry.begin('SUPERVISOR')
    if (source === 'OUTER_TRIAL_DEADLINE') telemetry.deadline('SUPERVISOR')
    else telemetry.abortSource('SUPERVISOR', source)
    controller.abort(); telemetry.fail('SUPERVISOR', new DOMException('TEST_ONLY', 'AbortError'), controller.signal)
    const state = telemetry.snapshot().SUPERVISOR
    assert.equal(state.abortSource, source)
    assert.equal(state.category, source === 'CALLER_ABORT' ? 'PROVIDER_ABORTED' : 'PROVIDER_TIMEOUT')
  }
})

test('real Trial provider inner timer and outer deadline both use the frozen timeout', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let entered!: () => void, calls = 0
  const started = new Promise<void>(resolve => { entered = resolve })
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: async (_url, init) => { calls++; entered(); return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new DOMException('TEST_ONLY', 'AbortError')), { once: true })
    }) }, EXECUTOR: async () => { throw Error('EXECUTOR_MUST_NOT_RUN') } },
    readCredential: () => 'TEST_ONLY', claimRequest: () => undefined })
  context.after(() => providers.dispose())
  const task: TrialTask = { taskId: 'TEST_ONLY-timeout', runId: 'TEST_ONLY-run', objective: 'Implement cache',
    requirements: ['single file'], initialSource: 'export {}', sourcePath: 'TEST_ONLY/source.ts',
    runnerPath: 'TEST_ONLY/check.mjs', runnerSha256: 'a'.repeat(64) }
  const planning = await createTrialPlanning(task, providers)
  const pending = planning.service.createPlan(planning.baseline)
  await started
  context.mock.timers.tick(TRIAL_LIMITS.timeoutMs - 1)
  assert.equal(providers.snapshot().failureTelemetry.SUPERVISOR.phase, 'TRANSPORT_STARTED')
  context.mock.timers.tick(1)
  const proposal = await pending
  assert.equal(proposal.ok, false); assert.equal(calls, 1)
  const state = providers.snapshot()
  assert.equal(state.failureTelemetry.SUPERVISOR.abortSource, 'INTERNAL_TRANSPORT_TIMEOUT')
  assert.equal(state.failureTelemetry.SUPERVISOR.deadlineReached, true)
  assert.equal(state.usage.SUPERVISOR.physicalSends, 1); assert.equal(state.usage.EXECUTOR.physicalSends, 0)
})

test('terminal and failure evidence read the single trusted timeout configuration', async () => {
  assert.equal(TRIAL_LIMITS.timeoutMs, 150000)
  for (const provider of Object.values(CONFIRMED_TRIAL_PROVIDERS)) assert.equal(provider.requestTimeoutMs, TRIAL_LIMITS.timeoutMs)
  for (const file of ['trial-live-consent.ts', 'trial-failure-telemetry.ts', 'real-model-coding-trial-v1.ts']) {
    const source = await readFile(new URL('../src/multi-agent/' + file, import.meta.url), 'utf8')
    assert.ok(source.includes('TRIAL_LIMITS.timeoutMs')); assert.ok(!/timeoutMs:\s*30000|requestTimeoutMs:\s*30000/.test(source))
  }
})
