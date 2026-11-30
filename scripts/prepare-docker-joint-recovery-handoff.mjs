// Fixed recovery bindings only. Does not sign, publish, deploy, or read protected state.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkDockerJointBootstrapPins } from './check-docker-joint-bootstrap-pins.mjs'

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outputsRoot = path.join(path.dirname(sourceRoot), 'outputs')
export const RECOVERY_HANDOFF_PINS = Object.freeze({
  planRoot: path.join(outputsRoot, 'causetrail-install-fixed-pins-recovery-20261110/bootstrap-package-final'),
  planSha256: 'dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739',
  deploymentId: '66f7152f-1581-458a-b542-0696e53915a2',
  entrySha256: '3fca0fc54700627e8759dea1a88de0d5c58686336f9ead08acf6ca180f915140',
  requestDigest: 'a9accade86b64e2e66ad0f7d430c7e7008f406d5677ce09ff2a681669007c6c2',
  installationDigest: 'd211d457dc6a50d3db5ffa812c956d0e37d0b54a2f6730e549463922c3cbf54b',
  signerPath: path.join(outputsRoot, 'causetrail-install-grant-adapter-20261110/final-signing-adapter/Invoke-DockerJointInstallGrantSigning.ps1'),
  signerSha256: 'a95f6ae3e8fc750f69a3d9167b314f14dd78663cca7019e157ab4eaaf0e376a8',
  operatorPath: path.join(outputsRoot, 'causetrail-dea3ba514524576e-operator-safety-fix-20261109/DEPLOYMENT_OPERATOR_COMMANDS.ps1'),
  operatorSha256: '051592d91fae48e54d1a2d292644ee6ab9aa898c3bf370d1a12297971a7a3777',
  nodeSha256: '35b7c95a379beb606f5798ed83081690df13190077630b234163c6607aa4cc94',
  checkerSha256: '3af871dcd4e31f7061fce33350d3a3a1b068986734f0e18fa13a97aff9dbe36e',
  policySidecarSha256: 'f43d0f49a9953bc9e96a039bc7ba77a5561b649972b3f5187ed453b3a9f5d6ef',
})
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function replaceOnce(source, before, after) {
  assert.equal(source.split(before).length, 2, 'RECOVERY_EXACT_SOURCE_ANCHOR_REQUIRED:' + before.slice(0, 100))
  return source.replace(before, () => after)
}
const line = (source, expression) => {
  const matches = [...source.matchAll(expression)]
  assert.equal(matches.length, 1, 'RECOVERY_EXACT_LINE_REQUIRED:' + expression)
  return matches[0][0]
}
const fixedGate = `
function Invoke-RecoveryFixedPinGate {
    $node='D:\\nodenode\\node.exe'
    $checker='${RECOVERY_HANDOFF_PINS.planRoot}\\bootstrap-source\\check-docker-joint-bootstrap-pins.mjs'
    $sidecar='${RECOVERY_HANDOFF_PINS.planRoot}\\bootstrap-source\\docker-joint-bootstrap-policy.mjs'
    $gateLocks=[Collections.Generic.List[IDisposable]]::new()
    $child=$null
    try{
    foreach($pin in @(@($node,'${RECOVERY_HANDOFF_PINS.nodeSha256}'),@($checker,'${RECOVERY_HANDOFF_PINS.checkerSha256}'),@($sidecar,'${RECOVERY_HANDOFF_PINS.policySidecarSha256}'))){
        Assert-InstallGrantNoReparse $pin[0]
        $stream=[IO.File]::Open($pin[0],[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        $gateLocks.Add($stream)|Out-Null
        if('CauseTrailMaintenanceTokenV1' -as [type]){[CauseTrailMaintenanceTokenV1]::AssertFile($stream.SafeFileHandle,$pin[0])}
        $sha=[Security.Cryptography.SHA256]::Create()
        try{$actual=([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
        if($actual -cne $pin[1]){throw 'INSTALL_GRANT_RECOVERY_GATE_EXECUTABLE_HASH_REJECTED'}
    }
    $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName=$node
    $info.Arguments='"'+$checker+'" --plan-root "${RECOVERY_HANDOFF_PINS.planRoot}" --plan-sha256 ${RECOVERY_HANDOFF_PINS.planSha256}'
    $info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
    $info.EnvironmentVariables.Remove('NODE_OPTIONS');$info.EnvironmentVariables.Remove('NODE_PATH')
    $child=[Diagnostics.Process]::new();$child.StartInfo=$info
    try{
        if(-not $child.Start()){throw 'INSTALL_GRANT_RECOVERY_GATE_START_FAILED'}
        $out=$child.StandardOutput.ReadToEndAsync();$err=$child.StandardError.ReadToEndAsync()
        if(-not $child.WaitForExit(30000)){try{$child.Kill()}catch{};throw 'INSTALL_GRANT_RECOVERY_GATE_TIMEOUT_STOP_NO_RETRY'}
        if(-not ($out.Wait(3000) -and $err.Wait(3000)) -or $child.ExitCode -ne 0 -or $err.Result.Length -ne 0){throw 'INSTALL_GRANT_RECOVERY_GATE_FAILED'}
        $result=$out.Result|ConvertFrom-Json
        if($result.status -cne 'PASS_OFFLINE_BOOTSTRAP_FIXED_PIN_CONSISTENCY' -or $result.planSha256 -cne '${RECOVERY_HANDOFF_PINS.planSha256}' -or $result.entrySha256 -cne '${RECOVERY_HANDOFF_PINS.entrySha256}'){throw 'INSTALL_GRANT_RECOVERY_GATE_RESULT_REJECTED'}
    }finally{if($null -ne $child){$child.Dispose()}}
    }finally{foreach($stream in $gateLocks){$stream.Dispose()}}
}
`

