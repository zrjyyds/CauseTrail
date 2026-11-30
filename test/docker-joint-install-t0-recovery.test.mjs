import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'

const ps = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const frozenRoot = 'D:/MiniCode/minicode-reproduction/outputs/causetrail-docker-version-binding-20261111/candidate-final'
const frozenOperator = path.join(frozenRoot, 'tools/DEPLOYMENT_OPERATOR.ps1')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function fixture() { return mkdtemp(path.join(os.tmpdir(), 'causetrail-install-t0-')) }
function run(file, args = []) {
  return spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', file, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 })
}
async function retain(root, name, result) {
  await writeFile(path.join(root, name + '.result.json'), JSON.stringify({ status: result.status, stdout: result.stdout,
    stderr: result.stderr, signal: result.signal, error: result.error?.message, scope: 'PASS_OFFLINE_ONLY_NO_PROTECTED_OPERATION' }))
}
for (const [scenario, code] of [
  ['FOLDER_FILE_MISSING', null], ['FOLDER_COM_MISSING', null], ['TASK_FILE_MISSING', null], ['TASK_COM_MISSING', null],
  ['TASK_EXISTS', /BOOTSTRAP_TASK_ALREADY_EXISTS/], ['FOLDER_BAD_ACL', /BOOTSTRAP_FOLDER_ACL_MIGRATION/],
  ['FOLDER_DENIED', /BOOTSTRAP_TASK_FOLDER_QUERY_FAILED/], ['TASK_DENIED', /BOOTSTRAP_TASK_SCHEDULER_QUERY_FAILED/],
  ['FOLDER_OTHER', /OFFLINE_OTHER/], ['REGISTER_FILE_MISSING', null], ['REGISTER_COM_MISSING', null],
  ['REGISTER_DENIED', /OFFLINE_DENIED/], ['REGISTER_OTHER', /OFFLINE_OTHER/],
  ['LEGACY_FILE_MISSING', /System.IO.FileNotFoundException/], ['LEGACY_COM_MISSING', null],
  ['DIRECTORY_MISSING', /OFFLINE_INSTALLATIONS_MISSING/], ['DIRECTORY_BAD_ACL', /BOOTSTRAP_EXISTING_UNTRUSTED_WRITER/],
  ['DIRECTORY_VALID', null],
]) {
  it('actual WinPS51 preclaim gate: ' + scenario, async () => {
    const root = await fixture(), result = run(path.resolve('test/docker-joint-install-preflight-process.ps1'), ['-FixtureRoot', root, '-Scenario', scenario])
    await retain(root, scenario, result)
    assert.equal(result.status, code ? 1 : 0, result.stderr)
    if (code) assert.match(result.stderr, code)
    else assert.match(result.stdout, /PASS_OFFLINE_PREFLIGHT/)
  })
}

it('Scheduler and directory gates remain before journal/Claim, with no initialization inserted', async () => {
  const source = await readFile('scripts/Invoke-DockerJointAdmissionBootstrap.review.ps1', 'utf8')
  const entry = source.slice(source.indexOf('function Invoke-CauseTrailDockerJointBootstrap'))
  const claim = entry.indexOf('Write-BootstrapNew $claim')
  assert.ok(entry.indexOf('Assert-BootstrapTaskSchedulerPreflight $scheduler') >= 0 && entry.indexOf('Assert-BootstrapTaskSchedulerPreflight $scheduler') < claim)
  assert.ok(entry.indexOf('foreach($parent in @((Split-Path -Parent $plan.stableTarget)') >= 0 && entry.indexOf('foreach($parent in @((Split-Path -Parent $plan.stableTarget)') < claim)
  assert.doesNotMatch(entry.slice(0, claim), /New-BootstrapDirectory \(Join-Path \$script:BootstrapControl 'installations'\)/)
  const before = await readFile('D:/MiniCode/minicode-reproduction/outputs/causetrail-install-t0-recovery-20261112/prechange/Invoke-DockerJointAdmissionBootstrap.review.ps1', 'utf8')
  assert.equal(entry.slice(claim), before.slice(before.indexOf('Write-BootstrapNew $claim', before.indexOf('function Invoke-CauseTrailDockerJointBootstrap'))))
})

