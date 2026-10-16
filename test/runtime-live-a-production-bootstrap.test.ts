import assert from 'node:assert/strict'
import { runLiveAProductionCli } from '../src/multi-agent/live-a-production-cli.js'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { createLiveAProductionBootstrap, type LiveAProductionDependencies, type LiveAProductionMode } from '../src/multi-agent/live-a-production-bootstrap.js'
import { BudgetManager } from '../src/runtime/budget/budget-manager.js'
import { createBudgetUsage } from '../src/runtime/budget/index.js'
import { StaticTaskBudgetAllocation } from '../src/multi-agent/static-task-budget-allocation.js'
import { createTrustedLiveAHost } from '../src/multi-agent/live-a-transport-admission.js'
import { ProviderRegistry } from '../src/runtime/provider/provider-registry.js'
import { SupervisorPlanningService } from '../src/multi-agent/supervisor-planning-service.js'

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
  const system = JSON.parse(String(f.calls[0].init!.body)).input[0].content as string
  const example = system.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)).find(value => value.ackExample)?.ackExample
  assert.deepEqual(example.step.successCriteria, []); assert.deepEqual(example.stepResources, [{ stepId: 'ack', resourceIds: [] }])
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

for (const order of ['same-chunk', 'split-chunk', 'line-ctrl-c'] as const) {
  test(`bootstrap: input boundary ${order} rejects before credentials and dispatch`, async () => {
    const f = fixture({ noInput: true, source: () => Promise.reject(new Error('OFFLINE_INPUT_BOUNDARY_FETCH')) })
    const running = f.bootstrap.run('LIVE_A_ONE_SHOT')
    await enteredRead(f)
    await new Promise<void>(resolve => setImmediate(resolve))
    const line = f.view().match(/Confirm once: (.*)\n$/)![1]
    if (order === 'same-chunk') f.input.emit('data', line + '\r\nEXTRA\r\n')
    else {
      f.input.emit('data', line + '\r\n')
      f.input.emit('data', order === 'split-chunk' ? 'EXTRA\r\n' : '\x03')
    }
    const result = await running
    assert.deepEqual({ status: result.status, reads: f.reads(), sends: f.sends() }, { status: 'BLOCKED', reads: 0, sends: 0 })
    assert.equal((await f.bootstrap.query())!.authorization.consumed, false)
    assert.equal(f.input.isRaw, false)
    assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  })
}

for (const ending of [['\n'], ['\r'], ['\r\n'], ['\r', '\n']] as const) {
  test(`bootstrap: exact approval ending ${JSON.stringify(ending)} admits one send`, async () => {
    const f = fixture({ noInput: true }), running = f.bootstrap.run('LIVE_A_ONE_SHOT')
    await enteredRead(f); await new Promise<void>(resolve => setImmediate(resolve))
    const line = f.view().match(/Confirm once: (.*)\n$/)![1]
    f.input.emit('data', line + ending[0])
    if (ending.length === 2) { await Promise.resolve(); f.input.emit('data', ending[1]) }
    const result = await running
    assert.equal(result.status, 'COMPLETED'); assert.equal(f.reads(), 1); assert.equal(f.sends(), 1)
    assert.equal(result.result!.observation!.physicalSends, 1)
    assert.equal(f.input.isRaw, false); assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  })
}
for (const fault of ['ctrl-d', 'eof', 'input-close', 'output-close', 'input-error', 'output-error', 'overflow', 'unicode', 'empty-line'] as const) {
  test(`bootstrap: resolved LINE then ${fault} cannot preserve approval`, async () => {
    const f = fixture({ noInput: true }), running = f.bootstrap.run('LIVE_A_ONE_SHOT')
    await enteredRead(f); await new Promise<void>(resolve => setImmediate(resolve))
    f.input.emit('data', f.view().match(/Confirm once: (.*)\n$/)![1] + '\r\n')
    if (fault === 'ctrl-d') f.input.emit('data', '\x04')
    if (fault === 'eof') f.input.emit('end')
    if (fault === 'input-close') f.input.emit('close')
    if (fault === 'output-close') f.output.emit('close')
    if (fault === 'input-error') f.input.emit('error', new Error('OFFLINE_POST_LINE_ERROR'))
    if (fault === 'output-error') f.output.emit('error', new Error('OFFLINE_POST_LINE_ERROR'))
    if (fault === 'overflow') f.input.emit('data', 'x'.repeat(513))
    if (fault === 'unicode') f.input.emit('data', '\u202e')
    if (fault === 'empty-line') f.input.emit('data', '\n')
    const result = await running
    assert.equal(result.status, 'BLOCKED'); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
    assert.equal((await f.bootstrap.query())!.authorization.consumed, false)
    assert.equal(f.input.isRaw, false); assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  })
}
test('bootstrap: extra input after consent approval during budget admission prevents credential access', async context => {
  const f = fixture(), reserve = BudgetManager.prototype.reserve
  let observedState: string | undefined, observedConsumed: boolean | undefined
  context.mock.method(BudgetManager.prototype, 'reserve', async function (this: BudgetManager, ...args: Parameters<BudgetManager['reserve']>) {
    const receipt = await reserve.apply(this, args), query = await f.bootstrap.query()
    observedState = query?.authorization.state; observedConsumed = query?.authorization.consumed
    f.input.emit('data', 'EXTRA\r\n')
    return receipt
  })
  const result = await f.bootstrap.run('LIVE_A_ONE_SHOT')
  assert.equal(observedState, 'APPROVED'); assert.equal(observedConsumed, false)
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.reads(), 0); assert.equal(f.sends(), 0)
  assert.equal((await f.bootstrap.query())!.authorization.consumed, false)
  assert.equal(f.input.isRaw, false); assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
})
test('bootstrap: extra input inside credential resolution prevents subsequent consumption and dispatch', async () => {
  const f = fixture()
  const bootstrap = createLiveAProductionBootstrap({ ...f.deps, readSupervisorKey: () => {
    const key = f.deps.readSupervisorKey(); f.input.emit('data', 'EXTRA\r\n'); return key
  } })
  const result = await bootstrap.run('LIVE_A_ONE_SHOT')
  assert.equal(result.status, 'BLOCKED'); assert.equal(f.reads(), 1); assert.equal(f.sends(), 0)
  assert.equal((await bootstrap.query())!.authorization.consumed, false)
  assert.equal(f.input.isRaw, false); assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
})
test('bootstrap: split CRLF may finish after approval without granting a second line', async context => {
  const f = fixture({ noInput: true }), reserve = BudgetManager.prototype.reserve
  let observedState: string | undefined
  context.mock.method(BudgetManager.prototype, 'reserve', async function (this: BudgetManager, ...args: Parameters<BudgetManager['reserve']>) {
    const receipt = await reserve.apply(this, args)
    observedState = (await f.bootstrap.query())?.authorization.state
    f.input.emit('data', '\n')
    return receipt
  })
  const running = f.bootstrap.run('LIVE_A_ONE_SHOT')
  await enteredRead(f); await new Promise<void>(resolve => setImmediate(resolve))
  f.input.emit('data', f.view().match(/Confirm once: (.*)\n$/)![1] + '\r')
  const result = await running
  assert.equal(observedState, 'APPROVED'); assert.equal(result.status, 'COMPLETED')
  assert.equal(f.reads(), 1); assert.equal(f.sends(), 1); assert.equal(f.input.isRaw, false)
  assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
})
test('bootstrap: extra input after Mock Fetch starts cancels locally without claiming unsent or retrying', async () => {
  let entered!: () => void, settle!: (response: Response) => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const f = fixture({ source: () => { entered(); return new Promise(resolve => { settle = resolve }) } })
  const running = f.bootstrap.run('LIVE_A_ONE_SHOT'); await ready
  f.input.emit('data', 'EXTRA\r\n')
  const result = await running
  assert.equal(result.status, 'FAILED'); assert.equal(f.reads(), 1); assert.equal(f.sends(), 1)
  assert.equal(result.result!.observation!.physicalSends, 1)
  assert.equal(result.result!.observation!.transport.remote, 'REMOTE_COMPLETION_UNKNOWN')
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  settle(new Response('OFFLINE_LATE_RESPONSE')); await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(f.sends(), 1); assert.equal(f.input.isRaw, false)
  assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
})

