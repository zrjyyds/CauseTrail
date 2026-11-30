import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, mkdtemp, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ENTRY_REPLACEMENT_SIGNING_PINS, renderEntryReplacementSigner, renderEntryReplacementSddlFix, renderCompleteRecoveryOperator } from '../scripts/prepare-docker-joint-entry-replacement-signing.mjs'
import { RECOVERY_HANDOFF_PINS } from '../scripts/prepare-docker-joint-recovery-handoff.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = path.join(path.dirname(root), 'outputs/causetrail-bootstrap-entry-replacement-20261110/recovery-handoff-final-authorizable-complete-v2')
const retainedScript = await readFile(path.join(output, 'BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1'), 'utf8')
const old = await readFile(RECOVERY_HANDOFF_PINS.signerPath, 'utf8')
const consumer = await readFile(ENTRY_REPLACEMENT_SIGNING_PINS.consumerSource, 'utf8')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const script = renderEntryReplacementSigner(old, consumer)
const fixture = await mkdtemp(path.join(path.dirname(root), 'outputs/causetrail-entry-replacement-sddl-test-'))
const scriptPath = path.join(fixture, 'BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1')
await writeFile(scriptPath, script, { flag: 'wx' })

test('actual replacement signer exactly reproduces pinned Consumer contract and retained CNG mechanics', async () => {
  assert.equal(script, renderEntryReplacementSddlFix(retainedScript))
  const bindings = JSON.parse(await readFile(path.join(output, 'RECOVERY_HANDOFF_BINDINGS.json'), 'utf8'))
  for (const file of bindings.files) assert.equal(hash(await readFile(path.join(output, file.path))), file.sha256)
  assert.equal(bindings.replacement.consumerSha256, ENTRY_REPLACEMENT_SIGNING_PINS.consumerSha256)
  assert.equal(bindings.productionApproval, false)
  assert.ok(script.includes('Microsoft Software Key Storage Provider'))
  assert.ok(script.includes('CngExportPolicies]::None'))
  assert.ok(script.includes('[IO.FileMode]::CreateNew'))
  assert.ok(script.includes('$stream.Flush($true)'))
})

test('current frozen version changes only the SDDL object types and rejects ambiguous regeneration', async () => {
  const frozenPath = path.join(path.dirname(root), 'outputs/causetrail-docker-version-binding-20261111/candidate-final/tools/BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1')
  const frozen = await readFile(frozenPath, 'utf8')
  assert.equal(hash(Buffer.from(frozen)), '88864cf3ecc2069857b36595f4c4755014c15f22bd5e90db5e7d71436a591975')
  const fixed = renderEntryReplacementSddlFix(frozen)
  assert.equal(fixed.replace('    $targetAcl=[Security.AccessControl.FileSecurity]::new();$targetAcl.SetSecurityDescriptorSddlForm($TargetSddl)\n    Assert-ReplacementSecurity $targetAcl $TargetSddl\n    $parentAcl=[Security.AccessControl.DirectorySecurity]::new();$parentAcl.SetSecurityDescriptorSddlForm($ParentSddl)\n    Assert-ReplacementSecurity $parentAcl $ParentSddl',
    '    foreach($sddl in @($TargetSddl,$ParentSddl)){\n        $acl=[Security.AccessControl.FileSecurity]::new();$acl.SetSecurityDescriptorSddlForm($sddl)\n        Assert-ReplacementSecurity $acl $sddl\n    }'), frozen)
  assert.throws(() => renderEntryReplacementSddlFix(fixed), /REPLACEMENT_SIGNER_EXACT_ANCHOR_REQUIRED/)
  assert.throws(() => renderEntryReplacementSddlFix(frozen + frozen), /REPLACEMENT_SIGNER_EXACT_ANCHOR_REQUIRED/)
})

