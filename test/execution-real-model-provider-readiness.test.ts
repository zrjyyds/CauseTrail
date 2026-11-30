import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTrialProviders, TRIAL_MODELS, TRIAL_LIMITS, type TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { inspectProviderReadiness, inspectFrozenTrial, assertTrialLiveLaunch,
  TRIAL_PROVIDER_TEMPLATE } from '../src/multi-agent/real-model-provider-readiness.js'
import { createProviderModelRequest, RuntimeContextFactory, runtimeInvocationIdentityFromAgentContext } from '../src/runtime/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

const configuration = {
  SUPERVISOR: { baseUrl: 'https://supervisor.invalid/v1', model: TRIAL_MODELS.SUPERVISOR, credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY' },
  EXECUTOR: { baseUrl: 'https://executor.invalid/v1', model: TRIAL_MODELS.EXECUTOR, credentialRef: 'env:MINICODE_EXECUTOR_API_KEY' },
}
function environment(): NodeJS.ProcessEnv {
  return Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).flatMap(role => {
    const base = role === 'SUPERVISOR' ? 'https://supervisor.example/v1' : 'https://executor.example/v1'
    return [[`MINICODE_${role}_BASE_URL`, base], [`MINICODE_${role}_MODEL`, TRIAL_MODELS[role]],
      [`MINICODE_${role}_API_KEY`, 'TEST_ONLY_SENTINEL'],
      [`MINICODE_${role}_PROTOCOL`, 'openai-responses'],
      [`MINICODE_${role}_ALLOWED_ENDPOINT`, base + '/responses'],
      [`MINICODE_${role}_CAPABILITY_EVIDENCE`, 'local-unverified-document-reference']]
  }))
}

it('credential names are inspected without evaluating their values or logging endpoint credentials', () => {
  const env = environment()
  for (const role of ['SUPERVISOR', 'EXECUTOR']) Object.defineProperty(env, `MINICODE_${role}_API_KEY`, {
    get() { throw new Error('SECRET_MUST_NOT_BE_READ') }, enumerable: true,
  })
  const result = inspectProviderReadiness(env)
  assert.ok(result.providers.every(role => role.credentialNamePresent && !role.credentialValueValidated))
  assert.ok(!JSON.stringify(result).includes('TEST_ONLY_SENTINEL'))
  const injected = inspectProviderReadiness({ ...environment(), MINICODE_SUPERVISOR_BASE_URL: 'https://user:secret@example.com/v1' })
  assert.ok(!JSON.stringify(injected).includes('user:secret'))
  assert.ok(injected.blockers.includes('SUPERVISOR_HTTPS_ENDPOINT_REQUIRED'))
})

for (const [field, value, blocker] of [
  ['MINICODE_SUPERVISOR_MODEL', 'gpt-5.5', 'SUPERVISOR_MODEL_MISSING_OR_MISMATCH'],
  ['MINICODE_EXECUTOR_MODEL', TRIAL_MODELS.SUPERVISOR, 'EXECUTOR_MODEL_MISSING_OR_MISMATCH'],
  ['MINICODE_EXECUTOR_PROTOCOL', '', 'EXECUTOR_PROTOCOL_MISSING_OR_UNSUPPORTED'],
  ['MINICODE_SUPERVISOR_BASE_URL', 'http://supervisor.example/v1', 'SUPERVISOR_HTTPS_ENDPOINT_REQUIRED'],
  ['MINICODE_EXECUTOR_BASE_URL', 'https://executor.example/v1/v1', 'EXECUTOR_EXACT_HTTPS_ALLOWLIST_REQUIRED'],
  ['MINICODE_EXECUTOR_ALLOWED_ENDPOINT', 'https://unapproved.example/v1/chat/completions', 'EXECUTOR_EXACT_HTTPS_ALLOWLIST_REQUIRED'],
  ['MINICODE_EXECUTOR_CAPABILITY_EVIDENCE', '', 'EXECUTOR_PROVIDER_CAPABILITY_EVIDENCE_REQUIRED'],
] as const) it('no substitution or endpoint inference: ' + field, () => {
  const result = inspectProviderReadiness({ ...environment(), [field]: value })
  assert.equal(result.ready, false)
  assert.ok(result.blockers.includes(blocker))
})

