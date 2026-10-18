import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import http from 'node:http'
import tls from 'node:tls'
import { createOfflineTrustedExecutorHost, createTrustedExecutorHost,
  type IndependentExecutorReview, type IndependentExecutorReviewSource } from '../src/multi-agent/trusted-executor-host.js'
import { executorRoute, createExecutorHttpClient } from '../src/multi-agent/trusted-executor-http.js'
import { EXECUTOR_TRIAL_POLICY as policy } from '../src/multi-agent/controlled-executor-runner.js'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
type FixtureOptions = {
  noReview?: boolean; wrongCandidate?: boolean; invalidReview?: boolean; expiredReview?: boolean
  credential?: string; noCredential?: boolean; initialRaw?: boolean; nonTTY?: boolean; wrongPhrase?: boolean
  noConfirm?: boolean; noRoute?: boolean; badRoute?: boolean; extra?: Record<string, unknown>
  response?: (ordinal: number, data: Record<string, unknown>, app: Fixture) => Promise<Response | undefined>
  workspaceRoot?: string
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-host-test-'))
  let time = Date.now(), sends = 0, credentials = 0, view = '', subscriptions = 0, generation = 0
  const records = new Map<string, IndependentExecutorReview>(), events = new EventEmitter(), signals = new EventEmitter()
  const outside = () => {}
  signals.on('SIGINT', outside)
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: !options.nonTTY, isRaw: options.initialRaw ?? false,
    resume() {}, pause() {}, setRawMode(value: boolean) { this.isRaw = value } })
  input.on('data', outside)
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: !options.nonTTY,
    write(text: string, callback: () => void) {
      view += text; queueMicrotask(callback)
      const phrase = view.match(/Confirm once: (.*)\n$/)?.[1]
      if (phrase && !options.noConfirm) setImmediate(() => input.emit('data', (options.wrongPhrase ? 'WRONG' : phrase) + '\n'))
      return true
    } })
  // Explicitly simulated independent control authority; production imports none of this.
  const source: IndependentExecutorReviewSource = {
    async request(candidate) {
      const ref = `mock-review-${++generation}`
      const decision: ReviewDecision = { schema_version: INTEGRATION_SCHEMA_VERSION, review_id: ref,
        request_id: candidate.approvalRequestId, task_id: candidate.handoff.task_id, run_id: candidate.binding.identity.run_id,
        revision_no: candidate.planRevision, review_stage: 'REVISION_REVIEW',
        idempotency_key: createReviewIdempotencyKey(candidate.handoff.task_id, candidate.binding.identity.run_id, candidate.planRevision, 'REVISION_REVIEW'),
        decision: options.invalidReview ? 'REJECTED' : 'APPROVED', summary: 'SIMULATED independent control authority',
        decided_at: new Date(time - 1000).toISOString() }
      records.set(ref, { generation: String(generation), candidateDigest: options.wrongCandidate ? 'wrong' : sha256Canonical(candidate),
        value: { decision, expiresAt: new Date(time + (options.expiredReview ? -1 : 60000)).toISOString() } })
      return ref
    },
    // Explicitly simulated state owner; time/revocation scenarios update records.
    lookupCurrent: ref => records.get(ref),
    readCurrent: ref => records.get(ref),
    subscribeInvalidation(invalidate) {
      subscriptions++; events.on('invalidate', invalidate)
      return () => { subscriptions--; events.off('invalidate', invalidate) }
    },
  }
  const bodies: Record<string, unknown>[] = []
  const optionsForHost = { workspaceRoot: options.workspaceRoot ?? process.cwd(), evidenceDirectory: directory,
    route: options.noRoute ? undefined : options.badRoute ? { kind: 'EXPLICIT_PROXY' as const, endpoint: 'http://evil.invalid', trustedNoReplay: true as const } : { kind: 'DIRECT' as const },
    reviewSource: options.noReview ? undefined : source,
    terminalIO: { input, output, isatty: () => !options.nonTTY }, signals,
    clock: () => new Date(time), readMockCredential: () => { credentials++; return options.noCredential ? undefined : options.credential ?? 'MOCK_ONLY_PRIVATE_KEY' },
    mockFetch: (async (_url, init) => {
      sends++
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>; bodies.push(body)
      const disclosure = JSON.parse(view.slice(view.indexOf('{'), view.lastIndexOf('}') + 1)) as { target: string }
      const data: Record<string, unknown> = sends === 1
        ? { choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'mock-call', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: disclosure.target }) } }] } }], usage: { ...usage } }
        : { choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'MEMORY_VALUE_42' } }], usage: { ...usage } }
      const override = await options.response?.(sends, data, app)
      return override ?? new Response(JSON.stringify(data))
    }) as typeof fetch,
    ...options.extra }
  const host = createOfflineTrustedExecutorHost(optionsForHost)
  const app = { host, directory, input, output, signals, records, bodies, optionsForHost,
    sends: () => sends, credentials: () => credentials, advance: (ms: number) => { time += ms },
    revoke: () => { records.clear(); events.emit('invalidate') },
    released() {
      assert.equal(input.isRaw, options.initialRaw ?? false)
      assert.deepEqual(input.listeners('data'), [outside])
      assert.deepEqual(signals.listeners('SIGINT'), [outside]); assert.equal(signals.listenerCount('SIGTERM'), 0)
      assert.equal(signals.listenerCount('uncaughtExceptionMonitor'), 0)
      assert.equal(subscriptions, 0)
      for (const name of ['end', 'close', 'error']) assert.equal(input.listenerCount(name), 0)
      for (const name of ['close', 'error', 'drain']) assert.equal(output.listenerCount(name), 0)
    } }
  t.after(async () => { host.cancel(); assert.ok(directory.startsWith(path.join(os.tmpdir(), 'minicode-host-test-'))); await rm(directory, { recursive: true, force: true }) })
  return app
}
function settled(summary: NonNullable<Awaited<ReturnType<Fixture['host']['run']>>['summary']>) {
  assert.ok(Object.values(summary.budget!.reserved).every(value => value === 0))
  assert.deepEqual(summary.budget!.accountingExceeded, [])
  assert.equal(summary.checkpointApproved, false); assert.equal(summary.finalTaskApproved, false)
  assert.equal(summary.supervisorApproval, 'NOT_PERFORMED')
}

