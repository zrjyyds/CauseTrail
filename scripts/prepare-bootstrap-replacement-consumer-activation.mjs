// Ordinary preparation only. The generated SIGN branch needs separate authority approval.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkDockerJointBootstrapPins } from './check-docker-joint-bootstrap-pins.mjs'

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputsRoot = path.join(path.dirname(sourceRoot), 'outputs')
const taskRoot = path.join(outputsRoot, 'causetrail-bootstrap-consumer-activation-20261110')
export const ACTIVATION_SIGNING_PINS = Object.freeze({
  retainedSigner: path.join(outputsRoot, 'causetrail-bootstrap-entry-replacement-20261110/recovery-handoff-final-authorizable-complete-v2/BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1'),
  retainedSignerSha256: '6e10a133a3ec5ae0a24bb32e809b1a1f4d8bec90279163c271d1f43372e751db',
  entrySource: path.join(sourceRoot, 'scripts/Invoke-CauseTrailBootstrapReplacementConsumerActivation.ps1'),
  activationEntrySource: path.join(taskRoot, 'activation-entry/Invoke-CauseTrailBootstrapReplacementConsumerActivation.ps1'),
  independentReadback: path.join(taskRoot, 'INDEPENDENT_ACTIVATION_READBACK.ps1'),
  independentReadbackSha256: 'f56fc28ac889fd46da1ff74dc9d57768b38e2e20336141a593179cd2b311cec4',
  output: path.join(taskRoot, 'activation-package-final'),
  consumerSource: path.join(outputsRoot, 'causetrail-bootstrap-entry-replacement-20261110/replacement-consumer/Invoke-CauseTrailBootstrapEntryReplacement.ps1'),
  consumerSha256: '56bcb62a2c261f8d374fcc0f9d7ca62000c5b7f3facc5f0afdf1fe53c78f6f3b',
  planRoot: path.join(outputsRoot, 'causetrail-install-fixed-pins-recovery-20261110/bootstrap-package-final'),
  planSha256: 'dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739',
  deploymentId: '66f7152f-1581-458a-b542-0696e53915a2',
  grantTarget: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\approvals\\66f7152f-1581-458a-b542-0696e53915a2.bootstrap-replacement-consumer-activation.json',
})
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function exact(source, before, after) {
  assert.equal(source.split(before).length, 2, 'ACTIVATION_SIGNER_EXACT_ANCHOR_REQUIRED:' + before.slice(0, 100))
  return source.replace(before, () => after)
}
function pureFunction(source, name, next) {
  const start = source.indexOf(`function ${name}`)
  assert.ok(start >= 0 && source.split(`function ${name}`).length === 2, 'ACTIVATION_FUNCTION_REQUIRED:' + name)
  const end = source.indexOf(`function ${next}`, start)
  assert.ok(end > start, 'ACTIVATION_FUNCTION_END_REQUIRED:' + name)
  return source.slice(start, end)
}
export function renderActivationSigner(retainedSigner, activationEntry) {
  assert.equal(hash(Buffer.from(retainedSigner)), ACTIVATION_SIGNING_PINS.retainedSignerSha256, 'ACTIVATION_RETAINED_SIGNER_HASH_REQUIRED')
  const entryHash = hash(Buffer.from(activationEntry))
  const entry = activationEntry.replaceAll('\r\n', '\n')
  let text = retainedSigner
  const pureStart = text.indexOf('function Require-Replacement(')
  const mainStart = text.indexOf('$held=[Collections.Generic.List[IDisposable]]::new();', pureStart)
  assert.ok(pureStart > 0 && mainStart > pureStart, 'ACTIVATION_PURE_SECTION_REQUIRED')
  const pure = [
    pureFunction(entry, 'Require-Activation', 'Get-ActivationHash'),
    pureFunction(entry, 'Get-ActivationContract', 'Assert-ActivationIdentity'),
    pureFunction(entry, 'Assert-ActivationScope', 'Assert-ActivationSecurity'),
    pureFunction(entry, 'Assert-ActivationSecurity', 'Assert-ActivationAbsent'),
  ].join('\n')
  text = text.slice(0, pureStart) + pure + '\n' + text.slice(mainStart)
  text = exact(text, '    [string]$BootstrapApprovalId,\n    [string]$ExpectedTargetSddl,', '    [string]$ActivationApprovalId,')
  text = exact(text, `        replacementConsumerSource='D:\\MiniCode\\minicode-reproduction\\source\\scripts\\Invoke-CauseTrailBootstrapEntryReplacement.ps1'`,
    `        replacementConsumerSource='${ACTIVATION_SIGNING_PINS.consumerSource}'\n        activationEntrySource='${ACTIVATION_SIGNING_PINS.activationEntrySource}'\n        activationEntrySha256='${entryHash}'`)
  const payloadStart = text.indexOf('function Get-FixedInstallGrantPayloads(')
  const payloadEnd = text.indexOf('function Read-FixedSigningInputs(', payloadStart)
  assert.ok(payloadStart > 0 && payloadEnd > payloadStart)
  text = text.slice(0, payloadStart) + `function Get-FixedInstallGrantPayloads($Policy,$Request,[string]$ActivationApprovalId,[string]$IssuedAt,[string]$ExpiresAt,[string]$ParentSddl,[string]$EvidenceSha) {
    $pins=Get-FixedInstallGrantPins
    Assert-InstallGrantWindow $IssuedAt $ExpiresAt
    $fields=[ordered]@{}
    foreach($property in (Get-ActivationContract).PSObject.Properties){$fields[$property.Name]=$property.Value}
    $fields.activationEntrySha256=$pins.activationEntrySha256;$fields.keyId=$Policy.keyId;$fields.hostId=$Policy.hostId
    $fields.approvalId=$ActivationApprovalId;$fields.issuedAt=$IssuedAt;$fields.expiresAt=$ExpiresAt
    $fields.expectedParentSddl=$ParentSddl;$fields.readbackEvidenceSha256=$EvidenceSha
    $payload=[pscustomobject]$fields
    $null=Assert-ActivationScope $payload $Policy $pins.activationEntrySha256 ([DateTimeOffset]::UtcNow)
    $acl=[Security.AccessControl.DirectorySecurity]::new();$acl.SetSecurityDescriptorSddlForm($ParentSddl)
    Assert-ActivationSecurity $acl $ParentSddl
    [pscustomobject]@{bootstrap=$payload}
}
` + text.slice(payloadEnd)
  text = exact(text, '        replacementConsumer=@($pins.replacementConsumerSource,$pins.replacementConsumerSha256)', '        replacementConsumer=@($pins.replacementConsumerSource,$pins.replacementConsumerSha256)\n        activationEntry=@($pins.activationEntrySource,$pins.activationEntrySha256)')
  text = exact(text, '$inputs.policy $inputs.request $BootstrapApprovalId $IssuedAt $ExpiresAt $ExpectedTargetSddl $ExpectedParentSddl $ReadbackEvidenceSha256', '$inputs.policy $inputs.request $ActivationApprovalId $IssuedAt $ExpiresAt $ExpectedParentSddl $ReadbackEvidenceSha256')
  text = exact(text, '$inputs.policy $inputs.request $bindings.bootstrapApprovalId $bindings.issuedAt $bindings.expiresAt $bindings.expectedTargetSddl $bindings.expectedParentSddl $bindings.readbackEvidenceSha256', '$inputs.policy $inputs.request $bindings.activationApprovalId $bindings.issuedAt $bindings.expiresAt $bindings.expectedParentSddl $bindings.readbackEvidenceSha256')
  text = exact(text, 'bootstrapApprovalId=$BootstrapApprovalId;', 'activationApprovalId=$ActivationApprovalId;')
  text = exact(text, 'consumerSha256=$pins.replacementConsumerSha256;expectedTargetSddl=$ExpectedTargetSddl;', 'consumerSha256=$pins.replacementConsumerSha256;activationEntrySha256=$pins.activationEntrySha256;')
  text = exact(text, '-and $bindings.consumerSha256 -ceq $pins.replacementConsumerSha256)', '-and $bindings.consumerSha256 -ceq $pins.replacementConsumerSha256 -and $bindings.activationEntrySha256 -ceq $pins.activationEntrySha256)')
  text = exact(text, ",@('Invoke-CauseTrailBootstrapEntryReplacement.ps1',$pins.replacementConsumerSha256)", '')
  text = exact(text, "        Assert-ReplacementSecurity (Get-Acl -LiteralPath (Join-Path $pins.authorityRoot 'Invoke-DockerJointAdmissionBootstrap.ps1') -ErrorAction Stop) $bindings.expectedTargetSddl\n        Assert-ReplacementSecurity (Get-Acl -LiteralPath $pins.authorityRoot -ErrorAction Stop) $bindings.expectedParentSddl", "        Assert-InstallGrantAbsent (Get-ActivationContract).target\n        Assert-ActivationSecurity (Get-Acl -LiteralPath $pins.authorityRoot -ErrorAction Stop) $bindings.expectedParentSddl")
  text = exact(text, "($pins.deploymentId+'.bootstrap-entry-replacement.json')", "($pins.deploymentId+'.bootstrap-replacement-consumer-activation.json')")
  text = text.replaceAll('BOOTSTRAP_ENTRY_REPLACEMENT_PAYLOAD.json', 'BOOTSTRAP_CONSUMER_ACTIVATION_PAYLOAD.json')
  text = text.replaceAll('causetrail.docker-joint.entry-replacement-signing-bindings.v1', 'causetrail.bootstrap.consumer-activation.signing-bindings.v1')
  text = exact(text, "        $confirmation='SIGN_FIXED_ENTRY_REPLACEMENT_ONLY '+$pins.planSha256+' '+$bindings.bootstrapPayloadSha256+' CONSUMER '+$pins.replacementConsumerSha256+' READBACK '+$bindings.readbackEvidenceSha256", "        $confirmation='SIGN_FIXED_CONSUMER_ACTIVATION_ONLY '+$pins.planSha256+' '+$bindings.bootstrapPayloadSha256+' ENTRY '+$pins.activationEntrySha256+' CONSUMER '+$pins.replacementConsumerSha256+' READBACK '+$bindings.readbackEvidenceSha256")
  text = text.replaceAll("kind='replacement'", "kind='activation'")
  text = exact(text, "($Kind -ceq 'replacement') 'INSTALL_GRANT_FIXED_REPLACEMENT_ONLY'", "($Kind -ceq 'activation') 'INSTALL_GRANT_FIXED_ACTIVATION_ONLY'")
  text = text.replaceAll('Assert-ReplacementScope $verified $Policy $pins.replacementConsumerSha256', 'Assert-ActivationScope $verified $Policy $pins.activationEntrySha256')
  text = text.replaceAll('Assert-ReplacementScope $payloads.bootstrap $inputs.policy $pins.replacementConsumerSha256', 'Assert-ActivationScope $payloads.bootstrap $inputs.policy $pins.activationEntrySha256')
  text = exact(text, 'STOP_REPLACEMENT_GRANT_ONLY_NOT_ENTRY_REPLACEMENT_OR_INSTALL_AUTHORITY', 'STOP_ACTIVATION_GRANT_ONLY_NOT_CONSUMER_ACTIVATION_OR_INSTALL_AUTHORITY')
  assert.ok(!text.includes('ExpectedTargetSddl') && !text.includes('Assert-Replacement') && !text.includes('ExistingControllerGrant'), 'ACTIVATION_OLD_SCOPE_REMAINING')
  return text
}

