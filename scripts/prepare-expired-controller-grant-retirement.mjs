import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import process from 'node:process'
import { createHash } from 'node:crypto'
import { readFile, mkdir, writeFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputs = path.join(path.dirname(sourceRoot), 'outputs')
export const RETIREMENT_PACKAGE = Object.freeze({
  retainedSigner: path.join(outputs, 'causetrail-bootstrap-consumer-activation-20261110/activation-package-final/BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1'),
  retainedSignerSha256: '993758dd4065e44c58a596688e7706a47dc6b9ba11e9a700bf447d147be72c5d',
  entry: path.join(sourceRoot, 'scripts/Invoke-CauseTrailExpiredControllerGrantRetirement.ps1'),
  root: path.join(outputs, 'causetrail-e2e-blockers-20261111/retirement-package-final'),
})
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function exact(source, before, after) {
  assert.equal(source.split(before).length, 2, 'RETIREMENT_ADAPTER_ANCHOR_REQUIRED:' + before.slice(0, 70))
  return source.replace(before, () => after)
}
function section(source, name, next) {
  const start = source.indexOf('function ' + name + '(') >= 0 ? source.indexOf('function ' + name + '(') : source.indexOf('function ' + name + ' {')
  const end = source.indexOf('function ' + next, start + 1)
  assert.ok(start >= 0 && end > start, 'RETIREMENT_FUNCTION_REQUIRED:' + name)
  return source.slice(start, end)
}
export function renderRetirementSigner(retained, entry) {
  const entrySha = hash(Buffer.from(entry))
  entry = entry.replaceAll('\r\n', '\n')
  let text = retained.replaceAll('\r\n', '\n')
  const start = text.indexOf('function Require-Activation('), end = text.indexOf('$held=[Collections.Generic.List[IDisposable]]::new();', start)
  assert.ok(start > 0 && end > start)
  const pure = [section(entry, 'Require-Retirement', 'Get-RetirementHash'), section(entry, 'Get-RetirementContract', 'Assert-RetirementScope'),
    section(entry, 'Assert-RetirementScope', 'Assert-RetirementOldGrant'), section(entry, 'Assert-RetirementSecurity', 'Invoke-RetirementTransaction')].join('\n')
  text = text.slice(0, start) + pure + '\n' + text.slice(end)
  text = exact(text, `        activationEntrySource='${path.join(outputs, 'causetrail-bootstrap-consumer-activation-20261110/activation-entry/Invoke-CauseTrailBootstrapReplacementConsumerActivation.ps1')}'`, `        activationEntrySource='${RETIREMENT_PACKAGE.entry}'`)
  text = exact(text, "        activationEntrySha256='48c74e1f6543cd54db8c550bc4412db70d8c8b03aebfda8fd640082f0badb3cc'", `        activationEntrySha256='${entrySha}'`)
  const a = text.indexOf('function Get-FixedInstallGrantPayloads('), b = text.indexOf('function Read-FixedSigningInputs(', a)
  assert.ok(a > 0 && b > a)
  text = text.slice(0, a) + `function Get-FixedInstallGrantPayloads($Policy,$Request,[string]$RetirementApprovalId,[string]$IssuedAt,[string]$ExpiresAt,[string]$EvidenceFile,[string]$EvidenceSha) {
    $pins=Get-FixedInstallGrantPins
    Assert-InstallGrantWindow $IssuedAt $ExpiresAt
    Assert-InstallGrantOrdinary $EvidenceFile
    $receipt=Read-InstallGrantStrictJson (Read-InstallGrantLocked $EvidenceFile $EvidenceSha $held)
    Require-InstallGrant ($receipt.schema -ceq 'causetrail.controller.expired-grant-retirement.readback.v1' -and $receipt.status -ceq 'OBSERVED_NOT_AUTHORIZED' -and $receipt.originalSignature -ceq 'VERIFIED_RSA_SHA256_PKCS1' -and $receipt.oldGrantExpired -ceq $true -and $receipt.requestDigest -ceq $pins.requestDigest -and $receipt.installationDigest -ceq $pins.installationDigest) 'RETIREMENT_ACTUAL_READBACK_REQUIRED'
    $fields=[ordered]@{}
    foreach($p in (Get-RetirementContract).PSObject.Properties){$fields[$p.Name]=$p.Value}
    $fields.entrySha256=$pins.retirementEntrySha256;$fields.keyId=$Policy.keyId;$fields.hostId=$Policy.hostId
    $fields.approvalId=$RetirementApprovalId;$fields.issuedAt=$IssuedAt;$fields.expiresAt=$ExpiresAt
    foreach($name in @('oldGrantSha256','oldGrantSddl','approvalsSddl','stateSddl')){$fields[$name]=$receipt.$name}
    $fields.readbackEvidenceSha256=$EvidenceSha;$payload=[pscustomobject]$fields
    $null=Assert-RetirementScope $payload $Policy $pins.retirementEntrySha256 ([DateTimeOffset]::UtcNow)
    foreach($name in @('oldGrantSddl','approvalsSddl','stateSddl')){$acl=[Security.AccessControl.DirectorySecurity]::new();$acl.SetSecurityDescriptorSddlForm($payload.$name);$writers=if($name -ceq 'stateSddl'){@()}else{@($fields.approverSid)};Assert-RetirementSecurity $acl $payload.$name $writers ($name -cne 'oldGrantSddl')}
    [pscustomobject]@{bootstrap=$payload}
}
` + text.slice(b)
  text = exact(text, '    [string]$ExpectedParentSddl,\n', '')
  text = exact(text, '$ActivationApprovalId $IssuedAt $ExpiresAt $ExpectedParentSddl $ReadbackEvidenceSha256', '$RetirementApprovalId $IssuedAt $ExpiresAt $ReadbackEvidenceFile $ReadbackEvidenceSha256')
  text = exact(text, '$bindings.activationApprovalId $bindings.issuedAt $bindings.expiresAt $bindings.expectedParentSddl $bindings.readbackEvidenceSha256', '$bindings.retirementApprovalId $bindings.issuedAt $bindings.expiresAt $bindings.readbackEvidenceFile $bindings.readbackEvidenceSha256')
  text = exact(text, 'expectedParentSddl=$ExpectedParentSddl;', '')
  text = exact(text, "        Assert-InstallGrantAbsent (Get-ActivationContract).target\n        Assert-ActivationSecurity (Get-Acl -LiteralPath $pins.authorityRoot -ErrorAction Stop) $bindings.expectedParentSddl", '        # High-only Claim, old Grant and state verification belongs to the fixed retirement Consumer.')
  text = text.replaceAll('Assert-ActivationScope', 'Assert-RetirementScope')
  for (const [before, after] of [
    ['ActivationApprovalId', 'RetirementApprovalId'], ['activationApprovalId', 'retirementApprovalId'],
    ['activationEntrySource', 'retirementEntrySource'], ['activationEntrySha256', 'retirementEntrySha256'],
    ['causetrail.bootstrap.consumer-activation.signing-bindings.v1', 'causetrail.controller.expired-grant-retirement.signing-bindings.v1'],
    ['BOOTSTRAP_CONSUMER_ACTIVATION_PAYLOAD', 'EXPIRED_CONTROLLER_GRANT_RETIREMENT_PAYLOAD'],
    ['.bootstrap-replacement-consumer-activation.json', '.expired-controller-grant-retirement.json'],
    ["'activation'", "'retirement'"], ['SIGN_FIXED_CONSUMER_ACTIVATION_ONLY', 'SIGN_FIXED_EXPIRED_CONTROLLER_GRANT_RETIREMENT_ONLY'],
    ['INSTALL_GRANT_FIXED_ACTIVATION_ONLY', 'INSTALL_GRANT_FIXED_RETIREMENT_ONLY'],
  ]) text = text.replaceAll(before, after)
  assert.ok(!text.includes('Assert-Activation') && !text.includes('Get-ActivationContract'), 'RETIREMENT_OLD_PURPOSE_REMAINS:' + JSON.stringify(text.match(/(?:Assert-Activation[\w-]*|Get-ActivationContract)/g)))
  return text
}
export async function prepareRetirementPackage({ output = RETIREMENT_PACKAGE.root } = {}) {
  assert.ok(path.isAbsolute(output) && output.startsWith(outputs + path.sep), 'RETIREMENT_ORDINARY_OUTPUT_REQUIRED')
  const p = { ...RETIREMENT_PACKAGE, root: output }
  await assert.rejects(lstat(p.root), { code: 'ENOENT' }, 'RETIREMENT_PACKAGE_EXISTS_NO_OVERWRITE')
  const [retained, entry] = await Promise.all([readFile(p.retainedSigner), readFile(p.entry)])
  assert.equal(hash(retained), p.retainedSignerSha256, 'RETIREMENT_RETAINED_SIGNER_RAW_PIN')
  const signer = Buffer.from(renderRetirementSigner(retained.toString('utf8'), entry.toString('utf8')))
  await mkdir(p.root, { recursive: true })
  await writeFile(path.join(p.root, 'EXPIRED_CONTROLLER_GRANT_RETIREMENT_SIGNER.ps1'), signer, { flag: 'wx' })
  const request = { documentKind: 'UNSIGNED_FIXED_RETIREMENT_AUTHORIZATION_REQUEST_NOT_A_GRANT', signed: false, productionApproval: false,
    status: 'STOP_BEFORE_NEW_PURPOSE_SIGNING_AND_PROTECTED_RETIREMENT', entry: p.entry, entrySha256: hash(entry), signerSha256: hash(signer),
    deploymentId: '66f7152f-1581-458a-b542-0696e53915a2', planSha256: 'dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739',
    requestDigest: 'a9accade86b64e2e66ad0f7d430c7e7008f406d5677ce09ff2a681669007c6c2',
    oldGrantSha256: null, oldGrantSddl: null, approvalsSddl: null, stateSddl: null, readbackEvidenceSha256: null, approvalId: null, issuedAt: null, expiresAt: null,
    authority: 'NEW_FIXED_CONFIGURATION_MAINTENANCE_SCOPE_REQUIRES_INDEPENDENT_EXPLICIT_APPROVAL_NOT_INHERITED_FROM_INSTALL',
    permitted: ['VERIFY_EXISTING_RSA_TRUST_AND_EXACT_EXPIRED_INSTALL_GRANT', 'REQUIRE_UNCONSUMED_UNREVOKED_UNINSTALLED_STATE', 'CONSUME_FIXED_NEW_RETIREMENT_CLAIM_ONCE',
      'PRESERVE_EXACT_OLD_BYTES_AND_SECURITY_IN_BA_SYSTEM_WRITE_ONLY_CUSTODY_WITH_SID1032_READ', 'RETIRE_ONLY_ORIGINAL_EXCLUSIVE_HANDLE_AFTER_DURABLE_VERIFIED_ARCHIVE', 'INDEPENDENT_READBACK_REQUIRED_BEFORE_NEW_INSTALL_GRANT_PUBLICATION'],
    forbidden: ['MODIFY_PLAN_REQUEST_OR_OLD_GRANT_BYTES', 'DELETE_OR_RESET_INSTALL_CLAIMS', 'MODIFY_POLICY_OR_EXISTING_ACL', 'SIGN_OR_PUBLISH_INSTALL_GRANTS', 'INSTALL_OR_TASK_START', 'ROLLBACK_OR_RETRY'],
    missingInput: 'ACTUAL_SID1001_HIGH_READONLY_OLD_GRANT_HASH_AND_OWNER_DACL_RECEIPT', productionOperations: 0 }
  await writeFile(path.join(p.root, 'RETIREMENT_AUTHORIZATION_REQUEST.json'), JSON.stringify(request, null, 2) + '\n', { flag: 'wx' })
  return request
}
// The former recovery signer only inherits a still-valid Controller Grant.
// Keep its original pair-signing implementation and change fixed bindings only;
// actual, independently approved retirement receipts are mandatory before reuse.
export function renderFreshInstallPairSigner(original, retirementSigner) {
  let text = original.replaceAll('\r\n', '\n')
  const root = path.join(outputs, 'causetrail-install-fixed-pins-recovery-20261110/bootstrap-package-final')
  for (const [before, after] of [
    ["deploymentId='3a735218-eeb0-41e0-adde-1693c9ec8431'", "deploymentId='66f7152f-1581-458a-b542-0696e53915a2'"],
    ["planRoot='D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-validator-first-error-fix-20261109\\bootstrap-package'", `planRoot='${root}'`],
    ["planSha256='b235148df4b123d30676cb5ff26c553bdcf62ccabebf2f5164259ae8164bfa7a'", "planSha256='dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739'"],
    ["entrySha256='833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb'", "entrySha256='3fca0fc54700627e8759dea1a88de0d5c58686336f9ead08acf6ca180f915140'"],
    ["review=@((Join-Path (Split-Path -Parent $pins.planRoot) 'FINAL_REVIEW_INDEX.json'),$pins.reviewIndexSha256)", "review=@((Join-Path $pins.planRoot 'inputs\\frozen-review-index.json'),$pins.reviewIndexSha256)"],
    ['    [string]$ControllerApprovalId,', "    [string]$ControllerApprovalId,\n    [ValidatePattern('^[a-f0-9]{64}$')][string]$OriginalGrantReadbackSha256,\n    [ValidatePattern('^[a-f0-9]{64}$')][string]$RetirementReadbackSha256,"],
    ['    $inputs=Read-FixedSigningInputs $held', '    Invoke-RecoveryFixedPinGate\n    $inputs=Read-FixedSigningInputs $held'],
    ['        $payloads=Get-FixedInstallGrantPayloads $inputs.policy $inputs.request $BootstrapApprovalId', "        $retired=Assert-FreshInstallRetirementEvidence $OriginalGrantReadbackSha256 $RetirementReadbackSha256 $held\n        Require-InstallGrant ($ControllerApprovalId -cne $retired.oldApprovalId -and $BootstrapApprovalId -cne $retired.oldApprovalId) 'INSTALL_GRANT_OLD_APPROVAL_REUSE_REJECTED'\n        $payloads=Get-FixedInstallGrantPayloads $inputs.policy $inputs.request $BootstrapApprovalId"],
    ['        $payloads=Get-FixedInstallGrantPayloads $inputs.policy $inputs.request $bindings.bootstrapApprovalId', "        $retired=Assert-FreshInstallRetirementEvidence $bindings.originalGrantReadbackSha256 $bindings.retirementReadbackSha256 $held\n        Require-InstallGrant ($bindings.controllerApprovalId -cne $retired.oldApprovalId -and $bindings.bootstrapApprovalId -cne $retired.oldApprovalId) 'INSTALL_GRANT_OLD_APPROVAL_REUSE_REJECTED'\n        $payloads=Get-FixedInstallGrantPayloads $inputs.policy $inputs.request $bindings.bootstrapApprovalId"],
    [';controllerApprovalId=$ControllerApprovalId;', ';controllerApprovalId=$ControllerApprovalId;originalGrantReadbackSha256=$OriginalGrantReadbackSha256;retirementReadbackSha256=$RetirementReadbackSha256;retiredOldGrantSha256=$retired.oldGrantSha256;'],
    ["        $confirmation='SIGN_INSTALL_PAIR '", "        $confirmation='SIGN_NEW_INSTALL_PAIR_AFTER_APPROVED_RETIREMENT '"],
  ]) text = exact(text, before, after)
  const gate = section(retirementSigner.replaceAll('\r\n', '\n'), 'Invoke-RecoveryFixedPinGate', 'Require-Retirement')
  const evidence = `function Assert-FreshInstallRetirementEvidence([string]$OriginalSha,[string]$RetiredSha,$Locks) {
    $pins=Get-FixedInstallGrantPins
    $originalPath='${path.join(outputs, 'causetrail-e2e-blockers-20261111/OLD_CONTROLLER_GRANT_READBACK.json')}'
    $retiredPath='${path.join(RETIREMENT_PACKAGE.root, 'INDEPENDENT_RETIRED_GRANT_READBACK.json')}'
    foreach($p in @($originalPath,$retiredPath)){Assert-InstallGrantOrdinary $p}
    $old=Read-InstallGrantStrictJson (Read-InstallGrantLocked $originalPath $OriginalSha $Locks)
    $retired=Read-InstallGrantStrictJson (Read-InstallGrantLocked $retiredPath $RetiredSha $Locks)
    Require-InstallGrant ($old.schema -ceq 'causetrail.controller.expired-grant-retirement.readback.v1' -and $old.status -ceq 'OBSERVED_NOT_AUTHORIZED' -and $old.originalSignature -ceq 'VERIFIED_RSA_SHA256_PKCS1' -and $old.oldGrantExpired -ceq $true -and $old.requestDigest -ceq $pins.requestDigest -and $old.installationDigest -ceq $pins.installationDigest -and $old.oldGrantSha256 -cmatch '^[a-f0-9]{64}$' -and $old.oldApprovalId -cmatch '^[a-f0-9]{32}$') 'INSTALL_GRANT_ORIGINAL_RETIREMENT_EVIDENCE_REJECTED'
    Require-InstallGrant ($retired.status -ceq 'INDEPENDENT_RETIRED_GRANT_READBACK' -and $retired.readbackSid -ceq $pins.approverSid -and $retired.oldGrantSha256 -ceq $old.oldGrantSha256 -and $retired.oldGrantPathAbsent -ceq $true -and $retired.archiveOwner -ceq 'S-1-5-32-544' -and $retired.installAuthorized -ceq $false) 'INSTALL_GRANT_INDEPENDENT_RETIREMENT_EVIDENCE_REJECTED'
    $old
}
`
  return exact(text, '$held=[Collections.Generic.List[IDisposable]]::new();', gate + evidence + '\n$held=[Collections.Generic.List[IDisposable]]::new();')
}
export async function prepareFreshInstallPairPackage() {
  const root = path.join(outputs, 'causetrail-e2e-blockers-20261111/fresh-install-pair')
  await assert.rejects(lstat(root), { code: 'ENOENT' }, 'FRESH_INSTALL_PACKAGE_EXISTS_NO_OVERWRITE')
  const retained = path.join(outputs, 'causetrail-install-grant-adapter-20261110/final-signing-adapter/Invoke-DockerJointInstallGrantSigning.ps1')
  const [original, retirement] = await Promise.all([readFile(retained), readFile(path.join(RETIREMENT_PACKAGE.root, 'EXPIRED_CONTROLLER_GRANT_RETIREMENT_SIGNER.ps1'))])
  assert.equal(hash(original), 'a95f6ae3e8fc750f69a3d9167b314f14dd78663cca7019e157ab4eaaf0e376a8')
  assert.equal(hash(retirement), '84252f8333c801ee52d905ab917947e2aa15f68b016c4624f142ea8680f3b953')
  const signer = Buffer.from(renderFreshInstallPairSigner(original.toString('utf8'), retirement.toString('utf8')))
  await mkdir(root, { recursive: false })
  const target = path.join(root, 'RECOVERY_FRESH_INSTALL_PAIR_SIGNER.ps1')
  await writeFile(target, signer, { flag: 'wx' })
  return { status: 'UNSIGNED_ADAPTER_ONLY_REQUIRES_REAL_RETIREMENT_AND_FRESH_APPROVAL', target, sha256: hash(signer), protectedOperations: 0, productionKeyCalls: 0 }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    assert.ok(process.argv.length === 2 || (process.argv.length === 3 && process.argv[2] === '--fresh-install-pair') || (process.argv.length === 4 && process.argv[2] === '--output'))
    console.log(JSON.stringify(await (process.argv.length === 3 ? prepareFreshInstallPairPackage() : prepareRetirementPackage(process.argv.length === 4 ? { output: process.argv[3] } : {}))))
  }
  catch (error) { console.error(JSON.stringify({ status: 'RETIREMENT_PACKAGE_PREPARATION_REJECTED', error: error.message })); process.exitCode = 1 }
}
