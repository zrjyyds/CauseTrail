import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { createAuthorizedLiveAHost, createTrustedLiveAHost, runLiveAOneShot, type LiveACapability } from '../src/multi-agent/live-a-transport-admission.js'
import type { LiveAIntent, LiveAUserApproval, LiveAUserAuthorizationSource } from '../src/multi-agent/live-a-user-authorization.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { BudgetManager } from '../src/runtime/budget/budget-manager.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { markBudgetedPhysicalFetch } from '../src/runtime/budget/physical-attempt-budget.js'
import { ProviderRegistry } from '../src/runtime/provider/provider-registry.js'
import { RuntimeContextFactory } from '../src/runtime/agent-context.js'

// Test-only approval writer. Production has only the trusted source contract, no APPROVED setter.
class TestAuthority implements LiveAUserAuthorizationSource {
  readonly entries = new Map<string, LiveAUserApproval>()
  readonly listeners = new Map<string, Set<() => void>>()
  commits = 0
  readCurrent(id: string) { return this.entries.get(id) }
  approve(intent: LiveAIntent, changes: Partial<LiveAUserApproval> = {}) {
    assert.equal(this.entries.has(intent.intentId), false, 'Test authority never reissues or restores the same intent')
    const value: LiveAUserApproval = Object.freeze({ authorizationId: `approval-${randomUUID()}`, intentId: intent.intentId,
      taskId: intent.taskId, runId: intent.runId, intentDigest: intent.intentDigest,
      authorizationGeneration: intent.authorizationGeneration, approvalState: 'APPROVED', approvedScope: intent.intentDigest,
      approvedAt: new Date().toISOString(), expiresAt: intent.absoluteDeadline, consumedState: 'UNUSED', ...changes })
    this.entries.set(intent.intentId, value)
    this.notify(intent.intentId)
    return value
  }
  consume(expected: LiveAUserApproval) {
    const current = this.readCurrent(expected.intentId)
    if (!current || current.consumedState !== 'UNUSED' || sha256Canonical(current) !== sha256Canonical(expected)) return false
    this.entries.set(expected.intentId, Object.freeze({ ...current, consumedState: 'CONSUMED' }))
    this.commits++
    return true
  }
  revoke(id: string) {
    const value = this.entries.get(id)
    if (value) this.entries.set(id, Object.freeze({ ...value, approvalState: 'REVOKED', authorizationGeneration: value.authorizationGeneration + 1 }))
    this.notify(id)
  }
  notify(id: string) { for (const listener of this.listeners.get(id) ?? []) listener() }
  subscribe(id: string, changed: () => void) {
    const set = this.listeners.get(id) ?? new Set<() => void>()
    set.add(changed); this.listeners.set(id, set)
    return () => { set.delete(changed); if (!set.size) this.listeners.delete(id) }
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function response(init?: RequestInit, badPlan = false) {
  const payload = JSON.parse(String(init?.body)), { task, binding } = JSON.parse(payload.input[1].content)
  const plan = { schemaVersion: '1.0', planId: 'approved-offline-plan', objective: task.objective, assumptions: [],
    constraints: task.requiredConstraints, successCriteria: task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
    steps: [{ id: 'ack', title: 'Acknowledge', description: 'Propose ACK', dependsOn: [], allowedTools: ['none'], expectedInputs: [],
      expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }] }
  return new Response(JSON.stringify({ model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify(badPlan ? {} : { binding, plan, stepResources: [{ stepId: 'ack', resourceIds: [] }] }) }] }],
  usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200 } }))
}
function fixture(options: { source?: typeof fetch; resolver?: () => string | undefined; clock?: () => Date } = {}) {
  const authority = new TestAuthority(), calls: { url: string; init?: RequestInit }[] = []
  let credentials = 0
  const host = createAuthorizedLiveAHost({ authorizationSource: authority, clock: options.clock,
    credentialResolver: () => { credentials++; return options.resolver ? options.resolver() : 'OFFLINE_AUTHORIZATION_SENTINEL' },
    dispatchFetch: (url, init) => { calls.push({ url: String(url), init }); return options.source ? options.source(url, init) : Promise.resolve(response(init)) } })
  const intent = host.prepareLiveAIntent()
  return { authority, calls, host, intent, credentials: () => credentials, activate: () => host.activateApprovedLiveA({ intent }) }
}
type Query = Awaited<ReturnType<ReturnType<typeof fixture>['host']['query']>>
const model = (q: Query) => q.observation.ledger.reservations.find(r => r.operation.kind === 'MODEL_REQUEST')!

