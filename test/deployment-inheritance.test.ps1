[CmdletBinding()]
param(
    [string]$FreezeRoot = 'D:/MiniCode/minicode-reproduction/outputs/next-safe-recovery-7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6/freeze-9345e4634dd04e36ab617f6c53aafd1a'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$testerSid = $identity.User.Value
if ($testerSid -notmatch '-1038$' -or ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'STANDARD_SID1038_REQUIRED' }
if ($PSVersionTable.PSVersion.Major -ne 5 -or -not [Environment]::Is64BitProcess) { throw 'WINPS51_X64_REQUIRED' }
$testBase = Join-Path (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Temp') ('ct-acl-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($testBase) | Out-Null
$root = Join-Path $testBase 'objects'
$output = Join-Path $testBase 'evidence'
[IO.Directory]::CreateDirectory($output) | Out-Null
$checks = [Collections.Generic.List[object]]::new()
$observations = @()
$exitCode = 0
$failure = $null
$utf8 = [Text.UTF8Encoding]::new($false)
$sourceRoot = Split-Path -Parent $PSScriptRoot
$generator = Join-Path $sourceRoot 'scripts/prepare-causetrail-launcher-runtime-candidate.ps1'
$package = Join-Path $FreezeRoot 'maintenance-package'
$deploymentPath = Join-Path $package 'deploy-approved-joint-test-only.ps1'
$deployment = [IO.File]::ReadAllText($deploymentPath).Replace(([char]13+[string][char]10),[string][char]10)
$scope = Get-Content -LiteralPath (Join-Path $FreezeRoot 'authorization-request-final/SCOPE.json') -Raw | ConvertFrom-Json
$plan = Get-Content -LiteralPath (Join-Path $FreezeRoot 'authorization-request-final/ACL_PLAN.json') -Raw | ConvertFrom-Json
$runId = $scope.runId
$workspaceRelative = 'control/'+$runId+'/session/workspace'
$sidPrefix = $testerSid.Substring(0,$testerSid.LastIndexOf('-')+1)
$roles = @{controller=$sidPrefix+'1035';candidate=$sidPrefix+'1036';validator=$sidPrefix+'1034'}
$created = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$restore = $null

function Check([bool]$Condition,[string]$Name) {
    if (-not $Condition) { throw ('TEST_FAILED:'+ $Name) }
    $checks.Add([ordered]@{name=$Name;status='PASS_OFFLINE'})
    'PASS_OFFLINE='+$Name
}
function Parse([string]$Text) {
    $tokens=$null; $errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseInput($Text,[ref]$tokens,[ref]$errors)
    if($errors.Count -ne 0){throw ($errors[0].Message)}
    $ast
}
function Definition($Ast,[string]$Name) {
    $found=@($Ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $Name},$true))
    if($found.Count -ne 1){throw ('TEST_FUNCTION_COUNT:'+ $Name)}
    $found[0].Extent.Text
}
function Access-Loop($Ast) {
    $found=@($Ast.FindAll({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -ceq '$access'},$true))
    if($found.Count -ne 1){throw 'TEST_ACCESS_LOOP_COUNT'}
    # Temporary owners are the standard test account; role SIDs/DACLs stay real.
    $found[0].Extent.Text.Replace('$(if($relative -ceq $workspaceRelative){$roles.controller}else{''S-1-5-32-544''})',('$testerSid'))
}
function Expect-Rejection([scriptblock]$Action,[string]$Reason,[string]$Name) {
    $message=$null
    try { & $Action | Out-Null } catch { $message=$_.Exception.Message }
    if ($null -eq $message -or -not $message.Contains($Reason)) { throw ('UNEXPECTED_REJECTION:'+ $Name+':'+ $message) }
    Check ($null -ne $message -and $message.Contains($Reason)) $Name
}
function Read-TestDacl([string]$Path) {
    $current=Microsoft.PowerShell.Security\Get-Acl -LiteralPath $Path
    $acl=if((Get-Item -LiteralPath $Path).PSIsContainer){[Security.AccessControl.DirectorySecurity]::new()}else{[Security.AccessControl.FileSecurity]::new()}
    # Mark only Access as modified; negative fixtures must never request
    # SACL/Owner changes. Write-TestDacl persists only this section.
    $acl.SetSecurityDescriptorSddlForm($current.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access),[Security.AccessControl.AccessControlSections]::Access)
    $acl
}
function Write-TestDacl([string]$Path,$Acl) {
    if(-not [IO.Path]::GetFullPath($Path).StartsWith(([IO.Path]::GetFullPath($root)+[IO.Path]::DirectorySeparatorChar),[StringComparison]::OrdinalIgnoreCase)){throw 'TEST_DACL_OUTSIDE_FIXTURE'}
    # Avoid Set-Acl's observed SeSecurityPrivilege requirement in negative
    # fixtures; persist only Access on the tester-owned, protected object.
    if($Acl -is [Security.AccessControl.DirectorySecurity]){[IO.Directory]::SetAccessControl($Path,$Acl)}
    else{[IO.File]::SetAccessControl($Path,$Acl)}
}
function Temp-Sddl([string]$Sddl) {
    # SID1038 cannot set BA/Controller ownership. Only the isolated fixture maps
    # owners and adds tester full control; this does not alter any production ACL.
    $sddl=[regex]::Replace($Sddl,'^O:.*?(?=D:)',('O:'+$testerSid))
    $sddl + '(A;OICI;FA;;;'+$testerSid+')'
}
try {
    $oldAst=Parse $deployment
    $generatorAst=Parse ([IO.File]::ReadAllText($generator))
    . ([scriptblock]::Create((Definition $generatorAst 'Update-DeploymentInheritanceValidation')))
    $fixed=Update-DeploymentInheritanceValidation $deployment
    $fixedAst=Parse $fixed
    [IO.File]::WriteAllText((Join-Path $testBase 'corrected-deployment.TEST_ONLY.ps1'),$fixed,$utf8)
    Check ($fixed -cne $deployment -and (Update-DeploymentInheritanceValidation $fixed) -ceq $fixed) 'transform-is-idempotent-and-WinPS51-parses'
    Expect-Rejection { Update-DeploymentInheritanceValidation ($deployment + $deployment) } 'DEPLOYMENT_INHERITANCE_CHECK_ANCHOR_MISMATCH' 'ambiguous-old-check-rejected'
    $functions=@('Require','To-NormalPath','To-ExtendedPath','Get-LongItem','Get-RelativeWithinRoot','Hash','Save','New-Target','No-Reparse','Mark-Created','Rules-Key','Apply-NewAcl','Set-InheritedOwner','New-SecureDirectory')
    foreach($name in $functions) {
        $text=Definition $oldAst $name
        if($name -eq 'Set-InheritedOwner'){$text=$text.Replace("'S-1-5-32-544'",("'"+$testerSid+"'"))}
        . ([scriptblock]::Create($text))
    }
    $unchanged=@($oldAst.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$true))
    foreach($function in $unchanged){if($function.Extent.Text -cne (Definition $fixedAst $function.Name)){throw ('APPLICATION_FUNCTION_CHANGED:'+ $function.Name)}}
    Check $true 'all-existing-deployment-functions-unchanged'
    $originalPlan=@{}; $planByPath=@{}
    foreach($rule in $plan.rules){$originalPlan[$rule.relative]=$rule; $planByPath[$rule.relative]=[pscustomobject]@{prospectiveSddl=(Temp-Sddl $rule.prospectiveSddl)}}
    $directories=@('.')+@($scope.directoriesToCreate)
    foreach($relative in $directories){
        $path=New-Target $relative
        if($relative -ceq $workspaceRelative+'/src'){
            $parentAcl=Get-Acl -LiteralPath (Split-Path $path)
            $childAcl=[Security.AccessControl.DirectorySecurity]::new()
            $childAcl.SetSecurityDescriptorSddlForm($parentAcl.Sddl,[Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access)
            $childAcl.SetAccessRuleProtection($false,$true)
            ([IO.DirectoryInfo]::new($path)).Create($childAcl)
            Mark-Created $path
            Set-InheritedOwner $path
        } elseif($planByPath.ContainsKey($relative)){New-SecureDirectory $path $planByPath[$relative].prospectiveSddl}
        else {New-SecureDirectory $path $planByPath['code/**'].prospectiveSddl}
    }
    $files=@($scope.assets | ForEach-Object{'code/'+$_.path})+@('code/assets.json','code/joint-authorization.json')+@($scope.initialFiles.path)
    foreach($relative in $files){
        $path=New-Target $relative
        $stream=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try{$bytes=$utf8.GetBytes('OFFLINE_DUMMY_CONTENT:'+ $relative);$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}
        Mark-Created $path
        if($planByPath.ContainsKey($relative)){Apply-NewAcl $path $planByPath[$relative].prospectiveSddl $false}
        elseif($relative.StartsWith('code/')){Apply-NewAcl $path $planByPath['code/**'].prospectiveSddl $false}
        else{Set-InheritedOwner $path}
    }
    $actual=@(Get-LongItem $root)+@(Get-ChildItem -LiteralPath $root -Recurse -Force)
    Check ($directories.Count -eq 15 -and $files.Count -eq 21 -and $actual.Count -eq 36) 'isolated-fixture-15-directories-21-files'
    $oldMismatches=@()
    $observations=@(foreach($item in $actual){
        $relative=Get-RelativeWithinRoot $root $item.FullName
        $acl=Get-Acl -LiteralPath $item.FullName
        $isWorkspaceChild=$relative.StartsWith($workspaceRelative+'/')
        $oldExpected=-not $isWorkspaceChild
        $expected=($item.PSIsContainer -and -not $isWorkspaceChild) -or $planByPath.ContainsKey($relative) -or $relative.StartsWith('code/')
        if($acl.AreAccessRulesProtected -ne $oldExpected){$oldMismatches+=$relative}
        $aces=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        if(-not $item.PSIsContainer -and @($aces|Where-Object{$_.InheritanceFlags -ne 'None' -or $_.PropagationFlags -ne 'None'}).Count -gt 0){throw ('FILE_PROPAGATION_FLAGS:'+ $relative)}
        if(-not $item.PSIsContainer -and -not $expected -and @($aces|Where-Object{-not $_.IsInherited}).Count -gt 0){throw ('INITIAL_FILE_EXPLICIT_ACE:'+ $relative)}
        if($expected -and @($aces|Where-Object{$_.IsInherited}).Count -gt 0){throw ('PROTECTED_OBJECT_INHERITED_ACE:'+ $relative)}
        [ordered]@{relative=$relative;directory=[bool]$item.PSIsContainer;oldExpectedProtected=$oldExpected;expectedProtected=$expected;actualProtected=$acl.AreAccessRulesProtected;owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;sddl=$acl.Sddl;aces=@($aces|ForEach-Object{[ordered]@{sid=$_.IdentityReference.Value;rights=[int]$_.FileSystemRights;inherited=$_.IsInherited;inheritance=[string]$_.InheritanceFlags;propagation=[string]$_.PropagationFlags}})}
    })
    $expectedMismatches=@('control/write-denial-probe.txt','evidence/write-denial-probe.txt',('control/'+$runId+'/session/task.json'),('control/'+$runId+'/session/freeze.json'))
    Check ((($oldMismatches|Sort-Object)-join '|') -ceq (($expectedMismatches|Sort-Object)-join '|')) 'original-check-falsely-rejects-exactly-four-inherited-initial-files'
    Check (@($observations|Where-Object{$_.expectedProtected -ne $_.actualProtected}).Count -eq 0) 'all-36-inheritance-classes-match-creation-and-plan'
    Check (@($observations|Where-Object{$_.actualProtected}).Count -eq 29) '29-protected-and-7-inheriting-objects'
    # Reuse only the existing Authz reader; no privilege adjustment or LSA call.
    Add-Type -LiteralPath (Join-Path $package 'DeploymentAccess.cs')
    $oldLoop=[scriptblock]::Create((Access-Loop $oldAst))
    $fixedLoop=[scriptblock]::Create((Access-Loop $fixedAst))
    Expect-Rejection { . $oldLoop } 'DEPLOYED_INHERITANCE_MISMATCH' 'original-complete-access-loop-reproduces-failure'
    . $fixedLoop
    Check ($access.Count -eq 36) 'corrected-complete-loop-passes-owner-inheritance-and-role-Authz'
    foreach($record in $access){
        $relative=$record.relative
        if($originalPlan.ContainsKey($relative)){$sddl=$originalPlan[$relative].prospectiveSddl}
        elseif($relative -ceq 'code' -or $relative.StartsWith('code/')){$sddl=$originalPlan['code/**'].prospectiveSddl}
        else {
            $parent=($relative.Substring(0,$relative.LastIndexOf('/')))
            if($parent -ceq $workspaceRelative+'/src'){$parent=$workspaceRelative}
            $sddl=$originalPlan[$parent].prospectiveSddl
            $raw=[Security.AccessControl.RawSecurityDescriptor]::new($sddl)
            for($i=$raw.DiscretionaryAcl.Count-1;$i -ge 0;$i--){
                $flag=if($record.directory){[Security.AccessControl.AceFlags]::ContainerInherit}else{[Security.AccessControl.AceFlags]::ObjectInherit}
                if(([int]$raw.DiscretionaryAcl[$i].AceFlags -band [int]$flag) -eq 0){$raw.DiscretionaryAcl.RemoveAce($i)}
            }
            $raw.Owner=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
            $sddl=$raw.GetSddlForm([Security.AccessControl.AccessControlSections]::Owner -bor [Security.AccessControl.AccessControlSections]::Access)
        }
        if(-not $record.directory){$sddl=$sddl.Replace(';OICI;',';;')}
        $descriptor=[Security.AccessControl.RawSecurityDescriptor]::new($sddl)
        $bytes=New-Object byte[] $descriptor.BinaryLength; $descriptor.GetBinaryForm($bytes,0)
        foreach($role in $roles.Keys){
            $expectedGrant=[DeploymentEffectiveAccess]::MaximumAllowed($bytes,$roles[$role])
            if($record.maximumAllowed[$role] -ne $expectedGrant){throw ('ROLE_GRANT_MISMATCH:'+ $relative+':'+$role)}
        }
    }
    Check $true 'SID1034-1035-1036-Authz-match-original-plan-for-all-36-objects'
    foreach($case in @(@{relative='code/node.exe';protect=$false},@{relative='control';protect=$false},@{relative=('control/'+$runId+'/session/task.json');protect=$true})){
        $path=New-Target $case.relative; $saved=Read-TestDacl $path
        $bad=Read-TestDacl $path; $bad.SetAccessRuleProtection($case.protect,$true)
        try{Write-TestDacl $path $bad; Expect-Rejection { . $fixedLoop } ('DEPLOYED_INHERITANCE_MISMATCH:'+ $case.relative+':expected=') ('wrong-protection-rejected:'+ $case.relative)}
        finally{Write-TestDacl $path $saved}
    }
    foreach($case in @(@{relative='code/node.exe';sid=$roles.candidate;rights='Modify';reason='CANDIDATE_UNAPPROVED_WRITE'},@{relative='code/assets.json';sid=$roles.candidate;rights='Read';reason='CANDIDATE_PRIVATE_READ_ALLOWED'})){
        $path=New-Target $case.relative; $saved=Read-TestDacl $path; $bad=Read-TestDacl $path
        $bad.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($case.sid),[Security.AccessControl.FileSystemRights]$case.rights,[Security.AccessControl.AccessControlType]::Allow))
        try{Write-TestDacl $path $bad; Expect-Rejection { . $fixedLoop } $case.reason ('role-boundary-rejected:'+ $case.reason)}
        finally{Write-TestDacl $path $saved}
    }
    $path=New-Target 'code/node.exe';$saved=Read-TestDacl $path;$bad=Read-TestDacl $path
    $bad.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new($roles.validator))
    try{Write-TestDacl $path $bad; Expect-Rejection { . $fixedLoop } 'REQUIRED_PROGRAM_OR_WORKSPACE_RX_MISSING' 'validator-RX-removal-rejected'}
    finally{Write-TestDacl $path $saved}
    function Get-Acl { param([string]$LiteralPath)
        $acl=Microsoft.PowerShell.Security\Get-Acl -LiteralPath $LiteralPath
        if($LiteralPath -ceq (Join-Path $root 'code/node.exe')){$acl.SetOwner([Security.Principal.SecurityIdentifier]::new($roles.candidate))}
        $acl
    }
    try{Expect-Rejection { . $fixedLoop } 'DEPLOYED_OWNER_MISMATCH' 'wrong-owner-descriptor-rejected-without-owner-write'}
    finally{Remove-Item Function:\Get-Acl}
    $mainTry=@($oldAst.EndBlock.Statements|Where-Object{$_ -is [Management.Automation.Language.TryStatementAst]})
    if($mainTry.Count -ne 1){throw 'TEST_ERROR_HANDLER_COUNT'}
    $catchBody=$mainTry[0].CatchClauses[0].Body.Extent.Text
    $wrapped=[scriptblock]::Create('try { . $fixedLoop } catch '+$catchBody)
    $path=New-Target 'code/node.exe';$saved=Read-TestDacl $path;$bad=Read-TestDacl $path;$bad.SetAccessRuleProtection($false,$true)
    try{Write-TestDacl $path $bad; Expect-Rejection { . $wrapped } 'DEPLOYED_INHERITANCE_MISMATCH:code/node.exe:expected=True:actual=False' 'first-error-retains-object-and-protection-values'}
    finally{Write-TestDacl $path $saved}
    $errorFile=Join-Path $output 'deployment-first-error.json'
    $first=Get-Content -LiteralPath $errorFile -Raw|ConvertFrom-Json
    Check ($first.createdObjects.Count -eq 36 -and -not $first.controllerStarted -and -not $first.candidateStarted -and -not $first.validatorStarted) 'failed-validation-keeps-all-created-objects-and-no-role-starts'
    $firstHash=(Get-FileHash -LiteralPath $errorFile).Hash
    $path=New-Target 'control';$saved=Read-TestDacl $path;$bad=Read-TestDacl $path;$bad.SetAccessRuleProtection($false,$true)
    try{Write-TestDacl $path $bad; Expect-Rejection { . $wrapped } 'DEPLOYED_INHERITANCE_MISMATCH:control:' 'later-error-still-propagates'}
    finally{Write-TestDacl $path $saved}
    Check ((Get-FileHash -LiteralPath $errorFile).Hash -ceq $firstHash) 'first-error-file-never-overwritten'
    # Generator integration writes only a disposable text package under this test.
    # No source-stage binding means no production assets or requests are copied.
    $sample=Join-Path $testBase 'generator-input';[IO.Directory]::CreateDirectory($sample)|Out-Null
    [IO.File]::WriteAllText((Join-Path $sample 'deploy-approved-joint-test-only.ps1'),$deployment,$utf8)
    [IO.File]::WriteAllText((Join-Path $sample 'DeploymentAccess.cs'),'OFFLINE_UNUSED_HELPER',$utf8)
    $sampleOutput=Join-Path $testBase 'generated';[IO.Directory]::CreateDirectory($sampleOutput)|Out-Null
    Import-Module (Join-Path $sourceRoot 'scripts/CauseTrail.Maintenance.psm1') -ErrorAction Stop
    $generated=@(& $generator -RunId $runId -SourcePackage $sample -OutputBase $sampleOutput)[-1]
    $generatedBody=[IO.File]::ReadAllText((Join-Path $generated 'maintenance-package/deploy-approved-joint-test-only.ps1'))
    $generatedLauncher=[IO.File]::ReadAllText((Join-Path $generated 'maintenance-package/launch-approved-deployment.ps1'))
    Check ($generatedBody -ceq (Add-CauseTrailMaintenanceGuard $generatedBody)) 'generator-keeps-existing-trusted-guard-before-Require'
    Check ($generatedLauncher -ceq (New-CauseTrailGuardedLauncher $utf8.GetBytes($generatedBody))) 'generator-launcher-bytes-bind-corrected-deployment'
    Check ($generatedBody.Contains('$expectedProtected = ') -and (Update-DeploymentInheritanceValidation $generatedBody) -ceq $generatedBody) 'generator-includes-corrected-inheritance-check'
    . $fixedLoop
    Check ($access.Count -eq 36) 'temporary-ACLs-restored-after-negative-cases'
} catch {
    $failure=$_.Exception.Message
    [Console]::Error.WriteLine('OFFLINE_INHERITANCE_FAILED:'+ $failure)
    [Console]::Error.WriteLine($_.ScriptStackTrace)
    $exitCode=1
} finally {
    $report=[ordered]@{kind='PASS_OFFLINE_ONLY_NOT_PRODUCTION_ACL_ACCEPTANCE';exitCode=$exitCode;failure=$failure;sid=$testerSid;elevated=$false;powershell=$PSVersionTable.PSVersion.ToString();root=$testBase;sourceDeploymentSha256=(Get-FileHash -LiteralPath $deploymentPath).Hash.ToLowerInvariant();generatorSha256=(Get-FileHash -LiteralPath $generator).Hash.ToLowerInvariant();testSha256=(Get-FileHash -LiteralPath $PSCommandPath).Hash.ToLowerInvariant();checks=@($checks.ToArray());objects=$observations;limitations=@('Temporary Owner mapped to SID1038; tester full-control ACE added only to fixture','No protected-object ACL read or write; actual first failing production object was not recorded','Authz uses SID-derived contexts, not real role process tokens');protectedWrites=0;formalDeploymentInvoked=$false}
    $reportPath=Join-Path $testBase 'INHERITANCE_OFFLINE_RESULTS.json'
    [IO.File]::WriteAllText($reportPath,($report|ConvertTo-Json -Depth 12),$utf8)
    'INHERITANCE_OFFLINE_EVIDENCE='+$reportPath
    'PASS_COUNT='+$checks.Count
}
exit $exitCode