// Load mutations only in isolated child memory. Assertions run after production
// returns, so its fail-closed catches cannot turn assertion failures into passes.
function inputBoundaryChild(scenario: 'extra-latch' | 'admission-notification' | 'cancel-recovery', mutate: boolean) {
  const loader = String.raw`
    let scenario, mutate;
    export function initialize(data) { ({ scenario, mutate } = data); }
    export async function load(url, context, next) {
      const result = await next(url, context);
      if (!mutate) return result;
      const target = scenario === 'cancel-recovery' ? /live-a-production-bootstrap\.ts$/ : /live-a-node-terminal\.ts$/;
      if (!target.test(url)) return result;
      let source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString();
      const original = source;
      if (/live-a-node-terminal\.ts$/.test(url)) {
        if (scenario === 'extra-latch') source = source.replace(/if\s*\(!readUsed\s*\|\|\s*!text\.length\)\s*return/, 'if(true)return');
        if (scenario === 'admission-notification') source = source.replace(/onTerminate\(\)/, 'void 0');
      }
      if (scenario === 'cancel-recovery' && /live-a-production-bootstrap\.ts$/.test(url)) {
        source = source.replace(/controller\.abort\(\)/, 'void 0').replace(/root\?\.dispose\(\)/, 'void 0');
      }
      if (target.test(url) && source === original) throw Error('INPUT_MUTATION_NOT_INSTALLED');
      return source === original ? result : { ...result, source };
    }
  `
  const script = `
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { register } from 'node:module';
    const scenario = ${JSON.stringify(scenario)};
    register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), {
      parentURL: import.meta.url, data: { scenario, mutate: ${JSON.stringify(mutate)} }
    });
    const { createLiveAProductionBootstrap } = await import(${JSON.stringify(new URL('../src/multi-agent/live-a-production-bootstrap.ts', import.meta.url).href)});
    const { BudgetManager } = await import(${JSON.stringify(new URL('../src/runtime/budget/budget-manager.ts', import.meta.url).href)});
    let view = '', reads = 0, sends = 0, scheduled = false, observedApproval = false;
    const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false,
      resume() {}, pause() {}, setRawMode(value) { this.isRaw = value; } });
    const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true, write(text, done) {
      view += text; queueMicrotask(() => done());
      if (!scheduled && view.includes('Confirm once:') && view.endsWith('\\n')) {
        scheduled = true; setImmediate(() => {
          input.emit('data', view.match(/Confirm once: (.*)\\n$/)[1] + '\\r\\n');
          if (scenario !== 'admission-notification') input.emit('data', scenario === 'cancel-recovery' ? '\\x03' : 'EXTRA\\r\\n');
        });
      }
      return true;
    } });
    const bootstrap = createLiveAProductionBootstrap({ terminalIO: { input, output, isatty: () => true },
      requestEntropy: done => done(null, new Uint8Array(32).fill(17)),
      time: { wallTime: () => Date.now(), monotonicTime: () => 0 },
      readSupervisorKey: () => { reads++; return 'OFFLINE_INPUT_SENTINEL'; },
      fetchImpl: () => { sends++; return Promise.reject(Error('OFFLINE_REJECTING_FETCH')); },
      subscribeTermination: () => () => {} });
    if (scenario === 'admission-notification') {
      const reserve = BudgetManager.prototype.reserve;
      BudgetManager.prototype.reserve = async function (...args) {
        const receipt = await reserve.apply(this, args), query = await bootstrap.query();
        observedApproval = query.authorization.state === 'APPROVED' && !query.authorization.consumed;
        input.emit('data', 'EXTRA\\r\\n'); return receipt;
      };
    }
    const result = await bootstrap.run('LIVE_A_ONE_SHOT');
    if (scenario === 'admission-notification') assert.equal(observedApproval, true, 'APPROVAL_WINDOW_NOT_REACHED');
    assert.deepEqual({ reads, sends }, { reads: 0, sends: 0 }, 'INPUT_BOUNDARY_REOPENED');
    assert.equal(result.status, 'BLOCKED');
    assert.equal(input.isRaw, false); assert.deepEqual(input.eventNames(), []); assert.deepEqual(output.eventNames(), []);
  `
  return spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
    new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
  { input: script, encoding: 'utf8', timeout: 15000, cwd: new URL('../', import.meta.url) })
}
for (const scenario of ['extra-latch', 'admission-notification', 'cancel-recovery'] as const) {
  test(`bootstrap: isolated input boundary ${scenario} blocks with the unmodified implementation`, () => {
    const child = inputBoundaryChild(scenario, false)
    assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, ''); assert.equal(child.stderr, '')
  })
  test(`bootstrap: negative input boundary sensitivity ${scenario}`, () => {
    const child = inputBoundaryChild(scenario, true)
    assert.equal(child.error, undefined); assert.equal(child.status, 1)
    assert.equal(child.stdout, ''); assert.ok(child.stderr.includes('INPUT_BOUNDARY_REOPENED'), child.stderr)
    assert.ok(!child.stderr.includes('INPUT_MUTATION_NOT_INSTALLED'))
  })
}


