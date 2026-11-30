import assert from 'node:assert/strict'
import { readFile, writeFile, mkdtemp, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { it } from 'node:test'
const root = 'D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-install-contract-migration-path-fix-20261112'
const oldRoot = 'D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-install-contract-migration-20261112'
const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const bindings = JSON.parse(await readFile(path.join(root, 'FILES_AND_BINDINGS.json')))
it('all new code pins match; old executed Consumer, freeze and T0 stay unchanged', async () => {
  for (const pin of [bindings.consumer, bindings.signer, bindings.pair, bindings.helper, bindings.factory, ...bindings.wrappers, ...bindings.sourceFiles]) assert.equal(sha(await readFile(pin.path)), pin.sha256, pin.path)
  assert.equal(sha(await readFile(path.join(oldRoot, 'INSTALL_RECOVERY_CONSUMER.ps1'))), '83754df8462081a358e06885b7bc49900009608f99b12bdcf26fd048a29f1b14')
  assert.equal(sha(await readFile(path.join(oldRoot, 'DELIVERY_FREEZE_INDEX.json'))), '274ed52ab1b0a0dfc9c7cfd9b179e26cea971093e5b08d3f689e99fa462c4657')
  const failureRoot = 'D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-install-observe-root-cause-20261112'
  assert.equal(sha(await readFile(path.join(failureRoot, 'USER_REPORTED_FAILURE.json'))), '48ae328c2dfe320c275c0fc55ccee1571c6ecb796d3449d0c114e24e2af46860')
})
it('reused handoff templates change only exact code paths and hashes; runtime outputs do not move', async () => {
  const oldFiles = JSON.parse(await readFile(path.join(oldRoot, 'DELIVERY_FREEZE_INDEX.json'))).files
  const replacements = []
  for (const current of [bindings.consumer, bindings.signer, bindings.pair, bindings.helper, bindings.factory]) {
    const old = oldFiles.find(f => path.basename(f.path) === path.basename(current.path))
    if ([bindings.helper.path, bindings.factory.path].includes(current.path)) {
      let expected = await readFile(old.path, 'utf8')
      for (const [before, after] of replacements) expected = expected.replaceAll(before, after)
      assert.equal(await readFile(current.path, 'utf8'), expected)
    }
    replacements.push([old.path, current.path], [old.sha256, current.sha256])
  }
  for (const item of bindings.runtimeArtifacts) {
    assert.equal(path.dirname(item.path), oldRoot)
    if (item.state.startsWith('ABSENT')) await assert.rejects(lstat(item.path), { code: 'ENOENT' })
    else if (item.sha256) assert.equal(sha(await readFile(item.path)), item.sha256)
  }
})
it('fixed signer is exact existing CNG adapter with only entry-path and digest rendering', async () => {
  const template = await readFile('scripts/Invoke-CauseTrailInstallRecoverySigning.ps1', 'utf8')
  const actual = await readFile(bindings.signer.path, 'utf8')
  assert.equal(actual, template.replace('__RECOVERY_CONSUMER_SHA256__', bindings.consumer.sha256))
  const pair = await readFile(bindings.pair.path, 'utf8')
  for (const action of ['RETIRE_INSTALL_PAIR', 'UPGRADE_BOOTSTRAP']) assert.ok(pair.indexOf(`Read-RMBundle (Get-RMContract '${action}')`) < pair.indexOf('$privateKey=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey'))
  assert.ok(pair.includes(`$recoveryEntrySha='${bindings.consumer.sha256}'`))
  assert.ok(actual.includes('RM_SIGN_SEPARATE_RAW_BINDINGS_APPROVAL_REQUIRED'))
  assert.ok(actual.includes('RM_SIGN_EXISTING_NONEXPORTABLE_USER_CNG_REQUIRED'))
})
it('actual new outer wrapper rejects wrong bytes before invoking any entry', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'causetrail-path-fix-outer-'))
  const entry = path.join(temp, 'must-not-run.ps1')
  await writeFile(entry, "[Console]::WriteLine('OFFLINE_ENTRY_WAS_INVOKED');exit 91", { flag: 'wx' })
  const original = await readFile(bindings.wrappers[0].path, 'utf8')
  const fixture = original.replace(`$entry='${bindings.consumer.path}'`, `$entry='${entry}'`)
  assert.notEqual(fixture, original)
  const script = path.join(temp, 'outer.ps1')
  await writeFile(script, fixture, { flag: 'wx' })
  const result = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], { windowsHide: true, timeout: 10000, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.trim(), 'STOP_ENTRY_SHA')
})
it('only ordinary metadata default modes run; no OBSERVE/SIGN/maintenance mode invoked', () => {
  for (const [file, flags, state] of [[bindings.helper, ['-Step', 'CONTRACT'], 'ORDINARY_HANDOFF_NOT_AUTHORIZED'], [bindings.factory, ['-Mode', 'DESCRIBE'], 'ORDINARY_FACTORY_NOT_SIGN_OR_INSTALL_AUTHORITY']]) {
    const result = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', file.path, ...flags], { windowsHide: true, timeout: 10000, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.equal(JSON.parse(result.stdout).state, state)
  }
})
it('new authorization requests remain unapproved and bind original objects and fixed output root', async () => {
  const request = JSON.parse(await readFile(path.join(root, 'AUTHORIZATION_REQUEST.json')))
  assert.equal(request.productionApproval, false)
  assert.equal(request.approvalId, null)
  assert.equal(request.fixedPathCorrection.runtimeArtifactRoot, oldRoot)
  assert.equal(request.fixedPathCorrection.oldApprovalCoversNewBytes, false)
  assert.equal(request.fixedPathCorrection.historicalT0FirstLeaf, 'NOT_VERIFIED')
  assert.ok(request.approvals.every(item => item.approved === false))
  assert.equal(request.approvals[0].entry.sha256, bindings.consumer.sha256)
  assert.equal(request.approvals[3].signer.sha256, bindings.pair.sha256)
  assert.ok(request.firstExecutionTrust.includes('External independent approval'))
})