test('consent: prepare freezes identity, grants and request without credential resolution or consumption', async () => {
  const f = fixture(), q = await f.host.query(f.intent)
  assert.equal(f.calls.length, 0); assert.equal(f.credentials(), 0); assert.equal(q.license.state, 'UNUSED')
  assert.equal(q.userAuthorization.state, 'UNCONFIRMED'); assert.equal(f.authority.commits, 0)
  assert.ok(Object.isFrozen(f.intent)); assert.ok(Object.isFrozen(f.intent.allowedTools))
  assert.throws(() => Object.assign(f.intent, { maxOutputTokens: 4096 }))
  const second = f.host.prepareLiveAIntent()
  assert.notEqual(second.taskId, f.intent.taskId); assert.notEqual(second.runId, f.intent.runId)
  assert.notEqual(second.budgetGrantId, f.intent.budgetGrantId)
  const { intentDigest, ...fields } = f.intent
  assert.equal(intentDigest, sha256Canonical(fields)); f.host.revoke(f.intent); f.host.revoke(second)
})
test('consent: approved production request uses exactly the preconfirmed prompt, bytes, identity and grant', async () => {
  const f = fixture(); f.authority.approve(f.intent)
  const result = await f.activate(), q = await f.host.query(f.intent)
  assert.equal(result.status, 'COMPLETED', result.code); assert.equal(f.calls.length, 1)
  const { url, init } = f.calls[0], body = JSON.parse(String(init!.body))
  assert.equal(url, f.intent.url); assert.equal(init!.redirect, 'error'); assert.equal(init!.method, 'POST')
  assert.equal(f.intent.requestPayloadDigest, createHash('sha256').update(String(init!.body)).digest('hex'))
  assert.equal(f.intent.completePromptDigest, sha256Canonical(body.input))
  assert.equal(f.intent.requestConstraintsDigest, sha256Canonical(body))
  assert.deepEqual(body.tools, []); assert.equal(body.stream, false); assert.equal(body.max_output_tokens, 2048)
  assert.equal(body.model, 'gpt-6.1-sol'); assert.equal(new Headers(init!.headers).get('authorization'), 'Bearer OFFLINE_AUTHORIZATION_SENTINEL')
  assert.equal(q.intent.taskId, result.observation!.taskId); assert.equal(q.intent.budgetGrantId, result.observation!.grantId)
  assert.equal(q.userAuthorization.state, 'CONSUMED'); assert.equal(q.license.state, 'CONSUMED')
  assert.equal(model(q).accounting_quality, 'ACTUAL'); assert.equal(q.observation.ledger.consumed.provider_attempts, 1)
  assert.equal(q.observation.transport.remote, 'REMOTE_COMPLETION_UNKNOWN'); assert.equal(f.authority.commits, 1)
  assert.equal(f.authority.listeners.size, 0); assert.equal((await f.activate()).status, 'BLOCKED')
})
for (const kind of ['absent', 'id', 'approved-json', 'model-output'] as const) test(`consent: ordinary ${kind} is never an authorization source`, async () => {
  const f = fixture()
  const raw = kind === 'absent' ? { intent: f.intent } : { intent: f.intent, approval: kind === 'id' ? 'approval-id' : { approved: true, role: 'supervisor' } }
  assert.equal((await f.host.activateApprovedLiveA(raw)).status, 'BLOCKED')
  assert.equal(f.calls.length, 0); assert.equal(f.credentials(), 0); f.host.revoke(f.intent)
})
for (const copy of ['spread', 'json', 'prototype'] as const) test(`consent: ${copy} intent copy has no provenance`, async () => {
  const f = fixture(); f.authority.approve(f.intent)
  const intent = copy === 'spread' ? { ...f.intent } : copy === 'json' ? JSON.parse(JSON.stringify(f.intent)) : Object.create(f.intent)
  assert.equal((await f.host.activateApprovedLiveA({ intent })).status, 'BLOCKED')
  await assert.rejects(f.host.query(intent)); assert.equal(f.credentials(), 0); assert.equal(f.calls.length, 0)
  f.host.revoke(f.intent)
})
for (const changes of [{ taskId: 'wrong' }, { runId: 'wrong' }, { intentId: 'wrong' }, { intentDigest: 'other-prompt' },
  { approvedScope: 'expanded-budget' }, { authorizationGeneration: 2 }, { consumedState: 'CONSUMED' as const },
  { approvalState: 'REVOKED' as const }, { expiresAt: '2000-01-01T00:00:00.000Z' }, { expiresAt: '2100-01-01T00:00:00.000Z' },
  { approvedAt: '2100-01-01T00:00:00.000Z' }]) test(`consent: authoritative record mismatch ${JSON.stringify(changes)} fails closed`, async () => {
  const f = fixture(); f.authority.approve(f.intent, changes)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.credentials(), 0); assert.equal(f.calls.length, 0)
  assert.equal(f.authority.commits, 0); assert.equal((await f.host.query(f.intent)).license.terminated, true)
})
test('consent: host ownership and another prepared task cannot reuse an approval', async () => {
  const a = fixture(), b = fixture(); a.authority.approve(a.intent)
  assert.equal((await b.host.activateApprovedLiveA({ intent: a.intent })).status, 'BLOCKED')
  await assert.rejects(b.host.query(a.intent))
  b.authority.entries.set(b.intent.intentId, a.authority.readCurrent(a.intent.intentId)!)
  assert.equal((await b.activate()).status, 'BLOCKED'); assert.equal(b.calls.length, 0)
  assert.equal((await a.activate()).status, 'COMPLETED')
})
test('consent: low-level runner cannot interpret a prepared intent or approval as a capability', async () => {
  const f = fixture(), approval = f.authority.approve(f.intent)
  assert.equal('issue' in f.host, false)
  for (const token of [f.intent, approval, JSON.parse(JSON.stringify(approval))]) {
    assert.equal((await runLiveAOneShot({ taskId: f.intent.taskId, runId: f.intent.runId, capability: token as unknown as LiveACapability })).status, 'BLOCKED')
  }
  assert.equal(f.credentials(), 0); assert.equal(f.calls.length, 0); f.host.revoke(f.intent)
})
test('consent: concurrent activation and synchronous Fetch reentry cannot mint another permit', async () => {
  let reenter = () => {}, during = ''
  const f = fixture({ source: (_url, init) => { during = f.authority.readCurrent(f.intent.intentId)!.consumedState; reenter(); return Promise.resolve(response(init)) } })
  f.authority.approve(f.intent)
  let reentered: Promise<unknown> | undefined
  reenter = () => { reentered = f.activate() }
  const results = await Promise.all([f.activate(), f.activate()]); await reentered
  assert.equal(results.filter(r => r.status === 'COMPLETED').length, 1)
  assert.equal(during, 'CONSUMED'); assert.equal(f.calls.length, 1); assert.equal(f.authority.commits, 1)
})
test('consent: revocation before approval cannot be repaired by later approving the same intent', async () => {
  const f = fixture(); f.host.revoke(f.intent); f.authority.approve(f.intent)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.calls.length, 0)
})
test('consent: revocation after approval and before activation rejects before credentials', async () => {
  const f = fixture(); f.authority.approve(f.intent); f.authority.revoke(f.intent.intentId)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.credentials(), 0)
})
test('consent: cancellation before activation dispatch does not consume approval', async () => {
  const f = fixture(), cancel = new AbortController(); f.authority.approve(f.intent); cancel.abort()
  const result = await f.host.activateApprovedLiveA({ intent: f.intent, signal: cancel.signal })
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.credentials(), 0); assert.equal(f.authority.commits, 0)
})
test('consent: revocation inside the credential resolver is rechecked before physical dispatch', async () => {
  const f = fixture({ resolver: () => { f.authority.revoke(f.intent.intentId); return 'OFFLINE_SECRET' } })
  f.authority.approve(f.intent)
  const result = await f.activate(), q = await f.host.query(f.intent)
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.calls.length, 0); assert.equal(f.authority.commits, 0)
  assert.equal(model(q).state, 'RELEASED'); assert.equal(q.observation.ledger.consumed.provider_attempts, 0)
})
test('consent: revocation across asynchronous budget reserve aborts before resolving credentials', async context => {
  const entered = deferred<void>(), release = deferred<void>(), original = BudgetManager.prototype.reserve
  context.mock.method(BudgetManager.prototype, 'reserve', async function (this: BudgetManager, ...args: Parameters<BudgetManager['reserve']>) {
    const receipt = await original.apply(this, args)
    if (args[0].kind === 'MODEL_REQUEST') { entered.resolve(); await release.promise }
    return receipt
  })
  const f = fixture(); f.authority.approve(f.intent)
  const running = f.activate(); await entered.promise; f.authority.revoke(f.intent.intentId); release.resolve()
  assert.equal((await running).status, 'BLOCKED'); assert.equal(f.calls.length, 0); assert.equal(f.credentials(), 0)
  assert.equal(model(await f.host.query(f.intent)).state, 'RELEASED')
})
function beforeTransport(context: TestContext, change: (url: Parameters<typeof fetch>[0], init?: RequestInit) => [Parameters<typeof fetch>[0], RequestInit?]) {
  const original = OpenAIResponsesRealAdapter.prototype.next
  context.mock.method(OpenAIResponsesRealAdapter.prototype, 'next', function (this: OpenAIResponsesRealAdapter, ...args: Parameters<OpenAIResponsesRealAdapter['next']>) {
    const adapter = this as unknown as { fetchImpl: typeof fetch }, fetchImpl = adapter.fetchImpl
    adapter.fetchImpl = markBudgetedPhysicalFetch((url, init) => fetchImpl(...change(url, init)))
    return original.apply(this, args)
  })
}
for (const fault of ['revoke', 'silent-generation', 'destination', 'header', 'body-bytes', 'model', 'tools', 'output'] as const) test(`consent: final production boundary stops ${fault} before approval consumption`, async context => {
  const f = fixture(); f.authority.approve(f.intent)
  beforeTransport(context, (url, init) => {
    if (fault === 'revoke') f.authority.revoke(f.intent.intentId)
    // Deliberately suppress the notification to prove the final synchronous authoritative read.
    if (fault === 'silent-generation') f.authority.entries.set(f.intent.intentId,
      Object.freeze({ ...f.authority.readCurrent(f.intent.intentId)!, authorizationGeneration: 2 }))
    if (fault === 'destination') return ['https://other.invalid/v1/responses', init]
    if (fault === 'header') return [url, { ...init, headers: { authorization: 'Bearer override' } }]
    if (fault === 'body-bytes') return [url, { ...init, body: String(init!.body) + ' ' }]
    if (fault === 'model' || fault === 'tools' || fault === 'output') {
      const body = JSON.parse(String(init!.body)); body[fault === 'output' ? 'max_output_tokens' : fault] = 'expanded'
      return [url, { ...init, body: JSON.stringify(body) }]
    }
    return [url, init]
  })
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.calls.length, 0); assert.equal(f.authority.commits, 0)
  assert.equal(model(await f.host.query(f.intent)).state, 'RELEASED')
})
for (const outcome of ['false', 'throw'] as const) test(`consent: authority consume ${outcome} fails closed at the final synchronous boundary`, async context => {
  const f = fixture(); f.authority.approve(f.intent)
  context.mock.method(f.authority, 'consume', () => { if (outcome === 'throw') throw new Error('PRIVATE_AUTHORITY_ERROR'); return false })
  // Dependencies are deliberately captured at host construction; use a new host for this source.
  const host = createAuthorizedLiveAHost({ authorizationSource: f.authority, credentialResolver: () => 'OFFLINE_SECRET', dispatchFetch: () => { assert.fail('must not send') } })
  const intent = host.prepareLiveAIntent(); f.authority.approve(intent)
  const result = await host.activateApprovedLiveA({ intent })
  assert.equal(result.status, 'BLOCKED'); assert.ok(!JSON.stringify(result).includes('PRIVATE_AUTHORITY_ERROR'))
  assert.equal((await host.query(intent)).license.state, 'REVOKED'); f.host.revoke(f.intent)
})
test('consent: synchronous transport throw consumes both authorities and cannot retry', async () => {
  const f = fixture({ source: () => { throw new Error('OFFLINE_SECRET') } }); f.authority.approve(f.intent)
  const result = await f.activate(), q = await f.host.query(f.intent)
  assert.equal(result.status, 'FAILED'); assert.equal(q.license.state, 'CONSUMED'); assert.equal(f.authority.commits, 1)
  assert.equal(q.observation.transport.underlyingFetch, 'THREW_SYNCHRONOUSLY'); assert.equal(model(q).accounting_quality, 'ESTIMATED')
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.calls.length, 1)
})
test('consent: revoke pending Fetch aborts locally and late fulfillment only changes observation', async () => {
  const entered = deferred<void>(), late = deferred<Response>()
  const f = fixture({ source: () => { entered.resolve(); return late.promise } }); f.authority.approve(f.intent)
  const running = f.activate(); await entered.promise; f.authority.revoke(f.intent.intentId)
  const result = await running, snapshot = result.observation!
  assert.equal(result.status, 'FAILED'); assert.equal(snapshot.transport.underlyingFetch, 'PENDING')
  assert.equal(f.calls[0].init!.signal!.aborted, true); assert.equal(model(await f.host.query(f.intent)).accounting_quality, 'ESTIMATED')
  late.resolve(new Response('PRIVATE_LATE_BODY')); await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal((await f.host.query(f.intent)).observation.transport.underlyingFetch, 'FULFILLED')
  assert.equal(snapshot.transport.underlyingFetch, 'PENDING'); assert.equal(f.calls.length, 1); assert.equal(f.authority.commits, 1)
  assert.equal((await f.host.query(f.intent)).license.state, 'CONSUMED')
})
for (const stop of ['approval-expiry', 'task-deadline'] as const) test(`consent: ${stop} remains terminal after clock rollback`, async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let now = new Date()
  const entered = deferred<void>(), f = fixture({ clock: () => now, source: () => { entered.resolve(); return new Promise<Response>(() => {}) } })
  const duration = stop === 'approval-expiry' ? 1000 : 180000
  f.authority.approve(f.intent, { approvedAt: now.toISOString(), expiresAt: new Date(now.getTime() + duration).toISOString() })
  const running = f.activate(); await entered.promise
  now = new Date(now.getTime() + duration); context.mock.timers.tick(duration)
  assert.equal((await running).status, 'FAILED'); now = new Date(now.getTime() - duration)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal((await f.host.query(f.intent)).license.state, 'CONSUMED')
  assert.equal(f.calls.length, 1)
})
test('consent: expired prepared task cannot dispatch even if clock is rolled back', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(); f.authority.approve(f.intent); context.mock.timers.tick(180000)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.calls.length, 0); assert.equal(f.credentials(), 0)
})
for (const size of [65536, 65537]) test(`consent: approved ${size} byte response preserves bounded guard and attempt accounting`, async () => {
  let cancelled = 0
  const f = fixture({ source: async (_url, init) => {
    const text = await response(init).text(), bytes = new TextEncoder().encode(text + ' '.repeat(size - Buffer.byteLength(text)))
    let sent = false
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (!sent) { sent = true; controller.enqueue(bytes) } else controller.close()
    }, cancel() { cancelled++ } }, { highWaterMark: 0 }))
  } }); f.authority.approve(f.intent)
  assert.equal((await f.activate()).status, size === 65536 ? 'COMPLETED' : 'FAILED'); assert.equal(cancelled, size === 65536 ? 0 : 1)
  const q = await f.host.query(f.intent)
  assert.equal(model(q).accounting_quality, size === 65536 ? 'ACTUAL' : 'ESTIMATED'); assert.equal(q.observation.ledger.consumed.provider_attempts, 1)
  if (size === 65537) assert.equal(f.calls[0].init!.signal!.aborted, true)
})
test('consent: valid raw body with invalid plan remains ACTUAL but cannot report business success', async () => {
  const f = fixture({ source: async (_url, init) => response(init, true) }); f.authority.approve(f.intent)
  assert.equal((await f.activate()).status, 'FAILED')
  const q = await f.host.query(f.intent)
  assert.equal(q.observation.transport.responseBody, 'SUCCEEDED'); assert.equal(model(q).accounting_quality, 'ACTUAL')
})
test('consent: paused estimated commit returns uncertainty and reuses the authoritative ledger after release', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = deferred<void>(), committing = deferred<void>(), release = deferred<void>(), original = BudgetManager.prototype.commit
  context.mock.method(BudgetManager.prototype, 'commit', async function (this: BudgetManager, ...args: Parameters<BudgetManager['commit']>) {
    committing.resolve(); await release.promise; return original.apply(this, args)
  })
  const f = fixture({ source: () => { sent.resolve(); return new Promise<Response>(() => {}) } }); f.authority.approve(f.intent)
  const running = f.activate(); await sent.promise; f.authority.revoke(f.intent.intentId); await committing.promise
  for (let i = 0; i < 15; i++) await Promise.resolve()
  context.mock.timers.tick(100)
  const result = await running
  assert.equal(result.observation!.accounting, 'ACCOUNTING_UNCERTAIN')
  release.resolve(); for (let i = 0; i < 80; i++) await Promise.resolve()
  const q = await f.host.query(f.intent)
  assert.equal(q.observation.accounting, 'BUDGET_SETTLEMENT_COMPLETED'); assert.equal(model(q).accounting_quality, 'ESTIMATED')
  assert.equal(q.observation.transport.underlyingFetch, 'PENDING'); assert.equal(q.observation.ledgerId, result.observation!.ledgerId)
  assert.equal(result.observation!.accounting, 'ACCOUNTING_UNCERTAIN'); assert.equal(f.calls.length, 1)
})
test('consent: production assembly registers only Supervisor and leaves network disabled without an intent', async context => {
  const providers: string[] = [], roles: string[] = []
  const register = ProviderRegistry.prototype.registerProvider, create = RuntimeContextFactory.prototype.create
  context.mock.method(ProviderRegistry.prototype, 'registerProvider', function (this: ProviderRegistry, provider: Parameters<ProviderRegistry['registerProvider']>[0]) {
    providers.push(provider.metadata().provider_id); return register.call(this, provider)
  })
  context.mock.method(RuntimeContextFactory.prototype, 'create', function (this: RuntimeContextFactory, input: Parameters<RuntimeContextFactory['create']>[0]) {
    roles.push(input.agent_role!); return create.call(this, input)
  })
  const f = fixture(); f.authority.approve(f.intent)
  assert.equal((await f.activate()).status, 'COMPLETED'); assert.deepEqual(roles, ['supervisor'])
  assert.deepEqual(providers, ['live-a-supervisor-responses'])
  assert.equal((await runLiveAOneShot({ taskId: 'ordinary', runId: 'ordinary' })).network, 'NETWORK_DISABLED')
})

