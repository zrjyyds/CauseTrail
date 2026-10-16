import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { createLiveALoopbackProxyFetch } from '../src/multi-agent/live-a-loopback-proxy.js'

if (typeof vm.SourceTextModule !== 'function') {
  test('proxy: isolated VM runner (11 cases)', () => {
    const environment: Record<string, string> = { TSX_DISABLE_CACHE: '1',
      PATH: dirname(process.execPath) + (process.platform === 'win32' ? ';C:\\Windows\\System32;C:\\Windows' : ':/usr/bin:/bin') }
    if (process.platform === 'win32') Object.assign(environment, { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe', TEMP: process.env.TEMP ?? 'C:\\Windows\\Temp', TMP: process.env.TEMP ?? 'C:\\Windows\\Temp' })
    const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--import', 'tsx',
      '--test', fileURLToPath(import.meta.url)], { env: environment, encoding: 'utf8', timeout: 30000 })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /# pass 11\b/)
  })
} else {

const source = readFileSync(new URL('../src/multi-agent/live-a-loopback-proxy.ts', import.meta.url), 'utf8')
// Execute the production helper in a closed graph. Only the Undici constructor is replaced.
async function isolated(raw: unknown, fault?: string) {
  let created = 0, destroyed = 0, sent = 0, loaded = 0
  const calls: { url: unknown; init: RequestInit & { dispatcher?: unknown } }[] = []
  const agent = { destroy() {
    destroyed++
    if (fault === 'cleanup-throw') throw Error('PRIVATE_PROXY_URL_AND_TOKEN')
    return fault === 'cleanup-reject' ? Promise.reject(Error('PRIVATE_PROXY_URL_AND_TOKEN')) : Promise.resolve()
  } }
  class FakeProxyAgent {
    constructor(options: { uri: string }) {
      created++
      assert.deepEqual(Object.keys(options), ['uri'])
      assert.ok(/^http:\/\/(127\.0\.0\.1|\[::1\]):/.test(options.uri))
      if (fault === 'constructor') throw Error('PRIVATE_PROXY_URL_AND_TOKEN')
      return agent
    }
  }
  const context = vm.createContext({ URL })
  const mod = new vm.SourceTextModule(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText, { context, importModuleDynamically: async name => {
    assert.equal(name, 'undici'); loaded++
    const dep = new vm.SyntheticModule(['ProxyAgent'], function () { this.setExport('ProxyAgent', FakeProxyAgent) }, { context })
    await dep.link(() => { throw Error('TRANSITIVE_IMPORT_FORBIDDEN') }); await dep.evaluate(); return dep
  } })
  await mod.link(() => { throw Error('STATIC_IMPORT_FORBIDDEN') }); await mod.evaluate()
  const native: typeof fetch = (url, init) => {
    sent++; calls.push({ url, init: init! })
    if (fault === 'throw') throw Error('PRIVATE_PROXY_URL_AND_TOKEN')
    return fault === 'reject' ? Promise.reject(Error('PRIVATE_PROXY_URL_AND_TOKEN')) : Promise.resolve(new Response('offline'))
  }
  const exports = mod.namespace as unknown as { createLiveALoopbackProxyFetch: typeof createLiveALoopbackProxyFetch }
  const boundary = await exports.createLiveALoopbackProxyFetch(native, raw)
  return { boundary, agent, calls, native, counts: () => ({ created, destroyed, sent, loaded }) }
}

test('proxy: absent configuration preserves the original Fetch function and arguments', async () => {
  const f = await isolated(undefined)
  assert.equal(f.boundary.fetchImpl, f.native)
  const init = { method: 'POST', body: 'frozen', headers: { authorization: 'Bearer OFFLINE' }, redirect: 'error' as const }
  await f.boundary.fetchImpl('https://offline.invalid/', init)
  assert.equal(f.calls[0].init, init)
  f.boundary.dispose(); f.boundary.dispose()
  assert.deepEqual(f.counts(), { created: 0, destroyed: 0, sent: 1, loaded: 0 })
})

for (const uri of ['http://127.0.0.1:80', 'http://127.0.0.1:8080/', 'http://[::1]:65535']) {
  test(`proxy: accepts explicit loopback form ${uri}`, async () => {
    const f = await isolated(uri)
    const signal = new AbortController().signal
    const init = Object.freeze({ method: 'POST', body: 'frozen', headers: Object.freeze({ authorization: 'Bearer OFFLINE', 'content-type': 'application/json' }), redirect: 'error' as const, signal })
    await f.boundary.fetchImpl('https://offline.invalid/', init)
    assert.equal(f.calls[0].init.dispatcher, f.agent)
    assert.equal(f.calls[0].init.body, init.body); assert.equal(f.calls[0].init.headers, init.headers)
    assert.equal(f.calls[0].init.signal, signal); assert.equal(f.calls[0].init.redirect, 'error')
    assert.deepEqual(Object.keys(f.calls[0].init).sort(), [...Object.keys(init), 'dispatcher'].sort())
    f.boundary.dispose(); f.boundary.dispose()
    assert.deepEqual(f.counts(), { created: 1, destroyed: 1, sent: 1, loaded: 1 })
    assert.throws(() => f.boundary.fetchImpl('https://offline.invalid/', init), /LIVE_A_PROXY_CLOSED/)
    assert.equal(f.counts().sent, 1)
  })
}

test('proxy: invalid, ambiguous, authenticated and remote configurations fail with fixed errors', async () => {
  const hostile = { toString() { assert.fail('coercion forbidden') }, toJSON() { assert.fail('serialization forbidden') } }
  for (const value of [null, '', ' ', '\thttp://127.0.0.1:80', 'http://127.0.0.1:80\n', 'http://127.0.0.1:80\r\n', 'https://127.0.0.1:80',
    'socks5://127.0.0.1:80', 'http://localhost:80', 'http://remote.invalid:80', 'http://127.0.0.2:80',
    'http://127.1:80', 'http://2130706433:80', 'http://0x7f000001:80', 'http://127.000.000.001:80',
    'http://[::ffff:127.0.0.1]:80', 'http://user:PRIVATE@127.0.0.1:80', 'http://@127.0.0.1:80',
    'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:080', 'http://127.0.0.1:65536',
    'http://127.0.0.1:-1', 'http://127.0.0.1:1.5', 'http://127.0.0.1:80/path', 'http://127.0.0.1:80?',
    'http://127.0.0.1:80#', 'http://127.0.0.1:80/../', 'http://127.0.0.1:80\\', hostile]) {
    await assert.rejects(isolated(value), (error: Error) => error.message === 'LIVE_A_PROXY_CONFIGURATION_INVALID')
  }
})

for (const fault of ['throw', 'reject', 'cleanup-throw', 'cleanup-reject']) test(`proxy: ${fault} never falls back, retries or leaks cleanup errors`, async () => {
  const f = await isolated('http://127.0.0.1:8181', fault)
  if (fault === 'throw') assert.throws(() => f.boundary.fetchImpl('https://offline.invalid/'))
  else if (fault === 'reject') await assert.rejects(f.boundary.fetchImpl('https://offline.invalid/'))
  else await f.boundary.fetchImpl('https://offline.invalid/')
  f.boundary.dispose(); f.boundary.dispose(); await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(f.counts(), { created: 1, destroyed: 1, sent: 1, loaded: 1 })
})

test('proxy: constructor failures are sanitized', async () => {
  await assert.rejects(isolated('http://127.0.0.1:8181', 'constructor'), (error: Error) => error.message === 'LIVE_A_PROXY_UNAVAILABLE')
})

test('proxy: public factory is inert when configuration is absent', async () => {
  const stub: typeof fetch = () => { throw Error('SHOULD_NOT_SEND') }
  const boundary = await createLiveALoopbackProxyFetch(stub, undefined)
  assert.equal(boundary.fetchImpl, stub); boundary.dispose()
})

}