it('host entrance runs formal terminal, Review, bridge, two rounds, private observation and checkpoint', async t => {
  const app = await fixture(t)
  const result = await app.host.run()
  assert.equal(result.status, 'COMPLETE'); assert.equal(result.summary?.status, 'WAITING_FOR_CHECKPOINT', JSON.stringify(result))
  const summary = result.summary!
  assert.equal(app.sends(), 2); assert.equal(summary.providerAttempts, 2); assert.equal(summary.toolCalls, 1)
  assert.equal(summary.budget!.consumed.turns, 1); assert.equal(summary.contentValidation, 'PASS')
  assert.equal(summary.provenanceVerified, true); settled(summary); app.released()
  const evidence = await readFile(result.evidencePath!, 'utf8')
  assert.equal(JSON.parse(evidence).consent, 'CONSUMED')
  assert.equal(JSON.parse(evidence).reservationSettled, true)
  for (const secret of ['MOCK_ONLY_PRIVATE_KEY', 'Authorization', 'APPROVE EXECUTOR', 'MEMORY_VALUE_42', 'executor-license-']) assert.ok(!evidence.includes(secret))
  assert.strictEqual(await app.host.run(), result); assert.equal(app.sends(), 2)
})

for (const [name, options] of Object.entries({
  'missing independent authority': { noReview: true }, 'candidate mismatch': { wrongCandidate: true },
  'rejected review': { invalidReview: true }, 'expired review': { expiredReview: true },
  'noninteractive terminal': { nonTTY: true }, 'incorrect approval': { wrongPhrase: true },
  'missing route': { noRoute: true }, 'invalid proxy route': { badRoute: true },
  'arbitrary model configuration': { extra: { model: 'wrong' } }, 'arbitrary endpoint': { extra: { endpoint: 'https://evil.invalid' } },
  'client retries': { extra: { retries: 1 } }, 'unreviewed injected client': { extra: { fetch: () => {} } },
  'missing credentials': { noCredential: true }, 'blank credentials': { credential: '   ' },
  'header injection credential': { credential: 'MOCK\r\nHEADER' },
} satisfies Record<string, FixtureOptions>)) {
  it(`host denies ${name} before any mock physical send`, async t => {
    const app = await fixture(t, options)
    const result = await app.host.run()
    assert.notEqual(result.summary?.status, 'WAITING_FOR_CHECKPOINT')
    assert.equal(app.sends(), 0); app.released()
    if (!name.includes('credential')) assert.equal(app.credentials(), 0)
  })
}