const controllerVerification = `
function Assert-RecoveryExistingControllerGrant([string]$ExpectedSha256,[string]$RecoveryApproval,[string]$BootstrapExpiresAt,$Inputs,$Held) {
    $pins=Get-FixedInstallGrantPins
    Require-InstallGrant ($ExpectedSha256 -cmatch '^[a-f0-9]{64}$' -and -not [string]::IsNullOrWhiteSpace($RecoveryApproval)) 'INSTALL_GRANT_CONTROLLER_REUSE_EXPLICIT_APPROVAL_REQUIRED'
    $path=Join-Path $pins.approvalsRoot ($pins.requestDigest+'.json')
    Assert-InstallGrantProtected $path @($pins.approverSid)
    $bytes=Read-InstallGrantLocked $path $ExpectedSha256 $Held
    [CauseTrailMaintenanceTokenV1]::AssertFile($Held[$Held.Count-1].SafeFileHandle,$path)
    $envelope=Read-InstallGrantStrictJson $bytes
    Require-InstallGrant (@($envelope.PSObject.Properties).Count -eq 3) 'INSTALL_GRANT_CONTROLLER_ENVELOPE_REJECTED'
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($script:InstallGrantUtf8.GetString($Inputs.bootstrapSource),[ref]$tokens,[ref]$errors)
    Require-InstallGrant (@($errors).Count -eq 0) 'INSTALL_GRANT_CONTROLLER_VERIFIER_PARSE_FAILED'
    foreach($name in @('Require-Bootstrap','Get-BootstrapHash','Read-BootstrapJson','Read-BootstrapSignedPayload')){
        $definitions=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false))
        Require-InstallGrant ($definitions.Count -eq 1) 'INSTALL_GRANT_CONTROLLER_VERIFIER_NOT_UNIQUE'
        . ([scriptblock]::Create($definitions[0].Extent.Text))
    }
    $script:BootstrapUtf8=$script:InstallGrantUtf8
    $payload=Read-BootstrapSignedPayload $envelope $Inputs.policy
    Require-InstallGrant (@($payload.PSObject.Properties).Count -eq 15) 'INSTALL_GRANT_CONTROLLER_FIELDS_REJECTED'
    $expected=[ordered]@{purpose='CAUSETRAIL_HOST_MAINTENANCE_V1';environment='PRODUCTION';keyId=$pins.keyId;hostId=$pins.hostId;maintenanceSid=$pins.maintenanceSid;operation='DEPLOY_FROZEN_REUSABLE_CONTROLLER_V1';maxUses=1;retries=0;roleStarts=0;paidRequests=0;requestDigest=$pins.requestDigest}
    foreach($name in $expected.Keys){Require-InstallGrant ($payload.$name -ceq $expected[$name]) 'INSTALL_GRANT_CONTROLLER_SCOPE_REJECTED'}
    Require-InstallGrant ($payload.approvalId -cmatch '^[a-f0-9]{32}$' -and @($payload.installationRequest.PSObject.Properties).Count -eq @($Inputs.request.PSObject.Properties).Count) 'INSTALL_GRANT_CONTROLLER_REQUEST_REJECTED'
    foreach($property in $Inputs.request.PSObject.Properties){Require-InstallGrant ($payload.installationRequest.($property.Name) -ceq $property.Value) 'INSTALL_GRANT_CONTROLLER_REQUEST_REJECTED'}
    $now=[DateTimeOffset]::UtcNow
    Require-InstallGrant ([DateTimeOffset]::Parse($payload.issuedAt) -le $now -and $now -lt [DateTimeOffset]::Parse($payload.expiresAt)) 'INSTALL_GRANT_EXISTING_CONTROLLER_EXPIRED_BLOCKED_NO_REISSUE'
    Require-InstallGrant ([DateTimeOffset]::Parse($BootstrapExpiresAt) -le [DateTimeOffset]::Parse($payload.expiresAt)) 'INSTALL_GRANT_BOOTSTRAP_EXCEEDS_EXISTING_CONTROLLER_WINDOW'
    # SID1032 cannot read protected State. High Consumer must still prove the
    # original request is unconsumed and unrevoked before any INSTALL write.
}
`