test('replacement signer is default PREPARE and has one fixed publication purpose, separate from both INSTALL Grants', () => {
  assert.ok(script.includes("[ValidateSet('PREPARE','SIGN')][string]$Mode='PREPARE'"))
  assert.ok(script.includes('CAUSETRAIL_DOCKER_BOOTSTRAP_ENTRY_REPLACEMENT_V1'))
  assert.ok(script.includes("($pins.deploymentId+'.bootstrap-entry-replacement.json')"))
  assert.ok(script.includes("foreach($item in @([pscustomobject]@{kind='replacement';bytes=$bootstrapBytes;target=$bootstrapTarget}))"))
  for (const prohibited of ["kind='bootstrap'", "kind='controller'", "($pins.deploymentId+'.bootstrap-install.json')", 'CONTROLLER_INSTALLATION_PAYLOAD.json', '$ExistingControllerGrant']) assert.ok(!script.includes(prohibited))
  for (const required of ['expectedTargetSddl', 'expectedParentSddl', 'readbackEvidenceSha256', 'readbackEvidenceFile', 'consumerSha256',
    'SIGN_FIXED_ENTRY_REPLACEMENT_ONLY', 'INSTALL_GRANT_EXPLICIT_APPROVED_BINDINGS_REQUIRED', 'Invoke-RecoveryFixedPinGate', 'Assert-ReplacementSecurity']) assert.ok(script.includes(required))
})

test('consumer drift and old signer drift fail closed before ordinary generation', () => {
  assert.throws(() => renderEntryReplacementSigner(old, consumer + '# drift'), /REPLACEMENT_CONSUMER_SOURCE_HASH_REQUIRED/)
  assert.throws(() => renderEntryReplacementSigner(old.replace("deploymentId='3a735218", "deploymentId='changed-3a735218"), consumer), /RECOVERY_EXACT_SOURCE_ANCHOR_REQUIRED/)
})

test('complete recovery Operator preserves all stage contracts and pins actual final preparation bytes', async () => {
  const oldOperator = await readFile(RECOVERY_HANDOFF_PINS.operatorPath, 'utf8')
  const operator = await readFile(path.join(output, 'DEPLOYMENT_RECOVERY_OPERATOR_COMMANDS.ps1'), 'utf8')
  assert.equal(operator, renderCompleteRecoveryOperator(oldOperator))
  assert.ok(operator.includes("[ValidateSet('PREINSTALL','INSTALL','READBACK','PREPARE_FINALIZE','FINALIZE','PUBLISH')]"))
  assert.ok(operator.includes("Require-Operator (-not (Test-Path -LiteralPath $Entry)) 'OPERATOR_ENTRY_EXISTS_STOP_NO_OVERWRITE'"))
  assert.ok(operator.includes("Assert-Hash $preparer '241d1870a8e2db7132bda499700f2e72ead0c56ce99d3418db99cd0078a8fcc9'"))
  assert.ok(operator.includes("Assert-GrantWindow $FinalizeGrant 'FINALIZE'"))
  assert.ok(operator.includes("'OPERATOR_CONTROLLER_REUSE_APPROVAL_REQUIRED'"))
})

test('WinPS5.1 actual replacement payload and original-byte RSA verification reject scope/ACL/crypto drift', () => {
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.join(root, 'test/docker-joint-entry-replacement-signing-process.ps1'), '-Signer', scriptPath, '-Operator', path.join(output, 'DEPLOYMENT_RECOVERY_OPERATOR_COMMANDS.ps1'),
    '-BootstrapSource', path.join(RECOVERY_HANDOFF_PINS.planRoot, 'bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1')],
  { encoding: 'utf8', timeout: 30000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const receipt = JSON.parse(result.stdout.trim())
  assert.equal(receipt.status, 'PASS_OFFLINE_REPLACEMENT_SIGNER_HELPER')
  assert.equal(receipt.cases, 19)
  assert.equal(receipt.realParentSddlRegression, 'PASS_OFFLINE_RETAINED_SDDL_NOT_LIVE_ACL')
  assert.equal(receipt.productionPrivateKeyCalls, 0)
  assert.equal(receipt.protectedReads, 0)
})
