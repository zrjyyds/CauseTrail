import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { createLiveAHostComposition, type LiveAHostPorts } from '../src/multi-agent/live-a-host-composition.js'
import { liveADisplayDigest, type LiveATerminalPort } from '../src/multi-agent/live-a-local-consent.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { markBudgetedPhysicalFetch } from '../src/runtime/budget/physical-attempt-budget.js'
import { BudgetManager } from '../src/runtime/budget/budget-manager.js'
import { ProviderRegistry } from '../src/runtime/provider/provider-registry.js'
import { RuntimeContextFactory } from '../src/runtime/agent-context.js'

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function response(init?: RequestInit, fault?: string) {
  const payload = JSON.parse(String(init?.body)), { task, binding } = JSON.parse(payload.input[1].content)
  const plan = { schemaVersion: '1.0', planId: 'root-offline-plan', objective: task.objective, assumptions: [],
    constraints: task.requiredConstraints, successCriteria: task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
    steps: [{ id: 'ack', title: 'Acknowledge', description: 'Propose ACK', dependsOn: [], allowedTools: ['none'], expectedInputs: [],
      expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }] }
  return new Response(JSON.stringify({ model: fault === 'model' ? 'other-model' : 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify(fault === 'plan' ? {} : { binding, plan, stepResources: [{ stepId: 'ack', resourceIds: [] }] }) }] }],
  usage: fault === 'usage' ? {} : { input_tokens: 100, output_tokens: 100, total_tokens: 200 } }))
}
function fixture(options: { terminal?: Partial<LiveATerminalPort>; fetchImpl?: typeof fetch; credential?: () => string | undefined } = {}) {
  let elapsed = 0, view = '', credentials = 0, closed = 0
  const requests: { url: string; init?: RequestInit }[] = []
  const ports: LiveAHostPorts = { time: { wallTime: () => Date.now(), monotonicTime: () => elapsed }, entropy: () => 'root_deterministic_challenge_123',
    terminal: { open: async () => 'INTERACTIVE',
      present: async text => { view = text; return { kind: 'DISPLAYED', digest: liveADisplayDigest(text), utf8Bytes: Buffer.byteLength(text) } },
      read: async () => ({ kind: 'LINE', line: view.match(/Confirm once: (.*)\n$/)![1] }), close: () => { closed++ }, ...options.terminal },
    fetchImpl: (url, init) => { requests.push({ url: String(url), init }); return options.fetchImpl ? options.fetchImpl(url, init) : Promise.resolve(response(init)) },
    readCredential: reference => { credentials++; assert.equal(reference, 'env:MINICODE_SUPERVISOR_API_KEY'); return options.credential ? options.credential() : 'ROOT_OFFLINE_SECRET_SENTINEL' } }
  const root = createLiveAHostComposition(ports)
  return { root, ports, requests, view: () => view, credentials: () => credentials, closed: () => closed, advance: (ms: number) => { elapsed += ms } }
}
type RootQuery = Awaited<ReturnType<ReturnType<typeof fixture>['root']['query']>>
const model = (q: RootQuery) => q.run!.observation.ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!
function beforeTransport(context: TestContext, change: (url: Parameters<typeof fetch>[0], init?: RequestInit) => [Parameters<typeof fetch>[0], RequestInit?]) {
  const original = OpenAIResponsesRealAdapter.prototype.next
  context.mock.method(OpenAIResponsesRealAdapter.prototype, 'next', function (this: OpenAIResponsesRealAdapter, ...args: Parameters<OpenAIResponsesRealAdapter['next']>) {
    const target = this as unknown as { fetchImpl: typeof fetch }, send = target.fetchImpl
    target.fetchImpl = markBudgetedPhysicalFetch((url, init) => send(...change(url, init)))
    return original.apply(this, args)
  })
}

