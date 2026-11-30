import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const runId = '3c826f7984244ba4adc084075be75005'
const root = 'C:\\Program Files\\MiniCodeT2CandidateTest-V2\\versions\\rerun-v2-' + runId
const supervisor = readFileSync(new URL('../scripts/t2-trusted-execution-supervisor.ps1', import.meta.url), 'utf8')
const host = readFileSync(new URL('../scripts/t2-trusted-execution-host.ts', import.meta.url), 'utf8')
const assertAssets = supervisor.match(/function Assert-Assets \{[\s\S]*?\r?\n\}/)![0]
const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
function evaluate(source: string, inheritModulePath = false) {
  return spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from("$ErrorActionPreference='Stop';" + source, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: inheritModulePath ? process.env : Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')) })
}

test('supervisor bootstrap imports only fixed WinPS system modules despite inherited module paths', () => {
  const prefix = supervisor.slice(0, supervisor.indexOf('$root ='))
  const result = evaluate(prefix + ';Get-Command Get-FileHash,Get-Credential,Set-Acl,Get-CimInstance | Out-Null', true)
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test('rerun V2 binds only the approved version, Run and Attempts (static)', () => {
  assert.ok(supervisor.includes("$root = '" + root + "'"))
  assert.ok(supervisor.includes("$runId = '" + runId + "'"))
  assert.ok(host.includes(root.replaceAll('\\', '\\\\')))
  for (const source of [supervisor, host]) {
    assert.ok(source.includes(runId))
    assert.ok(source.includes('manifest.attempts'))
    assert.ok(source.includes('manifest.candidateSha256'))
    assert.ok(!source.includes('ef7771729c2e40d289788c450277cebe'))
    assert.ok(!source.includes('t2-windows-normal-'))
  }
})

for (const variant of ['valid', 'hash', 'length', 'escape'] as const) {
  test('isolated WinPS5.1 Assert-Assets function: ' + variant, context => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'minicode-t2-rerun-v2-offline-'))
    context.after(() => rmSync(directory, { recursive: true, force: true }))
    const content = 'FIXED_OFFLINE_INPUT'
    writeFileSync(path.join(directory, 'asset.txt'), content)
    const digest = createHash('sha256').update(content).digest('hex')
    const script = `$code=${quote(directory)};$manifest=@{files=@(@{path=${quote(variant === 'escape' ? '..\\outside.txt' : 'asset.txt')};length=${variant === 'length' ? 1 : content.length};sha256=${quote(variant === 'hash' ? '0'.repeat(64) : digest)}})};` + assertAssets + ';Assert-Assets'
    const result = evaluate(script)
    assert.ifError(result.error)
    if (variant === 'valid') assert.equal(result.status, 0, result.stderr)
    else {
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, new RegExp('ASSET_' + ({ hash: 'HASH', length: 'LENGTH', escape: 'PATH' }[variant]) + '_REJECTED'))
    }
  })
}

test('WinPS5.1 CreateNew rejects reuse without replacing original marker', context => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'minicode-t2-rerun-v2-offline-'))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const marker = path.join(directory, 'marker.json')
  writeFileSync(marker, 'PRESERVE_ORIGINAL')
  const result = evaluate(`[IO.File]::Open(${quote(marker)},[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)`)
  assert.ifError(result.error)
  assert.notEqual(result.status, 0)
  assert.equal(readFileSync(marker, 'utf8'), 'PRESERVE_ORIGINAL')
})

test('new marker and events bind the approved execution but never contain credentials (static)', () => {
  const markerSection = supervisor.slice(supervisor.indexOf('$markerPath'), supervisor.indexOf('$logStream'))
  for (const field of ['taskId', 'runId', 'attemptId', 'candidateSha256', 'manifestSha256', 'controllerSid', 'candidateSid']) assert.ok(markerSection.includes(field))
  assert.doesNotMatch(markerSection, /credential|Password/)
  for (const event of ['SUPERVISOR_STARTED', 'HOST_CREATED', 'HOST_TOKEN', 'HOST_BOOTSTRAP_VERIFIED', 'PIPE_DIAGNOSTIC', 'BROKER_READY', 'CANDIDATE_APPROVED', 'HOST_DISPATCH', 'CANDIDATE_CREATED', 'CANDIDATE_TOKEN', 'CANDIDATE_EXIT', 'CANDIDATE_CLEANUP', 'SUPERVISOR_FINISHED']) assert.ok(supervisor.includes(event), event)
  assert.ok(host.includes('await execute().catch'))
  assert.match(host, /\nawait main\(\)\s*$/)
  assert.ok(host.indexOf('async function main()') < host.indexOf('const lines = createInterface'))
  assert.ok(host.includes('code: safePipeError(error).errorCode'))
  assert.ok(host.includes('process.exitCode = 1'))
  assert.doesNotMatch(host, /process\.exit\(/)
})

test('diagnostic drain is bounded, guarded and cannot dispatch execution (static)', () => {
  const drain = supervisor.slice(supervisor.indexOf('$diagnosticDeadline'), supervisor.indexOf('$hostDrainDeadline'))
  assert.ok(drain.includes('AddSeconds(3)'))
  assert.ok(drain.includes('DIAGNOSTIC_DRAIN_FAILED'))
  assert.ok(drain.includes("$diagnostic.kind -ceq 'PIPE_DIAGNOSTIC'"))
  assert.doesNotMatch(drain, /Process\]::Start|Reply |StandardInput|LAUNCH/)
})

for (const variant of ['trailing', 'faulted'] as const) {
  test('isolated WinPS5.1 diagnostic drain: ' + variant, () => {
    const start = supervisor.indexOf('$diagnosticDeadline')
    const drain = supervisor.slice(supervisor.lastIndexOf('try {', start), supervisor.indexOf('$hostDrainDeadline', start))
    const frame = 'T2CONTROL\t' + JSON.stringify({ kind: 'PIPE_DIAGNOSTIC', detail: { phase: 'SERVER_PROCESS_ERROR', errorCode: 'EACCES' } })
    const reader = `$reader=[IO.StringReader]::new(${quote(frame + '\n')});$hostProcess=@{StandardOutput=$reader};`
    const pending = variant === 'trailing' ? '$hostLine=$reader.ReadLineAsync();' : "$hostLine=[Threading.Tasks.Task]::FromException([InvalidOperationException]::new('TEST_FAULT'));"
    const result = evaluate(reader + pending + "function Record($event){$event | ConvertTo-Json -Compress -Depth 8};" + drain)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    if (variant === 'trailing') assert.match(result.stdout, /SERVER_PROCESS_ERROR/)
    else assert.match(result.stdout, /DIAGNOSTIC_DRAIN_FAILED/)
  })
}

test('ordinary ControllerRun, credential, external Token and cleanup gates remain present (static)', () => {
  assert.ok(supervisor.includes('ORDINARY_CONTROLLERRUN_REQUIRED'))
  assert.ok(supervisor.includes('$childInfo.Password = $credential.Password'))
  assert.ok(supervisor.indexOf('Require-CandidateToken $token') < supervisor.indexOf("Reply 'OBSERVED'"))
  assert.match(supervisor, /nativeSuspendedCreation = \$false/)
  assert.match(supervisor, /FIXED_TEST_SUPERVISOR_TIMEOUT/)
  assert.match(supervisor, /OWNED_JOB_NOT_EMPTY/)
  assert.doesNotMatch(supervisor, /PasswordInClearText|ConvertFrom-SecureString|GetNetworkCredential|savecred|netonly/i)
})