export function renderRecoverySigner(input) {
  let text = input.replaceAll('\r\n', '\n')
  const edits = [
    ["        deploymentId='3a735218-eeb0-41e0-adde-1693c9ec8431'", `        deploymentId='${RECOVERY_HANDOFF_PINS.deploymentId}'`],
    ["        planRoot='D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-validator-first-error-fix-20261109\\bootstrap-package'", `        planRoot='${RECOVERY_HANDOFF_PINS.planRoot}'`],
    ["        planSha256='b235148df4b123d30676cb5ff26c553bdcf62ccabebf2f5164259ae8164bfa7a'", `        planSha256='${RECOVERY_HANDOFF_PINS.planSha256}'`],
    ["        entrySha256='833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb'", `        entrySha256='${RECOVERY_HANDOFF_PINS.entrySha256}'`],
    ["review=@((Join-Path (Split-Path -Parent $pins.planRoot) 'FINAL_REVIEW_INDEX.json'),$pins.reviewIndexSha256)", "review=@((Join-Path $pins.planRoot 'inputs\\frozen-review-index.json'),$pins.reviewIndexSha256)"],
    ['    [string]$ControllerApprovalId,\n', '    [ValidatePattern(\'^[a-f0-9]{64}$\')][string]$ExistingControllerGrantSha256,\n    [string]$ControllerReuseAuthorizationReference,\n'],
    ['[string]$BootstrapApprovalId,[string]$ControllerApprovalId,[string]$IssuedAt', '[string]$BootstrapApprovalId,[string]$IssuedAt'],
    ["    Require-InstallGrant ($BootstrapApprovalId -cmatch '^[a-f0-9]{32}$' -and $ControllerApprovalId -cmatch '^[a-f0-9]{32}$' -and $BootstrapApprovalId -cne $ControllerApprovalId) 'INSTALL_GRANT_DISTINCT_APPROVAL_IDS_REQUIRED'", "    Require-InstallGrant ($BootstrapApprovalId -cmatch '^[a-f0-9]{32}$') 'INSTALL_GRANT_BOOTSTRAP_APPROVAL_ID_REQUIRED'"],
    ['$inputs.policy $inputs.request $BootstrapApprovalId $ControllerApprovalId $IssuedAt $ExpiresAt', '$inputs.policy $inputs.request $BootstrapApprovalId $IssuedAt $ExpiresAt'],
    ['$inputs.policy $inputs.request $bindings.bootstrapApprovalId $bindings.controllerApprovalId $bindings.issuedAt $bindings.expiresAt', '$inputs.policy $inputs.request $bindings.bootstrapApprovalId $bindings.issuedAt $bindings.expiresAt'],
    ['    [pscustomobject]@{bootstrap=$bootstrap;controller=$controller}', '    [pscustomobject]@{bootstrap=$bootstrap}'],
    ["            Assert-InstallGrantAbsent $item.target\n            $attemptedTargets.Add($item.target)", "            Assert-InstallGrantAbsent $item.target\n            Assert-RecoveryExistingControllerGrant $ExistingControllerGrantSha256 $ControllerReuseAuthorizationReference $bindings.expiresAt $inputs $held\n            Invoke-RecoveryFixedPinGate\n            $attemptedTargets.Add($item.target)"],
    ["        Assert-InstallGrantAbsent $bootstrapTarget;Assert-InstallGrantAbsent $controllerTarget", "        Assert-InstallGrantAbsent $bootstrapTarget\n        Assert-RecoveryExistingControllerGrant $ExistingControllerGrantSha256 $ControllerReuseAuthorizationReference $bindings.expiresAt $inputs $held"],
    ["        $confirmation='SIGN_INSTALL_PAIR '+$pins.planSha256+' '+$bindings.bootstrapPayloadSha256+' '+$bindings.controllerPayloadSha256", "        $confirmation='SIGN_RECOVERY_BOOTSTRAP_ONLY '+$pins.planSha256+' '+$bindings.bootstrapPayloadSha256+' REUSE_CONTROLLER '+$ExistingControllerGrantSha256"],
    ["        foreach($item in @([pscustomobject]@{kind='controller';bytes=$controllerBytes;target=$controllerTarget},[pscustomobject]@{kind='bootstrap';bytes=$bootstrapBytes;target=$bootstrapTarget})){", "        foreach($item in @([pscustomobject]@{kind='bootstrap';bytes=$bootstrapBytes;target=$bootstrapTarget})){"],
    ["        Write-Output 'STOP_PAIR_SIGNED_NOT_INSTALL_READY_REQUIRE_HIGH_CONSUMER_PREFLIGHT_AND_INSTALL_AUTHORIZATION'", "        Write-Output 'STOP_RECOVERY_BOOTSTRAP_SIGNED_ONLY_EXISTING_CONTROLLER_UNMODIFIED_NOT_INSTALL_READY'"],
    ['    $inputs=Read-FixedSigningInputs $held', '    Invoke-RecoveryFixedPinGate\n    $inputs=Read-FixedSigningInputs $held'],
  ]
  for (const [before, after] of edits) text = replaceOnce(text, before, after)
  for (const expression of [/^ {4}\$controller=\[pscustomobject\].*\n/gm, /^ {8}\$controllerBytes=.*\n/gm,
    /^ {8}Write-InstallGrantNew \(Join-Path \$OutputRoot 'CONTROLLER_INSTALLATION_PAYLOAD.json'\).*\n/gm,
    /^ {8}\$controllerTarget=.*\n/gm]) {
    const matches = [...text.matchAll(expression)]
    assert.equal(matches.length, expression.source.includes('controllerBytes') ? 2 : 1, 'RECOVERY_CONTROLLER_REMOVAL_ANCHOR_REQUIRED')
    text = text.replace(expression, '')
  }
  text = replaceOnce(text, line(text, /^ {8}Require-InstallGrant \(\[Convert\]::ToBase64String\(\$bootstrapBytes\).*RECONSTRUCTED_PAYLOAD_MISMATCH'$/gm),
    "        Require-InstallGrant ([Convert]::ToBase64String($bootstrapBytes) -ceq [Convert]::ToBase64String($script:InstallGrantUtf8.GetBytes(($payloads.bootstrap|ConvertTo-Json -Depth 12 -Compress)))) 'INSTALL_GRANT_RECONSTRUCTED_PAYLOAD_MISMATCH'")
  text = replaceOnce(text, ';controllerApprovalId=$ControllerApprovalId', '')
  text = replaceOnce(text, ';controllerPayloadSha256=(Get-InstallGrantHash $controllerBytes)', ";existingControllerGrantPolicy='ORIGINAL_UNMODIFIED_VALID_UNCONSUMED_EXPLICIT_RECOVERY_APPROVAL_ONLY'")
  text = replaceOnce(text, ';controllerPayloadSha256=$bindings.controllerPayloadSha256', '')
  text = replaceOnce(text, '$held=[Collections.Generic.List[IDisposable]]::new();', fixedGate + controllerVerification + '\n$held=[Collections.Generic.List[IDisposable]]::new();')
  assert.ok(!text.includes('CONTROLLER_INSTALLATION_PAYLOAD.json') && !text.includes('$ControllerApprovalId') && !text.includes('$controllerBytes'), 'RECOVERY_CONTROLLER_SIGNING_NOT_REMOVED')
  return text
}

export function renderRecoveryOperator(input) {
  let text = input.replaceAll('\r\n', '\n')
  for (const [before, after] of [
    ["[ValidateSet('PREINSTALL','INSTALL','READBACK','PREPARE_FINALIZE','FINALIZE','PUBLISH')]", "[ValidateSet('INSTALL','READBACK')]"],
    ["$PlanRoot='D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-validator-first-error-fix-20261109\\bootstrap-package'", `$PlanRoot='${RECOVERY_HANDOFF_PINS.planRoot}'`],
    ["$PlanHash='b235148df4b123d30676cb5ff26c553bdcf62ccabebf2f5164259ae8164bfa7a'", `$PlanHash='${RECOVERY_HANDOFF_PINS.planSha256}'`],
    ["$DeploymentId='3a735218-eeb0-41e0-adde-1693c9ec8431'", `$DeploymentId='${RECOVERY_HANDOFF_PINS.deploymentId}'`],
    ["$EntryHash='833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb'", `$EntryHash='${RECOVERY_HANDOFF_PINS.entrySha256}'`],
    ['    [string]$FinalizeExpiresAt\n', '    [string]$FinalizeExpiresAt,\n    [Parameter(Mandatory=$true)][ValidatePattern(\'^[a-f0-9]{64}$\')][string]$ExistingControllerGrantSha256,\n    [Parameter(Mandatory=$true)][string]$ControllerReuseAuthorizationReference\n'],
    ["    Assert-Protected $Entry;Assert-Hash $Entry $EntryHash", "    Invoke-RecoveryFixedPinGate\n    Assert-Protected $Entry;Assert-Hash $Entry $EntryHash"],
    ["$controllerGrant=Join-Path $Control ('approvals\\'+$Request+'.json');Assert-Protected $controllerGrant @($Sid1032)", "$controllerGrant=Join-Path $Control ('approvals\\'+$Request+'.json');Assert-Protected $controllerGrant @($Sid1032)\n        Require-Operator (-not [string]::IsNullOrWhiteSpace($ControllerReuseAuthorizationReference)) 'OPERATOR_CONTROLLER_REUSE_APPROVAL_REQUIRED'\n        Assert-Hash $controllerGrant $ExistingControllerGrantSha256"],
    ["    Initialize-OperatorLogs $LogCustodyRoot $reviewer", "    Invoke-RecoveryFixedPinGate\n    Initialize-OperatorLogs $LogCustodyRoot $reviewer"],
  ]) text = replaceOnce(text, before, after)
  // Evidence remains in the existing approved custody; the new deployment gets
  // its own prefix so old INSTALL evidence is retained and never overwritten.
  text = text.replaceAll("$Stage+'.", "$Stage+'.'+$DeploymentId+'.")
  text = replaceOnce(text, 'function Require-Operator(', fixedGate.replaceAll('Assert-InstallGrantNoReparse', 'Assert-NoReparse') + '\nfunction Require-Operator(')
  return text
}

export async function prepareDockerJointRecoveryHandoff({ output } = {}) {
  assert.ok(typeof output === 'string' && path.isAbsolute(output) && output.startsWith(outputsRoot + path.sep), 'RECOVERY_NEW_ORDINARY_OUTPUT_REQUIRED')
  await assert.rejects(lstat(output), { code: 'ENOENT' }, 'RECOVERY_OUTPUT_ALREADY_EXISTS')
  const gate = await checkDockerJointBootstrapPins({ planRoot: RECOVERY_HANDOFF_PINS.planRoot, planSha256: RECOVERY_HANDOFF_PINS.planSha256 })
  const inputs = []
  for (const [filename, expected] of [[RECOVERY_HANDOFF_PINS.signerPath, RECOVERY_HANDOFF_PINS.signerSha256], [RECOVERY_HANDOFF_PINS.operatorPath, RECOVERY_HANDOFF_PINS.operatorSha256]]) {
    const bytes = await readFile(filename)
    assert.equal(hash(bytes), expected, 'RECOVERY_FROZEN_SOURCE_SHA_MISMATCH')
    inputs.push(bytes.toString('utf8'))
  }
  const artifacts = new Map([['BOOTSTRAP_RECOVERY_INSTALL_SIGNER.ps1', Buffer.from(renderRecoverySigner(inputs[0]))],
    ['DEPLOYMENT_RECOVERY_OPERATOR_COMMANDS.ps1', Buffer.from(renderRecoveryOperator(inputs[1]))]])
  await mkdir(output, { recursive: false })
  const files = []
  for (const [name, bytes] of artifacts) { await writeFile(path.join(output, name), bytes, { flag: 'wx' }); files.push({ path: name, bytes: bytes.length, sha256: hash(bytes) }) }
  const bindings = { documentKind: 'UNSIGNED_RECOVERY_HANDOFF_CANDIDATES_NOT_A_GRANT_OR_PRODUCTION_APPROVAL', signed: false,
    productionApproval: false, ...RECOVERY_HANDOFF_PINS, files, actualFixedPinGate: gate,
    existingControllerGrantPolicy: 'NO_REISSUE_NO_OVERWRITE_REQUIRE_ORIGINAL_VALID_UNCONSUMED_RAW_SHA_AND_EXPLICIT_RECOVERY_APPROVAL',
    currentControllerGrantStatus: 'NOT_VERIFIED_REQUIRES_HIGH_READBACK', entryReplacement: 'SEPARATE_PURPOSE_AND_CONSUMER_REQUIRED_NOT_AUTHORIZED_HERE',
    allowedOperatorStages: ['INSTALL', 'READBACK'], anyProductionOperationExecuted: false }
  await writeFile(path.join(output, 'RECOVERY_HANDOFF_BINDINGS.json'), JSON.stringify(bindings, null, 2) + '\n', { flag: 'wx' })
  return { status: 'RECOVERY_HANDOFF_PREPARED_UNSIGNED_NOT_INSTALL_READY', output, files, protectedReads: 0, protectedWrites: 0 }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    assert.equal(process.argv.length, 4, 'RECOVERY_OUTPUT_ARGUMENT_REQUIRED')
    assert.equal(process.argv[2], '--output', 'RECOVERY_OUTPUT_ARGUMENT_REQUIRED')
    console.log(JSON.stringify(await prepareDockerJointRecoveryHandoff({ output: process.argv[3] })))
  } catch (error) { console.error(JSON.stringify({ status: 'RECOVERY_HANDOFF_REJECTED', error: error.message })); process.exitCode = 1 }
}