it('missing credentials and absent precise tokenizer never become LIVE_READY', () => {
  const env = environment()
  delete env.MINICODE_EXECUTOR_API_KEY
  assert.ok(inspectProviderReadiness(env).blockers.includes('EXECUTOR_CREDENTIAL_MISSING'))
  const result = inspectProviderReadiness(environment())
  assert.equal(result.ready, false)
  assert.ok(result.blockers.includes('EXACT_INPUT_TOKEN_BOUND_UNVERIFIED'))
  assert.equal(result.priceCap, 'UNVERIFIED_NO_MONETARY_GUARANTEE')
  assert.equal(result.totalRealApiRequests, 0)
  assert.throws(() => assertTrialLiveLaunch(result, undefined), /EXPLICIT_LIVE_AUTHORIZATION_REQUIRED/)
  assert.throws(() => assertTrialLiveLaunch(result, { confirmed: true }), /LIVE_PROVIDER_READINESS_BLOCKED/)
  assert.notEqual(TRIAL_PROVIDER_TEMPLATE.SUPERVISOR, TRIAL_PROVIDER_TEMPLATE.EXECUTOR)
})

function setup(wireOverride: Record<string, unknown> = {}, status = 200, stall = false) {
  const wires: { role: TrialRole; body: Record<string, unknown>; signal: AbortSignal | null | undefined }[] = []
  const transport = (role: TrialRole): typeof fetch => async (_target, init) => {
    wires.push({ role, body: JSON.parse(String(init?.body)), signal: init?.signal })
    if (stall) await new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('TEST_ONLY_ABORTED')), { once: true }))
    const wire = { model: TRIAL_MODELS[role], status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'TEST_ONLY' }] }], usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } }
    return new Response(JSON.stringify({ ...wire, ...wireOverride }), { status })
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration,
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
    readCredential: () => 'TEST_ONLY_SENTINEL', claimRequest: () => undefined })
  const context = new RuntimeContextFactory({ namespace: 'readiness' }).create({ task_id: 'task-ready', run_id: 'run-ready',
    session_id: 'session-ready', agent_id: 'controller', agent_role: 'supervisor' })
  const request = (role: TrialRole, messages = 'TEST_ONLY', maxTokens?: number) => {
    const model = providers.modelFor(role)
    return providers.routerFor(role).select(model).provider.request(createProviderModelRequest({ model,
      messages: [{ role: 'user', content: messages }], tools: [],
      invocation_identity: runtimeInvocationIdentityFromAgentContext(context),
      ...(maxTokens === undefined ? {} : { options: { max_tokens: maxTokens } }) }))
  }
  return { providers, wires, request }
}

it('real protocol adapters enforce independent model routes, two requests and no third request', async test => {
  const app = setup(); test.after(() => app.providers.dispose())
  await app.request('SUPERVISOR'); await app.request('EXECUTOR')
  await assert.rejects(app.request('EXECUTOR'), /LOGICAL_LIMIT/)
  assert.deepEqual(app.wires.map(wire => wire.body.model), [TRIAL_MODELS.SUPERVISOR, TRIAL_MODELS.EXECUTOR])
  assert.equal(app.wires[0].body.max_output_tokens, 4096)
  assert.equal(app.wires[1].body.max_output_tokens, 4096)
  assert.ok(app.wires.every(wire => wire.signal?.aborted))
  assert.equal(app.wires.length, 2)
})

it('failed HTTP response stops both roles without automatic retry', async test => {
  const app = setup({ error: { message: 'TEST_ONLY_SENTINEL' } }, 429); test.after(() => app.providers.dispose())
  await assert.rejects(app.request('SUPERVISOR'), /STOPPED_NO_RETRY/)
  await assert.rejects(app.request('EXECUTOR'), /LOGICAL_LIMIT/)
  assert.equal(app.wires.length, 1)
  assert.equal(app.providers.snapshot().usage.SUPERVISOR.physicalSends, 1)
})

it('the total deadline aborts a pending transport and leaves both roles stopped', async test => {
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const app = setup({}, 200, true); test.after(() => app.providers.dispose())
  const pending = assert.rejects(app.request('EXECUTOR'), /STOPPED_NO_RETRY/)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(app.wires.length, 1)
  test.mock.timers.tick(TRIAL_LIMITS.timeoutMs - 1)
  assert.equal(app.wires[0].signal?.aborted, false)
  test.mock.timers.tick(1)
  await pending
  assert.equal(app.wires.length, 1)
  assert.equal(app.wires[0].signal?.aborted, true)
  assert.equal(app.providers.snapshot().stopped, true)
  await assert.rejects(app.request('SUPERVISOR'), /LOGICAL_LIMIT/)
})

