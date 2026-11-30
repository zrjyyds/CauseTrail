import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const sourceRoot = fileURLToPath(new URL('..', import.meta.url))
const worker = path.join(sourceRoot, 'test/maintenance-dispatch-process.ps1')
const powershell = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const modulePath = path.join(sourceRoot, 'scripts/CauseTrail.Maintenance.psm1')
const source = await readFile(modulePath, 'utf8')
const beforePath = process.env.CAUSETRAIL_DISPATCH_BASELINE_MODULE
const evidenceRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'causetrail-dispatch-regression-')))
const results = []
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const win = { skip: process.platform !== 'win32' }
const json = filename => readFile(filename, 'utf8').then(JSON.parse)

function invoke(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', worker, ...args], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PSModulePath: 'C:/Windows/System32/WindowsPowerShell/v1.0/Modules' },
    })
    let stdout = '', stderr = '', timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, 30000)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => {
      clearTimeout(timer)
      const result = { args, code, stdout, stderr, timedOut }
      results.push(result)
      resolve(result)
    })
  })
}

async function fixture(caseName, moduleText = source) {
  const root = await mkdtemp(path.join(evidenceRoot, caseName + '-'))
  for (const name of ['state', 'evidence']) await mkdir(path.join(root, name))
  const authority = path.win32.join('C:/Program Files', 'CauseTrailMaintenanceAuthority', 'v1')
  const control = path.win32.join('C:/ProgramData', 'CauseTrailMaintenanceAuthority', 'v1')
  const fixtureData = {
    kind: 'TEST_ONLY_DISPATCH_SCOPE_NO_REAL_GRANT', case: caseName,
    context: {
      taskId: 'OFFLINE_DISPATCH_TASK', runId: 'OFFLINE_DISPATCH_RUN',
      freezeRoot: root, packageRoot: root, evidenceOutput: path.join(root, 'evidence'),
      target: path.join(root, 'never-created-target'), requestSha256: hash(randomUUID()),
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    },
  }
  // Only these fixture dependencies are replaced. Production admission functions
  // are covered by selected existing tests; this test exercises the real core,
  // generated launcher, stage guards, CreateNew claim, logs and finally blocks.
  const stubs = [
    "$script:OfflineFixture = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'fixture.json') -Raw | ConvertFrom-Json",
    'function Get-MaintenanceContext { $script:OfflineFixture.context }',
    "function Assert-MaintenanceGrant { [pscustomobject]@{approvalId='OFFLINE_TEST_APPROVAL_NOT_SIGNED'} }",
    "function Get-MaintenanceWindowsToken { [pscustomobject]@{sid='OFFLINE_TEST_MAINTAINER';elevated=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$true} }",
    'function Invoke-OfflineDispatchFixture {',
    '  Initialize-MaintenanceNative',
    '  $context = $script:OfflineFixture.context',
    "  $policy = [pscustomobject]@{maintenanceSid='OFFLINE_TEST_MAINTAINER';publicKeySha256='OFFLINE_NOT_A_KEY';publicKey='OFFLINE_NOT_A_KEY'}",
    "  Invoke-MaintenanceCore $context.freezeRoot $context.requestSha256 $policy (Join-Path $PSScriptRoot 'dummy-grant.txt') (Join-Path $PSScriptRoot 'state') 'PRODUCTION' $null",
    '}',
    'Export-ModuleMember -Function Invoke-OfflineDispatchFixture',
  ]
  await writeFile(path.join(root, 'CauseTrail.Maintenance.psm1'), moduleText.replaceAll(authority, root).replaceAll(control, root) + os.EOL + stubs.join(os.EOL), { flag: 'wx' })
  await writeFile(path.join(root, 'fixture.json'), JSON.stringify(fixtureData, null, 2), { flag: 'wx' })
  await writeFile(path.join(root, 'dummy-grant.txt'), 'TEST_ONLY_NOT_A_SIGNED_GRANT', { flag: 'wx' })
  const built = await invoke(['-FixtureRoot', root, '-BuildFixture'])
  assert.equal(built.code, 0, built.stderr)
  assert.equal(built.timedOut, false)
  const state = suffix => path.join(root, 'state', fixtureData.context.requestSha256 + suffix)
  if (caseName === 'LogFailure') await writeFile(state('.dispatch.json'), 'OFFLINE_PREEXISTING_LOG', { flag: 'wx' })
  return { root, state, fixtureData, run: () => invoke(['-FixtureRoot', root]) }
}

async function checkCleanup(result) {
  assert.equal(result.timedOut, false)
  const filename = result.stdout.match(/OFFLINE_CLEANUP=(.+)/)?.[1].trim()
  assert.ok(filename, result.stdout + result.stderr)
  const cleanup = await json(filename)
  for (const name of ['stateCleared', 'packageRestored', 'evidenceRestored', 'consoleRestored', 'locationUnchanged', 'grantUnlocked']) {
    assert.equal(cleanup[name], true, name + ': ' + JSON.stringify(cleanup))
  }
  assert.match(cleanup.powershell, /^5[.]1[.]/)
  assert.match(cleanup.sid, /-1038$/)
  assert.equal(cleanup.elevated, false)
  return cleanup
}