test('consent: passing a governed dependency bundle into the legacy factory fails closed', () => {
  const dependencies = { authorizationSource: new TestAuthority(), dispatchFetch: (() => assert.fail('no transport')) as typeof fetch,
    credentialResolver: () => { assert.fail('no credentials') } }
  assert.throws(() => createTrustedLiveAHost(dependencies), /LIVE_A_USE_AUTHORIZED_HOST/)
})
test('consent: revocation during runtime initialization prevents the credential resolver', async context => {
  const f = fixture(); f.authority.approve(f.intent)
  const original = BudgetManager.prototype.getLedgerSnapshot
  context.mock.method(BudgetManager.prototype, 'getLedgerSnapshot', async function (this: BudgetManager) {
    const snapshot = await original.call(this)
    if (snapshot.reservations.some(r => r.operation.kind === 'MODEL_REQUEST' && r.state === 'RESERVED')) f.authority.revoke(f.intent.intentId)
    return snapshot
  })
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.credentials(), 0); assert.equal(f.calls.length, 0)
})
test('consent: body cancellation preserves settled headers and cancels an uncooperative reader', async () => {
  const reading = deferred<void>(); let cancels = 0
  const f = fixture({ source: async () => new Response(new ReadableStream<Uint8Array>({
    pull() { reading.resolve() }, cancel() { cancels++; return new Promise<void>(() => {}) },
  }, { highWaterMark: 0 })) }); f.authority.approve(f.intent)
  const running = f.activate(); await reading.promise; f.authority.revoke(f.intent.intentId)
  const result = await running
  assert.equal(result.status, 'FAILED'); assert.equal(result.observation!.transport.underlyingFetch, 'FULFILLED')
  assert.equal(result.observation!.transport.responseBody, 'FAILED'); assert.equal(cancels, 1)
  assert.equal(f.calls[0].init!.signal!.aborted, true); assert.equal(model(await f.host.query(f.intent)).accounting_quality, 'ESTIMATED')
})
test('consent: restoring an old approved snapshot cannot revive an intent after generation revocation', async () => {
  const entered = deferred<void>(), release = deferred<Response>(), f = fixture({ source: () => { entered.resolve(); return release.promise } })
  const old = f.authority.approve(f.intent), running = f.activate()
  await entered.promise; f.authority.revoke(f.intent.intentId); await running
  f.authority.entries.set(f.intent.intentId, old)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal((await f.host.query(f.intent)).userAuthorization.state, 'TERMINATED')
  release.reject(new Error('OFFLINE_LATE_ERROR')); await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(f.calls.length, 1); assert.equal((await f.host.query(f.intent)).observation.transport.underlyingFetch, 'REJECTED')
})
test('consent: approval observed expired before activation cannot be revived by clock rollback', async () => {
  let now = new Date()
  const f = fixture({ clock: () => now })
  f.authority.approve(f.intent, { approvedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 100).toISOString() })
  now = new Date(now.getTime() + 100)
  assert.equal((await f.activate()).status, 'BLOCKED'); now = new Date(now.getTime() - 100)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.calls.length, 0); assert.equal(f.credentials(), 0)
})
test('consent: an authority that commits then throws leaves unknown consumption and never sends or retries', async () => {
  const authority = new TestAuthority(), consume = authority.consume.bind(authority)
  authority.consume = expected => { consume(expected); throw new Error('PRIVATE_AUTHORITY_ERROR') }
  let calls = 0
  const host = createAuthorizedLiveAHost({ authorizationSource: authority, credentialResolver: () => 'OFFLINE_SECRET',
    dispatchFetch: async () => { calls++; return new Response('must not send') } })
  const intent = host.prepareLiveAIntent(); authority.approve(intent)
  assert.equal((await host.activateApprovedLiveA({ intent })).status, 'BLOCKED')
  const q = await host.query(intent)
  assert.equal(q.userAuthorization.consumption, 'UNKNOWN'); assert.equal(authority.readCurrent(intent.intentId)!.consumedState, 'CONSUMED')
  assert.equal(q.license.state, 'REVOKED'); assert.equal(model(q).state, 'RELEASED')
  assert.equal((await host.activateApprovedLiveA({ intent })).status, 'BLOCKED'); assert.equal(calls, 0)
})
test('consent: expiry between credential resolution and dispatch releases an unsent reservation', async context => {
  let now = new Date()
  const f = fixture({ clock: () => now }); f.authority.approve(f.intent, { approvedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 100).toISOString() })
  beforeTransport(context, (url, init) => { now = new Date(now.getTime() + 100); return [url, init] })
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.calls.length, 0); assert.equal(f.authority.commits, 0)
  assert.equal(model(await f.host.query(f.intent)).state, 'RELEASED')
})
test('consent: the configured authority cannot be replaced by mutating the dependency object', async () => {
  const original = new TestAuthority(), replacement = new TestAuthority()
  const dependencies = { authorizationSource: original, credentialResolver: () => 'OFFLINE_SECRET', dispatchFetch: async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => response(init) }
  const host = createAuthorizedLiveAHost(dependencies), intent = host.prepareLiveAIntent()
  dependencies.authorizationSource = replacement; replacement.approve(intent)
  assert.equal((await host.activateApprovedLiveA({ intent })).status, 'BLOCKED')
  assert.equal(replacement.commits, 0); assert.equal(original.commits, 0)
})
for (const failure of ['429', '500', 'json'] as const) test(`consent: post-dispatch ${failure} retains consumed approval and one estimated attempt`, async () => {
  const f = fixture({ source: async () => failure === 'json' ? new Response('{') : new Response('PRIVATE_BODY', { status: Number(failure) }) })
  f.authority.approve(f.intent)
  const result = await f.activate(), q = await f.host.query(f.intent)
  assert.equal(result.status, 'FAILED'); assert.equal(q.userAuthorization.consumption, 'CONSUMED')
  assert.equal(q.license.state, 'CONSUMED'); assert.equal(model(q).accounting_quality, 'ESTIMATED')
  assert.equal(q.observation.ledger.consumed.provider_attempts, 1); assert.equal(f.authority.commits, 1)
  assert.equal((await f.activate()).status, 'BLOCKED'); assert.equal(f.calls.length, 1)
  assert.ok(!JSON.stringify(result).includes('PRIVATE_BODY'))
})