it('the LIVE library entry is disabled before credentials, claims or network, even with the native transport', async test => {
  let secretsRead = 0, claims = 0
  const providers = createTrialProviders({ mode: 'EXPLICITLY_AUTHORIZED_LIVE', configuration,
    transports: { SUPERVISOR: globalThis.fetch, EXECUTOR: globalThis.fetch },
    readCredential: () => { secretsRead++; return undefined }, claimRequest: () => { claims++ } })
  test.after(() => providers.dispose())
  const context = new RuntimeContextFactory({ namespace: 'no-live' }).create({ task_id: 'no-live-task', run_id: 'no-live-run',
    session_id: 'no-live-session', agent_id: 'controller', agent_role: 'supervisor' })
  const model = providers.modelFor('SUPERVISOR')
  await assert.rejects(providers.routerFor('SUPERVISOR').select(model).provider.request(createProviderModelRequest({ model,
    messages: [{ role: 'user', content: 'must not send' }], tools: [],
    invocation_identity: runtimeInvocationIdentityFromAgentContext(context) })), /LIVE_ENTRY_DISABLED/)
  assert.equal(secretsRead, 0); assert.equal(claims, 0)
  assert.equal(providers.snapshot().usage.SUPERVISOR.requests, 0)
})

for (const usage of [undefined, {}, { input_tokens: 10, total_tokens: 10 },
  { input_tokens: 10, output_tokens: 20 }, { input_tokens: 10, output_tokens: 20, total_tokens: 99 },
  { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }]) {
  it('raw usage cannot be fabricated by adapter normalization: ' + JSON.stringify(usage), async test => {
    const app = setup({ usage }); test.after(() => app.providers.dispose())
    await assert.rejects(app.request('EXECUTOR'), /STOPPED_NO_RETRY/)
    assert.equal(app.providers.snapshot().usage.EXECUTOR.outputTokens, 0)
    assert.equal(app.providers.snapshot().reportedUsage.EXECUTOR, null)
    assert.equal(app.providers.snapshot().usage.EXECUTOR.missingUsage, 1)
    assert.equal(app.providers.snapshot().stopped, true)
  })
}

it('a returned wrong model identity stops rather than falling back', async test => {
  const app = setup({ model: 'wrong-model' }); test.after(() => app.providers.dispose())
  await assert.rejects(app.request('EXECUTOR'), /STOPPED_NO_RETRY/)
  assert.equal(app.wires.length, 1)
})

it('message bytes and output parameter are checked before dispatch, not called exact input tokens', async test => {
  const app = setup(); test.after(() => app.providers.dispose())
  await assert.rejects(app.request('EXECUTOR', 'a'.repeat(17000)), /LOGICAL_LIMIT/)
  await assert.rejects(app.request('EXECUTOR', 'short', 4097), /LOGICAL_LIMIT/)
  assert.throws(() => app.request('EXECUTOR', 'short', -1), /positive integer/)
  assert.equal(app.wires.length, 0)
})

it('frozen task preflight detects changed source and runner without execution', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'provider-readiness-frozen-'))
  await mkdir(path.join(root, 'workspace'))
  const sourcePath = path.join(root, 'workspace', 'ttl.ts'), runnerPath = path.join(root, 'workspace', 'check.mjs')
  const hash = (text: string) => createHash('sha256').update(text).digest('hex')
  const task = { taskId: 'frozen', runId: 'frozen-run', objective: 'TTL', requirements: [], initialSource: 'STARTER',
    sourcePath, runnerPath, runnerSha256: hash('RUNNER') }
  await writeFile(sourcePath, 'STARTER'); await writeFile(runnerPath, 'RUNNER')
  await writeFile(path.join(root, 'task.json'), JSON.stringify(task))
  await writeFile(path.join(root, 'freeze.json'), JSON.stringify({ taskDigest: sha256Canonical(task), sourceSha256: hash('STARTER'), runnerSha256: hash('RUNNER') }))
  assert.equal((await inspectFrozenTrial(root)).filesVerified, 2)
  await writeFile(sourcePath, 'CHANGED')
  await assert.rejects(inspectFrozenTrial(root), /FROZEN_FILE_CHANGED/)
  await writeFile(sourcePath, 'STARTER'); await writeFile(runnerPath, 'CHANGED')
  await assert.rejects(inspectFrozenTrial(root), /FROZEN_FILE_CHANGED/)
})
