// Ordinary, fixed-purpose candidate generation; never invokes a production key.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { RECOVERY_HANDOFF_PINS, renderRecoverySigner, renderRecoveryOperator } from './prepare-docker-joint-recovery-handoff.mjs'
import { checkDockerJointBootstrapPins } from './check-docker-joint-bootstrap-pins.mjs'

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputsRoot = path.join(path.dirname(sourceRoot), 'outputs')
export const ENTRY_REPLACEMENT_SIGNING_PINS = Object.freeze({
  consumerSource: path.join(sourceRoot, 'scripts/Invoke-CauseTrailBootstrapEntryReplacement.ps1'),
  consumerSha256: '56bcb62a2c261f8d374fcc0f9d7ca62000c5b7f3facc5f0afdf1fe53c78f6f3b',
  installedConsumer: 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1\\Invoke-CauseTrailBootstrapEntryReplacement.ps1',
  oldEntrySha256: '833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb',
})
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function exact(source, before, after) {
  assert.equal(source.split(before).length, 2, 'REPLACEMENT_SIGNER_EXACT_ANCHOR_REQUIRED:' + before.slice(0, 100))
  return source.replace(before, () => after)
}
function functionText(source, name, next) {
  const prefix = `function ${name}`
  assert.equal(source.split(prefix).length, 2, 'REPLACEMENT_SIGNER_FUNCTION_REQUIRED:' + name)
  const start = source.indexOf(prefix)
  const end = source.indexOf(`function ${next}`, start)
  assert.ok(end > start, 'REPLACEMENT_SIGNER_FUNCTION_END_REQUIRED:' + name)
  return source.slice(start, end)
}
export function renderEntryReplacementSddlFix(signer) {
  // Keep every version/authority pin intact when deriving a new candidate.
  return exact(signer, `    foreach($sddl in @($TargetSddl,$ParentSddl)){
        $acl=[Security.AccessControl.FileSecurity]::new();$acl.SetSecurityDescriptorSddlForm($sddl)
        Assert-ReplacementSecurity $acl $sddl
    }`, `    $targetAcl=[Security.AccessControl.FileSecurity]::new();$targetAcl.SetSecurityDescriptorSddlForm($TargetSddl)
    Assert-ReplacementSecurity $targetAcl $TargetSddl
    $parentAcl=[Security.AccessControl.DirectorySecurity]::new();$parentAcl.SetSecurityDescriptorSddlForm($ParentSddl)
    Assert-ReplacementSecurity $parentAcl $ParentSddl`)
}
export function renderEntryReplacementSigner(oldSigner, consumer) {
  assert.equal(hash(Buffer.from(consumer)), ENTRY_REPLACEMENT_SIGNING_PINS.consumerSha256, 'REPLACEMENT_CONSUMER_SOURCE_HASH_REQUIRED')
  const rawConsumer = consumer.replaceAll('\r\n', '\n')
  let text = renderRecoverySigner(oldSigner)
  const contractFunctions = [functionText(rawConsumer, 'Require-Replacement', 'Assert-ReplacementNoReparse'),
    functionText(rawConsumer, 'Get-ReplacementContract', 'Assert-ReplacementIdentity'),
    functionText(rawConsumer, 'Assert-ReplacementScope', 'Get-ReplacementSecurityPin'),
    functionText(rawConsumer, 'Get-ReplacementSecurityPin', 'Assert-ReplacementSecurity'),
    functionText(rawConsumer, 'Assert-ReplacementSecurity', 'Read-ReplacementHandle')].join('\n')
  const controllerStart = text.indexOf('function Assert-RecoveryExistingControllerGrant(')
  const mainStart = text.indexOf('$held=[Collections.Generic.List[IDisposable]]::new();', controllerStart)
  assert.ok(controllerStart >= 0 && mainStart > controllerStart)
  text = text.slice(0, controllerStart) + contractFunctions + '\n' + text.slice(mainStart)
  const payloadStart = text.indexOf('function Get-FixedInstallGrantPayloads(')
  const payloadEnd = text.indexOf('function Read-FixedSigningInputs(', payloadStart)
  assert.ok(payloadStart > 0 && payloadEnd > payloadStart)
  text = text.slice(0, payloadStart) + `function Get-FixedInstallGrantPayloads($Policy,$Request,[string]$BootstrapApprovalId,[string]$IssuedAt,[string]$ExpiresAt,[string]$TargetSddl,[string]$ParentSddl,[string]$EvidenceSha) {
    $pins=Get-FixedInstallGrantPins
    Assert-InstallGrantWindow $IssuedAt $ExpiresAt
    $fields=[ordered]@{}
    foreach($property in (Get-ReplacementContract).PSObject.Properties){$fields[$property.Name]=$property.Value}
    $fields.consumerSha256=$pins.replacementConsumerSha256;$fields.keyId=$Policy.keyId;$fields.hostId=$Policy.hostId
    $fields.approvalId=$BootstrapApprovalId;$fields.issuedAt=$IssuedAt;$fields.expiresAt=$ExpiresAt
    $fields.expectedTargetSddl=$TargetSddl;$fields.expectedParentSddl=$ParentSddl;$fields.readbackEvidenceSha256=$EvidenceSha
    $payload=[pscustomobject]$fields
    $null=Assert-ReplacementScope $payload $Policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)
    # Reuse the exact Consumer Owner/DACL contract for candidate inputs. These
    # are future real readback SDDLs, never generated permissive substitutes.
    foreach($sddl in @($TargetSddl,$ParentSddl)){
        $acl=[Security.AccessControl.FileSecurity]::new();$acl.SetSecurityDescriptorSddlForm($sddl)
        Assert-ReplacementSecurity $acl $sddl
    }
    [pscustomobject]@{bootstrap=$payload}
}
` + text.slice(payloadEnd)
  text = exact(text, "    [ValidatePattern('^[a-f0-9]{64}$')][string]$ExistingControllerGrantSha256,\n    [string]$ControllerReuseAuthorizationReference,",
    "    [string]$ExpectedTargetSddl,\n    [string]$ExpectedParentSddl,\n    [ValidatePattern('^[a-f0-9]{64}$')][string]$ReadbackEvidenceSha256,\n    [string]$ReadbackEvidenceFile,")
  text = exact(text, "        versionId='docker-v1-admission-dea3ba514524576e'", `        versionId='docker-v1-admission-dea3ba514524576e'
        replacementConsumerSha256='${ENTRY_REPLACEMENT_SIGNING_PINS.consumerSha256}'
        replacementConsumerSource='${ENTRY_REPLACEMENT_SIGNING_PINS.consumerSource}'`)
  text = exact(text, "        module=@((Join-Path $pins.planRoot 'authority\\CauseTrail.Maintenance.psm1'),$pins.newModuleSha256)",
    "        module=@((Join-Path $pins.planRoot 'authority\\CauseTrail.Maintenance.psm1'),$pins.newModuleSha256)\n        replacementConsumer=@($pins.replacementConsumerSource,$pins.replacementConsumerSha256)")
  text = exact(text, '$inputs.policy $inputs.request $BootstrapApprovalId $IssuedAt $ExpiresAt', '$inputs.policy $inputs.request $BootstrapApprovalId $IssuedAt $ExpiresAt $ExpectedTargetSddl $ExpectedParentSddl $ReadbackEvidenceSha256')
  text = exact(text, '$inputs.policy $inputs.request $bindings.bootstrapApprovalId $bindings.issuedAt $bindings.expiresAt', '$inputs.policy $inputs.request $bindings.bootstrapApprovalId $bindings.issuedAt $bindings.expiresAt $bindings.expectedTargetSddl $bindings.expectedParentSddl $bindings.readbackEvidenceSha256')
  text = exact(text, '        $null=[IO.Directory]::CreateDirectory($OutputRoot)', `        Assert-InstallGrantOrdinary $ReadbackEvidenceFile
        $null=Read-InstallGrantLocked $ReadbackEvidenceFile $ReadbackEvidenceSha256 $held
        $null=[IO.Directory]::CreateDirectory($OutputRoot)`)
  text = exact(text, ";existingControllerGrantPolicy='ORIGINAL_UNMODIFIED_VALID_UNCONSUMED_EXPLICIT_RECOVERY_APPROVAL_ONLY'", ';consumerSha256=$pins.replacementConsumerSha256;expectedTargetSddl=$ExpectedTargetSddl;expectedParentSddl=$ExpectedParentSddl;readbackEvidenceSha256=$ReadbackEvidenceSha256;readbackEvidenceFile=$ReadbackEvidenceFile')
  text = exact(text, "-and $bindings.versionId -ceq $pins.versionId)", "-and $bindings.versionId -ceq $pins.versionId -and $bindings.consumerSha256 -ceq $pins.replacementConsumerSha256)")
  text = exact(text, '        foreach($parent in @((Split-Path -Parent $pins.authorityRoot)', `        Assert-InstallGrantOrdinary $bindings.readbackEvidenceFile
        $null=Read-InstallGrantLocked $bindings.readbackEvidenceFile $bindings.readbackEvidenceSha256 $held
        foreach($parent in @((Split-Path -Parent $pins.authorityRoot)`)
  text = exact(text, "@('Invoke-DockerJointAdmissionBootstrap.ps1',$pins.entrySha256)", `@('Invoke-DockerJointAdmissionBootstrap.ps1','${ENTRY_REPLACEMENT_SIGNING_PINS.oldEntrySha256}'),@('Invoke-CauseTrailBootstrapEntryReplacement.ps1',$pins.replacementConsumerSha256)`)
  text = exact(text, "($pins.deploymentId+'.bootstrap-install.json')", "($pins.deploymentId+'.bootstrap-entry-replacement.json')")
  text = text.replaceAll('BOOTSTRAP_INSTALL_PAYLOAD.json', 'BOOTSTRAP_ENTRY_REPLACEMENT_PAYLOAD.json')
  text = text.replaceAll('causetrail.docker-joint.install-signing-bindings.v1', 'causetrail.docker-joint.entry-replacement-signing-bindings.v1')
  text = exact(text, "        $confirmation='SIGN_RECOVERY_BOOTSTRAP_ONLY '+$pins.planSha256+' '+$bindings.bootstrapPayloadSha256+' REUSE_CONTROLLER '+$ExistingControllerGrantSha256", "        $confirmation='SIGN_FIXED_ENTRY_REPLACEMENT_ONLY '+$pins.planSha256+' '+$bindings.bootstrapPayloadSha256+' CONSUMER '+$pins.replacementConsumerSha256+' READBACK '+$bindings.readbackEvidenceSha256")
  for (const before of ['        Assert-RecoveryExistingControllerGrant $ExistingControllerGrantSha256 $ControllerReuseAuthorizationReference $bindings.expiresAt $inputs $held',
    '            Assert-RecoveryExistingControllerGrant $ExistingControllerGrantSha256 $ControllerReuseAuthorizationReference $bindings.expiresAt $inputs $held']) text = exact(text, '\n' + before, before.startsWith('            ') ? '\n            $null=Assert-ReplacementScope $payloads.bootstrap $inputs.policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)' : `\n        Assert-ReplacementSecurity (Get-Acl -LiteralPath (Join-Path $pins.authorityRoot 'Invoke-DockerJointAdmissionBootstrap.ps1') -ErrorAction Stop) $bindings.expectedTargetSddl
        Assert-ReplacementSecurity (Get-Acl -LiteralPath $pins.authorityRoot -ErrorAction Stop) $bindings.expectedParentSddl`)
  text = exact(text, "kind='bootstrap';bytes=$bootstrapBytes;target=$bootstrapTarget", "kind='replacement';bytes=$bootstrapBytes;target=$bootstrapTarget")
  text = exact(text, "    if($Kind -ceq 'bootstrap'){$pins=Get-FixedInstallGrantPins;$null=Assert-BootstrapGrant $Envelope $Policy $Plan 'INSTALL' $pins.planSha256 $pins.entrySha256}", "    Require-InstallGrant ($Kind -ceq 'replacement') 'INSTALL_GRANT_FIXED_REPLACEMENT_ONLY'\n    $pins=Get-FixedInstallGrantPins;$null=Assert-ReplacementScope $verified $Policy $pins.replacementConsumerSha256 ([DateTimeOffset]::UtcNow)")
  text = exact(text, "        Write-Output 'STOP_RECOVERY_BOOTSTRAP_SIGNED_ONLY_EXISTING_CONTROLLER_UNMODIFIED_NOT_INSTALL_READY'", "        Write-Output 'STOP_REPLACEMENT_GRANT_ONLY_NOT_ENTRY_REPLACEMENT_OR_INSTALL_AUTHORITY'")
  assert.ok(!text.includes('ExistingControllerGrant') && !text.includes('ControllerReuseAuthorization') && !text.includes('Assert-RecoveryExistingController'), 'REPLACEMENT_SIGNER_CONTROLLER_ROUTE_REJECTED')
  return renderEntryReplacementSddlFix(text)
}

