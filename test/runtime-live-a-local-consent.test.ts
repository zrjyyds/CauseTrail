import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuthorizedLiveAHost } from '../src/multi-agent/live-a-transport-admission.js'
import { createLiveALocalConsent, liveADisplayDigest, renderLiveADisclosure, type LiveATerminalPort } from '../src/multi-agent/live-a-local-consent.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import type { LiveAUserAuthorizationSource } from '../src/multi-agent/live-a-user-authorization.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
function fixture(change: Partial<LiveATerminalPort> = {}) {
  let elapsed = 0, view = '', reads = 0, closes = 0
  const clock = () => new Date(Date.parse('2026-10-15T00:00:00.000Z') + elapsed)
  const host = createAuthorizedLiveAHost({ clock, authorizationSource: { readCurrent: () => undefined, consume: () => false, subscribe: () => () => {} },
    credentialResolver: () => assert.fail('no credential access in prepare'), dispatchFetch: () => assert.fail('no transport in prepare') })
  const intent = host.prepareLiveAIntent(), disclosure = host.describeLiveAIntent(intent)
  host.revoke(intent)
  const terminal: LiveATerminalPort = {
    open: async () => 'INTERACTIVE',
    present: async text => { view = text; return { kind: 'DISPLAYED', digest: liveADisplayDigest(text), utf8Bytes: Buffer.byteLength(text) } },
    read: async () => { reads++; return { kind: 'LINE', line: view.match(/Confirm once: (.*)\n$/)![1] } },
    close: () => { closes++ }, ...change,
  }
  const authority = createLiveALocalConsent({ terminal, entropy: () => 'deterministic_challenge_123', clock })
  authority.register(disclosure)
  return { authority, disclosure, intent, host, view: () => view, reads: () => reads, closes: () => closes, advance: (ms: number) => { elapsed += ms } }
}

