param([Parameter(Mandatory=$true)][string]$FixturePath)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$sourceRoot=Split-Path -Parent $PSScriptRoot
$base=[IO.File]::ReadAllText((Join-Path $sourceRoot 'scripts\CauseTrail.Maintenance.psm1'))
$review=[IO.File]::ReadAllText((Join-Path $sourceRoot 'scripts\Controller.Reuse.Maintenance.review.ps1'))
$module=New-Module -Name DockerJointOfflineReview -ScriptBlock ([ScriptBlock]::Create($base+[char]10+$review))
$results=& $module {
    param($Path)
    $fixture=[IO.File]::ReadAllText($Path)|ConvertFrom-Json
    $results=New-Object Collections.Generic.List[object]
    function Check([string]$Name,[scriptblock]$Body){try{& $Body|Out-Null;$results.Add([pscustomobject]@{name=$Name;status='PASS_OFFLINE'})}catch{$results.Add([pscustomobject]@{name=$Name;status='FAIL';firstError=$_.Exception.Message})}}
    function Reject([scriptblock]$Body,[string]$Reason){try{& $Body;throw 'EXPECTED_REJECTION_NOT_RAISED'}catch{if($_.Exception.Message -cne $Reason){throw}}}
    Check 'actual RSA signature accepts disposable synthetic grant' {$null=Assert-MaintenanceDockerJointSignature $fixture.envelope $fixture.policy}
    Check 'corrupted signature is rejected' {
        $bad=$fixture.envelope|ConvertTo-Json|ConvertFrom-Json
        $bad.signatureBase64=[Convert]::ToBase64String((New-Object byte[] 384))
        Reject {Assert-MaintenanceDockerJointSignature $bad $fixture.policy} 'DOCKER_JOINT_RUN_SIGNATURE_REJECTED'
    }
    Check 'substituted public-key pin is rejected' {
        $bad=$fixture.policy|ConvertTo-Json|ConvertFrom-Json;$bad.publicKeySha256='0'*64
        Reject {Assert-MaintenanceDockerJointSignature $fixture.envelope $bad} 'DOCKER_JOINT_PROTECTED_TRUST_ANCHOR_REQUIRED'
    }
    Check 'extra envelope authority flag is rejected' {
        $bad=$fixture.envelope|ConvertTo-Json|ConvertFrom-Json;$bad|Add-Member NoteProperty formal $true
        Reject {Assert-MaintenanceDockerJointSignature $bad $fixture.policy} 'DOCKER_JOINT_GRANT_ENVELOPE_REJECTED'
    }
    Check 'scope request expires fail closed' {
        $payload=$script:Utf8.GetString([Convert]::FromBase64String($fixture.envelope.payloadBase64))|ConvertFrom-Json
        $payload.request.expiresAt='2000-01-01T00:00:00.000Z'
        Reject {Assert-MaintenanceReusableRunRequest $payload.request} 'CONTROLLER_REUSE_RUN_EXPIRED'
    }
    Check 'pre-model authority fails before uninstalled protected paths' {Reject {Get-CauseTrailDockerJointInstallationAuthority ('a'*64)} 'CONTROLLER_REUSE_AUTHORITY_NOT_INSTALLED'}
    Check 'run authority fails before uninstalled protected paths' {Reject {Get-CauseTrailDockerJointRunAuthority '11111111-1111-4111-8111-111111111111'} 'CONTROLLER_REUSE_AUTHORITY_NOT_INSTALLED'}
    Check 'scheduler action fails before uninstalled protected paths' {Reject {Invoke-CauseTrailDockerJointRunAdmission} 'CONTROLLER_REUSE_AUTHORITY_NOT_INSTALLED'}
    Check 'activation preflight fails before uninstalled protected paths' {Reject {Get-CauseTrailDockerJointPendingAdmission '11111111-1111-4111-8111-111111111111'} 'CONTROLLER_REUSE_AUTHORITY_NOT_INSTALLED'}
    Check 'readback publication fails before uninstalled protected paths' {Reject {Publish-CauseTrailReusableInstallationReadback ('a'*64)} 'CONTROLLER_REUSE_AUTHORITY_NOT_INSTALLED'}
    Check 'installation revocation fails before uninstalled protected paths' {Reject {Revoke-CauseTrailReusableControllerInstallation ('a'*64) ('b'*64)} 'CONTROLLER_REUSE_AUTHORITY_NOT_INSTALLED'}
    Check 'legacy unreviewed admission remains closed' {Reject {Assert-MaintenanceReusableRunAdmissionSource ([pscustomobject]@{formal=$true}) $null $null} 'CONTROLLER_REUSE_PROTECTED_ADMISSION_SOURCE_NOT_DEPLOYED'}
    $inventory=[pscustomobject]@{root='C:\Program Files\MiniCodeJointController\versions\controller-offline-v1';controllerEntry='controller.mjs';files=@([pscustomobject]@{path='node.exe'})}
    $script:offlineProcess=[pscustomobject]@{ExecutablePath='D:\mutable\node.exe';CommandLine='untrusted'}
    function Get-CimInstance {param($ClassName,$Filter) $script:offlineProcess}
    Check 'OS process image outside installed inventory is rejected' {Reject {Assert-MaintenanceDockerJointControllerProcess $inventory 123} 'DOCKER_JOINT_OS_CONTROLLER_RUNTIME_REJECTED'}
    Check 'OS process runtime switches before fixed entry are rejected' {
        $script:offlineProcess.ExecutablePath=$inventory.root+'\node.exe'
        $script:offlineProcess.CommandLine='"'+$script:offlineProcess.ExecutablePath+'" --import untrusted.mjs "'+$inventory.root+'\controller.mjs"'
        Reject {Assert-MaintenanceDockerJointControllerProcess $inventory 123} 'DOCKER_JOINT_OS_CONTROLLER_ENTRY_REJECTED'
    }
    $results.ToArray()
} $FixturePath
$passed=@($results|Where-Object status -eq 'PASS_OFFLINE').Count
$failed=@($results|Where-Object status -eq 'FAIL').Count
[pscustomobject]@{scope='PASS_OFFLINE_ONLY';passed=$passed;failed=$failed;results=@($results)}|ConvertTo-Json -Compress -Depth 8
if($failed){exit 1}