export function renderCompleteRecoveryOperator(oldOperator) {
  let text = renderRecoveryOperator(oldOperator)
  // Preserve the existing stage interface. Every stage still requires its own
  // original identity, real Grant and explicit approval; no stage runs here.
  text = exact(text, "[ValidateSet('INSTALL','READBACK')]", "[ValidateSet('PREINSTALL','INSTALL','READBACK','PREPARE_FINALIZE','FINALIZE','PUBLISH')]")
  text = exact(text, "[Parameter(Mandatory=$true)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExistingControllerGrantSha256", "[ValidatePattern('^[a-f0-9]{64}$')][string]$ExistingControllerGrantSha256")
  text = exact(text, '[Parameter(Mandatory=$true)][string]$ControllerReuseAuthorizationReference', '[string]$ControllerReuseAuthorizationReference')
  text = exact(text, "Assert-Hash $preparer '9b98e48d1f8a238bc75ad5ae9f3cd2b512ecd9de0e25fa94aceb0d31a6b997e1'", "Assert-Hash $preparer '241d1870a8e2db7132bda499700f2e72ead0c56ce99d3418db99cd0078a8fcc9'")
  return text
}

export async function prepareEntryReplacementSigning({ output } = {}) {
  assert.ok(typeof output === 'string' && path.isAbsolute(output) && output.startsWith(outputsRoot + path.sep), 'REPLACEMENT_SIGNING_ORDINARY_NEW_OUTPUT_REQUIRED')
  await assert.rejects(lstat(output), { code: 'ENOENT' }, 'REPLACEMENT_SIGNING_OUTPUT_EXISTS')
  const gate = await checkDockerJointBootstrapPins({ planRoot: RECOVERY_HANDOFF_PINS.planRoot, planSha256: RECOVERY_HANDOFF_PINS.planSha256 })
  const inputs = []
  for (const [file, expected] of [[RECOVERY_HANDOFF_PINS.signerPath, RECOVERY_HANDOFF_PINS.signerSha256], [RECOVERY_HANDOFF_PINS.operatorPath, RECOVERY_HANDOFF_PINS.operatorSha256],
    [ENTRY_REPLACEMENT_SIGNING_PINS.consumerSource, ENTRY_REPLACEMENT_SIGNING_PINS.consumerSha256]]) {
    const bytes = await readFile(file);assert.equal(hash(bytes), expected, 'REPLACEMENT_SIGNING_INPUT_SHA_REQUIRED');inputs.push(bytes.toString('utf8'))
  }
  const artifacts = new Map([['BOOTSTRAP_RECOVERY_INSTALL_SIGNER.ps1', Buffer.from(renderRecoverySigner(inputs[0]))],
    ['DEPLOYMENT_RECOVERY_OPERATOR_COMMANDS.ps1', Buffer.from(renderCompleteRecoveryOperator(inputs[1]))],
    ['BOOTSTRAP_ENTRY_REPLACEMENT_SIGNER.ps1', Buffer.from(renderEntryReplacementSigner(inputs[0], inputs[2]))]])
  await mkdir(output, { recursive: false })
  const files = []
  for (const [name, bytes] of artifacts) { await writeFile(path.join(output, name), bytes, { flag: 'wx' });files.push({ path: name, bytes: bytes.length, sha256: hash(bytes) }) }
  const bindings = { documentKind: 'UNSIGNED_FIXED_PURPOSE_SIGNING_HANDOFF_NOT_PRODUCTION_APPROVAL', signed: false, productionApproval: false,
    recovery: RECOVERY_HANDOFF_PINS, replacement: ENTRY_REPLACEMENT_SIGNING_PINS, files, actualFixedPinGate: gate,
    replacementGrantTarget: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\approvals\\66f7152f-1581-458a-b542-0696e53915a2.bootstrap-entry-replacement.json',
    replacementInputs: 'PARAM_REQUIRED_REAL_OWNER_DACL_READBACK_SHA_APPROVAL_ID_AND_WINDOW_NO_PAYLOAD_GENERATED',
    replacementAuthority: 'REQUIRES_SEPARATE_EXPLICIT_PURPOSE_SIGNING_APPROVAL_AND_LEGAL_PROTECTED_CONSUMER_FIRST_INSTALL',
    inheritedOperatorStages: ['PREINSTALL','INSTALL','READBACK','PREPARE_FINALIZE','FINALIZE','PUBLISH'],
    stageLimits: 'PREINSTALL_CREATE_NEW_NOT_A_RECOVERY_REPLACEMENT; EACH_STAGE_SEPARATELY_AUTHORIZED; NO_STAGE_EXECUTED',
    actualWindowsCustodyAcceptance: 'NOT_VERIFIED_HERE', anyProductionOperationExecuted: false }
  await writeFile(path.join(output, 'RECOVERY_HANDOFF_BINDINGS.json'), JSON.stringify(bindings, null, 2) + '\n', { flag: 'wx' })
  return { status: 'FIXED_PURPOSE_HANDOFF_PREPARED_UNSIGNED_NOT_PRODUCTION_READY', output, files, protectedReads: 0, protectedWrites: 0 }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { assert.equal(process.argv.length, 4);assert.equal(process.argv[2], '--output');console.log(JSON.stringify(await prepareEntryReplacementSigning({ output: process.argv[3] }))) }
  catch (error) { console.error(JSON.stringify({ status: 'REPLACEMENT_SIGNING_PREPARATION_REJECTED', error: error.message }));process.exitCode = 1 }
}