test('disclosure: original bytes, prompt and nested snapshots remain frozen and owner bound', () => {
  const f = fixture(), { disclosure: d, intent } = f
  assert.equal(d.intent, intent); assert.equal(liveADisplayDigest(d.exactRequestBody), intent.requestPayloadDigest)
  assert.equal(sha256Canonical(JSON.parse(d.exactRequestBody)), intent.requestConstraintsDigest)
  assert.equal(sha256Canonical(d.completePrompt), intent.completePromptDigest)
  assert.equal(f.host.describeLiveAIntent(intent).exactRequestBody, d.exactRequestBody)
  assert.ok(Object.isFrozen(d) && Object.isFrozen(d.completePrompt) && Object.isFrozen(d.completePrompt[0]))
  for (const copy of [{ ...intent }, JSON.parse(JSON.stringify(intent)), Object.create(intent)]) assert.throws(() => f.host.describeLiveAIntent(copy))
  f.authority.revoke()
})
test('display: ANSI, bidi and controls are reversible ASCII data, never terminal commands', () => {
  const f = fixture(), d = f.disclosure
  const body = JSON.parse(d.exactRequestBody)
  body.input[0].content += '\u001b[2J\r\b\u202e\u4e2d'
  const exactRequestBody = JSON.stringify(body)
  const { intentDigest: _old, ...fields } = { ...d.intent, completePromptDigest: sha256Canonical(body.input),
    requestPayloadDigest: liveADisplayDigest(exactRequestBody), requestConstraintsDigest: sha256Canonical(body) }
  const synthetic = { ...d, intent: { ...fields, intentDigest: sha256Canonical(fields) }, exactRequestBody, completePrompt: body.input }
  const view = renderLiveADisclosure(synthetic, 'deterministic_challenge_123')
  assert.ok(!/[^\x20-\x7e\n]/.test(view)); assert.ok(!view.includes('\u001b'))
  const restored = JSON.parse(view.slice(view.indexOf('{'), view.lastIndexOf('\nConfirm once:')))
  assert.equal(restored.exactRequestBody, exactRequestBody); assert.deepEqual(restored.completePrompt, body.input)
  f.authority.revoke()
})
test('authority: full display precedes one input; synchronous consume has no subscriber callbacks', async () => {
  const f = fixture()
  assert.equal(f.authority.source.readCurrent(f.intent.intentId), undefined)
  assert.equal(await f.authority.confirm(), true); assert.equal(f.reads(), 1)
  assert.ok(f.view().includes(f.intent.intentDigest) && f.view().includes('costWarning'))
  let notifications = 0
  const detach = f.authority.source.subscribe(f.intent.intentId, () => { notifications++ })
  const approval = f.authority.source.readCurrent(f.intent.intentId)!
  const result = f.authority.source.consume(approval)
  assert.equal(result, true); assert.equal(typeof result, 'boolean'); assert.equal(notifications, 0)
  assert.equal(f.authority.source.readCurrent(f.intent.intentId)!.consumedState, 'CONSUMED')
  assert.equal(f.authority.source.consume(approval), false)
  f.authority.revoke(); assert.equal(notifications, 1); assert.equal(f.authority.snapshot().consumed, true)
  detach(); detach(); assert.equal(f.authority.snapshot().listenerCount, 0); assert.equal(f.closes(), 1)
})
for (const fault of ['non-interactive', 'display-failed', 'truncated', 'digest', 'length', 'display-throw', 'eof', 'cancel', 'wrong', 'old', 'boolean', 'json', 'read-throw'] as const) {
  test(`interaction: ${fault} cannot create approval`, async () => {
    let reads = 0
    const change: { -readonly [K in keyof LiveATerminalPort]?: LiveATerminalPort[K] } = { read: async () => {
      reads++
      if (fault === 'read-throw') throw new Error('PRIVATE_PORT_ERROR')
      if (fault === 'eof') return { kind: 'EOF' }
      if (fault === 'cancel') return { kind: 'CANCEL' }
      return { kind: 'LINE', line: fault === 'boolean' ? 'true' : fault === 'json' ? '{"approved":true}' : 'APPROVE LIVE-A other-intent stale_challenge_123' }
    } }
    if (fault === 'non-interactive') change.open = async () => 'NON_INTERACTIVE'
    if (['display-failed', 'truncated', 'digest', 'length', 'display-throw'].includes(fault)) change.present = async text => {
      if (fault === 'display-throw') throw new Error('PRIVATE_PORT_ERROR')
      if (fault === 'display-failed' || fault === 'truncated') return { kind: fault === 'truncated' ? 'TRUNCATED' : 'FAILED' }
      return { kind: 'DISPLAYED', digest: fault === 'digest' ? 'wrong' : liveADisplayDigest(text), utf8Bytes: fault === 'length' ? 1 : Buffer.byteLength(text) }
    }
    const f = fixture(change)
    assert.equal(await f.authority.confirm(), false); assert.equal(f.authority.source.readCurrent(f.intent.intentId), undefined)
    assert.equal(await f.authority.confirm(), false); assert.equal(f.closes(), 1)
    if (['non-interactive', 'display-failed', 'truncated', 'digest', 'length', 'display-throw'].includes(fault)) assert.equal(reads, 0)
  })
}
test('interaction: old session confirmation cannot approve a new intent', async () => {
  const first = fixture(); assert.equal(await first.authority.confirm(), true)
  const old = first.view().match(/Confirm once: (.*)\n$/)![1]
  first.authority.revoke()
  const second = fixture({ read: async () => ({ kind: 'LINE', line: old }) })
  assert.equal(await second.authority.confirm(), false)
  assert.equal(second.authority.source.readCurrent(second.intent.intentId), undefined)
})
test('interaction: cancellation bounds a noncooperative display and ignores its late receipt', async () => {
  const entered = deferred<void>(), release = deferred<Awaited<ReturnType<LiveATerminalPort['present']>>>()
  const f = fixture({ present: () => { entered.resolve(); return release.promise } })
  const running = f.authority.confirm(); await entered.promise; f.authority.cancel()
  assert.equal(await running, false); assert.equal(f.reads(), 0)
  release.resolve({ kind: 'DISPLAYED', digest: 'late', utf8Bytes: 1 }); await Promise.resolve()
  assert.equal(f.authority.source.readCurrent(f.intent.intentId), undefined)
})
test('authority: confirmation timeout is terminal and cannot be rolled back', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = deferred<void>()
  const f = fixture({ read: () => { entered.resolve(); return new Promise(() => {}) } })
  const running = f.authority.confirm(); await entered.promise
  f.advance(180000); context.mock.timers.tick(180000)
  assert.equal(await running, false); f.advance(-180000)
  assert.equal(await f.authority.confirm(), false); assert.equal(f.authority.snapshot().state, 'EXPIRED')
})
test('authority: reads are pure, expiry at consumption is fail closed without callbacks', async () => {
  const f = fixture(); assert.equal(await f.authority.confirm(), true)
  const approval = f.authority.source.readCurrent(f.intent.intentId)!
  let callbacks = 0
  const detach = f.authority.source.subscribe(f.intent.intentId, () => { callbacks++ })
  f.advance(180000)
  assert.equal(f.authority.source.readCurrent(f.intent.intentId), approval)
  assert.equal(f.authority.snapshot().state, 'APPROVED')
  assert.equal(f.authority.source.consume(approval), false); assert.equal(callbacks, 0)
  f.advance(-180000); assert.equal(f.authority.source.consume(approval), false)
  detach(); f.authority.cancel()
})
test('authority: foreign expected fields and caller booleans do not change approved state', async () => {
  const f = fixture(); assert.equal(await f.authority.confirm(), true)
  const approval = f.authority.source.readCurrent(f.intent.intentId)!
  for (const field of ['intentId', 'taskId', 'runId', 'intentDigest', 'approvedScope', 'authorizationGeneration']) {
    assert.equal(f.authority.source.consume({ ...approval, [field]: 'forged' } as unknown as typeof approval), false)
  }
  assert.equal(f.authority.snapshot().state, 'APPROVED'); assert.equal('approve' in f.authority, false)
  f.authority.revoke(); assert.equal(f.authority.source.consume(approval), false)
})
test('disclosure: digest or prompt replacement is rejected before input', () => {
  const f = fixture()
  assert.throws(() => renderLiveADisclosure({ ...f.disclosure, exactRequestBody: f.disclosure.exactRequestBody + ' ' }, 'deterministic_challenge_123'))
  assert.throws(() => renderLiveADisclosure({ ...f.disclosure, completePrompt: [] }, 'deterministic_challenge_123'))
  f.authority.revoke()
})
test('authority: an expired approved session closes its port and removes subscribers', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture(); await f.authority.confirm()
  let notified = 0
  f.authority.source.subscribe(f.intent.intentId, () => { notified++ })
  f.advance(180000); context.mock.timers.tick(180000)
  assert.equal(f.closes(), 1); assert.equal(notified, 1); assert.equal(f.authority.snapshot().listenerCount, 0)
  f.authority.revoke(); assert.equal(f.closes(), 1)
})
test('authority: expiry within consume invokes neither abort listeners, subscribers nor port cleanup', async () => {
  let aborts = 0
  const f = fixture({ open: async signal => { signal.addEventListener('abort', () => { aborts++ }); return 'INTERACTIVE' } })
  await f.authority.confirm()
  let subscribers = 0
  const detach = f.authority.source.subscribe(f.intent.intentId, () => { subscribers++ })
  const approval = f.authority.source.readCurrent(f.intent.intentId)!
  f.advance(180000)
  assert.equal(f.authority.source.consume(approval), false)
  assert.equal(aborts, 0); assert.equal(subscribers, 0); assert.equal(f.closes(), 0)
  detach(); f.authority.seal(); assert.equal(f.closes(), 1)
})
test('interaction: cancellation from an input getter cannot resurrect approval', async () => {
  const f = fixture({ read: async () => ({ kind: 'LINE', get line() {
    f.authority.cancel(); return f.view().match(/Confirm once: (.*)\n$/)![1]
  } }) })
  assert.equal(await f.authority.confirm(), false); assert.equal(f.authority.source.readCurrent(f.intent.intentId), undefined)
})
test('interaction: less than a full HTTP window at confirmation requires a new intent', async () => {
  const f = fixture({ read: async () => { f.advance(160001); return { kind: 'LINE', line: f.view().match(/Confirm once: (.*)\n$/)![1] } } })
  assert.equal(await f.authority.confirm(), false); assert.equal(f.authority.source.readCurrent(f.intent.intentId), undefined)
})
test('authority: local consumption followed by a wrapper exception stays consumed and blocks replay', async () => {
  let view = '', sends = 0
  const local = createLiveALocalConsent({ clock: () => new Date(), entropy: () => 'local_fault_challenge_123', terminal: {
    open: async () => 'INTERACTIVE',
    present: async text => { view = text; return { kind: 'DISPLAYED', digest: liveADisplayDigest(text), utf8Bytes: Buffer.byteLength(text) } },
    read: async () => ({ kind: 'LINE', line: view.match(/Confirm once: (.*)\n$/)![1] }), close: () => {},
  } })
  const source: LiveAUserAuthorizationSource = { readCurrent: local.source.readCurrent, subscribe: local.source.subscribe,
    consume: expected => { assert.equal(local.source.consume(expected), true); throw new Error('PRIVATE_CONSUME_FAULT') } }
  const host = createAuthorizedLiveAHost({ authorizationSource: source, credentialResolver: () => 'OFFLINE_LOCAL_SECRET',
    dispatchFetch: async () => { sends++; return new Response('must not send') } })
  const intent = host.prepareLiveAIntent()
  local.register(host.describeLiveAIntent(intent)); assert.equal(await local.confirm(), true)
  assert.equal((await host.activateApprovedLiveA({ intent })).status, 'BLOCKED')
  const query = await host.query(intent)
  assert.equal(local.snapshot().consumed, true)
  assert.equal(local.source.readCurrent(intent.intentId)!.consumedState, 'CONSUMED')
  assert.equal(query.userAuthorization.consumption, 'UNKNOWN'); assert.equal(query.license.state, 'REVOKED')
  assert.equal((await host.activateApprovedLiveA({ intent })).status, 'BLOCKED'); assert.equal(sends, 0)
  assert.ok(!JSON.stringify(query).includes('PRIVATE_CONSUME_FAULT')); local.seal()
})