for (const ordinal of [1, 2]) {
  for (const kind of ['HTTP503', 'usage', 'finish', 'body'] as const) {
    it(`host ${kind} round ${ordinal} preserves failure facts and automatically cleans terminal`, async t => {
      const app = await fixture(t, { response: async (n, data) => {
        if (n !== ordinal) return undefined
        if (kind === 'HTTP503') return new Response('{}', { status: 503 })
        if (kind === 'usage') delete data.usage
        if (kind === 'body') return new Response('{broken')
        if (kind === 'finish') (data.choices as { finish_reason: string }[])[0].finish_reason = 'length'
        return new Response(JSON.stringify(data))
      } })
      const result = await app.host.run(); assert.equal(result.summary?.status, 'FAILED', JSON.stringify(result))
      assert.equal(app.sends(), ordinal); assert.equal(result.summary!.physicalSends, ordinal)
      assert.equal(result.summary!.toolCalls, ordinal - 1); settled(result.summary!); app.released()
      assert.strictEqual(await app.host.run(), result); assert.equal(app.sends(), ordinal)
    })
  }
}

for (const name of ['SIGINT', 'SIGTERM', 'uncaughtExceptionMonitor', 'cancel', 'revoke', 'deadline', 'generation'] as const) {
  it(`host ${name} after first send prevents tool and second send and removes owned listeners`, async t => {
    const app = await fixture(t, { response: async (_n, _data, state) => {
      if (name === 'SIGINT' || name === 'SIGTERM' || name === 'uncaughtExceptionMonitor') state.signals.emit(name)
      else if (name === 'cancel') state.host.cancel()
      else if (name === 'revoke') state.revoke()
      else if (name === 'deadline') state.advance(60001)
      else for (const [ref, record] of state.records) state.records.set(ref, { ...record, generation: 'reissued-equal-content' })
      return undefined
    } })
    const result = await app.host.run()
    assert.equal(result.summary?.status, 'FAILED'); assert.equal(app.sends(), 1); assert.equal(result.summary.toolCalls, 0)
    settled(result.summary); app.released()
  })
}

it('host cancels while waiting for confirmation, with no credential read', async t => {
  const app = await fixture(t, { noConfirm: true })
  const promise = app.host.run()
  const timer = setInterval(() => { if (app.input.isRaw) { clearInterval(timer); app.signals.emit('SIGINT') } }, 2)
  t.after(() => clearInterval(timer))
  const result = await promise
  assert.equal(result.summary?.status, 'BLOCKED'); assert.equal(app.credentials(), 0); assert.equal(app.sends(), 0); app.released()
})

it('host approval time remains inside original 60 second deadline', async t => {
  const app = await fixture(t, { noConfirm: true })
  const promise = app.host.run()
  let advanced = false
  const timer = setInterval(() => { if (app.input.isRaw && !advanced) { advanced = true; app.advance(60001) } }, 2)
  t.after(() => clearInterval(timer))
  const result = await promise
  assert.equal(result.summary?.status, 'BLOCKED'); assert.equal(app.credentials(), 0); assert.equal(app.sends(), 0); app.released()
})