export function renderActivationCommands({ signerSha256, activationEntrySha256 }) {
  for (const value of [signerSha256, activationEntrySha256]) assert.match(value, /^[a-f0-9]{64}$/)
  const p = ACTIVATION_SIGNING_PINS
  const preamble = `$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or -not [Environment]::Is64BitProcess){throw 'STOP_WINPS51_X64_REQUIRED'}
$ps='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
function Hold-ApprovedFile([string]$Path,[string]$Expected){
    $cursor=$Path
    while($cursor){$item=Get-Item -LiteralPath $cursor -Force -ErrorAction Stop;if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'STOP_REPARSE'};$parent=Split-Path -Parent $cursor;if($parent -ceq $cursor){break};$cursor=$parent}
    $stream=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$actual=([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
    if($actual -cne $Expected){$stream.Dispose();throw 'STOP_APPROVED_RAW_HASH_MISMATCH'}
    return $stream
}
function Require-Input([string]$Prompt){$value=Read-Host $Prompt;if([string]::IsNullOrWhiteSpace($value)){throw 'STOP_APPROVED_INPUT_REQUIRED'};return $value}
`
  const signerPath = path.join(p.output, 'BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1')
  return `# Fixed Consumer activation: future approved manual commands only

Status: STOP_BEFORE_PROTECTED_CONSUMER_ACTIVATION. None of these blocks ran during preparation. New fixed configuration-maintenance entry and signer raw bytes require explicit independent approval. Old static review, old INSTALL Grants and administrator membership do not grant this new scope. This does not authorize Bootstrap replacement or INSTALL.

## 1. Ordinary preparation, no protected access or private key call

Use Windows PowerShell 5.1 x64 in an ordinary project preparation session. Use actual independently obtained parent SDDL and original readback file/hash; no guessed values. Approval ID and UTC window are newly approved for activation only (maximum eight hours). The fixed output must not exist.

\`\`\`powershell
${preamble}
$signer='${signerPath}'
$prepared='${path.join(taskRoot, 'activation-unsigned')}'
$approval=Require-Input 'New explicitly approved activation approvalId (32 lowercase hex)'
$parentSddl=Require-Input 'Exact independently read back and approved authority parent Owner/Group/DACL SDDL'
$evidence=Require-Input 'Original ordinary readback receipt absolute path'
$evidenceSha=Require-Input 'Approved original readback receipt SHA256'
$issued=Require-Input 'Approved issuedAt UTC (yyyy-MM-ddTHH:mm:ss.fffZ)'
$expires=Require-Input 'Approved expiresAt UTC (at most eight hours after issuedAt)'
$held=Hold-ApprovedFile $signer '${signerSha256}'
$entryHeld=$null
try{
    $entryHeld=Hold-ApprovedFile '${p.activationEntrySource}' '${activationEntrySha256}'
    & $ps -NoLogo -NoProfile -ExecutionPolicy Bypass -File $signer -Mode PREPARE -OutputRoot $prepared -ActivationApprovalId $approval -ExpectedParentSddl $parentSddl -ReadbackEvidenceFile $evidence -ReadbackEvidenceSha256 $evidenceSha -IssuedAt $issued -ExpiresAt $expires
    if($LASTEXITCODE -ne 0){throw 'STOP_PREPARE_FAILED_PRESERVE_PARTIAL_OUTPUT_NO_RETRY'}
    Get-FileHash -LiteralPath (Join-Path $prepared 'SIGNING_BINDINGS.json') -Algorithm SHA256
    Get-FileHash -LiteralPath (Join-Path $prepared 'BOOTSTRAP_CONSUMER_ACTIVATION_PAYLOAD.json') -Algorithm SHA256
}finally{if($null -ne $entryHeld){$entryHeld.Dispose()};$held.Dispose()}
\`\`\`

STOP for independent authorization of these actual unsigned raw bytes before SIGN. Preparation success is no approval.

## 2. SID1032 / MiniCodeReviewer, non-elevated signing window

Requires explicit authorization for this new purpose, this signer, this activation entry, actual signing bindings/payload, fixed target, one publication and stated window. Existing CurrentUser non-exportable CNG RSA custody is reused; no key is created/exported. Publication target is CreateNew only: ${p.grantTarget}. Any existing, partial or unknown target stops; never overwrite or retry.

\`\`\`powershell
${preamble}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($identity.User.Value -cne 'S-1-5-21-4275230604-61085315-700931950-1032' -or ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'STOP_SID1032_NON_ELEVATED_REQUIRED'}
$signer='${signerPath}'
$bindingSha=Require-Input 'Exact independently approved SIGNING_BINDINGS.json SHA256'
$reference=Require-Input 'Explicit new-purpose SIGN approval reference (audit reference; RSA scope is separate)'
$held=Hold-ApprovedFile $signer '${signerSha256}'
$entryHeld=$null
try{
    $entryHeld=Hold-ApprovedFile '${p.activationEntrySource}' '${activationEntrySha256}'
    & $ps -NoLogo -NoProfile -ExecutionPolicy Bypass -File $signer -Mode SIGN -PreparedRoot '${path.join(taskRoot, 'activation-unsigned')}' -BindingsSha256 $bindingSha -ApprovedScriptSha256 '${signerSha256}' -ExplicitAuthorizationReference $reference
    if($LASTEXITCODE -ne 0){throw 'STOP_SIGN_FAILED_PRESERVE_GRANT_STATE_NO_RETRY'}
}finally{if($null -ne $entryHeld){$entryHeld.Dispose()};$held.Dispose()}
\`\`\`

STOP after actual signature/publication/readback. This is not execution approval. The signer does not claim to inspect High-only Claim/revocation state.

## 3. SID1001 High, one explicitly authorized Consumer activation

Use a fresh Windows PowerShell 5.1 x64 High window as SID1001. Approval must cover this exact new configuration-maintenance entry and fixed creation scope, Claim/custody, candidate Owner/DACL, source bytes and target absence. No old Controller Grant is used. The Consumer itself verifies actual High token/privilege, RSA signature, active scope, revocation/Claim, paths/ACL and fixed baseline. Any nonzero or unknown result STOP; preserve created Claim, custody and partial target. Do not delete/retry, rerun PREINSTALL or proceed to INSTALL.

\`\`\`powershell
${preamble}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($identity.User.Value -cne 'S-1-5-21-4275230604-61085315-700931950-1001' -or -not ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'STOP_SID1001_ELEVATED_REQUIRED'}
$entry='${p.activationEntrySource}'
$grant='${p.grantTarget}'
$grantSha=Require-Input 'Actual independently verified signed activation Grant raw SHA256'
$reference=Require-Input 'Explicit production configuration-maintenance activation approval reference'
$held=Hold-ApprovedFile $entry '${activationEntrySha256}'
$grantHeld=$null
try{
    $grantHeld=Hold-ApprovedFile $grant $grantSha
    & $ps -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $entry -Mode EXECUTE -GrantFile $grant -ApprovedActivationEntrySha256 '${activationEntrySha256}' -AcknowledgeExplicitConfigurationMaintenanceAuthorization -ExplicitAuthorizationReference $reference
    if($LASTEXITCODE -ne 0){throw 'STOP_ACTIVATION_FAILED_UNKNOWN_OR_CONSUMED_PRESERVE_ALL_NO_RETRY'}
    Write-Output 'STOP_ACTIVATION_EXIT_ZERO_PENDING_SID1032_INDEPENDENT_READBACK_NOT_INSTALL_READY'
}finally{if($null -ne $grantHeld){$grantHeld.Dispose()};$held.Dispose()}
\`\`\`

## 4. SID1032 independent readback

Requires independent readback authorization. A zero activation exit alone is insufficient. Any missing object, denied read, unexpected Owner/DACL, hash, parent or reparse state is NOT_VERIFIED/STOP; do not widen ACL. After readback stop: Bootstrap replacement and new INSTALL restoration retain their own later authorizations.

\`\`\`powershell
${preamble}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($identity.User.Value -cne 'S-1-5-21-4275230604-61085315-700931950-1032' -or ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'STOP_SID1032_NON_ELEVATED_REQUIRED'}
$readback='${p.independentReadback}'
$bindingSha=Require-Input 'Exact independently approved activation SIGNING_BINDINGS.json SHA256'
$reference=Require-Input 'Explicit independent activation readback authorization reference'
$held=Hold-ApprovedFile $readback '${p.independentReadbackSha256}'
try{
    & $ps -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $readback -SigningBindingsSha256 $bindingSha -AcknowledgeIndependentReadbackAuthorization -ExplicitAuthorizationReference $reference
    if($LASTEXITCODE -ne 0){throw 'STOP_ACTIVATION_READBACK_NOT_VERIFIED_NO_RETRY'}
    Write-Output 'STOP_BEFORE_BOOTSTRAP_REPLACEMENT'
}finally{$held.Dispose()}
\`\`\`
`
}

