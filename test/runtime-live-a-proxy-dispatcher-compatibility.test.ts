import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ProxyAgent, Dispatcher } from 'undici'

test('proxy: native Node Fetch dispatches through actual Undici 6 ProxyAgent with memory-only leaf dispatchers', async () => {
  let dispatched = 0, destroyed = 0
  class MemoryLeaf extends Dispatcher {
    override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
      dispatched++
      assert.equal(String(options.origin), 'https://127.0.0.1')
      assert.equal(options.path, '/v1/responses')
      assert.equal(options.method, 'POST')
      queueMicrotask(() => {
        handler.onConnect!(() => {})
        handler.onHeaders!(200, [Buffer.from('content-type'), Buffer.from('application/json')], () => {}, 'OK')
        handler.onData!(Buffer.from('{"offline":true}')); handler.onComplete!([])
      })
      return true
    }
    override async destroy(): Promise<void> { destroyed++ }
  }
  // Both factories are memory dispatchers: ProxyAgent cannot create a socket or CONNECT.
  const agent = new ProxyAgent({ uri: 'http://127.0.0.1:8181', factory: () => new MemoryLeaf(), clientFactory: () => new MemoryLeaf() })
  const nativeFetch = globalThis.fetch
  try {
    const options: RequestInit & { dispatcher: Dispatcher } = { method: 'POST', body: 'offline', dispatcher: agent, redirect: 'error' }
    const response = await nativeFetch('https://127.0.0.1/v1/responses', options)
    assert.equal(response.status, 200); assert.deepEqual(await response.json(), { offline: true })
    assert.equal(dispatched, 1)
  } finally { await agent.destroy() }
  assert.equal(destroyed, 2)
})
