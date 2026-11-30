import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { it } from 'node:test'
const root = 'D:/MiniCode/minicode-reproduction/outputs/causetrail-install-contract-migration-20261112'
const inherited = 'D:/MiniCode/minicode-reproduction/outputs/causetrail-install-recovery-binding-20261112'
const ps = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const sha = b => createHash('sha256').update(b).digest('hex')
const build = JSON.parse(await readFile(root + '/BUILD_RESULT.json', 'utf8'))
it('inherited 106-file candidate stays byte-identical; overlay only binds the fixed recovery consumers', async () => {
  const b = await readFile(inherited + '/CANDIDATE_FREEZE_INDEX.json')
  assert.equal(sha(b), 'e0ccdddac7df0c36a5a3e8afe918a6a72d3e0b0d874b21b7ca95ca2f798c0c4a')
  for (const f of JSON.parse(b).files) assert.equal(sha(await readFile(f.path)), f.sha256, f.path)
  const consumer = build.files[0]
  assert.equal(sha(await readFile(consumer.path)), consumer.sha256)
  assert.equal(sha(await readFile('scripts/Invoke-CauseTrailInstallRecoveryMaintenance.ps1')), consumer.sha256)
  for (const name of ['FIXED_INSTALL_RECOVERY_SIGNER.ps1', 'RECOVERED_INSTALL_PAIR_SIGNER.ps1']) assert.ok((await readFile(root + '/' + name, 'utf8')).includes(consumer.sha256))
})
it('new INSTALL pair signer requires both authenticated protected recovery publications before CNG', async () => {
  const text = await readFile(root + '/RECOVERED_INSTALL_PAIR_SIGNER.ps1', 'utf8')
  for (const action of ['RETIRE_INSTALL_PAIR', 'UPGRADE_BOOTSTRAP']) {
    const index = text.indexOf(`Read-RMBundle (Get-RMContract '${action}')`)
    assert.ok(index > 0 && index < text.indexOf('$privateKey=[Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey'))
  }
  assert.ok(text.includes('INSTALL_RECOVERY_OLD_APPROVAL_REUSE_REJECTED'))
  assert.ok(text.includes("planSha256='722005b83931d0c7515c24a8ce8832752849b9b053624fb52a6c487c90ad8560'"))
})
it('only enumerated fixed recovery purposes are exposed, no arbitrary target or payload signing', async () => {
  const text = await readFile(root + '/FIXED_INSTALL_RECOVERY_SIGNER.ps1', 'utf8')
  assert.ok(text.includes("[ValidateSet('RETIRE_INSTALL_PAIR','UPGRADE_BOOTSTRAP')]"))
  assert.ok(text.includes('RM_SIGN_PAYLOAD_RECONSTRUCTION_REJECTED'))
})
it('actual signer invocation rejects current SID1001 before any production-key or publication branch', () => {
  const pin = build.files[1]
  const r = spawnSync(ps, ['-NoLogo', '-NoProfile', '-File', pin.path, '-Mode', 'SIGN', '-Purpose', 'RETIRE_INSTALL_PAIR', '-ApprovedScriptSha256', pin.sha256, '-BindingsSha256', 'a'.repeat(64), '-ExplicitAuthorizationReference', 'UNAPPROVED'], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  assert.equal(r.status, 1)
  assert.ok(r.stderr.includes('RM_SIGN_SID1032_NONADMIN_REQUIRED'), r.stderr)
  assert.equal(r.stdout.length, 0)
})
it('WinPS51 x64 parses actual new candidate and directly affected source/test files without executing them', () => {
  const files = [...build.files.map(f => f.path), path.resolve('scripts/Invoke-CauseTrailInstallRecoverySigning.ps1'), path.resolve('test/install-contract-migration.test.ps1')]
  const literals = files.map(f => "'" + f.replaceAll("'", "''") + "'").join(',')
  const code = `$ErrorActionPreference='Stop';foreach($f in @(${literals})){$t=$null;$e=$null;$null=[Management.Automation.Language.Parser]::ParseFile($f,[ref]$t,[ref]$e);if($e.Count){throw ($e|Out-String)}};if($PSVersionTable.PSVersion.Major -ne 5 -or -not [Environment]::Is64BitProcess){throw 'WINPS51_X64_REQUIRED'};exit 0`
  const r = spawnSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', code], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.equal(r.status, 0, r.stderr)
})