it('model text does not replace private verified memory evidence or final control approval', async t => {
  const app = await fixture(t, { response: async (n, data) => {
    if (n === 2) (data.choices as { message: { content: string } }[])[0].message.content = 'I declare approved!'
    return undefined
  } })
  const result = await app.host.run()
  assert.equal(result.summary?.contentValidation, 'PASS')
  settled(result.summary!); app.released()
})

it('host delayed startup and independent concurrent fixtures do not share clocks, evidence or terminals', async t => {
  const a = await fixture(t), b = await fixture(t, { initialRaw: true })
  await new Promise(resolve => setTimeout(resolve, 40))
  const pa = a.host.run(); assert.strictEqual(a.host.run(), pa)
  const [ra, rb] = await Promise.all([pa, b.host.run()])
  assert.equal(ra.summary?.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(rb.summary?.status, 'WAITING_FOR_CHECKPOINT')
  assert.notEqual(ra.summary.taskId, rb.summary.taskId); assert.notEqual(ra.evidencePath, rb.evidencePath)
  assert.equal(a.sends(), 2); assert.equal(b.sends(), 2); a.released(); b.released()
})

it('host missing metadata locator rejects before credential or send', async t => {
  const empty = await mkdtemp(path.join(os.tmpdir(), 'minicode-host-test-'))
  t.after(() => rm(empty, { recursive: true, force: true }))
  const app = await fixture(t, { workspaceRoot: empty })
  const result = await app.host.run()
  assert.equal(result.summary?.status, 'BLOCKED'); assert.equal(app.sends(), 0); assert.equal(app.credentials(), 0); app.released()
})

it('host evidence failure cannot be reported as complete success', async t => {
  const app = await fixture(t, { response: async (n, _data, state) => {
    if (n === 2) await rm(state.directory, { recursive: true, force: true })
    return undefined
  } })
  const result = await app.host.run()
  assert.equal(result.status, 'EVIDENCE_FAILED'); assert.equal(result.code, 'EXECUTOR_HOST_EVIDENCE_WRITE_FAILED')
  assert.equal(result.summary?.physicalSends, 2); settled(result.summary!); app.released()
})

it('production default denial does not read credentials, touch terminal or call a native client', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-host-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const host = createTrustedExecutorHost({ workspaceRoot: process.cwd(), evidenceDirectory: directory, route: { kind: 'DIRECT' } })
  const result = await host.run()
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.summary, undefined)
  assert.deepEqual(await readdir(directory), [])
})

it('production activated without a real independent issuer still fails before native transport', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-host-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const host = createTrustedExecutorHost({ workspaceRoot: process.cwd(), evidenceDirectory: directory,
    authorization: 'LIVE_EXPERIMENT_AUTHORIZED', route: { kind: 'DIRECT' } })
  const result = await host.run()
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.summary, undefined)
})

