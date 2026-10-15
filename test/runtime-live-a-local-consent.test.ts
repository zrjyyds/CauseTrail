import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createAuthorizedLiveAHost } from '../src/multi-agent/live-a-transport-admission.js'
import { createLiveALocalConsent, liveADisplayDigest, renderLiveADisclosure, type LiveATerminalPort } from '../src/multi-agent/live-a-local-consent.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import type { LiveAUserAuthorizationSource } from '../src/multi-agent/live-a-user-authorization.js'

test('close: immediate rejection is handled without a process-level listener or sensitive stderr', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { createLiveALocalConsent } from ${JSON.stringify(new URL('../src/multi-agent/live-a-local-consent.ts', import.meta.url).href)};
    let closes = 0;
    const authority = createLiveALocalConsent({ clock: () => new Date(), entropy: () => 'unused_entropy_12345', terminal: {
      open: async () => 'NON_INTERACTIVE', present: async () => ({ kind: 'FAILED' }), read: async () => ({ kind: 'EOF' }),
      close: async () => { closes++; throw new Error('OFFLINE_CLOSE_SECRET Authorization: Bearer OFFLINE_CLOSE_ONLY'); }
    } });
    authority.cancel(); authority.seal(); authority.revoke();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closes, 1); assert.equal(authority.snapshot().state, 'CANCELLED');
    assert.equal(authority.snapshot().consumed, false);
  `
  const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
    new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
  { input: script, encoding: 'utf8', timeout: 10000, cwd: new URL('../', import.meta.url) })
  assert.equal(result.error, undefined, 'isolated close diagnostic must complete')
  assert.equal(result.status, 0, 'close rejection must not terminate the isolated process')
  assert.equal(result.stderr, '', 'close failure must not be written to stderr')
  assert.equal(result.stdout, '', 'close failure must not be written to stdout')
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

function assertIsolatedClose(script: string): void {
  const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
    new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
  { input: script, encoding: 'utf8', timeout: 10000, cwd: new URL('../', import.meta.url) })
  assert.equal(result.error, undefined, 'isolated cleanup must finish without waiting for the terminal')
  assert.equal(result.status, 0, 'isolated cleanup assertions and strict rejection checks must pass')
  assert.equal(result.stderr, '', 'cleanup must not expose raw errors on stderr')
  assert.equal(result.stdout, '', 'cleanup must not expose raw errors on stdout')
}

for (const [mode, lifecycle] of [
  ['void', 'cancel-dispose'], ['throw', 'cancel-dispose'], ['pending', 'cancel-dispose'],
  ['fulfilled', 'cancel-dispose'], ['late-reject', 'cancel-dispose'],
  ['then-getter', 'cancel-dispose'], ['then-reject', 'cancel-dispose'],
  ['late-reject', 'dispose-cancel'], ['late-reject', 'confirm-failure'],
  ['late-reject', 'timeout'], ['late-reject', 'success'], ['late-reject', 'late-input'],
] as const) {
  test(`close: ${mode} during ${lifecycle} is bounded, idempotent and cannot restore authorization`, () => {
    assertIsolatedClose(`
      import assert from 'node:assert/strict';
      import { createLiveAHostComposition } from ${JSON.stringify(new URL('../src/multi-agent/live-a-host-composition.ts', import.meta.url).href)};
      import { liveADisplayDigest } from ${JSON.stringify(new URL('../src/multi-agent/live-a-local-consent.ts', import.meta.url).href)};
      const mode = ${JSON.stringify(mode)}, lifecycle = ${JSON.stringify(lifecycle)};
      const secret = 'OFFLINE_CLOSE_SECRET Authorization: Bearer OFFLINE_CLOSE_ONLY';
      let settleClose, rejectClose, releaseRead, enteredRead, view = '', closes = 0, sends = 0, reads = 0, elapsed = 0;
      const waitingRead = new Promise(resolve => { enteredRead = resolve; });
      const closing = new Promise((resolve, reject) => { settleClose = resolve; rejectClose = reject; });
      const terminal = {
        open: async () => 'INTERACTIVE',
        present: async text => { view = text; return { kind: 'DISPLAYED', digest: liveADisplayDigest(text), utf8Bytes: Buffer.byteLength(text) }; },
        read: async () => {
          if (lifecycle === 'confirm-failure') return { kind: 'EOF' };
          if (lifecycle === 'late-input') { enteredRead(); return new Promise(resolve => { releaseRead = resolve; }); }
          return { kind: 'LINE', line: view.match(/Confirm once: (.*)\\n$/)[1] };
        },
        close: () => {
          closes++;
          if (mode === 'void') return;
          if (mode === 'throw') throw new Error(secret);
          if (mode === 'then-getter') return { get then() { throw new Error(secret); } };
          if (mode === 'then-reject') return { then(_resolve, reject) { reject(new Error(secret)); } };
          return closing;
        }
      };
      function response(init) {
        const payload = JSON.parse(init.body), { task, binding } = JSON.parse(payload.input[1].content);
        const plan = { schemaVersion: '1.0', planId: 'close-offline-plan', objective: task.objective, assumptions: [],
          constraints: task.requiredConstraints, successCriteria: task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
          steps: [{ id: 'ack', title: 'Acknowledge', description: 'Propose ACK', dependsOn: [], allowedTools: ['none'], expectedInputs: [],
            expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }] };
        return new Response(JSON.stringify({ model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: JSON.stringify({ binding, plan, stepResources: [{ stepId: 'ack', resourceIds: [] }] }) }] }],
          usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200 } }));
      }
      const root = createLiveAHostComposition({ terminal, entropy: () => 'close_deterministic_challenge_123',
        time: { wallTime: () => Date.now(), monotonicTime: () => elapsed },
        readCredential: () => { reads++; return 'OFFLINE_ROOT_CLOSE_ONLY'; },
        fetchImpl: (_url, init) => { sends++; return Promise.resolve(response(init)); } });
      let outcome;
      if (lifecycle === 'late-input') {
        const confirming = root.prepareAndConfirm(); await waitingRead;
        root.dispose(); root.cancel();
        rejectClose(new Error(secret));
        releaseRead({ kind: 'LINE', line: view.match(/Confirm once: (.*)\\n$/)[1] });
        outcome = await confirming; assert.equal(outcome.status, 'BLOCKED');
      } else {
        const preparation = await root.prepareAndConfirm();
        assert.equal(preparation.status, lifecycle === 'confirm-failure' ? 'BLOCKED' : 'APPROVED');
        if (lifecycle === 'success') { outcome = await root.execute(); assert.equal(outcome.status, 'COMPLETED'); }
        if (lifecycle === 'timeout') { elapsed = 180000; outcome = await root.execute(); assert.equal(outcome.status, 'BLOCKED'); }
        if (lifecycle === 'dispose-cancel') { root.dispose(); root.cancel(); }
        else { root.cancel(); root.dispose(); }
      }
      assert.equal(closes, 1);
      const before = await root.query(), serialized = JSON.stringify({ before, outcome });
      assert.equal(before.authorization.listenerCount, 0);
      assert.ok(!serialized.includes(secret));
      if (mode === 'late-reject' && lifecycle !== 'late-input') rejectClose(new Error(secret));
      if (mode === 'fulfilled') settleClose();
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(JSON.stringify({ before, outcome }), serialized);
      assert.deepEqual((await root.query()).authorization, before.authorization);
      assert.equal((await root.execute()).status, 'BLOCKED');
      assert.equal((await root.prepareAndConfirm()).status, 'BLOCKED');
      root.dispose(); root.cancel(); assert.equal(closes, 1);
      assert.equal(reads, lifecycle === 'success' ? 1 : 0);
      assert.equal(sends, lifecycle === 'success' ? 1 : 0);
      assert.equal(before.authorization.consumed, lifecycle === 'success');
    `)
  })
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

test('close: synchronous cleanup reentry through end and seal cannot invoke close again', async () => {
  let calls = 0
  const f = fixture({ close: () => { calls++; f.authority.cancel(); f.authority.seal(); f.authority.revoke() } })
  await f.authority.confirm()
  f.authority.cancel(); f.authority.seal(); f.authority.revoke()
  assert.equal(calls, 1); assert.equal(f.authority.snapshot().state, 'CANCELLED')
  assert.equal(f.authority.snapshot().consumed, false)
})

test('close: expiry clears subscribers and late rejection cannot alter the terminal snapshot', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  let rejectClose!: (error: Error) => void, calls = 0, notifications = 0
  const pending = new Promise<void>((_resolve, reject) => { rejectClose = reject })
  const f = fixture({ close: () => { calls++; return pending } })
  await f.authority.confirm()
  f.authority.source.subscribe(f.intent.intentId, () => { notifications++ })
  f.advance(180000); context.mock.timers.tick(180000)
  const snapshot = f.authority.snapshot()
  assert.equal(snapshot.state, 'EXPIRED'); assert.equal(snapshot.listenerCount, 0)
  assert.equal(notifications, 1); assert.equal(calls, 1)
  rejectClose(new Error('OFFLINE_CLOSE_EXPIRY_ONLY'))
  await new Promise<void>(resolve => setImmediate(resolve))
  f.authority.cancel(); f.authority.seal(); f.authority.revoke()
  assert.deepEqual(f.authority.snapshot(), snapshot); assert.equal(calls, 1)
})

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
