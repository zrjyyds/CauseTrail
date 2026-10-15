import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAuthorizedLiveAHost, createTrustedLiveAHost, runLiveAOneShot } from '../src/multi-agent/live-a-transport-admission.js'
import { createLiveAControlledTransport } from '../src/multi-agent/live-a-controlled-transport.js'

function fixture(source: typeof fetch = () => Promise.resolve(new Response('offline response'))) {
  const host = createAuthorizedLiveAHost({ authorizationSource: { readCurrent: () => undefined, consume: () => false, subscribe: () => () => {} },
    credentialResolver: () => assert.fail('must not resolve'), dispatchFetch: () => assert.fail('must not send') })
  const intent = host.prepareLiveAIntent(), disclosure = host.describeLiveAIntent(intent)
  host.revoke(intent)
  const scope = Object.freeze({}), controller = new AbortController()
  let phase: 'INACTIVE' | 'APPROVED' | 'CONSUMED' = 'INACTIVE', sends = 0, reads = 0, bindingScope = scope
  const adapter = createLiveAControlledTransport({ scope, clock: () => new Date(),
    fetchImpl: (url, init) => { sends++; return source(url, init) },
    readCredential: () => { reads++; return 'OFFLINE_TRANSPORT_SECRET' },
    binding: () => ({ scope: bindingScope, disclosure, signal: controller.signal,
      assertCredential: () => assert.equal(phase, 'APPROVED'), assertDispatch: () => assert.equal(phase, 'CONSUMED') }) })
  const init = () => ({ method: 'POST', redirect: 'error' as const, body: disclosure.exactRequestBody,
    headers: { 'content-type': 'application/json', authorization: 'Bearer OFFLINE_TRANSPORT_SECRET' }, signal: controller.signal })
  const approve = () => { phase = 'APPROVED'; adapter.resolve(intent.credentialRef) }
  return { adapter, disclosure, intent, controller, scope, init, approve, consume: () => { phase = 'CONSUMED' },
    wrongScope: () => { bindingScope = Object.freeze({}) }, sends: () => sends, reads: () => reads }
}
test('transport: captured callbacks before approval cannot read a credential or reach injected Fetch', () => {
  const f = fixture()
  assert.throws(() => f.adapter.resolve(f.intent.credentialRef))
  assert.throws(() => f.adapter.dispatch(f.intent.url, f.init()))
  assert.equal(f.reads(), 0); assert.equal(f.sends(), 0); f.adapter.dispose()
})
test('transport: approval alone does not authorize physical dispatch', () => {
  const f = fixture(); f.approve()
  assert.throws(() => f.adapter.dispatch(f.intent.url, f.init()))
  assert.equal(f.reads(), 1); assert.equal(f.sends(), 0)
  f.consume(); assert.throws(() => f.adapter.dispatch(f.intent.url, f.init()))
  f.adapter.dispose()
})
for (const fault of ['url', 'method', 'redirect', 'body', 'header', 'extra-header', 'signal', 'scope'] as const) test(`transport: ${fault} is rejected even after consent consumption`, () => {
  const f = fixture(); f.approve(); f.consume()
  let url = f.intent.url
  const init: RequestInit = f.init()
  if (fault === 'url') url += '?other=1'
  if (fault === 'method') init.method = 'GET'
  if (fault === 'redirect') init.redirect = 'follow'
  if (fault === 'body') init.body = String(init.body) + ' '
  if (fault === 'header') init.headers = { authorization: 'Bearer forged' }
  if (fault === 'extra-header') init.headers = { ...f.init().headers, 'x-private': 'extra' }
  if (fault === 'signal') f.controller.abort()
  if (fault === 'scope') f.wrongScope()
  assert.throws(() => f.adapter.dispatch(url, init)); assert.equal(f.sends(), 0)
  assert.throws(() => f.adapter.dispatch(f.intent.url, f.init())); f.adapter.dispose()
})
for (const mode of ['resolve', 'reject', 'throw'] as const) test(`transport: ${mode} retains original synchronous/Promise semantics and never unlocks`, async () => {
  const promise = mode === 'resolve' ? Promise.resolve(new Response('offline response')) : mode === 'reject' ? Promise.reject(new Error('offline rejection')) : undefined
  const f = fixture(() => { if (mode === 'throw') throw new Error('offline synchronous throw'); return promise! })
  f.approve(); f.consume()
  if (mode === 'throw') assert.throws(() => f.adapter.dispatch(f.intent.url, f.init()), /synchronous/)
  else {
    const result = f.adapter.dispatch(f.intent.url, f.init())
    assert.equal(result, promise)
    if (mode === 'reject') await assert.rejects(result)
    else assert.equal(await result, await promise)
  }
  assert.equal(f.sends(), 1); assert.throws(() => f.adapter.dispatch(f.intent.url, f.init()))
  assert.equal(f.adapter.snapshot().nativeFetchInvoked, true); f.adapter.dispose()
})
test('transport: pending work and Abort never restore a used transport slot', () => {
  const f = fixture(() => new Promise(() => {})); f.approve(); f.consume()
  void f.adapter.dispatch(f.intent.url, f.init()); f.controller.abort()
  assert.throws(() => f.adapter.dispatch(f.intent.url, f.init())); assert.equal(f.sends(), 1); f.adapter.dispose()
})
test('resolver: wrong references and disposal cannot reach underlying credential port', () => {
  const f = fixture()
  assert.throws(() => f.adapter.resolve('env:MINICODE_SECOND_PROVIDER_API_KEY')); assert.equal(f.reads(), 0)
  f.adapter.dispose(); assert.throws(() => f.adapter.resolve(f.intent.credentialRef)); assert.equal(f.reads(), 0)
})
test('legacy: supplying captured governed callbacks to a low-level host still grants no transport or credential', async () => {
  const f = fixture()
  const low = createTrustedLiveAHost({ dispatchFetch: f.adapter.dispatch, credentialResolver: f.adapter.resolve })
  const cap = low.issue({ taskId: `legacy-${f.intent.taskId}`, runId: `legacy-${f.intent.runId}`, userAuthorizationId: `legacy-${f.intent.intentId}` })
  assert.equal((await runLiveAOneShot({ taskId: cap.taskId, runId: cap.runId, capability: cap })).status, 'BLOCKED')
  assert.equal(f.reads(), 0); assert.equal(f.sends(), 0); low.revoke(cap); f.adapter.dispose()
})
test('transport: a callback bound to one session cannot be replayed with another intent body', () => {
  const a = fixture(), b = fixture(); a.approve(); a.consume()
  assert.throws(() => a.adapter.dispatch(a.intent.url, b.init())); assert.equal(a.sends(), 0)
  a.adapter.dispose(); b.adapter.dispose()
})
test('transport: synchronous cancellation by a Header iterator is rechecked before native Fetch', () => {
  const f = fixture(); f.approve(); f.consume()
  const init = f.init()
  const headers = { *[Symbol.iterator](): IterableIterator<[string, string]> {
    f.controller.abort()
    yield ['content-type', 'application/json']; yield ['authorization', 'Bearer OFFLINE_TRANSPORT_SECRET']
  } } as unknown as HeadersInit // Native Headers accepts iterables beyond the DOM declaration's array union.
  assert.throws(() => f.adapter.dispatch(f.intent.url, { ...init, headers }))
  assert.equal(f.sends(), 0); f.adapter.dispose()
})