export async function prepareConsumerActivation() {
  const pins = ACTIVATION_SIGNING_PINS
  await assert.rejects(lstat(pins.output), { code: 'ENOENT' }, 'ACTIVATION_PACKAGE_EXISTS')
  const [retained, entry, consumer, activatedEntry, readback] = await Promise.all([readFile(pins.retainedSigner), readFile(pins.entrySource), readFile(pins.consumerSource), readFile(pins.activationEntrySource), readFile(pins.independentReadback)])
  assert.equal(hash(consumer), pins.consumerSha256, 'ACTIVATION_CONSUMER_RAW_HASH_REQUIRED')
  assert.deepEqual(entry, activatedEntry, 'ACTIVATION_ENTRY_APPROVED_COPY_MISMATCH')
  assert.equal(hash(readback), pins.independentReadbackSha256, 'ACTIVATION_READBACK_COMMAND_PIN_REQUIRED')
  const gate = await checkDockerJointBootstrapPins({ planRoot: pins.planRoot, planSha256: pins.planSha256 })
  const signer = Buffer.from(renderActivationSigner(retained.toString('utf8'), entry.toString('utf8')))
  await mkdir(pins.output, { recursive: false })
  const name = 'BOOTSTRAP_CONSUMER_ACTIVATION_SIGNER.ps1'
  await writeFile(path.join(pins.output, name), signer, { flag: 'wx' })
  const commands = Buffer.from(renderActivationCommands({ signerSha256: hash(signer), activationEntrySha256: hash(entry) }))
  await writeFile(path.join(pins.output, 'COMMANDS.md'), commands, { flag: 'wx' })
  const bindings = {
    documentKind: 'UNSIGNED_CONSUMER_ACTIVATION_PACKAGE_NOT_A_GRANT_OR_PRODUCTION_APPROVAL', signed: false, productionApproval: false,
    status: 'STOP_BEFORE_PROTECTED_CONSUMER_ACTIVATION', pins, activationEntrySha256: hash(entry),
    files: [{ path: name, bytes: signer.length, sha256: hash(signer) }, { path: 'COMMANDS.md', bytes: commands.length, sha256: hash(commands) }], actualFinalFixedPinGate: gate,
    inputsRequired: ['newActivationApprovalId', 'issuedAt', 'expiresAt', 'expectedParentSddl', 'readbackEvidenceFile', 'readbackEvidenceSha256', 'independentExplicitNewPurposeApproval'],
    existingControllerGrantDependency: 'NONE_FOR_ACTIVATION_OLD_GRANT_EXPIRED_DO_NOT_REISSUE_OR_OVERWRITE',
    trustBoundary: 'NEW_FIXED_SCOPE_CONFIG_MAINTENANCE_ENTRY_RAW_CODE_AND_SIGNER_REQUIRE_EXPLICIT_APPROVAL_NOT_AN_ALREADY_AUTHORIZED_CONSUMER',
    productionPrivateKeyCalls: 0, protectedReads: 0, protectedWrites: 0, grantsPublished: 0,
  }
  await writeFile(path.join(pins.output, 'ACTIVATION_PACKAGE_BINDINGS.json'), JSON.stringify(bindings, null, 2) + '\n', { flag: 'wx' })
  return bindings
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { assert.equal(process.argv.length, 2); console.log(JSON.stringify(await prepareConsumerActivation())) }
  catch (error) { console.error(JSON.stringify({ status: 'ACTIVATION_PREPARATION_REJECTED', error: error.message })); process.exitCode = 1 }
}