// All sessions below use fixture entropy, credentials, streams and Fetch only.
async function cliSnapshot(production: Awaited<ReturnType<ReturnType<typeof fixture>['bootstrap']['run']>>) {
  return JSON.parse(JSON.stringify(await runLiveAProductionCli(['LIVE_A_ONE_SHOT'], async () => production))) as Record<string, unknown>
}
function assertOneOfflineAttempt(f: ReturnType<typeof fixture>, summary: Record<string, unknown>) {
  assert.equal(f.reads(), 1); assert.equal(f.sends(), 1)
  assert.equal(summary.approvalConsumed, true); assert.equal(summary.licenseState, 'CONSUMED')
  assert.equal(summary.controlledCalls, 1); assert.equal(summary.nativeFetchInvoked, true)
  assert.equal(summary.physicalSends, 1); assert.equal(summary.planningValidated, false)
  assert.equal(summary.remote, 'REMOTE_COMPLETION_UNKNOWN'); assert.equal(summary.exitCode, 1)
  assert.equal(summary.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  assert.ok(!JSON.stringify(summary).includes('OFFLINE_BOOTSTRAP_KEY'))
  assert.ok(!JSON.stringify(summary).includes('OFFLINE_DIAGNOSTIC_PRIVATE'))
}
for (const kind of ['reject', 'type-error', 'throw', 'abort-error', 'custom-abort-error', 'unknown'] as const) test(`diagnostic: ${kind} reaches the CLI without leaking the original exception`, async () => {
  const privateError = Object.assign(Error('OFFLINE_DIAGNOSTIC_PRIVATE'), { stack: 'OFFLINE_DIAGNOSTIC_PRIVATE', cause: 'OFFLINE_DIAGNOSTIC_PRIVATE' })
  const f = fixture({ source: () => {
    if (kind === 'throw') throw privateError
    class CustomAbort extends Error {}
    CustomAbort.prototype.name = 'AbortError'
    return Promise.reject(kind === 'abort-error' ? new DOMException('OFFLINE_DIAGNOSTIC_PRIVATE', 'AbortError')
      : kind === 'type-error' ? new TypeError('OFFLINE_DIAGNOSTIC_PRIVATE')
      : kind === 'custom-abort-error' ? new CustomAbort('OFFLINE_DIAGNOSTIC_PRIVATE')
      : kind === 'unknown' ? { message: 'OFFLINE_DIAGNOSTIC_PRIVATE' } : privateError)
  } })
  const summary = await cliSnapshot(await f.bootstrap.run('LIVE_A_ONE_SHOT'))
  assertOneOfflineAttempt(f, summary)
  assert.equal(summary.consentState, 'CONSUMED')
  assert.equal(summary.code, 'LIVE_A_TRANSPORT_FAILED'); assert.equal(summary.failureStage, 'FETCH')
  assert.equal(summary.failureCause, ['abort-error', 'custom-abort-error', 'unknown'].includes(kind) ? 'UNKNOWN' : 'TRANSPORT_FAILURE')
  assert.equal(summary.underlyingFetch, kind === 'throw' ? 'THREW_SYNCHRONOUSLY' : 'REJECTED')
  assert.equal(summary.responseBody, 'NOT_STARTED'); assert.equal(summary.httpStatus, null)
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED'); assert.equal(f.sends(), 1)
})

test('diagnostic: HTTP timer aborts pending Fetch at 20000ms and preserves its first cause', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let entered!: () => void, sendSignal: AbortSignal | undefined
  const ready = new Promise<void>(resolve => { entered = resolve })
  const f = fixture({ source: (_url, init) => new Promise((_resolve, reject) => {
    sendSignal = init!.signal!; sendSignal.addEventListener('abort', () => reject(new DOMException('OFFLINE_DIAGNOSTIC_PRIVATE', 'AbortError')), { once: true }); entered()
  }) })
  const running = f.bootstrap.run('LIVE_A_ONE_SHOT'); await ready
  context.mock.timers.tick(19999); assert.equal(sendSignal!.aborted, false)
  context.mock.timers.tick(1)
  const summary = await cliSnapshot(await running)
  assertOneOfflineAttempt(f, summary)
  assert.equal(sendSignal!.aborted, true); assert.equal(summary.consentState, 'CONSUMED')
  assert.equal(summary.code, 'HTTP_TIMEOUT'); assert.equal(summary.failureCause, 'HTTP_TIMEOUT')
  assert.equal(summary.failureStage, 'FETCH'); assert.equal(summary.underlyingFetch, 'REJECTED')
  assert.equal(summary.responseBody, 'NOT_STARTED'); assert.equal(summary.httpStatus, null)
})

test('diagnostic: terminal cancellation after dispatch revokes consent but cannot restore a consumed license', async () => {
  let entered!: () => void, sendSignal: AbortSignal | undefined
  const ready = new Promise<void>(resolve => { entered = resolve })
  const f = fixture({ source: (_url, init) => new Promise((_resolve, reject) => {
    sendSignal = init!.signal!; sendSignal.addEventListener('abort', () => reject(new DOMException('OFFLINE_DIAGNOSTIC_PRIVATE', 'AbortError')), { once: true }); entered()
  }) })
  const running = f.bootstrap.run('LIVE_A_ONE_SHOT'); await ready; f.input.emit('data', '\x03')
  const summary = await cliSnapshot(await running)
  assertOneOfflineAttempt(f, summary)
  assert.equal(sendSignal!.aborted, true); assert.equal(summary.consentState, 'CANCELLED')
  assert.equal(summary.code, 'TASK_CANCELLED'); assert.equal(summary.failureCause, 'TASK_CANCELLED'); assert.equal(summary.httpStatus, null)
  assert.equal(summary.underlyingFetch, 'REJECTED')
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED'); assert.equal(f.sends(), 1)
  assert.equal(f.input.isRaw, false)
})

for (const order of ['reject-then-close', 'reject-then-close-after-result', 'cancel-then-reject'] as const) test(`diagnostic: ordered race ${order} preserves snapshots and the first failure`, async () => {
  let entered!: () => void, rejectFetch!: (error: Error) => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const f = fixture({ source: () => new Promise((_resolve, reject) => { rejectFetch = reject; entered() }) })
  const running = f.bootstrap.run('LIVE_A_ONE_SHOT'); await ready
  if (order.startsWith('reject-then')) {
    rejectFetch(Error('OFFLINE_DIAGNOSTIC_PRIVATE'))
    if (order === 'reject-then-close') queueMicrotask(() => f.input.emit('close'))
  } else f.input.emit('data', '\x03')
  const production = await running, summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary)
  if (order === 'cancel-then-reject') {
    assert.equal(summary.consentState, 'CANCELLED'); assert.equal(summary.code, 'TASK_CANCELLED')
    assert.equal(summary.failureCause, 'TASK_CANCELLED'); assert.equal(summary.underlyingFetch, 'PENDING')
    rejectFetch(Error('OFFLINE_DIAGNOSTIC_PRIVATE')); await new Promise<void>(resolve => setImmediate(resolve))
    const later = await f.bootstrap.query()
    assert.equal(later!.run!.observation.transport.underlyingFetch, 'REJECTED')
    assert.equal(later!.run!.observation.failure!.cause, 'TASK_CANCELLED')
    assert.equal(summary.underlyingFetch, 'PENDING')
  } else {
    assert.equal(summary.underlyingFetch, 'REJECTED'); assert.equal(summary.failureCause, 'TRANSPORT_FAILURE')
    assert.equal(summary.consentState, order === 'reject-then-close' ? 'CANCELLED' : 'CONSUMED')
    assert.equal(summary.code, order === 'reject-then-close' ? 'TASK_CANCELLED' : 'LIVE_A_TRANSPORT_FAILED')
    f.input.emit('close')
    assert.deepEqual(await cliSnapshot(production), summary)
  }
  assert.equal(f.sends(), 1); assert.equal(f.input.isRaw, false)
})