test('original source reproduces missing script Dispatch before deployment body', { ...win, skip: process.platform !== 'win32' || !beforePath }, async () => {
  const bytes = await readFile(beforePath)
  assert.equal(hash(bytes), '93ce179670bf9556640f96a2073ca88d15fec2d967aaea2e17ac08a61893bafc')
  const sample = await fixture('Original', bytes.toString('utf8'))
  const result = await sample.run()
  assert.equal(result.code, 1)
  const error = await json(path.join(sample.root, 'evidence/launcher-error.json'))
  assert.match(error.message, /[$]script:Dispatch/)
  assert.equal(error.line, 251)
  assert.match(error.stack, /Assert-CauseTrailMaintenanceDispatch/)
  assert.equal((await readdir(path.join(sample.root, 'evidence'))).includes('body-entered.txt'), false)
  await checkCleanup(result)
})

for (const caseName of ['Return', 'ScriptShadow']) {
  test('dispatch shares module state and restores resources: ' + caseName, win, async () => {
    const sample = await fixture(caseName)
    const result = await sample.run()
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /DISPATCH_RETURNED_INDEPENDENT_ACCEPTANCE_REQUIRED/)
    assert.equal(await readFile(path.join(sample.root, 'evidence/body-entered.txt'), 'utf8'), sample.fixtureData.context.requestSha256)
    assert.equal((await json(sample.state('.dispatch.json'))).exitCode, 0)
    assert.equal((await json(sample.state('.claim.json'))).state, 'CONSUMED_NO_RETRY')
    await checkCleanup(result)
  })
}

for (const [caseName, reason] of [
  ['MissingDispatch', 'MAINTENANCE_TRUSTED_DISPATCH_REQUIRED'],
  ['WrongPhase', 'MAINTENANCE_DISPATCH_ORDER_REJECTED'],
  ['WrongModule', 'MAINTENANCE_TRUSTED_DISPATCH_REQUIRED'],
  ['SkipDeployment', 'MAINTENANCE_DISPATCH_ORDER_REJECTED'],
  ['Reload', 'MAINTENANCE_TRUSTED_DISPATCH_REQUIRED'],
]) {
  test('dispatch fails closed before body: ' + caseName, win, async () => {
    const sample = await fixture(caseName)
    const result = await sample.run()
    assert.equal(result.code, 1)
    assert.match(result.stderr, new RegExp(reason))
    if (caseName === 'Reload') {
      // Force-removing an executing module also removes its private log helpers.
      // Admission must still fail; retain the first error, the claim and cleanup.
      assert.match(result.stderr, /OFFLINE_OUTER:MAINTENANCE_DISPATCH_FAILED:1:LAUNCHER:MAINTENANCE_TRUSTED_DISPATCH_REQUIRED/)
      assert.match(result.stderr, /MAINTENANCE_ERROR_EVIDENCE_WRITE_FAILED/)
      assert.equal((await json(sample.state('.claim.json'))).state, 'CONSUMED_NO_RETRY')
    } else {
      const error = await json(sample.state('.error.json'))
      assert.match(error.error, new RegExp(reason))
      assert.equal(error.claimRetained, true)
      assert.equal((await json(sample.state('.dispatch.json'))).exitCode, 1)
    }
    assert.equal((await readdir(path.join(sample.root, 'evidence'))).includes('body-entered.txt'), false)
    await checkCleanup(result)
  })
}

for (const caseName of ['BodyError', 'LogFailure', 'NativeExit']) {
  test('first failure and nonzero status survive cleanup: ' + caseName, win, async () => {
    const sample = await fixture(caseName)
    const result = await sample.run()
    assert.equal(result.code, 1)
    const error = await json(sample.state('.error.json'))
    const expected = caseName === 'NativeExit' ? /MAINTENANCE_DISPATCH_FAILED:23/ : /OFFLINE_FIRST_BODY_ERROR/
    assert.match(error.error, expected)
    assert.match(result.stderr, expected)
    if (caseName === 'LogFailure') {
      assert.equal(await readFile(sample.state('.dispatch.json'), 'utf8'), 'OFFLINE_PREEXISTING_LOG')
      assert.match(result.stderr, /MAINTENANCE_DISPATCH_LOG_FAILED/)
    } else {
      const dispatch = await json(sample.state('.dispatch.json'))
      assert.equal(dispatch.exitCode, caseName === 'NativeExit' ? 23 : 1)
      assert.match(dispatch.firstError, expected)
    }
    await checkCleanup(result)
  })
}

test('offline consumed claim cannot be reused after failure', win, async () => {
  const sample = await fixture('BodyError')
  const first = await sample.run()
  assert.equal(first.code, 1)
  const before = await Promise.all(['.claim.json', '.dispatch.json', '.error.json'].map(suffix => readFile(sample.state(suffix))))
  const second = await sample.run()
  assert.equal(second.code, 1)
  assert.match(second.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
  const afterBytes = await Promise.all(['.claim.json', '.dispatch.json', '.error.json'].map(suffix => readFile(sample.state(suffix))))
  assert.deepEqual(afterBytes, before)
  await checkCleanup(first)
  await checkCleanup(second)
})

after(async () => {
  const report = path.join(evidenceRoot, 'offline-dispatch-process-results.json')
  await writeFile(report, JSON.stringify({
    kind: 'OFFLINE_FIXTURES_NOT_WINDOWS_DEPLOYMENT_ACCEPTANCE',
    moduleSha256: hash(await readFile(modulePath)),
    protectedWrites: 0, realGrantUsed: false, realDeploymentExecuted: false, results,
  }, null, 2), { flag: 'wx' })
  console.log('DISPATCH_OFFLINE_EVIDENCE=' + report)
})
