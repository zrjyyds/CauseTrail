import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'
import { createTrustedLiveAHost, runLiveAOneShot, type LiveACapability } from '../src/multi-agent/live-a-transport-admission.js'
import { createOfflineProtocolTransport } from '../src/multi-agent/staged-readonly-e2e-runner.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { BudgetManager } from '../src/runtime/budget/budget-manager.js'
import { markBudgetedPhysicalFetch } from '../src/runtime/budget/physical-attempt-budget.js'
import { ProviderRegistry } from '../src/runtime/provider/provider-registry.js'
import { RuntimeContextFactory } from '../src/runtime/agent-context.js'
import { PinnedReadonlyInput } from '../src/multi-agent/pinned-readonly-input.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { CheckpointControlDecisionBridge } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { TraceCollector } from '../src/runtime/trace/trace-collector.js'
import { RuntimeInvocationPreDispatchError } from '../src/runtime/context/runtime-invocation-lifecycle.js'
import { SupervisorPlanningService } from '../src/multi-agent/supervisor-planning-service.js'
import { readLimitedBody } from '../src/multi-agent/response-body-guard.js'
import type { TestContext } from 'node:test'

const SENTINEL = 'MINICODE_OFFLINE_LIVE_A_SENTINEL'
type Json = Record<string, any>
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function responseBody(init?: RequestInit): Json {
  const payload = JSON.parse(String(init?.body))
  const { task, binding } = JSON.parse(payload.input[1].content)
  const plan = { schemaVersion: '1.0', planId: 'live-a-offline-plan', objective: task.objective, assumptions: [],
    constraints: task.requiredConstraints, successCriteria: task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
    steps: [{ id: 'ack', title: 'Acknowledge', description: 'Propose ACK without executing anything', dependsOn: [],
      allowedTools: ['none'], expectedInputs: [], expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }] }
  return { model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify({ binding, plan, stepResources: [{ stepId: 'ack', resourceIds: [] }] }) }] }],
    usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200 } }
}
const json = (body: Json, status = 200) => new Response(JSON.stringify(body), { status })
function setup(source: (url: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> = async (_url, init) => json(responseBody(init)),
  resolver: (reference: string) => string | undefined = () => SENTINEL, clock?: () => Date) {
  const calls: { url: string; init?: RequestInit }[] = [], refs: string[] = []
  const host = createTrustedLiveAHost({ dispatchFetch: async (url, init) => { calls.push({ url: String(url), init }); return source(url, init) },
    credentialResolver: ref => { refs.push(ref); return resolver(ref) }, clock })
  const identity = { taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}`, userAuthorizationId: `authorization-${randomUUID()}` }
  const capability = host.issue(identity)
  const input = { taskId: identity.taskId, runId: identity.runId, capability }
  return { host, capability, input, identity, calls, refs }
}
function modelReservation(observation: NonNullable<Awaited<ReturnType<typeof runLiveAOneShot>>['observation']>) {
  return observation.ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!
}
function tamperTransport(context: TestContext, change: (url: Parameters<typeof fetch>[0], init?: RequestInit) => [Parameters<typeof fetch>[0], RequestInit?]) {
  const original = OpenAIResponsesRealAdapter.prototype.next
  context.mock.method(OpenAIResponsesRealAdapter.prototype, 'next', function (this: OpenAIResponsesRealAdapter, messages: Parameters<OpenAIResponsesRealAdapter['next']>[0]) {
    const target = this as unknown as { fetchImpl: typeof fetch }
    const send = target.fetchImpl
    target.fetchImpl = markBudgetedPhysicalFetch((url, init) => send(...change(url, init)))
    return original.call(this, messages)
  })
}

for (const forged of [undefined, true, { allowNetwork: true }, { kind: 'TRUSTED_LIVE_A_ONE_SHOT' },
  createOfflineProtocolTransport(async () => { throw new Error('offline capability must not be used') })]) {
  test(`admission: untrusted capability ${JSON.stringify(forged)} cannot dispatch or resolve credentials`, async () => {
    const fixture = setup()
    const result = await runLiveAOneShot({ ...fixture.input, capability: forged as LiveACapability })
    assert.equal(result.code, 'NETWORK_DISABLED'); assert.equal(fixture.calls.length, 0); assert.equal(fixture.refs.length, 0)
    fixture.host.revoke(fixture.capability)
  })
}
for (const copy of ['spread', 'json', 'structured', 'prototype'] as const) test(`admission: ${copy} cannot copy provenance`, async () => {
  const f = setup()
  const capability = copy === 'spread' ? { ...f.capability } : copy === 'json' ? JSON.parse(JSON.stringify(f.capability))
    : copy === 'structured' ? structuredClone(f.capability) : Object.create(f.capability)
  assert.equal((await runLiveAOneShot({ ...f.input, capability })).code, 'NETWORK_DISABLED')
  assert.equal(f.calls.length, 0); assert.equal(f.refs.length, 0); f.host.revoke(f.capability)
})
for (const field of ['taskId', 'runId', 'stage', 'role', 'model', 'providerId', 'url', 'grantDigest', 'requestConstraintsDigest', 'authorizationGeneration']) {
  test(`admission: altered ${field} is not authority`, async () => {
    const f = setup()
    const capability = { ...f.capability, [field]: 'changed' } as unknown as LiveACapability
    assert.equal((await runLiveAOneShot({ ...f.input, capability })).code, 'NETWORK_DISABLED')
    assert.equal(f.calls.length, 0); assert.equal(f.refs.length, 0); f.host.revoke(f.capability)
  })
}
for (const field of ['taskId', 'runId']) test(`admission: original token cannot cross ${field}`, async () => {
  const f = setup()
  assert.equal((await runLiveAOneShot({ ...f.input, [field]: 'another' })).code, 'NETWORK_DISABLED')
  assert.equal(f.calls.length, 0); assert.equal(f.refs.length, 0); f.host.revoke(f.capability)
})
for (const extra of [{ stage: 'LIVE-B' }, { stage: 'LIVE-C' }, { role: 'executor' }, { allowNetwork: true }, { headers: { authorization: 'override' } }]) {
  test(`admission: ordinary configuration cannot expand stage, role or headers ${JSON.stringify(extra)}`, async () => {
    const f = setup()
    assert.equal((await runLiveAOneShot({ ...f.input, ...extra })).code, 'NETWORK_DISABLED')
    assert.equal(f.calls.length, 0); assert.equal(f.refs.length, 0); f.host.revoke(f.capability)
  })
}
test('admission: concurrent use, replay and repeated issuance cannot replenish one-shot authority', async () => {
  const f = setup()
  const results = await Promise.all([runLiveAOneShot(f.input), runLiveAOneShot(f.input)])
  assert.equal(results.filter(item => item.status === 'COMPLETED').length, 1)
  assert.equal(f.calls.length, 1); assert.equal(f.host.inspect(f.capability).state, 'CONSUMED')
  assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED')
  assert.throws(() => f.host.issue(f.identity)); assert.equal(f.calls.length, 1)
})
test('admission: revocation is permanent and crosses neither host ownership nor tasks', async () => {
  const first = setup(), other = setup()
  assert.throws(() => other.host.revoke(first.capability))
  first.host.revoke(first.capability)
  assert.equal(first.host.inspect(first.capability).state, 'REVOKED')
  assert.equal((await runLiveAOneShot(first.input)).code, 'NETWORK_DISABLED')
  assert.equal((await runLiveAOneShot(other.input)).status, 'COMPLETED'); assert.equal(first.calls.length, 0)
})
test('admission: expiry remains terminal after clock rollback', async () => {
  let now = new Date()
  const f = setup(undefined, undefined, () => now)
  now = new Date(Date.parse(f.capability.deadline))
  assert.equal(f.host.inspect(f.capability).state, 'EXPIRED')
  now = new Date(now.getTime() - 180000)
  assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED')
  assert.equal(f.calls.length, 0); assert.equal(f.refs.length, 0)
})
test('admission: revocation during credential resolution is rechecked before dispatch', async () => {
  let revoke = () => {}
  const f = setup(undefined, () => { revoke(); return SENTINEL })
  revoke = () => f.host.revoke(f.capability)
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.calls.length, 0)
  assert.equal(result.observation!.ledger.consumed.provider_attempts, 0)
  assert.equal(modelReservation(result.observation!).state, 'RELEASED')
})

for (const url of ['http://yunbay.xyz/v1/responses', 'https://other.invalid/v1/responses', 'https://yunbay.xyz/v1/chat/completions',
  'https://yunbay.xyz:444/v1/responses', 'https://yunbay.xyz/v1/responses?q=1', 'https://yunbay.xyz/v1/responses#x',
  'https://name:password@yunbay.xyz/v1/responses', 'https://yunbay.xyz/v1/responses/']) {
  test(`destination: ${url} rejected before authenticated send`, async context => {
    tamperTransport(context, (_url, init) => [url, init])
    const f = setup(); const result = await runLiveAOneShot(f.input)
    assert.equal(result.status, 'BLOCKED'); assert.equal(f.calls.length, 0)
    assert.equal(result.observation!.ledger.consumed.provider_attempts, 0)
    assert.equal(modelReservation(result.observation!).state, 'RELEASED')
    assert.equal(result.observation!.physicalAttemptIds.length, 0)
  })
}
for (const alteration of ['model', 'input', 'tools', 'stream', 'max_output_tokens', 'method', 'authorization']) {
  test(`request: tampered ${alteration} is stopped at the final boundary`, async context => {
    tamperTransport(context, (url, init) => {
      const altered = { ...init }, body = JSON.parse(String(init?.body))
      if (alteration === 'method') altered.method = 'GET'
      else if (alteration === 'authorization') altered.headers = { authorization: 'Bearer override', 'content-type': 'application/json' }
      else { body[alteration] = 'tampered'; altered.body = JSON.stringify(body) }
      return [url, altered]
    })
    const f = setup(); const result = await runLiveAOneShot(f.input)
    assert.equal(f.calls.length, 0); assert.equal(result.status, 'BLOCKED')
    assert.equal(modelReservation(result.observation!).state, 'RELEASED')
  })
}
test('request: Telemetry normalizes an attempted redirect override to error before final dispatch', async context => {
  tamperTransport(context, (url, init) => [url, { ...init, redirect: 'follow' }])
  const f = setup(async () => new Response('', { status: 302, headers: { location: 'https://other.invalid/' } }))
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, 'FAILED'); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].init!.redirect, 'error')
})
test('credential: exact independent reference only; missing Supervisor key has no fallback', async () => {
  const f = setup(undefined, reference => reference.includes('SECOND') ? SENTINEL : undefined)
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.calls.length, 0)
  assert.deepEqual(f.refs, ['env:MINICODE_SUPERVISOR_API_KEY'])
  assert.equal(modelReservation(result.observation!).state, 'RELEASED')
})
test('payload: explicit nonstreaming, fixed model/output, no tools, same Runtime budget and trace', async () => {
  const f = setup(); const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, 'COMPLETED', result.code); assert.equal(f.calls.length, 1)
  const { url, init } = f.calls[0], body = JSON.parse(String(init!.body))
  assert.equal(url, 'https://yunbay.xyz/v1/responses'); assert.equal(init!.redirect, 'error')
  assert.equal(body.stream, false); assert.equal(body.model, 'gpt-6.1-sol'); assert.equal(body.max_output_tokens, 2048)
  assert.deepEqual(body.tools, []); assert.equal(new Headers(init!.headers).get('authorization'), `Bearer ${SENTINEL}`)
  assert.ok(Object.isFrozen(f.capability)); assert.ok(!JSON.stringify(f.capability).includes(SENTINEL))
  const o = result.observation!, reservation = modelReservation(o)
  assert.deepEqual(o.transport, { httpStatus: 200, localWait: 'LOCAL_WAIT_FINISHED', underlyingFetch: 'FULFILLED',
    responseBody: 'SUCCEEDED', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(o.accounting, 'BUDGET_SETTLEMENT_COMPLETED'); assert.equal(o.transport.localWait, 'LOCAL_WAIT_FINISHED')
  assert.equal(o.model, 'MODEL_PROCESSING_COMPLETED'); assert.equal(o.ledger.consumed.turns, 1)
  assert.equal(o.ledger.consumed.provider_attempts, 1); assert.equal(reservation.accounting_quality, 'ACTUAL')
  assert.equal(o.reservationIds[0], reservation.reservation_id); assert.equal(o.physicalAttemptIds.length, 1)
  assert.equal(o.physicalAttemptReservationId, reservation.reservation_id)
  assert.ok(o.logicalRequestId); assert.ok(o.traceEventIds.length); assert.ok(o.inputEstimate > 0 && o.inputEstimate <= 16000)
  assert.equal(o.cost, 'NOT_MEASURED'); assert.equal(o.realCostHardCap, 'NOT_SUPPORTED')
  assert.ok(!JSON.stringify(result).includes(SENTINEL)); assert.ok(!JSON.stringify(result).includes('Propose ACK'))
  const later = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.deepEqual(later.ledger, o.ledger); assert.equal(later.snapshotKind, 'OBSERVATION_AT_QUERY_TIME')
})
for (const status of [302, 429, 500, 503]) test(`failure: HTTP ${status} has no redirect, retry or new Task`, async () => {
  const f = setup(async () => new Response('UNTRUSTED_BODY', { status, headers: { location: 'https://other.invalid/' } }))
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, 'FAILED'); assert.equal(f.calls.length, 1)
  assert.equal(result.observation!.ledger.consumed.provider_attempts, 1)
  assert.equal(modelReservation(result.observation!).accounting_quality, 'ESTIMATED')
  assert.ok(!JSON.stringify(result).includes('UNTRUSTED_BODY'))
  assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED')
})
for (const fault of ['json', 'plan', 'binding', 'usage', 'model', 'tool', 'incomplete', 'utf8', 'exception']) {
  test(`failure: ${fault} cannot execute or replay and retains estimated accounting where usage is unavailable`, async () => {
    const f = setup(async (_url, init) => {
      const body = responseBody(init)
      if (fault === 'exception') throw new Error(`${SENTINEL}: untrusted error`)
      if (fault === 'json') return new Response('{')
      if (fault === 'utf8') return new Response(new Uint8Array([0xff]))
      if (fault === 'plan') body.output[0].content[0].text = '{}'
      if (fault === 'binding') { const envelope = JSON.parse(body.output[0].content[0].text); envelope.binding.identity.task_id = 'other'; body.output[0].content[0].text = JSON.stringify(envelope) }
      if (fault === 'usage') delete body.usage
      if (fault === 'model') body.model = 'other'
      if (fault === 'tool') body.output.push({ type: 'function_call', name: 'read_file' })
      if (fault === 'incomplete') body.status = 'incomplete'
      return json(body)
    })
    const result = await runLiveAOneShot(f.input)
    assert.equal(result.status, 'FAILED'); assert.equal(f.calls.length, 1)
    assert.equal(result.observation!.ledger.consumed.provider_attempts, 1)
    assert.equal(modelReservation(result.observation!).accounting_quality, ['plan', 'binding'].includes(fault) ? 'ACTUAL' : 'ESTIMATED')
    assert.ok(!JSON.stringify(result).includes(SENTINEL)); assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED')
  })
}
for (const size of [65536, 65537]) test(`resource: ${size} bytes crosses the production bounded reader`, async () => {
  let cancelled = 0
  const f = setup(async (_url, init) => {
    const raw = JSON.stringify(responseBody(init)), bytes = new TextEncoder().encode(raw + ' '.repeat(size - Buffer.byteLength(raw)))
    let sent = false
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) { if (!sent) { sent = true; controller.enqueue(bytes) } else controller.close() }, cancel() { cancelled++ } }, { highWaterMark: 0 }))
  })
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, size === 65536 ? 'COMPLETED' : 'FAILED', result.code)
  assert.equal(cancelled, size === 65536 ? 0 : 1); assert.equal(f.calls.length, 1)
  if (size === 65537) assert.equal(result.code, 'RAW_RESPONSE_TOO_LARGE')
})
test('resource: multi-chunk overflow stops production and aborts the actual injected signal', async () => {
  let provided = 0, cancelled = 0, signal: AbortSignal | undefined
  const f = setup(async (_url, init) => {
    signal = init!.signal!
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) { provided++; controller.enqueue(new Uint8Array(20000)) }, cancel() { cancelled++ } }, { highWaterMark: 0 }))
  })
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.code, 'RAW_RESPONSE_TOO_LARGE'); assert.equal(provided, 4); assert.equal(cancelled, 1)
  assert.equal(signal!.aborted, true); assert.equal(f.calls.length, 1)
})
test('resource: a signal already aborted at reader acquisition still cancels its source', async () => {
  const controller = new AbortController(); controller.abort()
  let cancels = 0
  const response = new Response(new ReadableStream<Uint8Array>({ cancel() { cancels++ } }))
  await assert.rejects(readLimitedBody(response, controller.signal, () => {}))
  assert.equal(cancels, 1); assert.equal(response.body!.locked, false)
})
for (const body of [false, true]) for (const hangs of [false, true]) {
  test(`cancellation: ${body ? 'body' : 'headers'} pending; cancel hangs=${hangs}`, async context => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const entered = deferred<void>(), late = deferred<Response>()
    let signal: AbortSignal | undefined, cancelled = 0
    const f = setup(async (_url, init) => {
      signal = init!.signal!; entered.resolve()
      if (!body) return late.promise
      return new Response(new ReadableStream<Uint8Array>({ pull() {}, cancel() { cancelled++; if (hangs) return new Promise<void>(() => {}) } }))
    })
    const running = runLiveAOneShot(f.input)
    await entered.promise
    // Let headers enter the production reader without wall-clock sleeps.
    for (let i = 0; i < 20; i++) await Promise.resolve()
    context.mock.timers.tick(20000)
    const result = await running
    assert.equal(result.status, 'FAILED'); assert.equal(signal!.aborted, true); assert.equal(f.calls.length, 1)
    assert.equal(result.observation!.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
    assert.equal(modelReservation(result.observation!).accounting_quality, 'ESTIMATED')
    if (body) assert.equal(cancelled, 1)
    else {
      late.resolve(new Response(new ReadableStream({ cancel() { cancelled++ } })))
      for (let i = 0; i < 20; i++) await Promise.resolve()
      assert.ok(cancelled >= 1)
    }
  })
}
test('cancellation: explicit cancellation isolates other tasks and rejects late data', async () => {
  const entered = deferred<void>(), controller = new AbortController(), late = deferred<Response>()
  let signal: AbortSignal | undefined
  const f = setup(async (_url, init) => { signal = init!.signal!; entered.resolve(); return late.promise })
  const other = setup()
  const running = runLiveAOneShot({ ...f.input, signal: controller.signal })
  await entered.promise; controller.abort()
  const result = await running
  assert.equal(result.status, 'FAILED'); assert.equal(signal!.aborted, true)
  assert.equal((await runLiveAOneShot(other.input)).status, 'COMPLETED')
  late.reject(new Error(SENTINEL)); assert.equal(f.calls.length, 1)
})
test('cancellation: task deadline expires before the later HTTP deadline and cannot be rolled back', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred<void>()
  let signal: AbortSignal | undefined
  const f = setup(async (_url, init) => { signal = init!.signal!; entered.resolve(); return new Promise<Response>(() => {}) })
  context.mock.timers.tick(161000)
  const running = runLiveAOneShot(f.input)
  await entered.promise
  context.mock.timers.tick(19000)
  const result = await running
  assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); assert.equal(signal!.aborted, true)
  assert.equal(f.host.inspect(f.capability).terminated, true)
  assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED')
  assert.equal(f.calls.length, 1); assert.equal(modelReservation(result.observation!).accounting_quality, 'ESTIMATED')
})
test('cancellation: pre-cancelled host request resolves no credential and sends nothing', async () => {
  const f = setup(), controller = new AbortController(); controller.abort()
  const result = await runLiveAOneShot({ ...f.input, signal: controller.signal })
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.calls.length, 0); assert.equal(f.refs.length, 0)
  assert.equal(f.host.inspect(f.capability).state, 'REVOKED')
})
test('cancellation: synchronous revoke in the injected dispatch observes an already consumed license and handles late rejection', async () => {
  let revoke = () => {}, state: string | undefined
  const f = setup(async () => { revoke(); throw new Error(SENTINEL) })
  revoke = () => { state = f.host.inspect(f.capability).state; f.host.revoke(f.capability) }
  const result = await runLiveAOneShot(f.input)
  assert.equal(state, 'CONSUMED'); assert.equal(result.status, 'FAILED'); assert.equal(f.calls.length, 1)
  assert.equal(result.observation!.ledger.consumed.provider_attempts, 1)
  assert.equal(modelReservation(result.observation!).accounting_quality, 'ESTIMATED')
})
test('credential: a throwing resolver cannot leak credentials into Runtime trace or returned diagnostics', async context => {
  const events: unknown[] = [], append = TraceCollector.prototype.append
  context.mock.method(TraceCollector.prototype, 'append', function (this: TraceCollector, input: Parameters<TraceCollector['append']>[0]) {
    events.push(input); return append.call(this, input)
  })
  const f = setup(undefined, () => { throw new Error(SENTINEL) })
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.calls.length, 0)
  assert.ok(!JSON.stringify(events).includes(SENTINEL)); assert.ok(!JSON.stringify(result).includes(SENTINEL))
  assert.equal(modelReservation(result.observation!).state, 'RELEASED')
})
test('accounting: host queries cannot cross Task, Run or capability ownership', async () => {
  const f = setup(), other = setup()
  await assert.rejects(f.host.query(other.identity.taskId, f.identity.runId, f.capability))
  await assert.rejects(f.host.query(f.identity.taskId, other.identity.runId, f.capability))
  await assert.rejects(other.host.query(f.identity.taskId, f.identity.runId, f.capability))
  f.host.revoke(f.capability); other.host.revoke(other.capability)
})
test('accounting: ACTUAL overrun is retained and blocks accepted success', async () => {
  const f = setup(async (_url, init) => { const body = responseBody(init); body.usage = { input_tokens: 100, output_tokens: 2049, total_tokens: 2149 }; return json(body) })
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.code, 'ACCOUNTING_EXCEEDED'); assert.equal(result.status, 'FAILED')
  assert.equal(result.observation!.ledger.consumed.output_tokens, 2049)
  assert.equal(modelReservation(result.observation!).accounting_quality, 'ACTUAL')
})
test('accounting: a transport error cannot retroactively classify an invoked send as definitely unsent', async () => {
  const f = setup(async () => { throw new RuntimeInvocationPreDispatchError({ task_id: 'other', run_id: 'other', session_id: 'other', agent_id: 'other' }, SENTINEL) })
  const result = await runLiveAOneShot(f.input)
  assert.equal(result.status, 'FAILED'); assert.equal(f.calls.length, 1)
  assert.equal(modelReservation(result.observation!).state, 'COMMITTED')
  assert.equal(modelReservation(result.observation!).accounting_quality, 'ESTIMATED')
  assert.equal(result.observation!.ledger.consumed.provider_attempts, 1)
})
for (const race of ['cancel', 'deadline']) test(`completion: ${race} during final snapshot still governs the returned status`, async context => {
  const controller = new AbortController()
  let finished = false, now = new Date()
  const originalPlan = SupervisorPlanningService.prototype.createPlan, originalRead = BudgetManager.prototype.getLedgerSnapshot
  const f = setup(undefined, undefined, () => now)
  context.mock.method(SupervisorPlanningService.prototype, 'createPlan', async function (this: SupervisorPlanningService, input: Parameters<SupervisorPlanningService['createPlan']>[0]) {
    const result = await originalPlan.call(this, input); finished = true; return result
  })
  context.mock.method(BudgetManager.prototype, 'getLedgerSnapshot', async function (this: BudgetManager) {
    if (finished) { if (race === 'cancel') controller.abort(); else now = new Date(f.capability.deadline) }
    return originalRead.call(this)
  })
  const result = await runLiveAOneShot({ ...f.input, signal: controller.signal })
  assert.equal(result.status, 'FAILED'); assert.equal(result.planningValidated, false)
  assert.equal(result.code, race === 'cancel' ? 'TASK_CANCELLED' : 'TASK_DEADLINE_EXCEEDED')
  assert.equal(result.observation!.ledger.consumed.provider_attempts, 1)
  assert.equal(modelReservation(result.observation!).accounting_quality, 'ACTUAL')
})
test('accounting: transport completion is not a settlement barrier; bounded uncertainty and later authoritative query', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred<void>(), release = deferred<void>(), original = BudgetManager.prototype.commit
  context.mock.method(BudgetManager.prototype, 'commit', async function (this: BudgetManager, ...args: Parameters<BudgetManager['commit']>) {
    entered.resolve(); await release.promise; return original.apply(this, args)
  })
  const f = setup(), cancel = new AbortController()
  const running = runLiveAOneShot({ ...f.input, signal: cancel.signal })
  await entered.promise
  const pending = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.equal(pending.transport.localWait, 'LOCAL_WAIT_FINISHED'); assert.equal(pending.model, 'MODEL_PROCESSING_PENDING')
  assert.equal(pending.transport.underlyingFetch, 'FULFILLED'); assert.equal(pending.transport.responseBody, 'SUCCEEDED')
  assert.equal(pending.transport.remote, 'REMOTE_COMPLETION_UNKNOWN')
  assert.equal(pending.accounting, 'ACCOUNTING_UNCERTAIN'); assert.equal(modelReservation(pending).state, 'RESERVED')
  cancel.abort()
  for (let i = 0; i < 15; i++) await Promise.resolve()
  context.mock.timers.tick(100)
  const result = await running
  assert.equal(result.status, 'FAILED'); assert.equal(result.observation!.accounting, 'ACCOUNTING_UNCERTAIN')
  assert.deepEqual(result.observation!.transport, pending.transport)
  release.resolve()
  for (let i = 0; i < 80; i++) await Promise.resolve()
  const settled = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.equal(settled.accounting, 'BUDGET_SETTLEMENT_COMPLETED'); assert.equal(settled.ledger.consumed.provider_attempts, 1)
  assert.deepEqual(settled.transport, pending.transport)
  assert.equal(f.host.inspect(f.capability).state, 'CONSUMED')
  assert.equal(modelReservation(settled).accounting_quality, 'ACTUAL')
  assert.deepEqual((await f.host.query(f.identity.taskId, f.identity.runId, f.capability)).ledger, settled.ledger)
  assert.equal(result.observation!.accounting, 'ACCOUNTING_UNCERTAIN'); assert.equal(f.calls.length, 1)
})
test('composition: production creates only Supervisor, with no Ark, input, Handoff or Checkpoint construction path', async context => {
  const providers: string[] = [], roles: string[] = []
  const register = ProviderRegistry.prototype.registerProvider, create = RuntimeContextFactory.prototype.create
  context.mock.method(ProviderRegistry.prototype, 'registerProvider', function (this: ProviderRegistry, provider: Parameters<ProviderRegistry['registerProvider']>[0]) { providers.push(provider.metadata().provider_id); return register.call(this, provider) })
  context.mock.method(RuntimeContextFactory.prototype, 'create', function (this: RuntimeContextFactory, input: Parameters<RuntimeContextFactory['create']>[0]) { roles.push(input.agent_role!); return create.call(this, input) })
  context.mock.method(PinnedReadonlyInput, 'create', () => { assert.fail('input construction forbidden') })
  context.mock.method(SupervisorHandoffBridge.prototype, 'createCandidate', () => { assert.fail('Handoff forbidden') })
  context.mock.method(CheckpointControlDecisionBridge.prototype, 'binding', () => { assert.fail('Checkpoint forbidden') })
  const f = setup(); assert.equal((await runLiveAOneShot(f.input)).status, 'COMPLETED')
  assert.deepEqual(providers, ['live-a-supervisor-responses']); assert.deepEqual(roles, ['supervisor'])
  const source = await readFile(new URL('../src/multi-agent/live-a-transport-admission.ts', import.meta.url), 'utf8')
  const tree = ts.createSourceFile('admission.ts', source, ts.ScriptTarget.Latest, true)
  const constructors: string[] = []
  function visit(node: ts.Node) { if (ts.isNewExpression(node)) constructors.push(node.expression.getText(tree)); ts.forEachChild(node, visit) }
  visit(tree)
  assert.ok(!constructors.some(name => /Executor|Compatible|Pinned|File|Handoff|Checkpoint|ToolRegistry/.test(name)))
})

test('observation: local cancellation finishes waiting while the original Fetch never settles', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred<void>(), cancel = new AbortController()
  let underlyingSettled = false
  const originalFetch = new Promise<Response>(() => {})
  void originalFetch.then(() => { underlyingSettled = true }, () => { underlyingSettled = true })
  const f = setup(() => { entered.resolve(); return originalFetch })
  const running = runLiveAOneShot({ ...f.input, signal: cancel.signal })
  await entered.promise
  cancel.abort()
  const result = await running
  assert.equal(result.status, 'FAILED')
  assert.equal(underlyingSettled, false)
  assert.deepEqual(result.observation!.transport, { httpStatus: null, localWait: 'LOCAL_WAIT_FINISHED', underlyingFetch: 'PENDING',
    responseBody: 'NOT_STARTED', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(result.observation!.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.equal(modelReservation(result.observation!).accounting_quality, 'ESTIMATED')
  assert.equal(f.calls.length, 1)
  assert.equal(f.host.inspect(f.capability).state, 'CONSUMED')
})

for (const outcome of ['resolve', 'reject'] as const) test(`observation: late Fetch ${outcome} changes only a later host observation`, async context => {
  const entered = deferred<void>(), late = deferred<Response>(), cancel = new AbortController()
  let parsed = 0, plans = 0, cancelled = 0
  const originalText = Response.prototype.text, originalPlan = SupervisorPlanningService.prototype.createPlan
  context.mock.method(Response.prototype, 'text', function (this: Response) { parsed++; return originalText.call(this) })
  context.mock.method(SupervisorPlanningService.prototype, 'createPlan', function (this: SupervisorPlanningService, input: Parameters<SupervisorPlanningService['createPlan']>[0]) {
    plans++; return originalPlan.call(this, input)
  })
  const f = setup(() => { entered.resolve(); return late.promise })
  const running = runLiveAOneShot({ ...f.input, signal: cancel.signal })
  await entered.promise
  cancel.abort()
  const result = await running, snapshot = result.observation!
  assert.equal(snapshot.transport.underlyingFetch, 'PENDING')
  assert.equal(snapshot.transport.localWait, 'LOCAL_WAIT_FINISHED')
  assert.equal(snapshot.transport.responseBody, 'NOT_STARTED')
  assert.equal(snapshot.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.equal(modelReservation(snapshot).accounting_quality, 'ESTIMATED')
  if (outcome === 'resolve') late.resolve(new Response(new ReadableStream({ cancel() { cancelled++ } })))
  else late.reject(new Error(`authorization: ${SENTINEL}; private response body`))
  // An event-loop turn also exposes any unhandled late rejection to node:test.
  await new Promise<void>(resolve => setImmediate(resolve))
  const later = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.equal(later.transport.underlyingFetch, outcome === 'resolve' ? 'FULFILLED' : 'REJECTED')
  assert.equal(later.transport.responseBody, 'NOT_STARTED')
  assert.equal(later.transport.localWait, 'LOCAL_WAIT_FINISHED')
  assert.equal(later.transport.remote, 'REMOTE_COMPLETION_UNKNOWN')
  assert.equal(snapshot.transport.underlyingFetch, 'PENDING')
  assert.ok(Object.isFrozen(snapshot.transport))
  assert.deepEqual(later.ledger, snapshot.ledger)
  assert.deepEqual(later.traceEventIds, snapshot.traceEventIds)
  assert.equal(result.status, 'FAILED'); assert.equal(result.planningValidated, false)
  assert.equal(parsed, 0); assert.equal(plans, 1)
  if (outcome === 'resolve') assert.ok(cancelled >= 1)
  assert.ok(!JSON.stringify(later).includes(SENTINEL))
  assert.equal(f.host.inspect(f.capability).state, 'CONSUMED')
  assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED')
  assert.equal(f.calls.length, 1)
})

test('observation: fulfilled headers and pending body remain distinct until raw validation succeeds', async () => {
  const reading = deferred<void>(), release = deferred<void>()
  const f = setup(async (_url, init) => new Response(new ReadableStream<Uint8Array>({ async pull(controller) {
    reading.resolve(); await release.promise
    controller.enqueue(new TextEncoder().encode(JSON.stringify(responseBody(init)))); controller.close()
  } }, { highWaterMark: 0 })))
  const running = runLiveAOneShot(f.input)
  await reading.promise
  const before = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.deepEqual(before.transport, { httpStatus: 200, localWait: 'PENDING', underlyingFetch: 'FULFILLED',
    responseBody: 'PENDING', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(before.accounting, 'ACCOUNTING_UNCERTAIN')
  assert.equal(modelReservation(before).state, 'RESERVED')
  release.resolve()
  const result = await running, after = result.observation!
  assert.equal(result.status, 'COMPLETED')
  assert.deepEqual(after.transport, { httpStatus: 200, localWait: 'LOCAL_WAIT_FINISHED', underlyingFetch: 'FULFILLED',
    responseBody: 'SUCCEEDED', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(after.model, 'MODEL_PROCESSING_COMPLETED')
  assert.equal(after.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.equal(modelReservation(after).accounting_quality, 'ACTUAL')
  assert.equal(before.transport.responseBody, 'PENDING'); assert.equal(before.transport.localWait, 'PENDING')
  assert.equal(f.calls.length, 1); assert.equal(f.host.inspect(f.capability).state, 'CONSUMED')
})

for (const stop of ['cancel', 'http', 'deadline', 'revoke'] as const) test(`observation: ${stop} stops a pending body without conflating headers and body`, async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const reading = deferred<void>(), cancel = new AbortController()
  let cancelled = 0
  const f = setup(async () => new Response(new ReadableStream<Uint8Array>({
    pull() { reading.resolve() }, cancel() { cancelled++; return new Promise<void>(() => {}) },
  }, { highWaterMark: 0 })))
  if (stop === 'deadline') context.mock.timers.tick(161000)
  const running = runLiveAOneShot({ ...f.input, signal: cancel.signal })
  await reading.promise
  const pending = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.equal(pending.transport.localWait, 'PENDING'); assert.equal(pending.transport.underlyingFetch, 'FULFILLED')
  assert.equal(pending.transport.responseBody, 'PENDING'); assert.equal(pending.accounting, 'ACCOUNTING_UNCERTAIN')
  if (stop === 'cancel') cancel.abort()
  else if (stop === 'revoke') f.host.revoke(f.capability)
  else context.mock.timers.tick(stop === 'deadline' ? 19000 : 20000)
  const result = await running, observed = result.observation!
  assert.equal(result.status, 'FAILED')
  assert.equal(observed.transport.localWait, 'LOCAL_WAIT_FINISHED')
  assert.equal(observed.transport.underlyingFetch, 'FULFILLED')
  assert.equal(observed.transport.responseBody, 'FAILED')
  assert.equal(observed.transport.bodyFailure, stop === 'cancel' ? 'TASK_CANCELLED' : stop === 'http' ? 'HTTP_TIMEOUT'
    : stop === 'deadline' ? 'TASK_DEADLINE_EXCEEDED' : 'AUTHORIZATION_REVOKED')
  assert.equal(observed.transport.remote, 'REMOTE_COMPLETION_UNKNOWN')
  assert.equal(observed.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.equal(modelReservation(observed).accounting_quality, 'ESTIMATED')
  assert.equal(observed.ledger.consumed.provider_attempts, 1)
  assert.equal(cancelled, 1); assert.equal(f.calls[0].init!.signal!.aborted, true)
  assert.equal(pending.transport.responseBody, 'PENDING')
  assert.equal(f.host.inspect(f.capability).state, 'CONSUMED')
  assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED'); assert.equal(f.calls.length, 1)
})

for (const outcome of ['reject', 'throw'] as const) test(`observation: Fetch ${outcome} preserves one-shot accounting without inventing a response body`, async () => {
  let calls = 0
  const host = createTrustedLiveAHost({ credentialResolver: () => SENTINEL, dispatchFetch: () => {
    calls++
    if (outcome === 'throw') throw new Error(SENTINEL)
    return Promise.reject(new Error(SENTINEL))
  } })
  const id = { taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}`, userAuthorizationId: `auth-${randomUUID()}` }
  const capability = host.issue(id), input = { taskId: id.taskId, runId: id.runId, capability }
  const result = await runLiveAOneShot(input), observed = result.observation!
  assert.equal(result.status, 'FAILED')
  assert.deepEqual(observed.transport, { httpStatus: null, localWait: 'LOCAL_WAIT_FINISHED',
    underlyingFetch: outcome === 'throw' ? 'THREW_SYNCHRONOUSLY' : 'REJECTED', responseBody: 'NOT_STARTED', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(observed.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.equal(modelReservation(observed).accounting_quality, 'ESTIMATED')
  assert.equal(observed.ledger.consumed.provider_attempts, 1)
  assert.ok(!JSON.stringify(result).includes(SENTINEL))
  assert.equal(host.inspect(capability).state, 'CONSUMED')
  assert.equal((await runLiveAOneShot(input)).code, 'NETWORK_DISABLED'); assert.equal(calls, 1)
})

for (const fault of ['size', 'utf8', 'json', 'usage'] as const) test(`observation: ${fault} fails raw body processing after Fetch fulfillment`, async () => {
  const f = setup(async (_url, init) => {
    if (fault === 'size') return new Response(new Uint8Array(65537))
    if (fault === 'utf8') return new Response(new Uint8Array([0xff]))
    if (fault === 'json') return new Response('{')
    const body = responseBody(init); delete body.usage; return json(body)
  })
  const result = await runLiveAOneShot(f.input), observed = result.observation!
  assert.equal(result.status, 'FAILED')
  assert.deepEqual(observed.transport, { httpStatus: 200, localWait: 'LOCAL_WAIT_FINISHED', underlyingFetch: 'FULFILLED',
    responseBody: 'FAILED', bodyFailure: fault === 'size' ? 'SIZE_LIMIT_EXCEEDED' : 'PROCESSING_FAILED', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(observed.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.equal(modelReservation(observed).accounting_quality, 'ESTIMATED')
  assert.equal(f.host.inspect(f.capability).state, 'CONSUMED')
  assert.equal((await runLiveAOneShot(f.input)).code, 'NETWORK_DISABLED'); assert.equal(f.calls.length, 1)
})

test('observation: an issued but unstarted task does not claim a Fetch or local wait', async () => {
  const f = setup(), observed = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.deepEqual(observed.transport, { httpStatus: null, localWait: 'NOT_STARTED', underlyingFetch: 'NOT_CALLED',
    responseBody: 'NOT_STARTED', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(observed.accounting, 'ACCOUNTING_UNCERTAIN'); assert.equal(observed.physicalSends, 0)
  assert.equal(f.host.inspect(f.capability).state, 'UNUSED'); assert.equal(f.refs.length, 0)
  f.host.revoke(f.capability)
})

for (const fault of ['credential', 'destination'] as const) test(`observation: unsent ${fault} failure cannot claim underlying settlement`, async context => {
  if (fault === 'destination') tamperTransport(context, (_url, init) => ['https://other.invalid/v1/responses', init])
  const f = setup(undefined, () => fault === 'credential' ? undefined : SENTINEL)
  const result = await runLiveAOneShot(f.input), observed = result.observation!
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.calls.length, 0)
  assert.deepEqual(observed.transport, { httpStatus: null, localWait: fault === 'credential' ? 'NOT_STARTED' : 'LOCAL_WAIT_FINISHED',
    underlyingFetch: 'NOT_CALLED', responseBody: 'NOT_STARTED', remote: 'REMOTE_COMPLETION_UNKNOWN' })
  assert.equal(modelReservation(observed).state, 'RELEASED')
  assert.equal(observed.ledger.consumed.provider_attempts, 0)
  assert.equal(f.host.inspect(f.capability).state, 'REVOKED')
})

test('observation: a late historical Fetch update cannot contaminate a different Task or Run', async () => {
  const entered = deferred<void>(), late = deferred<Response>(), cancel = new AbortController()
  const first = setup(() => { entered.resolve(); return late.promise }), other = setup()
  const running = runLiveAOneShot({ ...first.input, signal: cancel.signal })
  await entered.promise; cancel.abort()
  const stopped = await running, completed = await runLiveAOneShot(other.input)
  late.reject(new Error(SENTINEL))
  await new Promise<void>(resolve => setImmediate(resolve))
  const firstNow = await first.host.query(first.identity.taskId, first.identity.runId, first.capability)
  const otherNow = await other.host.query(other.identity.taskId, other.identity.runId, other.capability)
  assert.equal(firstNow.transport.httpStatus, null); assert.equal(stopped.observation!.transport.httpStatus, null)
  assert.equal(firstNow.transport.underlyingFetch, 'REJECTED')
  assert.equal(stopped.observation!.transport.underlyingFetch, 'PENDING')
  assert.deepEqual(otherNow.transport, completed.observation!.transport)
  assert.equal(otherNow.transport.responseBody, 'SUCCEEDED')
  assert.notEqual(firstNow.ledgerId, otherNow.ledgerId)
  assert.equal(first.host.inspect(first.capability).state, 'CONSUMED'); assert.equal(other.host.inspect(other.capability).state, 'CONSUMED')
  assert.equal(first.calls.length, 1); assert.equal(other.calls.length, 1)
})

test('observation: pending Fetch and paused estimated Commit remain independently queryable after bounded return', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred<void>(), committing = deferred<void>(), release = deferred<void>(), cancel = new AbortController()
  const original = BudgetManager.prototype.commit
  context.mock.method(BudgetManager.prototype, 'commit', async function (this: BudgetManager, ...args: Parameters<BudgetManager['commit']>) {
    committing.resolve(); await release.promise; return original.apply(this, args)
  })
  const f = setup(() => { entered.resolve(); return new Promise<Response>(() => {}) })
  const running = runLiveAOneShot({ ...f.input, signal: cancel.signal })
  await entered.promise; cancel.abort(); await committing.promise
  for (let i = 0; i < 15; i++) await Promise.resolve()
  context.mock.timers.tick(100)
  const result = await running, snapshot = result.observation!
  assert.equal(snapshot.transport.localWait, 'LOCAL_WAIT_FINISHED'); assert.equal(snapshot.transport.underlyingFetch, 'PENDING')
  assert.equal(snapshot.transport.responseBody, 'NOT_STARTED'); assert.equal(snapshot.accounting, 'ACCOUNTING_UNCERTAIN')
  assert.equal(modelReservation(snapshot).state, 'RESERVED')
  release.resolve()
  for (let i = 0; i < 80; i++) await Promise.resolve()
  const settled = await f.host.query(f.identity.taskId, f.identity.runId, f.capability)
  assert.equal(settled.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.equal(modelReservation(settled).accounting_quality, 'ESTIMATED')
  assert.equal(settled.ledger.consumed.provider_attempts, 1)
  assert.deepEqual(settled.transport, snapshot.transport)
  assert.equal(settled.transport.remote, 'REMOTE_COMPLETION_UNKNOWN')
  assert.equal(snapshot.accounting, 'ACCOUNTING_UNCERTAIN')
  assert.deepEqual((await f.host.query(f.identity.taskId, f.identity.runId, f.capability)).ledger, settled.ledger)
  assert.equal(f.host.inspect(f.capability).state, 'CONSUMED'); assert.equal(f.calls.length, 1)
})