for (const [fault, stage, code] of [
  ['401', 'HTTP_STATUS', 'PROVIDER_HTTP_FAILURE'], ['json', 'RESPONSE_PROTOCOL', 'RAW_RESPONSE_ENCODING_OR_JSON_INVALID'],
  ['usage', 'RESPONSE_PROTOCOL', 'RAW_USAGE_INVALID_OR_PARTIAL'], ['model', 'RESPONSE_PROTOCOL', 'RAW_MODEL_MISMATCH'],
  ['plan', 'SUPERVISOR_PLAN', 'INVALID_PLAN_ENVELOPE'], ['read', 'RESPONSE_BODY', 'RAW_RESPONSE_READ_FAILED'],
] as const) test(`diagnostic: ${fault} exposes its bounded failure stage`, async () => {
  const f = fixture({ fault, ...(fault === 'read' ? { source: () => Promise.resolve(new Response(new ReadableStream({
    start(controller) { controller.error(Error('OFFLINE_DIAGNOSTIC_PRIVATE')) },
  }))) } : {}) })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary)
  assert.equal(summary.httpStatus, fault === '401' ? 401 : 200)
  assert.equal(production.result!.observation!.transport.httpStatus, summary.httpStatus)
  assert.equal(summary.underlyingFetch, 'FULFILLED'); assert.equal(summary.failureStage, stage)
  assert.equal(summary.code, code); assert.equal(summary.failureCause, 'UNKNOWN')
})

for (const race of ['deadline', 'cancel'] as const) test(`P2 snapshot: final ${race} reaches the CLI without rewriting history or rereading the ledger`, async context => {
  const f = fixture()
  let finished = false, finalReads = 0, commits = 0
  let historical: Awaited<ReturnType<typeof f.bootstrap.query>>
  let historicalJSON = ''
  let finalLedger: Awaited<ReturnType<BudgetManager['getLedgerSnapshot']>> | undefined
  const originalPlan = SupervisorPlanningService.prototype.createPlan
  const originalRead = BudgetManager.prototype.getLedgerSnapshot, originalCommit = BudgetManager.prototype.commit
  context.mock.method(SupervisorPlanningService.prototype, 'createPlan', async function (this: SupervisorPlanningService, input: Parameters<SupervisorPlanningService['createPlan']>[0]) {
    const result = await originalPlan.call(this, input)
    historical = await f.bootstrap.query()
    historicalJSON = JSON.stringify(historical)
    finished = true
    return result
  })
  context.mock.method(BudgetManager.prototype, 'commit', function (this: BudgetManager, ...args: Parameters<BudgetManager['commit']>) {
    commits++
    return originalCommit.apply(this, args)
  })
  context.mock.method(BudgetManager.prototype, 'getLedgerSnapshot', async function (this: BudgetManager) {
    const finalRead = finished && ++finalReads === 1
    if (finalRead) {
      // No timer callback: expiry is first detected by the final authority check.
      if (race === 'deadline') f.advance(180000)
      else f.signal()
    }
    const ledger = await originalRead.call(this)
    if (finalRead) finalLedger = ledger
    return ledger
  })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT')
  // One admission snapshot plus Bootstrap's existing final query, with no repair read.
  assert.equal(finalReads, 2)
  const observed = production.result!.observation!, summary = await cliSnapshot(production)
  const code = race === 'deadline' ? 'TASK_DEADLINE_EXCEEDED' : 'TASK_CANCELLED'
  assertOneOfflineAttempt(f, summary)
  assert.equal(production.code, code); assert.equal(summary.code, code)
  assert.deepEqual(observed.failure, { stage: 'POST_RESPONSE', cause: code })
  assert.equal(summary.failureStage, 'POST_RESPONSE'); assert.equal(summary.failureCause, code)
  assert.equal(observed.transport.httpStatus, 200); assert.equal(summary.httpStatus, 200)
  assert.equal(historical!.run!.observation.transport.httpStatus, 200)
  assert.equal(observed.ledger, finalLedger)
  assert.equal(observed.ledger.reservations.filter(item => item.operation.kind === 'MODEL_REQUEST').length, 1)
  assert.equal(observed.ledger.consumed.provider_attempts, 1)
  assert.ok(Object.isFrozen(observed)); assert.ok(Object.isFrozen(observed.failure))
  assert.equal(historical!.run!.observation.failure, undefined)
  assert.equal(JSON.stringify(historical), historicalJSON)
  const finalJSON = JSON.stringify(observed), settledCommits = commits
  assert.ok(settledCommits > 0)
  f.input.emit('close'); f.bootstrap.cancel()
  const later = await f.bootstrap.query()
  assert.equal(later!.run!.observation.failure, observed.failure)
  assert.deepEqual(later!.run!.observation.ledger, observed.ledger)
  assert.equal(JSON.stringify(observed), finalJSON)
  assert.equal(JSON.stringify(historical), historicalJSON)
  assert.equal(commits, settledCommits); assert.equal(f.sends(), 1)
  assert.deepEqual(await cliSnapshot(production), summary)
})

for (const status of [400, 401, 403, 404, 429, 500, 502]) test(`HTTP status: ${status} is retained without reading private error content or retrying`, async () => {
  let bodyReads = 0
  const f = fixture({ source: () => {
    const reply = new Response('OFFLINE_DIAGNOSTIC_PRIVATE', { status })
    for (const name of ['headers', 'statusText', 'url']) Object.defineProperty(reply, name, { get() { assert.fail('private response metadata read') } })
    Object.defineProperty(reply, 'body', { get() { return new ReadableStream({
      pull(controller) { bodyReads++; controller.error(Error('PRIVATE_BODY_READ')) },
    }, { highWaterMark: 0 }) } })
    return Promise.resolve(reply)
  } })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary)
  assert.equal(production.result!.observation!.transport.httpStatus, status)
  assert.equal(summary.httpStatus, status); assert.equal(typeof summary.httpStatus, 'number')
  assert.equal(summary.code, 'PROVIDER_HTTP_FAILURE'); assert.equal(summary.failureStage, 'HTTP_STATUS')
  assert.equal(summary.failureCause, 'UNKNOWN'); assert.equal(summary.responseBody, 'NOT_STARTED')
  assert.equal(summary.underlyingFetch, 'FULFILLED'); assert.equal(bodyReads, 0)
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED'); assert.equal(f.sends(), 1)
})

