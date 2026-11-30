import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RECOVERY_HANDOFF_PINS, renderRecoverySigner, renderRecoveryOperator } from '../scripts/prepare-docker-joint-recovery-handoff.mjs'
import { renderCompleteRecoveryOperator } from '../scripts/prepare-docker-joint-entry-replacement-signing.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = path.join(path.dirname(root), 'outputs/causetrail-bootstrap-entry-replacement-20261110/recovery-handoff-final-authorizable-complete-v2')
const signer = await readFile(path.join(output, 'BOOTSTRAP_RECOVERY_INSTALL_SIGNER.ps1'), 'utf8')
const operator = await readFile(path.join(output, 'DEPLOYMENT_RECOVERY_OPERATOR_COMMANDS.ps1'), 'utf8')
const oldSigner = await readFile(RECOVERY_HANDOFF_PINS.signerPath, 'utf8')
const oldOperator = await readFile(RECOVERY_HANDOFF_PINS.operatorPath, 'utf8')
const sha = text => createHash('sha256').update(text).digest('hex')

test('actual final handoff bytes are reproducible exact-anchor adaptations of retained originals', async () => {
  const bindings = JSON.parse(await readFile(path.join(output, 'RECOVERY_HANDOFF_BINDINGS.json'), 'utf8'))
  assert.equal(signer, renderRecoverySigner(oldSigner))
  assert.equal(operator, renderCompleteRecoveryOperator(oldOperator))
  for (const file of bindings.files) assert.equal(sha(await readFile(path.join(output, file.path))), file.sha256)
  assert.equal(bindings.productionApproval, false)
  assert.equal(bindings.signed, false)
  assert.equal(bindings.actualFixedPinGate.status, 'PASS_OFFLINE_BOOTSTRAP_FIXED_PIN_CONSISTENCY')
})

test('signer and Operator fix the new deployment/Plan/entry while preserving product request', () => {
  for (const source of [signer, operator]) {
    for (const value of [RECOVERY_HANDOFF_PINS.deploymentId, RECOVERY_HANDOFF_PINS.planSha256, RECOVERY_HANDOFF_PINS.entrySha256,
      RECOVERY_HANDOFF_PINS.installationDigest, RECOVERY_HANDOFF_PINS.requestDigest]) assert.ok(source.includes(value))
    for (const old of ['3a735218-eeb0-41e0-adde-1693c9ec8431', 'b235148df4b123d30676cb5ff26c553bdcf62ccabebf2f5164259ae8164bfa7a',
      '833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb']) assert.ok(!source.includes(old))
  }
})

test('only Bootstrap payload/sign/publish exists; original Controller Grant cannot be reissued', () => {
  for (const forbidden of ['CONTROLLER_INSTALLATION_PAYLOAD.json', '$ControllerApprovalId', '$controllerBytes', "kind='controller'"])
    assert.ok(!signer.includes(forbidden))
  assert.ok(signer.includes("foreach($item in @([pscustomobject]@{kind='bootstrap';bytes=$bootstrapBytes;target=$bootstrapTarget}))"))
  assert.ok(signer.includes('Assert-RecoveryExistingControllerGrant $ExistingControllerGrantSha256 $ControllerReuseAuthorizationReference $bindings.expiresAt $inputs $held'))
  assert.ok(signer.includes('INSTALL_GRANT_EXISTING_CONTROLLER_EXPIRED_BLOCKED_NO_REISSUE'))
  assert.ok(signer.includes('INSTALL_GRANT_BOOTSTRAP_EXCEEDS_EXISTING_CONTROLLER_WINDOW'))
  assert.ok(signer.includes('ORIGINAL_UNMODIFIED_VALID_UNCONSUMED_EXPLICIT_RECOVERY_APPROVAL_ONLY'))
})

test('mandatory actual pin gate precedes input/signing/Operator execution; original stage contracts remain', () => {
  assert.ok(signer.includes('Invoke-RecoveryFixedPinGate\n    $inputs=Read-FixedSigningInputs $held'))
  assert.ok(signer.includes('Invoke-RecoveryFixedPinGate\n            $attemptedTargets.Add($item.target)'))
  assert.ok(operator.includes('Invoke-RecoveryFixedPinGate\n    Initialize-OperatorLogs'))
  assert.ok(operator.includes('Invoke-RecoveryFixedPinGate\n    Assert-Protected $Entry;Assert-Hash $Entry $EntryHash'))
  assert.match(operator, /\[ValidateSet\('PREINSTALL','INSTALL','READBACK','PREPARE_FINALIZE','FINALIZE','PUBLISH'\)\]\[string\]\$Stage/)
  assert.ok(operator.includes("$Stage+'.'+$DeploymentId+'."))
  for (const source of [signer, operator]) {
    assert.ok(source.includes('WaitForExit(30000)'))
    assert.ok(source.includes('ReadToEndAsync()'))
    assert.ok(source.includes("$info.EnvironmentVariables.Remove('NODE_OPTIONS')"))
    assert.ok(source.includes(RECOVERY_HANDOFF_PINS.checkerSha256))
    assert.ok(source.includes(RECOVERY_HANDOFF_PINS.policySidecarSha256))
  }
})

test('upstream source-anchor drift is rejected instead of silently generating a new signer or Operator', () => {
  assert.throws(() => renderRecoverySigner(oldSigner.replace("deploymentId='3a735218", "deploymentId='tampered-3a735218")), /RECOVERY_EXACT_SOURCE_ANCHOR_REQUIRED/)
  assert.throws(() => renderRecoveryOperator(oldOperator.replace("$EntryHash='833f5c5e", "$EntryHash='tampered-833f5c5e")), /RECOVERY_EXACT_SOURCE_ANCHOR_REQUIRED/)
})

test('WinPS5.1 syntax and isolated Controller reuse crypto/expiry/rejection helper', () => {
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
    '-File', path.join(root, 'test/docker-joint-recovery-handoff-process.ps1'), '-Signer', path.join(output, 'BOOTSTRAP_RECOVERY_INSTALL_SIGNER.ps1'),
    '-Operator', path.join(output, 'DEPLOYMENT_RECOVERY_OPERATOR_COMMANDS.ps1'),
    '-BootstrapSource', path.join(RECOVERY_HANDOFF_PINS.planRoot, 'bootstrap-source/Invoke-DockerJointAdmissionBootstrap.ps1')],
  { encoding: 'utf8', timeout: 30000, windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const summary = JSON.parse(result.stdout.trim())
  assert.equal(summary.status, 'PASS_OFFLINE_RECOVERY_HANDOFF_HELPER')
  assert.equal(summary.productionPrivateKeyCalls, 0)
  assert.equal(summary.protectedReads, 0)
  assert.equal(summary.cases, 11)
})
