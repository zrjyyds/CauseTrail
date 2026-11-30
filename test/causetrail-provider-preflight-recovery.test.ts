import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { observeProviderRequest } from '../src/runtime/provider/provider-request-telemetry.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTrialProviders, createTrialPlanning } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { formalLiveTask } from '../src/multi-agent/trial-formal-live.js'
import { createTestOnlyBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { tokenFixture } from './trial-token-budget-fixture.js'
import { jointControllerFirstError } from '../src/multi-agent/trial-joint-controller.js'
import { RuntimeInvocationDispatchError, withRuntimeExecutionDispatchGuard } from '../src/runtime/context/index.js'

function offlineFixture() {
  const f = tokenFixture({ maxModelRequestDurationMs: 150000 })
  f.task.network = { mode: 'DIRECT' }
  f.grant.taskDigest = sha256Canonical(f.task)
  f.grant.extensionAuthority.extensible = false
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) Object.assign(f.grant.roles[role], {
    contextWindowTokens: 32768, maxInputTokens: 16000, maxOutputTokens: 4096, maxWireBytes: 32000,
  })
  return f
}
function fixtureProvider(options: { credential?: boolean; credentialError?: Error; formalTask?: boolean } = {}) {
  const f = offlineFixture(), wires: { endpoint: string; body: Record<string, any>; credentialBound: boolean }[] = []
  if (options.formalTask) {
    // In-memory OFFLINE consent only; this identifier is never persisted or deployed.
    f.task = formalLiveTask('1'.repeat(32), f.grant.limits)
    f.grant.taskId = f.task.taskId; f.grant.runId = f.task.runId
    f.grant.taskDigest = sha256Canonical(f.task)
    f.grant.attempts = { A: f.task.runId + '-attempt-A', B: f.task.runId + '-attempt-B' }
    f.point.attemptId = f.grant.attempts.A
  }
  const refs: string[] = []
  const transport: typeof fetch = async (target, init) => {
    const body = JSON.parse(String(init?.body))
    const role = body.model === CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.model ? 'SUPERVISOR' : 'EXECUTOR'
    wires.push({ endpoint: String(target), body, credentialBound: new Headers(init?.headers).get('authorization') === 'Bearer OFFLINE_' + role })
    return new Response(JSON.stringify({ id: 'offline-response', model: body.model, status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'offline-not-a-plan' }] }],
      usage: role === 'SUPERVISOR' ? { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
        : { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    liveTask: f.task, boundedConsent: createTestOnlyBoundedTrialConsent(f.task, f.grant),
    transports: { SUPERVISOR: transport, EXECUTOR: transport },
    readCredential: ref => { refs.push(ref); if (options.credentialError) throw options.credentialError; return options.credential === false ? undefined : 'OFFLINE_' + (ref.includes('SUPERVISOR') ? 'SUPERVISOR' : 'EXECUTOR') },
    claimRequest() {} })
  providers.runBudget!.setResumePoint(f.point)
  return { f, providers, wires, refs }
}
it('OFFLINE both Responses roles preserve fixed endpoint, credential reference, cap and budget settlement', async () => {
  const x = fixtureProvider()
  try {
    for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
      const model = x.providers.modelFor(role)
      const step = await x.providers.routerFor(role).select(model).provider.request({ model,
        messages: [{ role: 'user', content: 'offline synthetic data' }], tools: [],
        request_identity: { logical_request_id: randomUUID() },
        invocation_identity: { task_id: x.f.task.taskId, run_id: x.f.task.runId, session_id: 'offline', agent_id: role } })
      assert.equal(step.usage?.totalTokens, 120)
      const wire = x.wires.at(-1)!
      assert.equal(wire.endpoint, CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint)
      assert.equal(wire.body.max_output_tokens, 4096)
      assert.equal(wire.body.stream, false)
      assert.ok(Buffer.byteLength(JSON.stringify(wire.body)) <= 32000)
      assert.equal(wire.credentialBound, true)
    }
    assert.deepEqual(x.refs, ['env:MINICODE_SUPERVISOR_API_KEY', 'env:MINICODE_EXECUTOR_API_KEY'])
    assert.equal(x.providers.snapshot().runMetrics!.actualTokens, 240)
    assert.equal(x.wires.length, 2)
  } finally { await x.providers.dispose() }
})
it('OFFLINE actual Supervisor Runtime/planning path reaches fake transport, not a live endpoint', async () => {
  const x = fixtureProvider()
  try {
    const planning = await createTrialPlanning(x.f.task, x.providers)
    const result = await planning.service.createPlan(planning.baseline)
    assert.equal(x.wires.length, 1)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.stage, 'PARSE')
    assert.equal(x.providers.snapshot().runMetrics!.requests[0].status, 'SUCCEEDED')
  } finally { await x.providers.dispose() }
})
it('OFFLINE missing credential closes before fake transport; no retry and budget error retained', async () => {
  const x = fixtureProvider({ credential: false })
  try {
    const model = x.providers.modelFor('SUPERVISOR')
    await assert.rejects(x.providers.routerFor('SUPERVISOR').select(model).provider.request({ model,
      messages: [{ role: 'user', content: 'offline' }], tools: [],
      invocation_identity: { task_id: x.f.task.taskId, run_id: x.f.task.runId, session_id: 'offline', agent_id: 'SUPERVISOR' } }), /TRIAL_PROVIDER_STOPPED_NO_RETRY/)
    const state = x.providers.snapshot().runMetrics!
    assert.equal(x.wires.length, 0)
    assert.equal(state.requests[0].status, 'NOT_SENT')
    assert.equal(state.requests[0].dispatched, false)
    assert.equal(state.firstError?.code, 'TRIAL_CREDENTIAL_UNAVAILABLE')
    assert.equal(x.providers.snapshot().firstErrors.SUPERVISOR, 'TRIAL_CREDENTIAL_UNAVAILABLE')
  } finally { await x.providers.dispose() }
})
it('returned budget failure populates Controller firstError; unsafe text is not projected', () => {
  const projected = jointControllerFirstError(undefined, { firstError: { code: 'TRIAL_PROVIDER_REQUEST_FAILED', evidenceRef: 'run-budget-v2.jsonl#event-4' } })
  assert.equal(projected?.code, 'TRIAL_PROVIDER_REQUEST_FAILED')
  assert.equal(projected?.reason, 'TRIAL_PROVIDER_REQUEST_FAILED')
  assert.equal(jointControllerFirstError(undefined, { firstError: null }), null)
  assert.equal(jointControllerFirstError(undefined, { firstError: { code: 'untrusted credential-bearing message' } }), null)
  assert.equal(jointControllerFirstError(new Error('TRIAL_TIMEOUT'), { firstError: { code: 'TRIAL_PROVIDER_REQUEST_FAILED' } })?.reason, 'TRIAL_TIMEOUT')
})
it('Node process inherits only the two synthetic Provider credentials through distinct environment names', () => {
  const result = spawnSync(process.execPath, ['-e', `console.log(JSON.stringify({supervisor:process.env.MINICODE_SUPERVISOR_API_KEY==='OFFLINE_SUPERVISOR',executor:process.env.MINICODE_EXECUTOR_API_KEY==='OFFLINE_EXECUTOR'}))`],
    { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, MINICODE_SUPERVISOR_API_KEY: 'OFFLINE_SUPERVISOR', MINICODE_EXECUTOR_API_KEY: 'OFFLINE_EXECUTOR' } })
  assert.equal(result.status, 0)
  assert.deepEqual(JSON.parse(result.stdout), { supervisor: true, executor: true })
})
for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
  it(`OFFLINE ${role} real adapter construction preserves TypeError boundary without secret text`, async () => {
    const x = fixtureProvider({ credentialError: new TypeError('DO_NOT_PERSIST_AUTH_SECRET_SENTINEL') })
    try {
      const model = x.providers.modelFor(role)
      await assert.rejects(x.providers.routerFor(role).select(model).provider.request({ model,
        messages: [{ role: 'user', content: 'offline' }], tools: [],
        invocation_identity: { task_id: x.f.task.taskId, run_id: x.f.task.runId, session_id: 'offline', agent_id: role } }), /TRIAL_PROVIDER_STOPPED_NO_RETRY/)
      const snapshot = x.providers.snapshot()
      assert.equal(x.wires.length, 0)
      assert.equal(snapshot.firstErrors[role], 'RESPONSES_ADAPTER_CONSTRUCTION_TYPE_ERROR')
      assert.equal(snapshot.runMetrics!.firstError?.code, 'RESPONSES_ADAPTER_CONSTRUCTION_TYPE_ERROR')
      assert.equal(JSON.stringify(snapshot).includes('AUTH_SECRET_SENTINEL'), false)
    } finally { await x.providers.dispose() }
  })
  it(`OFFLINE ${role} real request normalization rejects invalid model identity before credentials or transport`, async () => {
    const x = fixtureProvider()
    try {
      const model = x.providers.modelFor(role)
      await assert.rejects(x.providers.routerFor(role).select(model).provider.request({ model: { ...model, model_version: '' },
        messages: [{ role: 'user', content: 'offline' }], tools: [],
        invocation_identity: { task_id: x.f.task.taskId, run_id: x.f.task.runId, session_id: 'offline', agent_id: role } }))
      assert.equal(x.wires.length, 0)
      assert.equal(x.refs.length, 0)
      assert.equal(x.providers.snapshot().firstErrors[role], 'RESPONSES_REQUEST_LOCAL_ERROR')
    } finally { await x.providers.dispose() }
  })
  it(`OFFLINE ${role} real Runtime dispatch guard closes before physical attempt`, async () => {
    const x = fixtureProvider()
    try {
      const model = x.providers.modelFor(role)
      const identity = { task_id: x.f.task.taskId, run_id: x.f.task.runId, session_id: 'offline', agent_id: role }
      await assert.rejects(withRuntimeExecutionDispatchGuard(() => { throw new RuntimeInvocationDispatchError(identity, 'DO_NOT_PERSIST_AUTH_SECRET_SENTINEL') },
        () => x.providers.routerFor(role).select(model).provider.request({ model,
          messages: [{ role: 'user', content: 'offline' }], tools: [], invocation_identity: identity })))
      const snapshot = x.providers.snapshot()
      assert.equal(x.wires.length, 0)
      assert.equal(snapshot.usage[role].physicalSends, 0)
      assert.equal(snapshot.firstErrors[role], 'RESPONSES_RUNTIME_DISPATCH_REJECTED')
      assert.equal(JSON.stringify(snapshot).includes('AUTH_SECRET_SENTINEL'), false)
    } finally { await x.providers.dispose() }
  })
}
it('OFFLINE actual Supervisor Runtime retains constructor failure into budget and Controller report projection', async () => {
  const x = fixtureProvider({ credentialError: new ReferenceError('DO_NOT_PERSIST_AUTH_SECRET_SENTINEL') })
  try {
    const planning = await createTrialPlanning(x.f.task, x.providers)
    const result = await planning.service.createPlan(planning.baseline)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.stage, 'RUNTIME')
    const metrics = x.providers.snapshot().runMetrics!
    assert.equal(x.wires.length, 0)
    assert.equal(metrics.firstError?.code, 'RESPONSES_ADAPTER_CONSTRUCTION_REFERENCE_ERROR')
    assert.equal(jointControllerFirstError(undefined, metrics)?.code, 'RESPONSES_ADAPTER_CONSTRUCTION_REFERENCE_ERROR')
    assert.equal(JSON.stringify(metrics).includes('AUTH_SECRET_SENTINEL'), false)
  } finally { await x.providers.dispose() }
})
it('OFFLINE actual formal task constraints and Windows paths pass the shared Supervisor request preparation', async () => {
  const x = fixtureProvider({ formalTask: true })
  try {
    const planning = await createTrialPlanning(x.f.task, x.providers)
    const result = await planning.service.createPlan(planning.baseline)
    assert.equal(x.wires.length, 1)
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(result.stage, 'PARSE')
    assert.equal(x.providers.snapshot().runMetrics!.requests[0].status, 'SUCCEEDED')
  } finally { await x.providers.dispose() }
})
for (const attempted of [false, true]) it(`OFFLINE adapter telemetry observes only failures before a physical attempt: attempted=${attempted}`, async () => {
  let observed = 0, fakeSends = 0
  const adapter = observeProviderRequest({ credential: 'OFFLINE_NOT_A_KEY', stream: false,
    fetchImpl: async () => { fakeSends++; return new Response('{}') },
    onPreDispatchFailure: error => { assert.ok(error instanceof TypeError); observed++ },
    createAdapter: fakeFetch => ({ next: async () => {
      if (attempted) await fakeFetch('https://offline.invalid/responses')
      throw new TypeError('DO_NOT_PERSIST_AUTH_SECRET_SENTINEL')
    } }) })
  await assert.rejects(adapter.next([{ role: 'user', content: 'offline' }]))
  assert.equal(fakeSends, attempted ? 1 : 0)
  assert.equal(observed, attempted ? 0 : 1)
})