test('HTTP status: invalid or missing response status remains null in core and CLI', async () => {
  for (const status of [undefined, null, '401', NaN, Infinity, 401.5, 99, 600]) {
    const f = fixture({ source: () => {
      const reply = new Response(null, { status: 401 })
      Object.defineProperty(reply, 'status', { value: status })
      return Promise.resolve(reply)
    } })
    const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
    assertOneOfflineAttempt(f, summary)
    assert.equal(production.result!.observation!.transport.httpStatus, null)
    assert.equal(summary.httpStatus, null); assert.equal(summary.code, 'PROVIDER_HTTP_FAILURE')
  }
})

// Reuse the governed Bootstrap fixture: no production Entry, credential or network capability.
type EnvelopeMutation = (envelope: Record<string, any>) => void
const planFaults: [string, EnvelopeMutation, string][] = [
  ['missing binding', e => { delete e.binding }, 'ENVELOPE_SCHEMA_INVALID'],
  ['missing plan', e => { delete e.plan }, 'ENVELOPE_SCHEMA_INVALID'],
  ['missing resources', e => { delete e.stepResources }, 'ENVELOPE_SCHEMA_INVALID'],
  ['top extra', e => { e.private = 'OFFLINE_DIAGNOSTIC_PRIVATE' }, 'ENVELOPE_SCHEMA_INVALID'],
  ['plan extra', e => { e.plan.budget = {} }, 'ENVELOPE_SCHEMA_INVALID'],
  ['type', e => { e.plan.steps[0].optional = 'false' }, 'ENVELOPE_SCHEMA_INVALID'],
  ['digest', e => { e.binding.grantDigest = 'invalid' }, 'ENVELOPE_SCHEMA_INVALID'],
  ['date', e => { e.plan.createdAt = '2026-10-16' }, 'ENVELOPE_SCHEMA_INVALID'],
  ['revision negative', e => { e.plan.revision = -1 }, 'ENVELOPE_SCHEMA_INVALID'],
  ['revision fraction', e => { e.plan.revision = 0.5 }, 'ENVELOPE_SCHEMA_INVALID'],
  ['optional', e => { delete e.plan.steps[0].optional }, 'ENVELOPE_SCHEMA_INVALID'],
  ['step field', e => { delete e.plan.steps[0].expectedInputs }, 'ENVELOPE_SCHEMA_INVALID'],
  ['criterion', e => { e.plan.successCriteria[0].type = 'private' }, 'ENVELOPE_SCHEMA_INVALID'],
  ['array', e => { e.plan.assumptions = Array(65).fill('a') }, 'ENVELOPE_SCHEMA_INVALID'],
  ['string empty', e => { e.plan.planId = '' }, 'ENVELOPE_SCHEMA_INVALID'],
  ['string large', e => { e.plan.planId = 'a'.repeat(8193) }, 'ENVELOPE_SCHEMA_INVALID'],
  ['steps empty', e => { e.plan.steps = [] }, 'ENVELOPE_SCHEMA_INVALID'],
  ['attempt zero', e => { e.plan.steps[0].maxAttempts = 0 }, 'ENVELOPE_SCHEMA_INVALID'],
  ['attempt six', e => { e.plan.steps[0].maxAttempts = 6 }, 'ENVELOPE_SCHEMA_INVALID'],
  ['depth', e => { let value: unknown = null; for (let i = 0; i < 42; i++) value = { child: value }; e.plan.steps[0].successCriteria = [{ id: 'deep', type: 'custom_evaluator', expected: value }] }, 'TASKPLAN_PARSE_INVALID'],
]
for (const [name, mutate, cause] of planFaults) test(`contract: ${name} is safely classified through real Runtime and CLI`, async () => {
  const f = fixture({ source: async (_url, init) => {
    const raw = await response(init).json(), envelope = JSON.parse(raw.output[0].content[0].text)
    mutate(envelope); raw.output[0].content[0].text = JSON.stringify(envelope)
    return new Response(JSON.stringify(raw))
  } })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary)
  assert.equal(summary.code, 'INVALID_PLAN_ENVELOPE'); assert.equal(summary.planParseCause, cause)
  assert.equal(production.result!.observation!.planParseCause, cause)
  assert.equal(summary.failureStage, 'SUPERVISOR_PLAN'); assert.equal(summary.failureCause, 'UNKNOWN')
  assert.equal(summary.responseBody, 'SUCCEEDED'); assert.equal(summary.httpStatus, 200)
  const snapshot = JSON.stringify(production), before = await f.bootstrap.query()
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  f.bootstrap.cancel(); f.input.emit('close')
  const later = await f.bootstrap.query()
  assert.equal(later!.run!.observation.planParseCause, cause)
  assert.deepEqual(later!.run!.observation.ledger, before!.run!.observation.ledger)
  assert.equal(JSON.stringify(production), snapshot); assert.equal(f.sends(), 1)
})

for (const [name, text, cause] of [
  ['natural language', 'ACK', 'MODEL_JSON_INVALID'],
  ['Markdown', '```json\n{}\n```', 'MODEL_JSON_INVALID'],
  ['prefix', 'Here: {}', 'MODEL_JSON_INVALID'], ['suffix', '{} done', 'MODEL_JSON_INVALID'],
  ['invalid', '{broken', 'MODEL_JSON_INVALID'], ['truncated', '{"plan":', 'MODEL_JSON_INVALID'],
  ['multiple objects', '{}{}', 'MODEL_JSON_INVALID'], ['bad escape', '{"x":"\\q"}', 'MODEL_JSON_INVALID'],
  ['null', 'null', 'ENVELOPE_SCHEMA_INVALID'], ['array', '[]', 'ENVELOPE_SCHEMA_INVALID'],
  ['number', '1', 'ENVELOPE_SCHEMA_INVALID'], ['string', '"ACK"', 'ENVELOPE_SCHEMA_INVALID'],
  ['TaskPlan only', '{"schemaVersion":"1.0"}', 'ENVELOPE_SCHEMA_INVALID'],
] as const) test(`contract: model text ${name} is never repaired or retried`, async () => {
  const f = fixture({ source: async (_url, init) => {
    const raw = await response(init).json(); raw.output[0].content[0].text = text
    return new Response(JSON.stringify(raw))
  } })
  const summary = await cliSnapshot(await f.bootstrap.run('LIVE_A_ONE_SHOT'))
  assertOneOfflineAttempt(f, summary); assert.equal(summary.code, 'INVALID_PLAN_ENVELOPE')
  assert.equal(summary.planParseCause, cause); assert.equal(summary.failureStage, 'SUPERVISOR_PLAN')
})

