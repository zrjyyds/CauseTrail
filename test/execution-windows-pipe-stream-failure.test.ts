import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers'
import { mock, test } from 'node:test'
import { authenticatedWindowsPipeClient, startAuthenticatedWindowsPipe } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import { safePipeError, type PipeDiagnosticEvent, type PipeTelemetry } from '../src/multi-agent/windows-pipe-telemetry.js'
import { nativeTrialPipeServer } from '../src/multi-agent/trial-worker-supervision.js'

const principals = { reviewerSid: 'S-1-5-21-1-2-3-1035', executorSid: 'S-1-5-21-1-2-3-1033' }
const pipe = '\\\\.\\pipe\\minicode-offline-stream-failure'
const syntheticSecret = 'SYNTHETIC_PRIVATE_ERROR_TEXT_DO_NOT_EMIT'
class OfflineHelper extends EventEmitter {
  readonly pid = 42420
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killCalls = 0
  kill() {
    this.killCalls++
    queueMicrotask(() => { this.emit('exit', 1, null); this.emit('close', 1, null) })
    return true
  }
}
async function withOfflineHelper(body: (helper: OfflineHelper) => Promise<void>) {
  const helper = new OfflineHelper()
  const replacement = mock.method(childProcess, 'spawn', (() => helper) as unknown as typeof childProcess.spawn)
  syncBuiltinESMExports()
  try { await body(helper) } finally { replacement.mock.restore(); syncBuiltinESMExports() }
}
function diagnostics() {
  const events: PipeDiagnosticEvent[] = []
  const telemetry: PipeTelemetry = { context: { taskId: 'OFFLINE_ONLY', runId: 'NO_WINDOWS_RUN', requestId: 'STREAM_FAULT_INJECTION' },
    emit: event => { events.push(event) } }
  return { events, telemetry }
}
test('native assembly OFFLINE: pipe cleanup requires child close, not only a kill request or exit', async () => {
  await withOfflineHelper(async helper => {
    const kill = mock.method(helper, 'kill', () => { helper.killCalls++; helper.emit('exit', null, 'SIGTERM'); return true })
    try {
      const opening = nativeTrialPipeServer(pipe, principals)(async () => '{}', () => { throw new Error('UNEXPECTED_LOSS') })
      helper.stdout.write('READY\t' + Buffer.from('OFFLINE_DESCRIPTOR').toString('base64') + '\n')
      const server = await opening
      let complete = false
      const closing = server.close().then(() => { complete = true })
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(helper.killCalls, 1)
      assert.equal(complete, false)
      helper.emit('close', null, 'SIGTERM')
      await closing
      assert.equal(complete, true)
    } finally { kill.mock.restore() }
  })
})
test('joint execution gate OFFLINE: native adapter retains safe first pipe error with request binding', async () => {
  await withOfflineHelper(async helper => {
    const { events, telemetry } = diagnostics()
    const pending = nativeTrialPipeServer(pipe, principals, telemetry)(async () => '{}', () => undefined)
    const first = Object.assign(new Error(syntheticSecret), { code: 'ENOTCONN' })
    helper.stdin.destroy(first)
    await assert.rejects(pending, error => error === first)
    assert.ok(events.some(event => event.errorCode === 'ENOTCONN' && event.helperPid === helper.pid
      && event.requestId === telemetry.context.requestId && event.runId === telemetry.context.runId))
    assert.ok(!JSON.stringify(events).includes(syntheticSecret))
  })
})
for (const stream of ['stdin', 'stdout', 'stderr'] as const) {
  test('OFFLINE_MOCK server handles ' + stream + ' ENOTCONN without an unhandled readline error', async () => {
    await withOfflineHelper(async helper => {
      const { events, telemetry } = diagnostics()
      const failures: (Error | undefined)[] = []
      const error = Object.assign(new Error(syntheticSecret), { code: 'ENOTCONN' })
      const pending = startAuthenticatedWindowsPipe(pipe, principals, async () => { throw new Error('NO_DISPATCH_ALLOWED') },
        failure => { failures.push(failure) }, telemetry)
      helper[stream].destroy(error)
      await assert.rejects(pending, failure => failure === error)
      assert.deepEqual(failures, [error])
      assert.equal(helper.killCalls, 1)
      assert.equal(events.find(event => event.phase === 'SERVER_STARTUP_ERROR')?.errorCode, 'ENOTCONN')
      assert.ok(!JSON.stringify(events).includes(syntheticSecret))
    })
  })
  test('OFFLINE_MOCK client rejects ' + stream + ' ENOTCONN and closes its helper', async () => {
    await withOfflineHelper(async helper => {
      const { events, telemetry } = diagnostics()
      const error = Object.assign(new Error(syntheticSecret), { code: 'ENOTCONN' })
      const pending = authenticatedWindowsPipeClient(pipe, principals, '{}', false, telemetry)
      helper[stream].destroy(error)
      await assert.rejects(pending, failure => failure === error)
      assert.equal(helper.killCalls, 1)
      assert.ok(events.some(event => event.errorCode === 'ENOTCONN'))
      assert.ok(!JSON.stringify(events).includes(syntheticSecret))
    })
  })
}
test('OFFLINE_MOCK records a later spawn error without double rejection or cleanup', async () => {
  await withOfflineHelper(async helper => {
    const { events, telemetry } = diagnostics()
    const failures: (Error | undefined)[] = []
    const first = Object.assign(new Error(syntheticSecret), { code: 'ENOTCONN' })
    const pending = startAuthenticatedWindowsPipe(pipe, principals, async () => '', error => { failures.push(error) }, telemetry)
    helper.stdout.emit('error', first)
    helper.emit('error', Object.assign(new Error(syntheticSecret), { code: 'ENOENT' }))
    await assert.rejects(pending, error => error === first)
    assert.deepEqual(failures, [first])
    assert.equal(helper.killCalls, 1)
    assert.equal(events.find(event => event.phase === 'SERVER_PROCESS_ERROR')?.errorCode, 'ENOENT')
  })
})
test('OFFLINE_MOCK process creation errors reach the server caller and unavailable callback intact', async () => {
  await withOfflineHelper(async helper => {
    let observed: Error | undefined
    const error = Object.assign(new Error(syntheticSecret), { code: 'EACCES' })
    const pending = startAuthenticatedWindowsPipe(pipe, principals, async () => '', failure => { observed = failure })
    helper.emit('error', error)
    await assert.rejects(pending, failure => failure === error)
    assert.equal(observed, error)
    assert.equal(helper.killCalls, 1)
  })
})
test('OFFLINE_MOCK server rejects malformed startup before any dispatch', async () => {
  await withOfflineHelper(async helper => {
    let dispatches = 0
    const pending = startAuthenticatedWindowsPipe(pipe, principals, async () => { dispatches++; return '' }, () => undefined)
    helper.stdout.write('INVALID_FRAME\n')
    await assert.rejects(pending, /IPC_FRAME_REJECTED/)
    assert.equal(dispatches, 0)
    assert.equal(helper.killCalls, 1)
  })
})
test('OFFLINE_MOCK early stdout EOF rejects startup instead of waiting for a timeout', async () => {
  await withOfflineHelper(async helper => {
    const pending = startAuthenticatedWindowsPipe(pipe, principals, async () => '', () => undefined)
    helper.stdout.end()
    await assert.rejects(pending, /EPIPE/)
    assert.equal(helper.killCalls, 1)
  })
})
test('OFFLINE_MOCK established server still rejects an unauthorized peer frame', async () => {
  await withOfflineHelper(async helper => {
    let dispatches = 0, unavailable = 0
    const pending = startAuthenticatedWindowsPipe(pipe, principals, async () => { dispatches++; return '' }, () => { unavailable++ })
    helper.stdout.write('READY\t' + Buffer.from('OFFLINE_DESCRIPTOR').toString('base64') + '\n')
    const server = await pending
    helper.stdout.write('AUTH\tS-1-5-21-1-2-3-1036\te30=\n')
    assert.equal(dispatches, 0)
    assert.equal(unavailable, 1)
    server.close()
    assert.equal(helper.killCalls, 1)
  })
})
test('OFFLINE_MOCK authenticated dispatch and client result preserve existing framing', async () => {
  await withOfflineHelper(async helper => {
    const calls: string[] = []
    let response = ''
    helper.stdin.on('data', data => { response += String(data) })
    const pending = startAuthenticatedWindowsPipe(pipe, principals, async (body, sid) => { calls.push(body, sid); return 'ACK' },
      () => { throw new Error('UNEXPECTED_UNAVAILABLE') })
    helper.stdout.write('READY\t' + Buffer.from('OFFLINE_DESCRIPTOR').toString('base64') + '\n')
    const server = await pending
    helper.stdout.write('AUTH\t' + principals.executorSid + '\t' + Buffer.from('{}').toString('base64') + '\n')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(calls, ['{}', principals.executorSid])
    assert.equal(Buffer.from(response.trim(), 'base64').toString(), 'ACK')
    server.close()
    assert.equal(helper.killCalls, 1)
  })
  await withOfflineHelper(async helper => {
    const pending = authenticatedWindowsPipeClient(pipe, principals, '{}')
    helper.stdout.write('RESULT\t' + Buffer.from('ACK').toString('base64') + '\n')
    helper.emit('close', 0, null)
    assert.equal(await pending, 'ACK')
    assert.equal(helper.killCalls, 0)
  })
})
test('safe stream diagnostics and the trusted assembly preserve only whitelisted metadata', () => {
  assert.equal(safePipeError(Object.assign(new Error(syntheticSecret), { code: 'ENOTCONN' })).errorCode, 'ENOTCONN')
  assert.equal(safePipeError(new Error('PIPE_NATIVE_FAILED:' + syntheticSecret)).errorCode, 'PIPE_NATIVE_FAILED')
  assert.ok(!JSON.stringify(safePipeError(new Error(syntheticSecret))).includes(syntheticSecret))
  const host = readFileSync(new URL('../scripts/t2-trusted-execution-host.ts', import.meta.url), 'utf8')
  assert.match(host, /kind: 'BROKER_ENDPOINT_LOST', \.\.\.safePipeError\(error\)/)
  assert.match(host, /kind: 'PIPE_DIAGNOSTIC'/)
  const supervisor = readFileSync(new URL('../scripts/t2-trusted-execution-supervisor.ps1', import.meta.url), 'utf8')
  assert.match(supervisor, /\[IO.FileMode\]::CreateNew/)
  assert.match(supervisor, /'BROKER_ENDPOINT_LOST:' \+ \$safeCode/)
  assert.ok(supervisor.indexOf('$marker = [IO.File]::Open(') < supervisor.indexOf('$credential = Get-Credential'))
})
