import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { createLiveAProductionBootstrap, type LiveAProductionDependencies, type LiveAProductionMode } from '../src/multi-agent/live-a-production-bootstrap.js'
import { BudgetManager } from '../src/runtime/budget/budget-manager.js'
import { createTrustedLiveAHost } from '../src/multi-agent/live-a-transport-admission.js'
import { ProviderRegistry } from '../src/runtime/provider/provider-registry.js'

function response(init?: RequestInit, fault?: string) {
  const body = JSON.parse(String(init?.body)), { task, binding } = JSON.parse(body.input[1].content)
  const plan = { schemaVersion: '1.0', planId: 'bootstrap-offline-plan', objective: task.objective, assumptions: [],
    constraints: task.requiredConstraints, successCriteria: task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
    steps: [{ id: 'ack', title: 'Acknowledge', description: 'ACK', dependsOn: [], allowedTools: ['none'], expectedInputs: [],
      expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }] }
  if (fault === 'json') return new Response('{')
  if (fault === 'oversize') return new Response('x'.repeat(65537))
  const value = JSON.stringify({ model: fault === 'model' ? 'wrong' : 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', role: 'assistant',
    content: [{ type: 'output_text', text: JSON.stringify(fault === 'plan' ? {} : { binding, plan, stepResources: [{ stepId: 'ack', resourceIds: [] }] }) }] }],
  usage: fault === 'usage' ? {} : { input_tokens: 100, output_tokens: 100, total_tokens: 200 } })
  return new Response(fault === 'boundary' ? value + ' '.repeat(65536 - Buffer.byteLength(value)) : value,
    { status: fault && /^\d{3}$/.test(fault) ? Number(fault) : 200 })
}
function fixture(options: { line?: string; key?: string; entropy?: LiveAProductionDependencies['requestEntropy'];
  source?: typeof fetch; fault?: string; noInput?: boolean } = {}) {
  let view = '', reads = 0, sends = 0, entropy = 0, elapsed = 0, unsubscribes = 0, rawRestores = 0
  let terminate: (() => void) | undefined
  const calls: { url: string; init?: RequestInit }[] = []
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false,
    resume() {}, pause() {}, setRawMode(value: boolean) { this.isRaw = value; if (!value) rawRestores++ } })
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true,
    write(text: string, callback: (error?: Error | null) => void): boolean {
      view += text; queueMicrotask(() => callback())
      if (view.endsWith('\n') && view.includes('Confirm once:') && !options.noInput) {
        setImmediate(() => input.emit('data', (options.line ?? view.match(/Confirm once: (.*)\n$/)![1]) + '\n'))
      }
      return true
    } })
  const deps: LiveAProductionDependencies = { terminalIO: { input, output, isatty: () => true },
    requestEntropy: done => { entropy++; if (options.entropy) options.entropy(done); else done(null, new Uint8Array(32).fill(17)) },
    time: { wallTime: () => Date.now(), monotonicTime: () => elapsed },
    readSupervisorKey: () => { reads++; return options.key ?? 'OFFLINE_BOOTSTRAP_KEY' },
    fetchImpl: (url, init) => { sends++; calls.push({ url: String(url), init }); return options.source ? options.source(url, init) : Promise.resolve(response(init, options.fault)) },
    subscribeTermination: cancel => { terminate = cancel; return () => { terminate = undefined; unsubscribes++ } } }
  const bootstrap = createLiveAProductionBootstrap(deps)
  return { bootstrap, deps, input, output, calls, view: () => view, reads: () => reads, sends: () => sends,
    entropy: () => entropy, unsubscribes: () => unsubscribes, rawRestores: () => rawRestores,
    signal: () => terminate?.(), advance: (ms: number) => { elapsed += ms } }
}
async function enteredRead(f: ReturnType<typeof fixture>) {
  for (let i = 0; i < 30 && !f.view().includes('Confirm once:'); i++) await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(f.view().includes('Confirm once:'))
}
test('bootstrap: default mode is inert and cannot be upgraded on the same instance', async () => {
  const f = fixture(); assert.equal((await f.bootstrap.run()).status, 'PREFLIGHT_ONLY')
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(f.entropy(), 0); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0); assert.equal(f.view(), '')
})
for (const mode of ['--yes', 'true', 'APPROVED=true', '{"approved":true}']) test(`bootstrap: ${mode} is not an execution or approval mode`, async () => {
  const f = fixture(); assert.equal((await f.bootstrap.run(mode as LiveAProductionMode)).status, 'BLOCKED')
  assert.equal(f.entropy(), 0); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
})
test('bootstrap: noninteractive handles fail before entropy or secret access', async () => {
  const f = fixture(); f.input.isTTY = false
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(f.entropy(), 0); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
})
test('bootstrap: frozen disclosure goes through real Authority/runtime/budget/guard exactly once', async context => {
  context.mock.method(globalThis, 'fetch', () => assert.fail('ambient Fetch forbidden'))
  const providers: string[] = [], original = ProviderRegistry.prototype.registerProvider
  context.mock.method(ProviderRegistry.prototype, 'registerProvider', function (this: ProviderRegistry, ...args: Parameters<typeof original>) {
    providers.push(args[0].metadata().provider_id); return original.apply(this, args)
  })
  const f = fixture(), outcome = await f.bootstrap.run('LIVE_A_ONE_SHOT')
  assert.equal(outcome.status, 'COMPLETED', outcome.code)
  const disclosure = JSON.parse(f.view().slice(f.view().indexOf('{'), f.view().lastIndexOf('\nConfirm once:')))
  assert.equal(f.calls[0].init!.body, disclosure.exactRequestBody)
  assert.deepEqual(JSON.parse(disclosure.exactRequestBody).input, disclosure.completePrompt)
  assert.equal(f.calls[0].url, 'https://yunbay.xyz/v1/responses')
  assert.equal(f.calls[0].init!.method, 'POST'); assert.equal(f.calls[0].init!.redirect, 'error')
  assert.ok(f.calls[0].init!.signal instanceof AbortSignal)
  const q = outcome.observation!
  assert.equal(q.authorization.consumed, true); assert.equal(q.run!.license.state, 'CONSUMED')
  assert.equal(q.run!.observation.ledger.consumed.provider_attempts, 1)
  assert.equal(q.run!.observation.ledger.reservations.find(r => r.operation.kind === 'MODEL_REQUEST')!.accounting_quality, 'ACTUAL')
  assert.deepEqual(providers, ['live-a-supervisor-responses'])
  assert.equal(f.reads(), 1); assert.equal(f.sends(), 1); assert.equal(f.entropy(), 1)
  assert.equal(f.rawRestores(), 1); assert.equal(f.unsubscribes(), 1)
  assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  assert.ok(!JSON.stringify(outcome).includes('OFFLINE_BOOTSTRAP_KEY'))
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.deepEqual(Object.keys(f.bootstrap).sort(), ['cancel', 'dispose', 'query', 'run'])
  assert.equal((await f.bootstrap.query())!.authorization.consumed, true)
})
for (const line of ['true', '{"approved":true}', 'APPROVE LIVE-A other stale', '']) test(`bootstrap: invalid confirmation ${JSON.stringify(line)} has zero secret reads and sends`, async () => {
  const f = fixture({ line }); const result = await f.bootstrap.run('LIVE_A_ONE_SHOT')
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
  assert.equal((await f.bootstrap.query())!.authorization.consumed, false)
})
for (const key of ['', 'bad\r\n', '\tvalue', 'value\x00', 'value\x7f', '\u0100value']) test(`bootstrap: raw invalid credential ${JSON.stringify(key)} is refused before Fetch`, async () => {
  const f = fixture({ key }), result = await f.bootstrap.run('LIVE_A_ONE_SHOT')
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.reads(), 1); assert.equal(f.sends(), 0)
  assert.equal((await f.bootstrap.query())!.authorization.consumed, false)
  assert.ok(!JSON.stringify(result).includes(key || 'Authorization: Bearer'))
})
for (const mode of ['throw', 'error', 'short', 'double'] as const) test(`bootstrap: entropy ${mode} fails closed or consumes just its first result`, async () => {
  const f = fixture({ entropy: done => {
    if (mode === 'throw') throw Error('OFFLINE_ENTROPY_PRIVATE')
    if (mode === 'error') done(Error('OFFLINE_ENTROPY_PRIVATE'))
    if (mode === 'short') done(null, new Uint8Array(2))
    if (mode === 'double') { done(null, new Uint8Array(32)); done(Error('OFFLINE_ENTROPY_PRIVATE')) }
  } })
  const result = await f.bootstrap.run('LIVE_A_ONE_SHOT')
  assert.equal(result.status, mode === 'double' ? 'COMPLETED' : 'BLOCKED')
  assert.equal(f.sends(), mode === 'double' ? 1 : 0); assert.equal(f.reads(), mode === 'double' ? 1 : 0)
  assert.ok(!JSON.stringify(result).includes('OFFLINE_ENTROPY_PRIVATE'))
})
test('bootstrap: entropy timeout and late callback cannot prepare an Intent', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let complete!: Parameters<LiveAProductionDependencies['requestEntropy']>[0]
  const f = fixture({ entropy: cb => { complete = cb } }), pending = f.bootstrap.run('LIVE_A_ONE_SHOT')
  context.mock.timers.tick(5000); assert.equal((await pending).status, 'BLOCKED')
  complete(null, new Uint8Array(32)); assert.equal(f.view(), ''); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
})
for (const stop of ['cancel', 'dispose', 'signal', 'ctrl-c', 'eof', 'deadline'] as const) test(`bootstrap: ${stop} bounds pending input and discards late correct approval`, async () => {
  const f = fixture({ noInput: true }), running = f.bootstrap.run('LIVE_A_ONE_SHOT')
  await enteredRead(f)
  if (stop === 'cancel') f.bootstrap.cancel()
  if (stop === 'dispose') f.bootstrap.dispose()
  if (stop === 'signal') f.signal()
  if (stop === 'ctrl-c') f.input.emit('data', '\x03')
  if (stop === 'eof') f.input.emit('end')
  if (stop === 'deadline') { f.advance(180000); f.input.emit('data', f.view().match(/Confirm once: (.*)\n$/)![1] + '\n') }
  const result = await running
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
  f.input.emit('data', f.view().match(/Confirm once: (.*)\n$/)![1] + '\n')
  f.bootstrap.cancel(); f.bootstrap.dispose(); assert.equal(f.rawRestores(), 1)
  assert.equal((await f.bootstrap.query())!.authorization.consumed, false)
})
for (const mode of ['throw', 'reject'] as const) test(`bootstrap: Fetch ${mode} irreversibly consumes both authorities with no retry`, async () => {
  const f = fixture({ source: () => { if (mode === 'throw') throw Error('OFFLINE_PRIVATE_FETCH'); return Promise.reject(Error('OFFLINE_PRIVATE_FETCH')) } })
  const result = await f.bootstrap.run('LIVE_A_ONE_SHOT'), q = await f.bootstrap.query()
  assert.equal(result.status, 'FAILED'); assert.equal(q!.authorization.consumed, true); assert.equal(q!.run!.license.state, 'CONSUMED')
  assert.equal(f.sends(), 1); assert.equal(f.reads(), 1); assert.ok(!JSON.stringify(result).includes('OFFLINE_PRIVATE_FETCH'))
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED'); assert.equal(f.sends(), 1)
})
for (const fault of ['model', 'usage', 'plan', 'json', 'oversize', '401', '429', '500', 'boundary']) test(`bootstrap: ${fault} reuses the original response and accounting path without retry`, async () => {
  const f = fixture({ fault }), result = await f.bootstrap.run('LIVE_A_ONE_SHOT')
  assert.equal(result.status, fault === 'boundary' ? 'COMPLETED' : 'FAILED')
  assert.equal(f.sends(), 1); assert.equal(result.observation!.authorization.consumed, true)
})
test('bootstrap: cancellation during credential read is rechecked before consumption and Fetch', async () => {
  const f = fixture()
  // Use a fresh composition: the original dependency function was captured at construction.
  const b = createLiveAProductionBootstrap({ ...f.deps, readSupervisorKey: () => { b.cancel(); return 'OFFLINE_KEY' } })
  assert.equal((await b.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(f.sends(), 0); assert.equal((await b.query())!.authorization.consumed, false)
})
test('bootstrap: concurrent run cannot start a second intent while Fetch is pending', async () => {
  let entered!: () => void, settle!: (response: Response) => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const f = fixture({ source: () => { entered(); return new Promise(resolve => { settle = resolve }) } })
  const running = f.bootstrap.run('LIVE_A_ONE_SHOT'); await ready
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED'); f.bootstrap.cancel()
  const result = await running; assert.equal(result.status, 'FAILED'); assert.equal(f.sends(), 1)
  settle(new Response('late')); await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(result.status, 'FAILED'); assert.equal(f.sends(), 1); assert.equal((await f.bootstrap.query())!.authorization.consumed, true)
})
test('bootstrap: original budget refusal cannot read credentials or allocate a replacement budget', async context => {
  context.mock.method(BudgetManager.prototype, 'reserve', async () => { throw new Error('OFFLINE_BUDGET_REFUSED') })
  const f = fixture(); assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
})
test('bootstrap: illegal factory/authority dependencies are rejected immediately', () => {
  const f = fixture()
  for (const key of ['hostFactory', 'authorizationSource', 'approved', 'allowNetwork']) {
    assert.throws(() => createLiveAProductionBootstrap({ ...f.deps, [key]: true }), /DEPENDENCIES_REQUIRED/)
  }
})

test('bootstrap: disposal bounds noncooperative entropy and ignores its later success', async () => {
  let complete!: Parameters<LiveAProductionDependencies['requestEntropy']>[0]
  const f = fixture({ entropy: cb => { complete = cb } }), running = f.bootstrap.run('LIVE_A_ONE_SHOT')
  f.bootstrap.dispose(); assert.equal((await running).status, 'BLOCKED')
  complete(null, new Uint8Array(32)); assert.equal(f.view(), ''); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
  assert.equal(f.unsubscribes(), 1)
})
test('bootstrap: repeated pre-Prepare cancellation and querying cannot acquire native capabilities', async () => {
  const f = fixture(); f.bootstrap.cancel(); f.bootstrap.dispose()
  assert.equal(await f.bootstrap.query(), undefined); assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(f.entropy(), 0); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
})
test('bootstrap: old confirmation cannot authorize a second root even with identical simulated entropy', async () => {
  const first = fixture(); assert.equal((await first.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'COMPLETED')
  const second = fixture({ line: first.view().match(/Confirm once: (.*)\n$/)![1] })
  assert.equal((await second.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(second.reads(), 0); assert.equal(second.sends(), 0)
})
test('bootstrap: captured public API cannot supply a legacy host with Fetch or Resolver', async () => {
  const f = fixture(), publicAPI = f.bootstrap as unknown as { dispatchFetch: typeof fetch; credentialResolver: () => string }
  assert.throws(() => createTrustedLiveAHost({ dispatchFetch: publicAPI.dispatchFetch, credentialResolver: publicAPI.credentialResolver }))
  assert.equal(f.reads(), 0); assert.equal(f.sends(), 0); assert.equal(await f.bootstrap.query(), undefined)
})
test('bootstrap: synchronous termination during subscription cleans its returned disposer once', async () => {
  const f = fixture(); let removes = 0
  const b = createLiveAProductionBootstrap({ ...f.deps, subscribeTermination: cancel => { cancel(); return () => { removes++ } } })
  assert.equal((await b.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  b.dispose(); assert.equal(removes, 1); assert.equal(f.entropy(), 0); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
})
test('bootstrap: final display cancellation keeps credentials and Fetch uncalled', async () => {
  const f = fixture({ noInput: true })
  f.output.write = (_text, callback) => { f.bootstrap.cancel(); callback(); return true }
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
})