const ackTargetFaults: [string, EnvelopeMutation][] = [
  ['global ACK copied to step', e => { e.plan.steps[0].successCriteria = structuredClone(e.plan.successCriteria) }],
  ...['file_exists', 'file_not_exists', 'text_contains', 'text_not_contains'].flatMap(type => [false, true].map(withTarget => [
    type + (withTarget ? ' with target' : ' without target'),
    (e: Record<string, any>) => { e.plan.steps[0].successCriteria = [{ id: 'c', type, expected: 'ACK', ...(withTarget ? { target: 'ACK' } : {}) }] },
  ] as [string, EnvelopeMutation])),
]
for (const [name, mutate] of ackTargetFaults) test('semantic ACK Bootstrap: ' + name, async context => {
  const original = StaticTaskBudgetAllocation.create
  let allocations = 0
  context.mock.method(StaticTaskBudgetAllocation, 'create', function (this: typeof StaticTaskBudgetAllocation, ...args: Parameters<typeof original>) {
    allocations++; assert.deepEqual(args[0].executorAllocation, createBudgetUsage())
    return original.apply(this, args)
  })
  const f = fixture({ source: async (_url, init) => {
    const raw = await response(init).json(), envelope = JSON.parse(raw.output[0].content[0].text)
    mutate(envelope); raw.output[0].content[0].text = JSON.stringify(envelope)
    return new Response(JSON.stringify(raw))
  } })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary)
  assert.equal(summary.code, 'RESOURCE_TARGET_MISMATCH'); assert.equal(summary.failureStage, 'SUPERVISOR_PLAN')
  assert.equal(summary.planParseCause, 'NOT_OBSERVED'); assert.equal(summary.httpStatus, 200)
  assert.equal(summary.responseBody, 'SUCCEEDED'); assert.equal(summary.underlyingFetch, 'FULFILLED')
  const ledger = production.result!.observation!.ledger
  assert.equal(ledger.consumed.provider_attempts, 1); assert.equal(ledger.consumed.tool_calls, 0)
  assert.equal(ledger.reservations.filter(item => item.operation.kind === 'MODEL_REQUEST').length, 1)
  assert.ok(ledger.reservations.every(item => item.state === 'COMMITTED'))
  assert.equal(allocations, 1)
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  assert.equal(f.sends(), 1); assert.equal(allocations, 1)
})

const bindingFaults: [string, EnvelopeMutation, string][] = [
  ['identity', e => { e.binding.identity.task_id = 'other' }, 'BASELINE_BINDING_MISMATCH'],
  ['baseline revision', e => { e.binding.baselineRevision++ }, 'BASELINE_BINDING_MISMATCH'],
  ['digest', e => { e.binding.authorityDigest = '0'.repeat(64) }, 'BASELINE_BINDING_MISMATCH'],
  ['grant', e => { e.binding.grantId = 'other' }, 'BASELINE_BINDING_MISMATCH'],
  ['resources', e => { e.stepResources[0].resourceIds = ['unapproved'] }, 'RESOURCE_SCOPE_MISMATCH'],
  ['duplicate claims', e => { e.stepResources.push(e.stepResources[0]) }, 'RESOURCE_SCOPE_MISMATCH'],
  ['missing claim', e => { e.stepResources = [] }, 'RESOURCE_SCOPE_MISMATCH'],
  ['unknown tool', e => { e.plan.steps[0].allowedTools = ['shell'] }, 'PLAN_UNKNOWN_TOOL'],
  ['cycle', e => { e.plan.steps[0].dependsOn = ['ack'] }, 'PLAN_DEPENDENCY_CYCLE'],
  ['attempt limit', e => { e.plan.steps[0].maxAttempts = 2 }, 'STEP_ATTEMPT_LIMIT_EXCEEDED'],
  ['step limit', e => { e.plan.steps.push({ ...e.plan.steps[0], id: 'second' }) }, 'PLAN_TOO_MANY_STEPS'],
]
for (const [name, mutate, code] of bindingFaults) test(`contract: semantic ${name} retains its dedicated error`, async () => {
  const f = fixture({ source: async (_url, init) => {
    const raw = await response(init).json(), envelope = JSON.parse(raw.output[0].content[0].text)
    mutate(envelope); raw.output[0].content[0].text = JSON.stringify(envelope)
    return new Response(JSON.stringify(raw))
  } })
  const summary = await cliSnapshot(await f.bootstrap.run('LIVE_A_ONE_SHOT'))
  assertOneOfflineAttempt(f, summary); assert.equal(summary.code, code)
  assert.equal(summary.planParseCause, 'NOT_OBSERVED'); assert.equal(summary.failureStage, 'SUPERVISOR_PLAN')
})


for (const [kind, code] of [
  ['http', 'PROVIDER_HTTP_FAILURE'], ['json', 'RAW_RESPONSE_ENCODING_OR_JSON_INVALID'],
  ['utf8', 'RAW_RESPONSE_ENCODING_OR_JSON_INVALID'], ['empty', 'SUPERVISOR_TEXT_EMPTY'],
  ['whitespace', 'SUPERVISOR_TEXT_EMPTY'], ['no text', 'SUPERVISOR_TEXT_EMPTY'],
  ['refusal', 'SUPERVISOR_TEXT_ONLY_INVALID'], ['incomplete', 'RESPONSES_NOT_COMPLETED'],
  ['model', 'RAW_MODEL_MISMATCH'], ['usage', 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['oversize', 'RAW_RESPONSE_TOO_LARGE'],
] as const) test('contract: protocol ' + kind + ' is not a plan parsing cause', async () => {
  const f = fixture({ source: async (_url, init) => {
    if (kind === 'http') return new Response('OFFLINE_DIAGNOSTIC_PRIVATE', { status: 403 })
    if (kind === 'json') return new Response('{')
    if (kind === 'utf8') return new Response(new Uint8Array([0xc3, 0x28]))
    if (kind === 'oversize') return new Response('x'.repeat(65537))
    const raw = await response(init).json()
    if (kind === 'empty') raw.output = []
    if (kind === 'whitespace') raw.output[0].content[0].text = ' \n\t'
    if (kind === 'no text') raw.output[0].content = []
    if (kind === 'refusal') raw.output[0].content = [{ type: 'refusal', refusal: 'OFFLINE_DIAGNOSTIC_PRIVATE' }]
    if (kind === 'incomplete') raw.status = 'incomplete'
    if (kind === 'model') raw.model = 'unexpected'
    if (kind === 'usage') raw.usage.total_tokens++
    return new Response(JSON.stringify(raw))
  } })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary); assert.equal(summary.code, code)
  assert.equal(summary.planParseCause, 'NOT_OBSERVED'); assert.equal(production.result!.observation!.planParseCause, undefined)
  assert.notEqual(summary.failureStage, 'SUPERVISOR_PLAN')
})