it('route policy captures configuration and rejects proxy discovery or ambiguous URLs', () => {
  assert.deepEqual(executorRoute({ kind: 'DIRECT' }), { kind: 'DIRECT' })
  for (const endpoint of ['http://localhost:8080', 'https://127.0.0.1:8080', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://user:pass@127.0.0.1:80'])
    assert.throws(() => executorRoute({ kind: 'EXPLICIT_PROXY', endpoint, trustedNoReplay: true }))
  assert.throws(() => executorRoute(undefined))
  assert.deepEqual(executorRoute({ kind: 'EXPLICIT_PROXY', endpoint: 'http://127.0.0.1:8080', trustedNoReplay: true }).kind, 'EXPLICIT_PROXY')
})

function requestInit(signal = new AbortController().signal): RequestInit {
  return { method: 'POST', redirect: 'error', signal, headers: { Authorization: 'Bearer MOCK_ONLY_PRIVATE_KEY' },
    body: JSON.stringify({ model: policy.model, max_tokens: 256, stream: false }) }
}
it('native direct client performs one fresh HTTPS POST per call and no retry on error', async t => {
  let calls = 0
  t.mock.method(https, 'request', (_url: unknown, options: { agent: unknown }, _callback: unknown) => {
    calls++; assert.equal(options.agent, false)
    const request = Object.assign(new EventEmitter(), { end() { queueMicrotask(() => request.emit('error', new Error('MOCK_ONLY_PRIVATE_KEY'))) }, destroy() {} })
    return request
  })
  const client = createExecutorHttpClient({ kind: 'DIRECT' })
  await assert.rejects(client.fetch(policy.url, requestInit()), /EXECUTOR_HOST_HTTP_FAILED/)
  assert.equal(calls, 1); assert.equal(client.invocations(), 1)
  client.dispose(); await assert.rejects(client.fetch(policy.url, requestInit())); assert.equal(calls, 1)
})

it('native direct client rejects redirects and bounds response bytes without a followup request', async t => {
  let calls = 0
  t.mock.method(https, 'request', (_url: unknown, _options: unknown, callback: (response: unknown) => void) => {
    const response = Object.assign(new EventEmitter(), { statusCode: ++calls === 1 ? 302 : 200 })
    return Object.assign(new EventEmitter(), { end() { queueMicrotask(() => { callback(response); response.emit('data', Buffer.alloc(65537)); response.emit('end') }) }, destroy() {} })
  })
  const client = createExecutorHttpClient({ kind: 'DIRECT' })
  await assert.rejects(client.fetch(policy.url, requestInit()))
  await assert.rejects(client.fetch(policy.url, requestInit()))
  await assert.rejects(client.fetch(policy.url, requestInit()))
  assert.equal(calls, 2); client.dispose()
})

it('native proxy CONNECT failure cannot fall back to direct HTTPS', async t => {
  let connects = 0, posts = 0
  t.mock.method(https, 'request', () => { posts++; throw new Error('unexpected direct request') })
  t.mock.method(http, 'request', () => {
    connects++
    const request = Object.assign(new EventEmitter(), { end() { queueMicrotask(() => request.emit('error', new Error('offline connect failure'))) }, destroy() {} })
    return request
  })
  const client = createExecutorHttpClient({ kind: 'EXPLICIT_PROXY', endpoint: 'http://127.0.0.1:8080', trustedNoReplay: true })
  await assert.rejects(client.fetch(policy.url, requestInit()))
  assert.equal(connects, 1); assert.equal(posts, 0); client.dispose()
})

it('native proxy tunnel uses verified TLS, then exactly one HTTPS POST', async t => {
  let posts = 0, connects = 0, tlsCalls = 0
  const raw = Object.assign(new EventEmitter(), { destroy() {} })
  const secure = Object.assign(new EventEmitter(), { destroy() {} })
  t.mock.method(http, 'request', () => {
    connects++
    const request = Object.assign(new EventEmitter(), { end() { queueMicrotask(() => request.emit('connect', { statusCode: 200 }, raw, Buffer.alloc(0))) }, destroy() {} })
    return request
  })
  t.mock.method(tls, 'connect', (options: { servername: string; rejectUnauthorized: boolean }) => {
    tlsCalls++; assert.equal(options.servername, 'ark.cn-beijing.volces.com'); assert.equal(options.rejectUnauthorized, true)
    queueMicrotask(() => secure.emit('secureConnect')); return secure
  })
  t.mock.method(https, 'request', (_url: unknown, options: { agent: https.Agent }, callback: (response: unknown) => void) => {
    posts++; assert.equal(options.agent.createConnection({}), secure)
    const response = Object.assign(new EventEmitter(), { statusCode: 200 })
    return Object.assign(new EventEmitter(), { end() { queueMicrotask(() => { callback(response); response.emit('data', Buffer.from('{}')); response.emit('end') }) }, destroy() {} })
  })
  const client = createExecutorHttpClient({ kind: 'EXPLICIT_PROXY', endpoint: 'http://127.0.0.1:8080', trustedNoReplay: true })
  const response = await client.fetch(policy.url, requestInit())
  assert.equal(await response.text(), '{}'); assert.equal(connects, 1); assert.equal(tlsCalls, 1); assert.equal(posts, 1)
  client.dispose()
})

it('host ignores an Abort-ignoring late first response after cancellation', async t => {
  let entered!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { entered = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  const app = await fixture(t, { response: async () => { entered(); await held; return undefined } })
  const running = app.host.run()
  await reached; app.host.cancel()
  const result = await running
  assert.equal(result.summary?.status, 'FAILED'); assert.equal(app.sends(), 1); assert.equal(result.summary.toolCalls, 0)
  release(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(app.sends(), 1); assert.equal((await app.host.snapshot())?.toolCalls, 0); app.released()
})

it('host cancel racing the second response does not restore consumed consent or repeat execution', async t => {
  const app = await fixture(t, { response: async (n, _data, state) => {
    if (n === 2) { state.signals.emit('SIGINT'); state.signals.emit('SIGTERM'); state.host.cancel() }
    return undefined
  } })
  const promise = app.host.run(); assert.strictEqual(app.host.run(), promise)
  const result = await promise
  assert.equal(result.summary?.physicalSends, 2); assert.equal(result.summary?.toolCalls, 1)
  assert.equal(result.summary?.status, 'FAILED'); settled(result.summary!); app.released()
  assert.strictEqual(await app.host.run(), result); assert.equal(app.sends(), 2)
  const evidence = JSON.parse(await readFile(result.evidencePath!, 'utf8'))
  assert.equal(evidence.consent, 'CONSUMED')
})

it('host rejects evidence output within the workspace before Review, credentials or sending', async t => {
  const app = await fixture(t)
  const host = createOfflineTrustedExecutorHost({ ...app.optionsForHost, evidenceDirectory: process.cwd() })
  t.after(() => host.cancel())
  const result = await host.run()
  assert.equal(result.status, 'BLOCKED'); assert.equal(app.sends(), 0); assert.equal(app.credentials(), 0)
})

it('cross-host consent injection is unsupported and fails before requesting approval', async t => {
  const app = await fixture(t, { extra: { consents: { id: 'old-license' }, requestConsent: async () => 'old-license' } })
  const result = await app.host.run()
  assert.equal(result.status, 'BLOCKED'); assert.equal(app.sends(), 0); assert.equal(app.credentials(), 0); app.released()
})

it('cancelling one host leaves an independent host and its terminal usable', async t => {
  let first!: () => void, release!: () => void
  const reached = new Promise<void>(resolve => { first = resolve })
  const held = new Promise<void>(resolve => { release = resolve })
  const a = await fixture(t, { response: async () => { first(); await held; return undefined } }), b = await fixture(t, { initialRaw: true })
  const pa = a.host.run(); await reached
  const pb = b.host.run(); a.host.cancel()
  const [ra, rb] = await Promise.all([pa, pb]); release()
  assert.equal(ra.summary?.status, 'FAILED'); assert.equal(rb.summary?.status, 'WAITING_FOR_CHECKPOINT')
  assert.equal(a.sends(), 1); assert.equal(b.sends(), 2); a.released(); b.released()
})

it('native client cancellation destroys its request without retry or exposed transport errors', async t => {
  let calls = 0, destroys = 0
  t.mock.method(https, 'request', () => {
    calls++
    return Object.assign(new EventEmitter(), { end() {}, destroy() { destroys++ } })
  })
  const client = createExecutorHttpClient({ kind: 'DIRECT' }), controller = new AbortController()
  const running = client.fetch(policy.url, requestInit(controller.signal))
  controller.abort()
  await assert.rejects(running, /EXECUTOR_HOST_HTTP_FAILED/)
  assert.equal(calls, 1); assert.equal(destroys, 1); client.dispose()
})

it('native client refuses changed model, endpoint, retries via redirects, and pre-aborted requests before HTTPS', async () => {
  const client = createExecutorHttpClient({ kind: 'DIRECT' })
  await assert.rejects(client.fetch('https://evil.invalid', requestInit()))
  await assert.rejects(client.fetch(policy.url, { ...requestInit(), redirect: 'follow' }))
  await assert.rejects(client.fetch(policy.url, { ...requestInit(), body: JSON.stringify({ model: 'wrong', max_tokens: 256 }) }))
  const controller = new AbortController(); controller.abort()
  await assert.rejects(client.fetch(policy.url, requestInit(controller.signal)))
  assert.equal(client.invocations(), 0); client.dispose()
})

it('host real 20 second response timeout settles attempts and releases terminal without a retry', { timeout: 30000 }, async t => {
  const app = await fixture(t, { response: () => new Promise(() => {}) })
  // Runner timers are intentionally unref'ed; retain only this bounded test owner.
  const keepAlive = setInterval(() => {}, 1000); t.after(() => clearInterval(keepAlive))
  const start = performance.now()
  const result = await app.host.run()
  // The official Adapter's earlier 20s timer aborts the shared request first.
  assert.equal(result.summary?.status, 'FAILED'); assert.equal(result.summary?.code, 'EXECUTOR_FETCH_ABORTED')
  assert.ok(performance.now() - start >= 19500 && performance.now() - start < 28000)
  assert.equal(app.sends(), 1); assert.equal(result.summary.toolCalls, 0); settled(result.summary); app.released()
})

it('host actual native client composition passes Runner gates using in-memory HTTPS only', async t => {
  let calls = 0
  t.mock.method(https, 'request', (url: string, options: { agent: unknown; headers: Record<string, string> }, callback: (response: unknown) => void) => {
    assert.equal(url, policy.url); assert.equal(options.agent, false)
    assert.equal(options.headers.authorization, 'Bearer MOCK_ONLY_PRIVATE_KEY')
    const response = Object.assign(new EventEmitter(), { statusCode: 200 })
    return Object.assign(new EventEmitter(), { destroy() {}, end(body: string) {
      const input = JSON.parse(body); calls++
      assert.equal(input.model, policy.model); assert.equal(input.max_tokens, 256)
      const data = calls === 1 ? { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'native-mock-tool', type: 'function', function: { name: 'read_file',
          arguments: JSON.stringify({ path: path.resolve(process.cwd(), 'test/fixtures/supervisor-contract-v1/valid_identity.json') }) } }] } }], usage }
        : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'MEMORY_VALUE_42' } }], usage }
      queueMicrotask(() => { callback(response); response.emit('data', Buffer.from(JSON.stringify(data))); response.emit('end') })
    } })
  })
  const client = createExecutorHttpClient({ kind: 'DIRECT' }); t.after(() => client.dispose())
  const app = await fixture(t, { extra: { mockFetch: client.fetch } })
  const result = await app.host.run()
  assert.equal(result.summary?.status, 'WAITING_FOR_CHECKPOINT', JSON.stringify(result))
  assert.equal(calls, 2); assert.equal(client.invocations(), 2); assert.equal(result.summary.toolCalls, 1)
  assert.equal(result.summary.physicalSends, 2); assert.equal(result.summary.providerAttempts, 2)
  settled(result.summary); app.released()
})