for (const exitCode of [0, 1]) {
  it('frozen Operator capture and outer process propagate child exit ' + exitCode, async () => {
    assert.equal(hash(await readFile(frozenOperator)), 'd31de7bb7be957f8b53ec29cbcc85cbf483714679e7255a6986217e6bac9d2c8')
    const root = await fixture(), logs = path.join(root, 'operator-logs'), child = path.join(root, 'child.ps1')
    await mkdir(logs)
    await writeFile(child, `[Console]::Error.WriteLine('OFFLINE_CHILD_STDERR'); exit ${exitCode}\n`)
    const operator = path.join(root, 'offline-operator.ps1')
    await writeFile(operator, `& '${path.resolve('test/docker-joint-install-operator-process.ps1')}' -FixtureRoot '${logs}' -FrozenOperator '${frozenOperator}' -ChildFile '${child}'\nexit $LASTEXITCODE\n`)
    const grantA = path.join(root, 'bootstrap-grant.json'), grantB = path.join(root, 'controller-grant.json')
    await writeFile(grantA, 'OFFLINE_NO_AUTHORITY_A'); await writeFile(grantB, 'OFFLINE_NO_AUTHORITY_B')
    const pins = { operator: { path: operator, sha256: hash(await readFile(operator)) },
      bootstrapGrant: { path: grantA, sha256: hash(await readFile(grantA)) },
      controllerGrant: { path: grantB, sha256: hash(await readFile(grantB)) },
      logCustodyRoot: logs, installAuthorizationReference: 'OFFLINE_NO_AUTHORITY', controllerAuthorizationReference: 'OFFLINE_NO_AUTHORITY' }
    const source = await readFile('scripts/Invoke-DockerJointInstallProcess.review.ps1', 'utf8')
    const rendered = source.replace("$script:InstallProcessPinsJson='__CAUSETRAIL_FIXED_INSTALL_PROCESS_PINS_JSON__'",
      "$script:InstallProcessPinsJson='" + JSON.stringify(pins).replaceAll("'", "''") + "'")
    const outer = path.join(root, 'outer.ps1'); await writeFile(outer, rendered)
    const result = run(outer, ['-Mode', 'EXECUTE', '-AcknowledgeExplicitAuthorization', '-ExplicitAuthorizationReference', 'OFFLINE_NO_AUTHORITY',
      '-ControllerReuseAuthorizationReference', 'OFFLINE_NO_AUTHORITY'])
    await retain(root, 'outer-' + exitCode, result)
    assert.equal(result.status, exitCode, result.stderr)
    if (exitCode) {
      assert.match(result.stderr, /OPERATOR_PROCESS_NONZERO_EXIT/)
      assert.match(result.stderr, /INSTALL_OUTER_STOP:STOP_INSTALL_FAILED/)
      assert.doesNotMatch(result.stdout, /OFFLINE_OPERATOR_SUCCESS|OPERATOR_EXIT_ZERO/)
    } else assert.match(result.stdout, /OPERATOR_EXIT_ZERO_REQUIRE_INDEPENDENT_READBACK_NOT_E2E_PASS/)
    assert.equal(await readFile(path.join(logs, 'INSTALL.OFFLINE.stderr.raw'), 'utf8'), 'OFFLINE_CHILD_STDERR\r\n')
  })
}

it('legacy scriptblock also fails under File; the historical outer success source is NOT_VERIFIED', async () => {
  const root = await fixture(), legacy = path.join(root, 'legacy.ps1')
  await writeFile(legacy, `$ErrorActionPreference='Continue'\n& { $ErrorActionPreference='Stop'; & '${ps}' -NoProfile -NonInteractive -Command 'exit 1'; if($LASTEXITCODE -ne 0){throw 'STOP_LEGACY_CHILD_FAILED'} }\n[Console]::WriteLine('OFFLINE_CALLER_FALSE_SUCCESS'); exit 0\n`)
  const result = run(legacy); await retain(root, 'legacy-continuation', result)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /STOP_LEGACY_CHILD_FAILED/)
  assert.doesNotMatch(result.stdout, /OFFLINE_CALLER_FALSE_SUCCESS/)
})

it('unguarded native parent can falsely print success after child exit 1', async () => {
  const root = await fixture(), parent = path.join(root, 'unguarded-parent.ps1')
  await writeFile(parent, `& '${ps}' -NoProfile -NonInteractive -Command 'exit 1'\n[Console]::WriteLine('OFFLINE_UNGUARDED_FALSE_SUCCESS'); exit 0\n`)
  const result = run(parent); await retain(root, 'unguarded-continuation', result)
  assert.equal(result.status, 0)
  assert.match(result.stdout, /OFFLINE_UNGUARDED_FALSE_SUCCESS/)
})

it('unfrozen outer source cannot dispatch any production operation', () => {
  const source = path.resolve('scripts/Invoke-DockerJointInstallProcess.review.ps1')
  assert.equal(run(source).status, 0)
  const refused = run(source, ['-Mode', 'EXECUTE'])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /STOP_NEW_FROZEN_HANDOFF_AND_SEPARATE_AUTHORIZATION_REQUIRED/)
})