for (const variant of ['split', 'reasoning', 'boundary', 'unicode', 'reversed'] as const) test('contract: valid output framing ' + variant + ' preserves exact text order', async () => {
  const f = fixture({ source: async (_url, init) => {
    const raw = await response(init).json(), envelope = JSON.parse(raw.output[0].content[0].text)
    if (variant === 'unicode') { envelope.plan.assumptions = ['离线 🧪']; envelope.plan.revision = 0 }
    if (variant === 'boundary') { envelope.plan.planId = 'a'.repeat(8192); envelope.plan.assumptions = Array(64).fill('a') }
    const text = JSON.stringify(envelope), parts = [text.slice(0, 19), text.slice(19)]
    raw.output[0].content = (variant === 'reversed' ? parts.reverse() : parts).map(text => ({ type: 'output_text', text }))
    if (variant === 'reasoning') raw.output.unshift({ type: 'reasoning', summary: [] })
    return new Response(JSON.stringify(raw))
  } })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  if (variant === 'reversed') {
    assertOneOfflineAttempt(f, summary); assert.equal(summary.code, 'INVALID_PLAN_ENVELOPE')
    assert.equal(summary.planParseCause, 'MODEL_JSON_INVALID')
  } else {
    assert.equal(summary.code, 'LIVE_A_PROTOCOL_AND_PLAN_ACCEPTED'); assert.equal(summary.planParseCause, 'NOT_OBSERVED')
    assert.equal(summary.planningValidated, true); assert.equal(summary.physicalSends, 1)
    assert.equal(summary.approvalConsumed, true); assert.equal(summary.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
  }
  assert.equal(f.sends(), 1); assert.equal(summary.controlledCalls, 1)
})

for (const timing of ['before parse result', 'after parse result'] as const) test('contract: cancellation ' + timing + ' preserves first diagnosis and snapshots', async context => {
  const f = fixture({ fault: 'plan' }), original = SupervisorPlanningService.prototype.createPlan
  let historical: Awaited<ReturnType<typeof f.bootstrap.query>>, oldJSON = '', commits = 0
  const commit = BudgetManager.prototype.commit
  context.mock.method(BudgetManager.prototype, 'commit', function (this: BudgetManager, ...args: Parameters<typeof commit>) {
    commits++; return commit.apply(this, args)
  })
  context.mock.method(SupervisorPlanningService.prototype, 'createPlan', async function (this: SupervisorPlanningService, ...args: Parameters<typeof original>) {
    const result = await original.apply(this, args)
    historical = await f.bootstrap.query(); oldJSON = JSON.stringify(historical)
    if (timing === 'before parse result') f.signal()
    return result
  })
  const production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary)
  if (timing === 'before parse result') {
    assert.equal(summary.code, 'TASK_CANCELLED'); assert.equal(summary.planParseCause, 'NOT_OBSERVED')
  } else {
    assert.equal(summary.code, 'INVALID_PLAN_ENVELOPE'); assert.equal(summary.planParseCause, 'ENVELOPE_SCHEMA_INVALID')
  }
  const snapshot = JSON.stringify(production), committed = commits
  f.signal(); f.bootstrap.cancel(); f.input.emit('close')
  const later = await f.bootstrap.query()
  assert.equal(later!.run!.observation.planParseCause, production.result!.observation!.planParseCause)
  assert.equal(JSON.stringify(historical!), oldJSON); assert.equal(JSON.stringify(production), snapshot)
  assert.equal(commits, committed); assert.equal(f.sends(), 1)
})


test('contract: Admission independently filters unexpected service parsing causes', async context => {
  const original = SupervisorPlanningService.prototype.createPlan
  const hostile = { toString() { assert.fail('coercion forbidden') }, toJSON() { assert.fail('serialization forbidden') }, message: 'OFFLINE_DIAGNOSTIC_PRIVATE' }
  let cause: unknown
  context.mock.method(SupervisorPlanningService.prototype, 'createPlan', async function (this: SupervisorPlanningService, ...args: Parameters<typeof original>) {
    const result = await original.apply(this, args)
    assert.ok(!result.ok)
    return { ...result, planParseCause: cause } as typeof result
  })
  for (cause of [undefined, 'UNKNOWN', 'MODEL_JSON_INVALID_suffix', hostile]) {
    const f = fixture({ fault: 'plan' }), production = await f.bootstrap.run('LIVE_A_ONE_SHOT')
    const summary = await cliSnapshot(production)
    assertOneOfflineAttempt(f, summary)
    assert.equal(summary.code, 'INVALID_PLAN_ENVELOPE'); assert.equal(summary.planParseCause, 'UNKNOWN')
    assert.equal(production.result!.observation!.planParseCause, 'UNKNOWN')
    assert.ok(!JSON.stringify(production).includes('OFFLINE_DIAGNOSTIC_PRIVATE'))
  }
})

for (const kind of ['MODEL_JSON_INVALID', 'ENVELOPE_SCHEMA_INVALID', 'TASKPLAN_PARSE_INVALID',
  'unknown', 'prefix', 'suffix', 'boxed', 'array', 'object', 'toString', 'valueOf', 'toJSON',
  'missing', 'getter', 'proxy', 'side-effect'] as const) test('P2 isolation: Admission ' + kind, async context => {
  const original = SupervisorPlanningService.prototype.createPlan
  let reads = 0, conversions = 0, subsequentReads = 0, calls = 0, commits = 0
  const commit = BudgetManager.prototype.commit
  context.mock.method(BudgetManager.prototype, 'commit', function (this: BudgetManager, ...args: Parameters<typeof commit>) {
    commits++; return commit.apply(this, args)
  })
  const privateError = Object.assign(Error('OFFLINE_DIAGNOSTIC_PRIVATE'), {
    stack: 'OFFLINE_DIAGNOSTIC_PRIVATE', cause: 'OFFLINE_DIAGNOSTIC_PRIVATE' })
  context.mock.method(SupervisorPlanningService.prototype, 'createPlan', async function (this: SupervisorPlanningService, ...args: Parameters<typeof original>) {
    calls++
    const result = await original.apply(this, args)
    assert.ok(!result.ok)
    const value = { ...result }
    delete value.planParseCause
    if (kind === 'missing') return value
    if (kind === 'proxy') return new Proxy(value, { get(target, key, receiver) {
      if (key === 'planParseCause') { reads++; throw privateError }
      return Reflect.get(target, key, receiver)
    } })
    if (kind === 'getter' || kind === 'side-effect') return Object.defineProperty(value, 'planParseCause', { get() {
      reads++
      if (kind === 'getter') throw privateError
      // Optional diagnostics must not force a second read of authoritative service properties.
      for (const key of ['ok', 'stage', 'code']) Object.defineProperty(value, key, { get() { subsequentReads++; throw privateError } })
      return 'UNKNOWN'
    } })
    const causes: Record<string, unknown> = { unknown: 'invalid', prefix: 'xMODEL_JSON_INVALID', suffix: 'MODEL_JSON_INVALIDx',
      boxed: new String('MODEL_JSON_INVALID'), array: ['MODEL_JSON_INVALID'], object: {} }
    const cause = ['toString', 'valueOf', 'toJSON'].includes(kind)
      ? { [kind]() { conversions++; throw privateError } } : causes[kind] ?? kind
    return { ...value, planParseCause: cause } as typeof result
  })
  const f = fixture({ fault: 'plan' }), production = await f.bootstrap.run('LIVE_A_ONE_SHOT'), summary = await cliSnapshot(production)
  assertOneOfflineAttempt(f, summary)
  const expected = ['MODEL_JSON_INVALID', 'ENVELOPE_SCHEMA_INVALID', 'TASKPLAN_PARSE_INVALID'].includes(kind) ? kind : 'UNKNOWN'
  assert.equal(summary.code, 'INVALID_PLAN_ENVELOPE'); assert.equal(summary.failureStage, 'SUPERVISOR_PLAN')
  assert.equal(summary.failureCause, 'UNKNOWN'); assert.equal(summary.planParseCause, expected)
  assert.equal(production.result!.observation!.planParseCause, expected)
  assert.equal(conversions, 0); assert.equal(subsequentReads, 0); assert.equal(calls, 1)
  assert.equal(reads, ['getter', 'proxy', 'side-effect'].includes(kind) ? 1 : 0)
  const frozen = JSON.stringify(production), settled = commits
  assert.ok(settled > 0); assert.ok(Object.isFrozen(production.result!.observation))
  f.bootstrap.cancel(); f.signal(); f.input.emit('close')
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
  const later = await f.bootstrap.query()
  assert.equal(JSON.stringify(production), frozen); assert.equal(later!.run!.observation.planParseCause, expected)
  assert.equal(commits, settled); assert.equal(calls, 1); assert.equal(f.sends(), 1)
})