it('revocation during evidence sync invalidates the snapshot without hiding sent or consumed facts', async t => {
  const app = await fixture(t)
  const sample = await open(path.join(app.directory, 'mock-filehandle'), 'wx')
  const originalSync = sample.sync
  t.mock.method(Object.getPrototypeOf(sample), 'sync', async function (this: typeof sample) {
    app.revoke()
    await originalSync.call(this)
  })
  await sample.close()
  const result = await app.host.run()
  assert.equal(result.status, 'EVIDENCE_FAILED')
  assert.equal(result.code, 'EXECUTOR_HOST_AUTHORITY_CHANGED_DURING_EVIDENCE')
  assert.equal(result.evidencePath, undefined)
  assert.equal(result.summary?.physicalSends, 2); assert.equal(result.summary?.providerAttempts, 2)
  assert.equal(result.summary?.toolCalls, 1); assert.equal(result.summary?.code, 'EXECUTOR_CANCELLED')
  settled(result.summary!); app.released()
})

it('proxy TLS setup exceptions settle once and destroy the owned tunnel without a POST', async t => {
  let destroyed = 0, posts = 0
  const raw = Object.assign(new EventEmitter(), { destroy() { destroyed++ } })
  t.mock.method(http, 'request', () => {
    const request = Object.assign(new EventEmitter(), { end() {
      queueMicrotask(() => request.emit('connect', { statusCode: 200 }, raw, Buffer.alloc(0)))
    }, destroy() {} })
    return request
  })
  t.mock.method(tls, 'connect', () => { throw new Error('mock TLS setup exception') })
  t.mock.method(https, 'request', () => { posts++; throw new Error('unexpected POST') })
  const client = createExecutorHttpClient({ kind: 'EXPLICIT_PROXY', endpoint: 'http://127.0.0.1:8080', trustedNoReplay: true })
  await assert.rejects(client.fetch(policy.url, requestInit()), /EXECUTOR_HOST_HTTP_FAILED/)
  assert.equal(posts, 0); assert.equal(destroyed, 1); client.dispose()
})

