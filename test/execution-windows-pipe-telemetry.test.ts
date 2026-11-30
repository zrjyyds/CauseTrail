import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { it } from 'node:test'
import { emitPipeDiagnostic, nativePipeDiagnostic, safePipeError, type PipeDiagnosticEvent, type PipeTelemetry } from '../src/multi-agent/windows-pipe-telemetry.js'
import { authenticatedWindowsPipeClient, startAuthenticatedWindowsPipe } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import { currentWindowsSid } from '../src/multi-agent/windows-coding-v2-ipc.js'

function collect() {
  const events: PipeDiagnosticEvent[] = []
  const telemetry: PipeTelemetry = { context: { taskId: 'telemetry-task', runId: 'telemetry-run', requestId: randomUUID() }, emit: event => { events.push(event) } }
  return { events, telemetry }
}
const secret = 'SYNTHETIC_SECRET_DO_NOT_LOG_9317'
it('current approved dispatch diagnostics preserve only exact stable non-sensitive codes', () => {
  for (const code of ['APPROVED_DISPATCH_BINDING_OR_REPLAY', 'APPROVED_DISPATCH_COMMAND_MISMATCH',
    'APPROVED_DISPATCH_SNAPSHOT_REQUIRED', 'APPROVED_DISPATCH_SNAPSHOT_INVALID', 'APPROVED_DISPATCH_SNAPSHOT_MISMATCH',
    'APPROVED_DISPATCH_DIGEST_MISMATCH', 'APPROVED_DISPATCH_AUTHORIZATION_MISMATCH',
    'CODING_EXECUTION_APPROVED_APPLICATION_REQUIRED', 'CODING_EXECUTION_APPLICATION_ALREADY_BOUND',
    'VALIDATOR_APPROVED_DISPATCH_MISMATCH']) {
    assert.equal(safePipeError(new Error(code)).errorCode, code)
    assert.equal(safePipeError(new Error(code + ':' + secret)).errorCode, 'REDACTED_ERROR_CODE')
  }
})
it('only fixed error codes and types survive the safe diagnostic boundary', () => {
  const error = Object.assign(new Error('Authorization: Bearer ' + secret), { code: secret, name: secret })
  assert.deepEqual(safePipeError(error), { errorType: 'REDACTED_ERROR_TYPE', errorCode: 'REDACTED_ERROR_CODE' })
  assert.equal(safePipeError(new Error('WINDOWS_VALIDATOR_RESULT_REJECTED')).errorCode, 'WINDOWS_VALIDATOR_RESULT_REJECTED')
  assert.equal(safePipeError(new Error('PIPE_NATIVE_CLIENT_REJECTED:' + secret)).errorCode, 'PIPE_NATIVE_CLIENT_REJECTED')
  assert.ok(!JSON.stringify(safePipeError(error)).includes(secret))
  assert.doesNotThrow(() => safePipeError(new Proxy({}, { get() { throw new Error(secret) } })))
})
it('native stderr keeps numeric exception metadata and redacts raw text, payloads and unbound PIDs', () => {
  const { events, telemetry } = collect()
  nativePipeDiagnostic(telemetry, 'MCPIPE\tCLIENT_RESULT_READ\t123\tSystem.IO.EndOfStreamException\t-2147024858\t-', 123)
  nativePipeDiagnostic(telemetry, 'MCPIPE\tHELPER_EXCEPTION\t123\tSystem.ComponentModel.Win32Exception\t-2147467259\t5\tPIPE_CONNECT_DENIED', 123)
  nativePipeDiagnostic(telemetry, 'MCPIPE\tHELPER_EXCEPTION\t999\tSystem.Exception\t0\t-', 123)
  nativePipeDiagnostic(telemetry, 'Cookie=' + secret, 123)
  nativePipeDiagnostic(telemetry, JSON.stringify({ accepted: true, payload: secret }), 123)
  assert.equal(events[0].errorType, 'System.IO.EndOfStreamException')
  assert.equal(events[1].nativeCode, 5)
  assert.equal(events[1].errorCode, 'PIPE_CONNECT_DENIED')
  assert.ok(events.slice(2).every(event => event.phase === 'NATIVE_STDERR_REDACTED'))
  assert.ok(!JSON.stringify(events).includes(secret))
  assert.ok(!JSON.stringify(events).includes('accepted'))
  assert.ok(events.every(event => event.requestId === telemetry.context.requestId && event.helperPid === 123))
})
it('observer exceptions do not change transport decisions; arbitrary detail fields are never copied', () => {
  assert.doesNotThrow(() => emitPipeDiagnostic({ context: collect().telemetry.context, emit: () => { throw new Error(secret) } }, 'DISPATCH_ERROR'))
  const { telemetry, events } = collect()
  emitPipeDiagnostic(telemetry, 'DISPATCH_ERROR', { ...{ payload: secret }, ...safePipeError(new Error(secret)) })
  assert.ok(!JSON.stringify(events).includes(secret))
  assert.equal(events[0].processId, process.pid)
})
it('launcher diagnostic functions redact synthetic secrets and retain two actual process exit observations without invoking its main body', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-pipe-log-unit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('../scripts/run-windows-independent-validator-e2e.ps1', import.meta.url))
  const command = `$ErrorActionPreference='Stop'; $data=[Console]::In.ReadToEnd()|ConvertFrom-Json; $tokens=$null;$errors=$null;
    $ast=[Management.Automation.Language.Parser]::ParseFile($data.script,[ref]$tokens,[ref]$errors);
    if($errors.Count){throw 'SYNTAX'};
    foreach($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in @('Save-SafeStderr','Save-ChildObservation')},$true)) { . ([scriptblock]::Create($definition.Extent.Text)) };
    $binding=@{taskId='unit-task';runId='unit-run';requestId='unit-request'};
    Save-SafeStderr $data.line (Join-Path $data.directory 'safe.txt') $binding;
    Save-ChildObservation $null 'controller' $data.directory 'UNIT_NOT_STARTED' $binding;
    $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName=(Get-Process -Id $PID).Path;$info.UseShellExecute=$false;$info.CreateNoWindow=$true;
    foreach($value in @('-NoProfile','-NonInteractive','-Command','exit 7')){$info.ArgumentList.Add($value)};
    $child=[Diagnostics.Process]::Start($info);$child.WaitForExit();
    Save-ChildObservation $child 'worker' $data.directory 'UNIT_EXIT' $binding;$child.Dispose();`
  execFileSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    input: JSON.stringify({ script, directory, line: JSON.stringify({ phase: 'DISPATCH_ERROR', taskId: secret, errorType: secret, errorCode: secret, payload: secret, helperPid: 123, operation: 'RESULT' }) + '\nAuthorization: ' + secret }),
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  })
  const text = await readFile(path.join(directory, 'safe.txt'), 'utf8')
  assert.ok(!text.includes(secret))
  assert.match(text, /unit-request/)
  assert.match(text, /REDACTED/)
  const worker = JSON.parse(await readFile(path.join(directory, 'worker-process-UNIT_EXIT.json'), 'utf8'))
  const controller = JSON.parse(await readFile(path.join(directory, 'controller-process-UNIT_NOT_STARTED.json'), 'utf8'))
  assert.equal(worker.exitCode, 7)
  assert.equal(worker.started, true)
  assert.ok(worker.pid > 0)
  assert.equal(controller.started, false)
  assert.equal(controller.exitCode, null)
})
it('native IPC regression: dispatch still fails closed; EOF, actual helper PID and exit status are observable', async () => {
  assert.equal(process.platform, 'win32', 'This is an actual Windows native transport regression, not an OS isolation E2E')
  const sid = currentWindowsSid(), principals = { reviewerSid: sid, executorSid: sid }
  const pipe = '\\\\.\\pipe\\minicode-telemetry-' + randomUUID()
  const { events, telemetry } = collect()
  let unavailable = false
  const server = await startAuthenticatedWindowsPipe(pipe, principals, async () => { throw new Error('WINDOWS_VALIDATOR_RESULT_REJECTED') }, () => { unavailable = true }, telemetry)
  try {
    await assert.rejects(() => authenticatedWindowsPipeClient(pipe, principals, JSON.stringify({ operation: 'RESULT', payload: secret }), false, telemetry), /PIPE_NATIVE_CLIENT_REJECTED/)
    for (let attempt = 0; attempt < 30 && !events.some(event => event.phase === 'SERVER_HELPER_EXIT'); attempt++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(unavailable, true)
    const rejected = events.find(event => event.phase === 'DISPATCH_ERROR')
    assert.equal(rejected?.errorCode, 'WINDOWS_VALIDATOR_RESULT_REJECTED')
    assert.equal(rejected?.operation, 'RESULT')
    const serverExit = events.find(event => event.phase === 'SERVER_HELPER_EXIT')
    const clientExit = events.find(event => event.phase === 'CLIENT_HELPER_EXIT')
    assert.ok(serverExit?.helperPid && clientExit?.helperPid)
    assert.equal(clientExit.exitCode, 1)
    assert.ok(events.some(event => event.phase === 'NATIVE_HELPER_EXCEPTION' && event.errorType === 'System.IO.EndOfStreamException'))
    assert.ok(!events.some(event => event.phase === 'CLIENT_RESULT_READ'))
    assert.ok(!JSON.stringify(events).includes(secret))
  } finally { server.close() }
})