for (const timing of ['before-result', 'inside-getter', 'after-seal', 'late-after-seal', 'settlement'] as const) test('P2 isolation: cancellation and sealing ' + timing, async context => {
  const original = SupervisorPlanningService.prototype.createPlan, commit = BudgetManager.prototype.commit
  const getLedger = BudgetManager.prototype.getLedgerSnapshot
  const f = fixture({ fault: 'plan' })
  let reads = 0, commits = 0, cancelled = false
  let historical: Awaited<ReturnType<typeof f.bootstrap.query>>, history = ''
  let entered!: () => void, release!: () => void, returned!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const finished = new Promise<void>(resolve => { returned = resolve })
  context.mock.method(BudgetManager.prototype, 'commit', function (this: BudgetManager, ...args: Parameters<typeof commit>) {
    commits++; return commit.apply(this, args)
  })
  context.mock.method(BudgetManager.prototype, 'getLedgerSnapshot', async function (this: BudgetManager) {
    if (timing === 'settlement' && reads && !cancelled) { cancelled = true; f.signal() }
    return getLedger.call(this)
  })
  context.mock.method(SupervisorPlanningService.prototype, 'createPlan', async function (this: SupervisorPlanningService, ...args: Parameters<typeof original>) {
    const result = await original.apply(this, args)
    assert.ok(!result.ok)
    historical = await f.bootstrap.query(); history = JSON.stringify(historical)
    const value = Object.defineProperty({ ...result }, 'planParseCause', { get() {
      reads++
      if (timing === 'inside-getter') f.signal()
      throw Object.assign(Error('OFFLINE_DIAGNOSTIC_PRIVATE'), { stack: 'OFFLINE_DIAGNOSTIC_PRIVATE' })
    } })
    if (timing === 'before-result') f.signal()
    if (timing === 'late-after-seal') { entered(); await gate }
    returned()
    return value
  })
  const pending = f.bootstrap.run('LIVE_A_ONE_SHOT')
  if (timing === 'late-after-seal') { await ready; f.signal() }
  const production = await pending, summary = await cliSnapshot(production)
  if (timing === 'late-after-seal') {
    // Processing deliberately exceeds the settlement wait. Preserve the original uncertainty snapshot.
    assert.equal(summary.accounting, 'ACCOUNTING_UNCERTAIN')
    assert.equal(summary.approvalConsumed, true); assert.equal(summary.licenseState, 'CONSUMED')
    assert.equal(summary.controlledCalls, 1); assert.equal(summary.nativeFetchInvoked, true)
    assert.equal(summary.physicalSends, 1); assert.equal(summary.planningValidated, false)
    assert.equal(summary.remote, 'REMOTE_COMPLETION_UNKNOWN'); assert.equal(summary.exitCode, 1)
    assert.equal(f.reads(), 1); assert.equal(f.sends(), 1)
    const models = production.result!.observation!.ledger.reservations.filter(r => r.operation.kind === 'MODEL_REQUEST')
    assert.equal(models.length, 1); assert.equal(models[0].state, 'COMMITTED')
  } else assertOneOfflineAttempt(f, summary)
  const cancelledFirst = ['before-result', 'inside-getter', 'late-after-seal'].includes(timing)
  assert.equal(summary.code, cancelledFirst || timing === 'settlement' ? 'TASK_CANCELLED' : 'INVALID_PLAN_ENVELOPE')
  assert.equal(summary.planParseCause, cancelledFirst ? 'NOT_OBSERVED' : 'UNKNOWN')
  assert.equal(reads, ['before-result', 'late-after-seal'].includes(timing) ? 0 : 1)
  if (timing === 'inside-getter') assert.equal(summary.failureCause, 'TASK_CANCELLED')
  if (timing === 'settlement') { assert.equal(summary.failureStage, 'SUPERVISOR_PLAN'); assert.equal(summary.failureCause, 'UNKNOWN') }
  const snapshot = JSON.stringify(production), settled = commits
  if (timing === 'late-after-seal') { release(); await finished; await new Promise<void>(resolve => setImmediate(resolve)) }
  f.signal(); f.bootstrap.cancel(); f.input.emit('close')
  const later = await f.bootstrap.query()
  assert.equal(JSON.stringify(production), snapshot); assert.equal(JSON.stringify(historical), history)
  assert.equal(later!.run!.observation.planParseCause, production.result!.observation!.planParseCause)
  assert.deepEqual(later!.run!.observation.failure, production.result!.observation!.failure)
  if (timing === 'late-after-seal') {
    assert.equal(later!.run!.observation.accounting, 'BUDGET_SETTLEMENT_COMPLETED')
    assert.equal(reads, 0)
  }
  assert.ok(!snapshot.includes('OFFLINE_DIAGNOSTIC_PRIVATE')); assert.ok(!snapshot.includes('OFFLINE_BOOTSTRAP_KEY'))
  assert.equal(commits, settled); assert.equal(f.sends(), 1)
  assert.equal((await f.bootstrap.run('LIVE_A_ONE_SHOT')).status, 'BLOCKED')
})