for (const mode of ['legacy-read', 'legacy-lookup', 'throws', 'async', 'absent'] as const) {
  it(`coordinated approval lookup fails closed for ${mode} without a raw-read fallback`, async t => {
    const app = await fixture(t), source = app.optionsForHost.reviewSource!
    let pureReads = 0, queries = 0
    const replacement = { request: source.request, subscribeInvalidation: source.subscribeInvalidation,
      ...(mode === 'legacy-lookup' ? {} : { readCurrent(ref: string) { pureReads++; return source.readCurrent(ref) } }),
      ...(mode === 'legacy-read' ? {} : { lookupCurrent(ref: string) {
        queries++
        if (mode === 'throws') throw new Error('SIMULATED_EXPIRY_ADVANCEMENT_FAILURE')
        if (mode === 'async') return Promise.resolve(source.lookupCurrent(ref))
        return undefined
      } }) }
    const host = createOfflineTrustedExecutorHost({ ...app.optionsForHost,
      reviewSource: replacement as unknown as IndependentExecutorReviewSource })
    t.after(() => host.cancel()); const result = await host.run()
    assert.notEqual(result.summary?.status, 'WAITING_FOR_CHECKPOINT')
    assert.equal(app.sends(), 0); assert.equal(app.credentials(), 0); assert.equal(pureReads, 0)
    assert.equal(queries > 0, mode !== 'legacy-read' && mode !== 'legacy-lookup'); app.released()
  })
}
it('Host captures distinct coordinating and pure authorization capabilities', async t => {
  const app = await fixture(t), source = app.optionsForHost.reviewSource!
  let queries = 0, pureReads = 0, coordinating = false
  const replacement = { request: source.request, subscribeInvalidation: source.subscribeInvalidation,
    lookupCurrent(ref: string) {
      assert.equal(coordinating, false); coordinating = true
      try { queries++; return source.lookupCurrent(ref) } finally { coordinating = false }
    },
    readCurrent(ref: string) {
      assert.equal(coordinating, false); pureReads++
      return source.readCurrent(ref)
    } }
  const host = createOfflineTrustedExecutorHost({ ...app.optionsForHost, reviewSource: replacement })
  t.after(() => host.cancel())
  replacement.lookupCurrent = () => { throw new Error('LATE_SOURCE_REPLACEMENT') }
  replacement.readCurrent = () => { throw new Error('LATE_PURE_SOURCE_REPLACEMENT') }
  const result = await host.run(); assert.equal(result.summary?.status, 'WAITING_FOR_CHECKPOINT')
  assert.ok(queries > 2); assert.ok(pureReads > 2)
  assert.equal(app.sends(), 2); settled(result.summary!); app.released()
})
