import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test, { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { startAuthenticatedWindowsPipe } from '../src/multi-agent/windows-coding-v2-native-transport.js'

class Probe extends EventEmitter {
  readonly pid = 42421
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false
  killCalls = 0
  exitCode: number | null = null
  signalCode: string | null = null
  finish(code: number) { this.exitCode = code; this.emit('exit', code, null); this.emit('close', code, null) }
  kill() { this.killed = true; this.killCalls++; queueMicrotask(() => this.finish(1)); return true }
}
class Lines extends EventEmitter {
  closed = false
  close() { this.closed = true }
}
test('OFFLINE_VM probe failure waits for actual close before propagating the first error', async () => {
  const probe = new Probe(), lines = new Lines()
  probe.kill = () => { probe.killed = true; probe.killCalls++; return true }
  let settled = false
  const pending = complete(probe, lines, async () => undefined)
  const checked = assert.rejects(pending, /BROKER_PROBE_READY/).then(() => { settled = true })
  lines.emit('line', 'MALFORMED_READY')
  await setImmediate()
  assert.equal(settled, false)
  probe.finish(1)
  await checked
  assert.equal(probe.killCalls, 1)
})
const bootstrap = readFileSync(new URL('../scripts/t2-candidate-bootstrap.mjs', import.meta.url), 'utf8')
const lifecycleSource = bootstrap.slice(bootstrap.indexOf('async function completeBrokerProbe('))
const complete = runInNewContext('(' + lifecycleSource + ')', { assert, once, Error }) as
  (probe: Probe, lines: Lines, release: () => Promise<void>) => Promise<number>

for (const environment of ['missing-path', 'untrusted-path', 'missing-system-root'] as const) {
  test('OFFLINE_MOCK native helper supplies only fixed system PATH: ' + environment, async () => {
    const savedPath = process.env.PATH, savedRoot = process.env.SystemRoot
    const probe = new Probe()
    let call: unknown[] = []
    const replacement = mock.method(childProcess, 'spawn', ((...args: unknown[]) => { call = args; return probe }) as unknown as typeof childProcess.spawn)
    syncBuiltinESMExports()
    try {
      if (environment === 'untrusted-path') process.env.PATH = 'D:\\UNTRUSTED\\bin'
      else delete process.env.PATH
      if (environment === 'missing-system-root') delete process.env.SystemRoot
      const pending = startAuthenticatedWindowsPipe('\\\\.\\pipe\\minicode-offline-path-contract',
        { reviewerSid: 'S-1-5-21-1-2-3-1035', executorSid: 'S-1-5-21-1-2-3-1033' }, async () => '', () => undefined)
      probe.stdout.write('READY\t' + Buffer.from('D:P').toString('base64') + '\n')
      const server = await pending
      const options = call[2] as { env: Record<string, string>; stdio: string[]; windowsHide: boolean }
      const expectedRoot = environment === 'missing-system-root' ? 'C:\\Windows' : savedRoot ?? 'C:\\Windows'
      assert.equal(call[0], path.join(expectedRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
      assert.equal(options.env.PATH, path.join(expectedRoot, 'System32'))
      assert.equal(options.env.SystemRoot, expectedRoot)
      assert.deepEqual(Object.keys(options.env).sort(), ['PATH', 'SystemRoot', 'TEMP', 'TMP'])
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe'])
      server.close()
      assert.equal(probe.killCalls, 1)
    } finally {
      replacement.mock.restore(); syncBuiltinESMExports()
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath
      if (savedRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = savedRoot
    }
  })
}

test('OFFLINE_VM actual bootstrap spawn expression includes system PATH without inheriting caller PATH', () => {
  let call: unknown[] = []
  const spawnSource = bootstrap.slice(bootstrap.indexOf('const probe = spawn('), bootstrap.indexOf('const probeLines ='))
  runInNewContext(spawnSource, { path, code: 'C:\\FIXED_TEST_CODE', dispatch: { brokerPipe: 'NO_PIPE_CREATED' },
    process: { env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'D:\\UNTRUSTED\\bin' } },
    spawn: (...args: unknown[]) => { call = args; return {} } })
  const options = call[2] as { env: Record<string, string>; stdio: string[] }
  assert.equal(options.env.PATH, 'C:\\Windows\\System32')
  assert.equal(call[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual([...options.stdio], ['pipe', 'pipe', 'pipe'])
  assert.ok(!JSON.stringify(options).includes('UNTRUSTED'))
})

for (const source of ['process', 'stdin', 'stdout', 'stderr', 'readline'] as const) {
  test('OFFLINE_VM bootstrap preserves first ' + source + ' failure and cleans owned probe once', async () => {
    const probe = new Probe(), lines = new Lines()
    let releases = 0
    const pending = complete(probe, lines, async () => { releases++ })
    const emitter = source === 'process' ? probe : source === 'readline' ? lines : probe[source]
    const first = Object.assign(new Error('FIXED_OFFLINE_ERROR'), { code: 'ENOENT' })
    emitter.emit('error', first)
    probe.stderr.emit('error', new Error('SECONDARY_ERROR'))
    await assert.rejects(pending, error => error === first)
    assert.equal(probe.killCalls, 1)
    assert.equal(lines.closed, true)
    assert.equal(releases, 0)
  })
}

test('OFFLINE_VM bootstrap rejects exit before READY without releasing', async () => {
  const probe = new Probe(), lines = new Lines()
  let releases = 0
  const pending = complete(probe, lines, async () => { releases++ })
  probe.finish(1)
  await assert.rejects(pending, /BROKER_PROBE_EXITED_BEFORE_READY/)
  assert.equal(releases, 0)
  assert.equal(probe.killCalls, 0)
})

test('OFFLINE_VM bootstrap rejects malformed READY and closes probe', async () => {
  const probe = new Probe(), lines = new Lines()
  let releases = 0
  const pending = complete(probe, lines, async () => { releases++ })
  lines.emit('line', 'NOT_READY')
  await assert.rejects(pending)
  assert.equal(probe.killCalls, 1)
  assert.equal(releases, 0)
})

test('OFFLINE_VM bootstrap waits for external release then closes naturally', async () => {
  const probe = new Probe(), lines = new Lines()
  let releases = 0, release: (() => void) | undefined, frame = ''
  probe.stdin.on('data', chunk => { frame += chunk })
  const pending = complete(probe, lines, async () => { releases++; await new Promise<void>(resolve => { release = resolve }) })
  lines.emit('line', 'BROKER_PROBE_READY')
  await setImmediate()
  assert.equal(frame, '')
  release!()
  await setImmediate()
  assert.equal(frame, 'T2_BROKER_PROBE_ALLOW\n')
  probe.finish(0)
  assert.equal(await pending, 0)
  assert.equal(releases, 1)
  assert.equal(probe.killCalls, 0)
  assert.equal(lines.closed, true)
})

test('OFFLINE_VM bootstrap rejects a post-READY stream failure instead of treating close as success', async () => {
  const probe = new Probe(), lines = new Lines()
  const pending = complete(probe, lines, async () => undefined)
  lines.emit('line', 'BROKER_PROBE_READY')
  await setImmediate()
  const error = new Error('POST_READY_STREAM_FAILURE')
  probe.stderr.emit('error', error)
  await assert.rejects(pending, failure => failure === error)
  assert.equal(probe.killCalls, 1)
})

test('OFFLINE_VM bootstrap release rejection cannot send an allow frame', async () => {
  const probe = new Probe(), lines = new Lines()
  let frame = ''
  probe.stdin.on('data', chunk => { frame += chunk })
  const error = new Error('EXTERNAL_RELEASE_REJECTED')
  const pending = complete(probe, lines, async () => { throw error })
  lines.emit('line', 'BROKER_PROBE_READY')
  await assert.rejects(pending, failure => failure === error)
  assert.equal(frame, '')
  assert.equal(probe.killCalls, 1)
})

test('OFFLINE_VM bootstrap failure while external release is pending rejects without an allow frame', async () => {
  const probe = new Probe(), lines = new Lines()
  let frame = ''
  probe.stdin.on('data', chunk => { frame += chunk })
  const pending = complete(probe, lines, () => new Promise<void>(() => undefined))
  lines.emit('line', 'BROKER_PROBE_READY')
  await setImmediate()
  const error = new Error('STREAM_FAILED_DURING_EXTERNAL_OBSERVATION')
  probe.stdout.emit('error', error)
  await assert.rejects(pending, failure => failure === error)
  assert.equal(frame, '')
  assert.equal(probe.killCalls, 1)
})

test('OFFLINE_VM bootstrap preserves actual nonzero exit for its caller to reject', async () => {
  const probe = new Probe(), lines = new Lines()
  const pending = complete(probe, lines, async () => undefined)
  lines.emit('line', 'BROKER_PROBE_READY')
  await setImmediate()
  probe.finish(23)
  assert.equal(await pending, 23)
  assert.equal(probe.killCalls, 0)
})