test('root: exact displayed request traverses real Supervisor Provider, one-shot budget and ACTUAL settlement without global Fetch', async context => {
  context.mock.method(globalThis, 'fetch', () => assert.fail('default Fetch must not be used'))
  const roles: string[] = [], providers: string[] = []
  const create = RuntimeContextFactory.prototype.create, register = ProviderRegistry.prototype.registerProvider
  context.mock.method(RuntimeContextFactory.prototype, 'create', function (this: RuntimeContextFactory, input: Parameters<typeof create>[0]) {
    roles.push(input.agent_role!); return create.call(this, input)
  })
  context.mock.method(ProviderRegistry.prototype, 'registerProvider', function (this: ProviderRegistry, provider: Parameters<typeof register>[0]) {
    providers.push(provider.metadata().provider_id); return register.call(this, provider)
  })
  const f = fixture()
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.credentials(), 0)
  assert.equal((await f.root.prepareAndConfirm()).status, 'APPROVED')
  const d = f.root.disclose()!
  assert.equal(f.credentials(), 0); assert.equal(f.requests.length, 0)
  const result = await f.root.execute(), q = await f.root.query()
  assert.equal(result.status, 'COMPLETED', result.code); assert.equal(f.requests.length, 1); assert.equal(f.credentials(), 1)
  assert.equal(f.requests[0].init!.body, d.exactRequestBody)
  const displayed = JSON.parse(f.view().slice(f.view().indexOf('{'), f.view().lastIndexOf('\nConfirm once:')))
  assert.equal(displayed.exactRequestBody, d.exactRequestBody); assert.deepEqual(displayed.completePrompt, JSON.parse(d.exactRequestBody).input)
  assert.equal(model(q).accounting_quality, 'ACTUAL'); assert.equal(q.run!.observation.ledger.consumed.provider_attempts, 1)
  assert.equal(q.authorization.consumed, true); assert.equal(q.authorization.listenerCount, 0)
  assert.deepEqual(q.transport, { controlledCalls: 1, nativeFetchInvoked: true, closed: false })
  assert.deepEqual(roles, ['supervisor']); assert.deepEqual(providers, ['live-a-supervisor-responses'])
  assert.equal(f.closed(), 1); assert.ok(!JSON.stringify({ result, q, d }).includes('ROOT_OFFLINE_SECRET_SENTINEL'))
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal((await f.root.prepareAndConfirm()).status, 'BLOCKED')
  f.root.dispose()
})
for (const fault of ['non-interactive', 'display', 'truncated', 'eof', 'cancel', 'boolean', 'json', 'wrong-challenge'] as const) test(`root: ${fault} cannot reach credential or transport ports`, async () => {
  const terminal: { -readonly [K in keyof LiveATerminalPort]?: LiveATerminalPort[K] } = {}
  if (fault === 'non-interactive') terminal.open = async () => 'NON_INTERACTIVE'
  if (fault === 'display' || fault === 'truncated') terminal.present = async () => ({ kind: fault === 'display' ? 'FAILED' : 'TRUNCATED' })
  if (fault === 'eof' || fault === 'cancel') terminal.read = async () => ({ kind: fault === 'eof' ? 'EOF' : 'CANCEL' })
  if (['boolean', 'json', 'wrong-challenge'].includes(fault)) terminal.read = async () => ({ kind: 'LINE', line: fault === 'boolean' ? 'true' : fault === 'json' ? '{"approved":true}' : 'APPROVE LIVE-A foreign old_challenge' })
  const f = fixture({ terminal })
  assert.equal((await f.root.prepareAndConfirm()).status, 'BLOCKED'); assert.equal((await f.root.execute()).status, 'BLOCKED')
  assert.equal(f.credentials(), 0); assert.equal(f.requests.length, 0); assert.equal(f.closed(), 1); f.root.dispose()
})
test('root: concurrent preparation, activation and synchronous native reentry cannot send twice', async () => {
  let reenter = () => {}, replay: Promise<unknown> | undefined
  const f = fixture({ fetchImpl: (_url, init) => { reenter(); return Promise.resolve(response(init)) } })
  const preparations = await Promise.all([f.root.prepareAndConfirm(), f.root.prepareAndConfirm()])
  assert.equal(preparations.filter(item => item.status === 'APPROVED').length, 1)
  reenter = () => { replay = f.root.execute() }
  const results = await Promise.all([f.root.execute(), f.root.execute()]); await replay
  assert.equal(results.filter(item => item.status === 'COMPLETED').length, 1); assert.equal(f.requests.length, 1); f.root.dispose()
})
for (const credential of [undefined, '', 'bad\r\nheader', 'bad\u0000key', 'bad\tkey'] as const) test(`root: invalid injected credential ${JSON.stringify(credential)} never calls Fetch`, async () => {
  const f = fixture({ credential: () => credential }); await f.root.prepareAndConfirm()
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.requests.length, 0)
  const q = await f.root.query(); assert.equal(model(q).state, 'RELEASED'); assert.equal(q.authorization.consumed, false); f.root.dispose()
})
test('root: private resolver exceptions are sanitized and cancellation inside resolution is rechecked', async () => {
  const f = fixture({ credential: () => { throw new Error('PRIVATE_CREDENTIAL_ERROR') } }); await f.root.prepareAndConfirm()
  const result = await f.root.execute(); assert.equal(result.status, 'BLOCKED'); assert.ok(!JSON.stringify(result).includes('PRIVATE_CREDENTIAL_ERROR')); f.root.dispose()
  const other = fixture({ credential: () => { other.root.cancel(); return 'OFFLINE_SECRET' } }); await other.root.prepareAndConfirm()
  assert.equal((await other.root.execute()).status, 'BLOCKED'); assert.equal(other.requests.length, 0); other.root.dispose()
})
for (const fault of ['cancel', 'body', 'endpoint', 'header'] as const) test(`root: final ${fault} failure preserves unsent budget and cannot retry`, async context => {
  const f = fixture(); await f.root.prepareAndConfirm()
  beforeTransport(context, (url, init) => {
    if (fault === 'cancel') f.root.cancel()
    if (fault === 'body') return [url, { ...init, body: String(init!.body) + ' ' }]
    if (fault === 'endpoint') return ['https://other.invalid/responses', init]
    if (fault === 'header') return [url, { ...init, headers: { authorization: 'Bearer wrong' } }]
    return [url, init]
  })
  assert.equal((await f.root.execute()).status, 'BLOCKED'); const q = await f.root.query()
  assert.equal(f.requests.length, 0); assert.equal(q.authorization.consumed, false); assert.equal(model(q).state, 'RELEASED')
  assert.equal((await f.root.execute()).status, 'BLOCKED'); f.root.dispose()
})
for (const outcome of ['throw', 'reject'] as const) test(`root: native ${outcome} consumes approval and license exactly once with ESTIMATED settlement`, async () => {
  const f = fixture({ fetchImpl: () => { if (outcome === 'throw') throw new Error('PRIVATE_NATIVE_ERROR'); return Promise.reject(new Error('PRIVATE_NATIVE_ERROR')) } })
  await f.root.prepareAndConfirm(); const result = await f.root.execute(), q = await f.root.query()
  assert.equal(result.status, 'FAILED'); assert.equal(q.authorization.consumed, true); assert.equal(q.run!.license.state, 'CONSUMED')
  assert.equal(q.run!.observation.transport.underlyingFetch, outcome === 'throw' ? 'THREW_SYNCHRONOUSLY' : 'REJECTED')
  assert.equal(model(q).accounting_quality, 'ESTIMATED'); assert.equal(q.run!.observation.ledger.consumed.provider_attempts, 1)
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.requests.length, 1)
  assert.ok(!JSON.stringify({ result, q }).includes('PRIVATE_NATIVE_ERROR')); f.root.dispose()
})
for (const outcome of ['resolve', 'reject'] as const) test(`root: cancel pending Fetch and late ${outcome} only changes later observation`, async () => {
  const entered = deferred<void>(), late = deferred<Response>()
  const f = fixture({ fetchImpl: () => { entered.resolve(); return late.promise } }); await f.root.prepareAndConfirm()
  const running = f.root.execute(); await entered.promise; f.root.cancel()
  const result = await running, snapshot = result.observation!
  assert.equal(result.status, 'FAILED'); assert.equal(snapshot.transport.underlyingFetch, 'PENDING')
  if (outcome === 'resolve') late.resolve(new Response('PRIVATE_LATE_BODY'))
  else late.reject(new Error('PRIVATE_LATE_ERROR'))
  await new Promise<void>(resolve => setImmediate(resolve))
  const q = await f.root.query()
  assert.equal(q.run!.observation.transport.underlyingFetch, outcome === 'resolve' ? 'FULFILLED' : 'REJECTED')
  assert.equal(snapshot.transport.underlyingFetch, 'PENDING'); assert.equal(model(q).accounting_quality, 'ESTIMATED')
  assert.equal(f.requests.length, 1); assert.equal((await f.root.execute()).status, 'BLOCKED'); f.root.dispose()
})
for (const size of [65536, 65537]) test(`root: ${size} byte response uses shared bounded guard`, async () => {
  let cancelled = 0
  const f = fixture({ fetchImpl: async (_url, init) => {
    const text = await response(init).text(), bytes = new TextEncoder().encode(text + ' '.repeat(size - Buffer.byteLength(text)))
    let sent = false
    return new Response(new ReadableStream<Uint8Array>({ pull(controller) { if (!sent) { sent = true; controller.enqueue(bytes) } else controller.close() },
      cancel() { cancelled++ } }, { highWaterMark: 0 }))
  } }); await f.root.prepareAndConfirm()
  assert.equal((await f.root.execute()).status, size === 65536 ? 'COMPLETED' : 'FAILED')
  assert.equal(cancelled, size === 65536 ? 0 : 1)
  assert.equal(model(await f.root.query()).accounting_quality, size === 65536 ? 'ACTUAL' : 'ESTIMATED'); f.root.dispose()
})
for (const fault of ['model', 'usage', 'plan', 'json', '401', '429', '500'] as const) test(`root: invalid ${fault} response cannot resend or claim business success`, async () => {
  const f = fixture({ fetchImpl: async (_url, init) => ['401', '429', '500'].includes(fault) ? new Response('PRIVATE_BODY', { status: Number(fault) })
    : fault === 'json' ? new Response('{') : response(init, fault) })
  await f.root.prepareAndConfirm(); const result = await f.root.execute(), q = await f.root.query()
  assert.equal(result.status, 'FAILED'); assert.equal(q.authorization.consumed, true)
  assert.equal(model(q).accounting_quality, fault === 'plan' ? 'ACTUAL' : 'ESTIMATED')
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.requests.length, 1)
  assert.ok(!JSON.stringify(result).includes('PRIVATE_BODY')); f.root.dispose()
})
test('root: confirmation wait consumes the original deadline and clock rollback cannot restore activation', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred<void>()
  const f = fixture({ terminal: { read: () => { entered.resolve(); return new Promise(() => {}) } } })
  const running = f.root.prepareAndConfirm(); await entered.promise
  const deadline = f.root.disclose()!.intent.absoluteDeadline
  f.advance(180000); context.mock.timers.tick(180000)
  assert.equal((await running).status, 'BLOCKED'); f.advance(-180000)
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.root.disclose()!.intent.absoluteDeadline, deadline)
  assert.equal(f.credentials(), 0); assert.equal(f.requests.length, 0); f.root.dispose()
})
test('root: expiry or monotonic clock rollback after confirmation fails before credential access', async () => {
  for (const delta of [180000, -1]) {
    const f = fixture(); await f.root.prepareAndConfirm(); f.advance(delta)
    assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.credentials(), 0); assert.equal(f.requests.length, 0); f.root.dispose()
  }
})
test('root: body cancellation never waits for a noncooperative Reader Cancel', async () => {
  const entered = deferred<void>(); let cancels = 0
  const f = fixture({ fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({ pull() { entered.resolve() }, cancel() { cancels++; return new Promise(() => {}) } }, { highWaterMark: 0 })) })
  await f.root.prepareAndConfirm(); const running = f.root.execute(); await entered.promise; f.root.cancel()
  const result = await running
  assert.equal(result.status, 'FAILED'); assert.equal(cancels, 1); assert.equal(result.observation!.transport.underlyingFetch, 'FULFILLED')
  assert.equal(result.observation!.transport.responseBody, 'FAILED'); f.root.dispose()
})
test('root: paused real Budget Commit returns uncertainty and later queries the same authoritative ledger', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const sent = deferred<void>(), committing = deferred<void>(), release = deferred<void>(), original = BudgetManager.prototype.commit
  context.mock.method(BudgetManager.prototype, 'commit', async function (this: BudgetManager, ...args: Parameters<BudgetManager['commit']>) {
    committing.resolve(); await release.promise; return original.apply(this, args)
  })
  const f = fixture({ fetchImpl: () => { sent.resolve(); return new Promise(() => {}) } }); await f.root.prepareAndConfirm()
  const running = f.root.execute(); await sent.promise; f.root.cancel(); await committing.promise
  for (let i = 0; i < 15; i++) await Promise.resolve()
  context.mock.timers.tick(100)
  const result = await running
  assert.equal(result.observation!.accounting, 'ACCOUNTING_UNCERTAIN')
  release.resolve(); for (let i = 0; i < 80; i++) await Promise.resolve()
  const q = await f.root.query()
  assert.equal(q.run!.observation.accounting, 'BUDGET_SETTLEMENT_COMPLETED'); assert.equal(model(q).accounting_quality, 'ESTIMATED')
  assert.equal(q.run!.observation.ledgerId, result.observation!.ledgerId); assert.equal(q.run!.observation.transport.underlyingFetch, 'PENDING')
  assert.equal(result.observation!.accounting, 'ACCOUNTING_UNCERTAIN'); f.root.dispose()
})
test('root: Dispose bounds a pending terminal and prevents subsequent activation', async () => {
  const entered = deferred<void>(), f = fixture({ terminal: { open: () => { entered.resolve(); return new Promise(() => {}) } } })
  const running = f.root.prepareAndConfirm(); await entered.promise; f.root.dispose()
  assert.equal((await running).status, 'BLOCKED'); assert.equal((await f.root.execute()).status, 'BLOCKED')
  assert.equal(f.credentials(), 0); assert.equal(f.requests.length, 0); assert.equal(f.closed(), 1); f.root.dispose()
})
test('root: API contains no raw capabilities and does not restore approval after simulated restart', async () => {
  const first = fixture(); await first.root.prepareAndConfirm()
  assert.deepEqual(Object.keys(first.root).sort(), ['cancel', 'disclose', 'dispose', 'execute', 'prepareAndConfirm', 'query'])
  const old = first.view().match(/Confirm once: (.*)\n$/)![1]; first.root.dispose()
  const next = fixture({ terminal: { read: async () => ({ kind: 'LINE', line: old }) } })
  assert.equal((await next.root.prepareAndConfirm()).status, 'BLOCKED'); assert.equal(next.requests.length, 0)
  assert.notEqual(next.root.disclose()!.intent.taskId, first.root.disclose()!.intent.taskId); next.root.dispose()
})
test('root: invalid or extra assembly flags cannot enable a default transport', () => {
  const f = fixture(); f.root.dispose()
  for (const value of [{}, { ...f.ports, fetchImpl: undefined }, { ...f.ports, allowNetwork: true }, { ...f.ports, approved: true }, { ...f.ports, authorizationSource: {} }]) {
    assert.throws(() => createLiveAHostComposition(value as unknown as LiveAHostPorts))
  }
})
test('root: assembly dependencies cannot be rebound after construction and imports exclude legacy entrypoints', async () => {
  const f = fixture()
  Object.assign(f.ports, { fetchImpl: () => assert.fail('rebound fetch'), readCredential: () => assert.fail('rebound resolver') })
  await f.root.prepareAndConfirm(); assert.equal((await f.root.execute()).status, 'COMPLETED'); assert.equal(f.requests.length, 1); f.root.dispose()
  for (const name of ['live-a-host-composition', 'live-a-local-consent', 'live-a-controlled-transport']) {
    const source = await readFile(new URL(`../src/multi-agent/${name}.ts`, import.meta.url), 'utf8')
    assert.ok(!/process\.(env|stdin|stdout)|globalThis\.fetch|createTrustedLiveAHost\(|from ['"].*(?:cli|e2e-runner|probe|real-agent\/config)/.test(source))
  }
})
test('root: real budget admission refusal prevents credentials and does not allocate a replacement pool', async context => {
  const original = BudgetManager.prototype.reserve
  context.mock.method(BudgetManager.prototype, 'reserve', function (this: BudgetManager, ...args: Parameters<BudgetManager['reserve']>) {
    return original.call(this, args[0], args[0].kind === 'MODEL_REQUEST' ? { ...args[1], input_tokens: 16001 } : args[1])
  })
  const f = fixture(); await f.root.prepareAndConfirm()
  const grant = f.root.disclose()!.intent.budgetGrantId
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.credentials(), 0); assert.equal(f.requests.length, 0)
  assert.equal((await f.root.query()).run!.observation.grantId, grant)
  assert.equal((await f.root.execute()).status, 'BLOCKED'); f.root.dispose()
})
test('root: insufficient remaining HTTP window after approval cannot resolve credentials', async () => {
  const f = fixture(); await f.root.prepareAndConfirm(); f.advance(160001)
  assert.equal((await f.root.execute()).status, 'BLOCKED'); assert.equal(f.credentials(), 0); assert.equal(f.requests.length, 0); f.root.dispose()
})
for (const stop of ['http', 'task'] as const) test(`root: ${stop} timeout bounds a permanently pending Fetch and preserves the send`, async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred<void>(), f = fixture({ fetchImpl: () => { entered.resolve(); return new Promise(() => {}) } })
  await f.root.prepareAndConfirm(); const running = f.root.execute(); await entered.promise
  const duration = stop === 'http' ? 20000 : 180000
  f.advance(duration); context.mock.timers.tick(duration)
  const result = await running, q = await f.root.query()
  assert.equal(result.status, 'FAILED'); assert.equal(result.observation!.transport.underlyingFetch, 'PENDING')
  assert.equal(model(q).accounting_quality, 'ESTIMATED'); assert.equal(q.authorization.consumed, true)
  assert.equal(q.run!.license.state, 'CONSUMED'); assert.equal(f.requests.length, 1); f.root.dispose()
})
test('root: reported ACTUAL overrun remains complete and prevents accepted success', async () => {
  const f = fixture({ fetchImpl: async (_url, init) => {
    const data = await response(init).json()
    data.usage = { input_tokens: 20000, output_tokens: 100, total_tokens: 20100 }
    return new Response(JSON.stringify(data))
  } }); await f.root.prepareAndConfirm()
  assert.equal((await f.root.execute()).status, 'FAILED')
  const q = await f.root.query()
  assert.equal(model(q).accounting_quality, 'ACTUAL'); assert.equal(q.run!.observation.ledger.consumed.input_tokens, 20000)
  f.root.dispose()
})
