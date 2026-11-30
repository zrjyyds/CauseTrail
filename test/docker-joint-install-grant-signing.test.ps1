# Ordinary offline fixtures only. Does not import a production entry or call SIGN.
[CmdletBinding()]
param([string]$OutputRoot='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-grant-adapter-20261110')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$sourceRoot=Split-Path -Parent $PSScriptRoot
$adapterPath=Join-Path $sourceRoot 'scripts\Invoke-DockerJointInstallGrantSigning.ps1'
$frozenRoot='D:\MiniCode\minicode-reproduction\outputs\causetrail-validator-first-error-fix-20261109\bootstrap-package'
$bootstrapPath=Join-Path $frozenRoot 'bootstrap-source\Invoke-DockerJointAdmissionBootstrap.ps1'
$controllerPath=Join-Path $frozenRoot 'authority\CauseTrail.Maintenance.psm1'
$script:Utf8=[Text.UTF8Encoding]::new($false,$true)
$script:BootstrapUtf8=$script:Utf8
$script:Cases=[Collections.Generic.List[object]]::new()
$fixtureRoot=Join-Path $OutputRoot ('grant-contract-fixture-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($fixtureRoot)
$script:FixtureEnvelopePath=Join-Path $fixtureRoot 'current-envelope.json'
$rsa=$null;$wrongRsa=$null
function Assert-Test([bool]$Ok,[string]$Code){if(-not $Ok){throw $Code}}
function Hash-Test([byte[]]$Bytes){$h=[Security.Cryptography.SHA256]::Create();try{([BitConverter]::ToString($h.ComputeHash($Bytes))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose()}}
function Import-TestFunctions([string]$Path,[string[]]$Names){
    $tokens=$null;$errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile($Path,[ref]$tokens,[ref]$errors)
    Assert-Test (@($errors).Count -eq 0) 'FIXTURE_PARSE_ERROR'
    foreach($name in $Names){
        $definitions=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name},$false))
        Assert-Test ($definitions.Count -eq 1) ('FIXTURE_FUNCTION_MISSING_'+$name)
        $text=$definitions[0].Extent.Text -replace ('^function\s+'+[regex]::Escape($name)+'\b'),('function script:'+$name)
        . ([scriptblock]::Create($text))
    }
    return $ast
}
function Check-Test([string]$Name,[scriptblock]$Body){
    try{& $Body;$script:Cases.Add([ordered]@{name=$Name;status='PASS_OFFLINE'})}
    catch{$script:Cases.Add([ordered]@{name=$Name;status='FAIL_OFFLINE';error=$_.Exception.Message})}
}
function Reject-Test([scriptblock]$Body){$rejected=$false;try{$null=& $Body}catch{$rejected=$true};Assert-Test $rejected 'EXPECTED_REJECTION_DID_NOT_OCCUR'}
function Clone-Test($Value){$script:Utf8.GetString($script:Utf8.GetBytes(($Value|ConvertTo-Json -Depth 30 -Compress)))|ConvertFrom-Json}
function New-TestEnvelope($Payload,$Key){
    $bytes=$script:Utf8.GetBytes(($Payload|ConvertTo-Json -Depth 30 -Compress))
    $signature=$Key.SignData($bytes,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    [pscustomobject][ordered]@{schema='causetrail.maintenance.grant.v1';payloadBase64=[Convert]::ToBase64String($bytes);signatureBase64=[Convert]::ToBase64String($signature)}
}
function Write-TestEnvelope($Envelope){
    $bytes=$script:Utf8.GetBytes(($Envelope|ConvertTo-Json -Depth 30 -Compress))
    [IO.File]::WriteAllBytes($script:FixtureEnvelopePath,$bytes)
}
function Invoke-TestPrepare([string]$Destination,[string]$BootstrapId,[string]$ControllerId,[string]$Issued,[string]$Expires){
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $info.Arguments='-NoLogo -NoProfile -NonInteractive -File "'+$adapterPath+'" -OutputRoot "'+$Destination+'" -BootstrapApprovalId '+$BootstrapId+' -ControllerApprovalId '+$ControllerId+' -IssuedAt '+$Issued+' -ExpiresAt '+$Expires
    $info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
    $process=[Diagnostics.Process]::new();$process.StartInfo=$info
    try{
        Assert-Test ($process.Start()) 'PREPARE_CHILD_START_FAILED'
        $out=$process.StandardOutput.ReadToEndAsync();$err=$process.StandardError.ReadToEndAsync()
        if(-not $process.WaitForExit(30000)){$process.Kill();throw 'PREPARE_CHILD_TIMED_OUT'}
        Assert-Test ($out.Wait(5000) -and $err.Wait(5000)) 'PREPARE_CHILD_PIPE_TIMED_OUT'
        [pscustomobject]@{exitCode=$process.ExitCode;stdout=$out.Result;stderr=$err.Result}
    }finally{$process.Dispose()}
}
function Assert-TestBootstrap($Envelope){Assert-BootstrapGrant $Envelope $script:TestPolicy $script:Plan 'INSTALL' $script:PlanHash $script:Plan.entrySha256}
function Assert-TestController($Envelope){
    Write-TestEnvelope $Envelope
    Assert-MaintenanceReusableInstallationApproval $script:Request $script:Dispatch $script:TestPolicy $script:FixtureEnvelopePath $null
}
try{
    Assert-Test ((Hash-Test ([IO.File]::ReadAllBytes($bootstrapPath))) -ceq '833f5c5e3a007f88342bde2abf0441e6a312bef776ea987ef6a2ab72a37b3efb') 'FROZEN_BOOTSTRAP_PIN_MISMATCH'
    Assert-Test ((Hash-Test ([IO.File]::ReadAllBytes($controllerPath))) -ceq 'c7fad3e16a132b97805d742b8800215c5bf2e94dd267e65fcb4c743e869c87df') 'FROZEN_CONTROLLER_PIN_MISMATCH'
    $adapterStartHash=Hash-Test ([IO.File]::ReadAllBytes($adapterPath))
    $adapterAst=Import-TestFunctions $adapterPath @('Get-FixedInstallGrantPins','Require-InstallGrant','Get-InstallGrantHash','Read-InstallGrantStrictJson','Assert-InstallGrantNoReparse','Assert-InstallGrantWindow','Get-FixedInstallGrantPayloads','Assert-InstallGrantAbsent','Write-InstallGrantNew')
    $null=Import-TestFunctions $bootstrapPath @('Require-Bootstrap','Get-BootstrapHash','Read-BootstrapJson','Read-BootstrapSignedPayload','Assert-BootstrapGrant','Assert-BootstrapInstallationGrant')
    $null=Import-TestFunctions $controllerPath @('Require-Maintenance','Get-MaintenanceHash','Assert-MaintenanceReusableInstallationApproval')
    # Only filesystem JSON reading is substituted; both frozen RSA verifiers remain intact.
    function Read-MaintenanceJson([string]$Path,$Locks){
        Assert-Test ($Path -ceq $script:FixtureEnvelopePath) 'FIXTURE_READ_ESCAPE'
        Read-InstallGrantStrictJson ([IO.File]::ReadAllBytes($Path))
    }
    $script:PlanHash='b235148df4b123d30676cb5ff26c553bdcf62ccabebf2f5164259ae8164bfa7a'
    $planBytes=[IO.File]::ReadAllBytes((Join-Path $frozenRoot 'BOOTSTRAP_PLAN.json'))
    Assert-Test ((Hash-Test $planBytes) -ceq $script:PlanHash) 'FROZEN_PLAN_PIN_MISMATCH'
    $script:Plan=Read-InstallGrantStrictJson $planBytes
    $requestBytes=[IO.File]::ReadAllBytes((Join-Path $frozenRoot 'stable-review-package\installation-request.json'))
    Assert-Test ((Hash-Test $requestBytes) -ceq $script:Plan.frozen.requestDigest) 'FROZEN_REQUEST_PIN_MISMATCH'
    $script:Request=Read-InstallGrantStrictJson $requestBytes
    $policyBytes=[IO.File]::ReadAllBytes((Join-Path $frozenRoot 'inputs\old-maintenance-policy.raw.json'))
    Assert-Test ((Hash-Test $policyBytes) -ceq '98ef5bd2d1736cb35e039f89cdf8e899e1351e9b708212d21dc353df31d68f3a') 'FROZEN_POLICY_PIN_MISMATCH'
    $script:TestPolicy=Read-InstallGrantStrictJson $policyBytes
    # New ephemeral fixture keys only. No certificate store or production private-key API.
    $rsa=[Security.Cryptography.RSACng]::new(3072)
    $wrongRsa=[Security.Cryptography.RSACng]::new(3072)
    Assert-Test ($rsa.Key.IsEphemeral -and $wrongRsa.Key.IsEphemeral) 'TEST_RSA_NOT_EPHEMERAL'
    $public=$rsa.ExportParameters($false)
    $script:TestPolicy.publicKey=[pscustomobject]@{modulus=[Convert]::ToBase64String($public.Modulus);exponent=[Convert]::ToBase64String($public.Exponent)}
    $script:TestPolicy.publicKeySha256=Hash-Test ($Utf8.GetBytes('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1'+[char]10+$script:TestPolicy.publicKey.modulus+[char]10+$script:TestPolicy.publicKey.exponent))
    $bootstrapId='1'*32;$controllerId='2'*32
    $issued=[DateTimeOffset]::UtcNow.AddMinutes(-1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $expires=[DateTimeOffset]::UtcNow.AddHours(1).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $payloads=Get-FixedInstallGrantPayloads $script:TestPolicy $script:Request $bootstrapId $controllerId $issued $expires
    $script:Dispatch=[pscustomobject]@{approvalId=$controllerId;requestDigest=$script:Plan.frozen.requestDigest;dispatchedAt=[DateTimeOffset]::UtcNow.ToString('o')}
    Check-Test 'exact-distinct-payload-fields' {
        Assert-Test (@($payloads.bootstrap.PSObject.Properties).Count -eq 14) 'BOOTSTRAP_FIELD_COUNT'
        Assert-Test (@($payloads.controller.PSObject.Properties).Count -eq 15) 'CONTROLLER_FIELD_COUNT'
        Assert-Test ($null -eq $payloads.controller.PSObject.Properties['schema'] -and $null -eq $payloads.controller.PSObject.Properties['phase'] -and $null -eq $payloads.controller.PSObject.Properties['decision']) 'CONTRACTS_CONFLATED'
        Assert-Test ($payloads.bootstrap.planSha256 -ceq $script:PlanHash -and $payloads.controller.requestDigest -ceq $script:Plan.frozen.requestDigest) 'DIGEST_SEMANTICS_WRONG'
    }
    Check-Test 'bootstrap-valid-actual-frozen-verifier' {$null=Assert-TestBootstrap (New-TestEnvelope $payloads.bootstrap $rsa)}
    Check-Test 'controller-valid-actual-frozen-verifier' {$null=Assert-TestController (New-TestEnvelope $payloads.controller $rsa)}
    Check-Test 'bootstrap-preflight-also-accepts-controller-envelope' {
        $state=Join-Path $fixtureRoot 'state';$null=[IO.Directory]::CreateDirectory($state)
        $null=Assert-BootstrapInstallationGrant (New-TestEnvelope $payloads.controller $rsa) $script:TestPolicy $script:Request $script:Plan.frozen.requestDigest $state
    }
    foreach($name in @('bootstrap','controller')){
        $which=$name
        Check-Test ($which+'-wrong-signature-rejected') {
            $env=New-TestEnvelope $payloads.$which $rsa;$env.signatureBase64=[Convert]::ToBase64String((New-Object byte[] 384))
            Reject-Test {if($which -ceq 'bootstrap'){Assert-TestBootstrap $env}else{Assert-TestController $env}}
        }
        Check-Test ($which+'-wrong-key-rejected') {
            $env=New-TestEnvelope $payloads.$which $wrongRsa
            Reject-Test {if($which -ceq 'bootstrap'){Assert-TestBootstrap $env}else{Assert-TestController $env}}
        }
        Check-Test ($which+'-noncanonical-base64-rejected') {
            $env=New-TestEnvelope $payloads.$which $rsa;$env.payloadBase64+=' '
            Reject-Test {if($which -ceq 'bootstrap'){Assert-TestBootstrap $env}else{Assert-TestController $env}}
        }
        Check-Test ($which+'-tampered-original-bytes-rejected') {
            $env=New-TestEnvelope $payloads.$which $rsa
            $env.payloadBase64=[Convert]::ToBase64String($Utf8.GetBytes($Utf8.GetString([Convert]::FromBase64String($env.payloadBase64))+' '))
            Reject-Test {if($which -ceq 'bootstrap'){Assert-TestBootstrap $env}else{Assert-TestController $env}}
        }
    }
    foreach($item in @(@('purpose','CAUSETRAIL_HOST_MAINTENANCE_V1'),@('phase','FINALIZE'),@('planSha256',('0'*64)),@('deploymentId','00000000-0000-0000-0000-000000000000'))){
        $field=$item[0];$value=$item[1]
        Check-Test ('bootstrap-signed-wrong-'+$field+'-rejected') {
            $p=Clone-Test $payloads.bootstrap;$p.$field=$value
            Reject-Test {Assert-TestBootstrap (New-TestEnvelope $p $rsa)}
        }
    }
    foreach($item in @(@('purpose','DOCKER_JOINT_BOOTSTRAP_ONCE_V1'),@('operation','START_CONTROLLER'),@('requestDigest',('0'*64)),@('paidRequests',1))){
        $field=$item[0];$value=$item[1]
        Check-Test ('controller-signed-wrong-'+$field+'-rejected') {
            $p=Clone-Test $payloads.controller;$p.$field=$value
            Reject-Test {Assert-TestController (New-TestEnvelope $p $rsa)}
        }
    }
    Check-Test 'controller-signed-wrong-installation-rejected' {
        $p=Clone-Test $payloads.controller;$p.installationRequest.installationDigest='0'*64
        Reject-Test {Assert-TestController (New-TestEnvelope $p $rsa)}
    }
    foreach($name in @('bootstrap','controller')){
        $which=$name
        Check-Test ($which+'-signed-extra-field-rejected') {
            $p=Clone-Test $payloads.$which;$p|Add-Member NoteProperty unapproved $true
            Reject-Test {if($which -ceq 'bootstrap'){Assert-TestBootstrap (New-TestEnvelope $p $rsa)}else{Assert-TestController (New-TestEnvelope $p $rsa)}}
        }
        Check-Test ($which+'-signed-expired-rejected') {
            $p=Clone-Test $payloads.$which;$p.issuedAt=[DateTimeOffset]::UtcNow.AddHours(-2).ToString('o');$p.expiresAt=[DateTimeOffset]::UtcNow.AddHours(-1).ToString('o')
            Reject-Test {if($which -ceq 'bootstrap'){Assert-TestBootstrap (New-TestEnvelope $p $rsa)}else{Assert-TestController (New-TestEnvelope $p $rsa)}}
        }
    }
    Check-Test 'builder-rejects-duplicate-approval-identities' {
        Reject-Test {Get-FixedInstallGrantPayloads $script:TestPolicy $script:Request $bootstrapId $bootstrapId $issued $expires}
    }
    Check-Test 'builder-rejects-window-over-eight-hours' {
        Reject-Test {Get-FixedInstallGrantPayloads $script:TestPolicy $script:Request $bootstrapId $controllerId $issued ([DateTimeOffset]::UtcNow.AddHours(9).ToString('yyyy-MM-ddTHH:mm:ss.fffZ'))}
    }
    Check-Test 'strict-json-rejects-duplicate-and-case-alias-keys' {
        Reject-Test {Read-InstallGrantStrictJson ($Utf8.GetBytes('{"a":1,"a":2}'))}
        Reject-Test {Read-InstallGrantStrictJson ($Utf8.GetBytes('{"a":1,"A":2}'))}
    }
    Check-Test 'default-mode-is-prepare' {
        $mode=@($adapterAst.ParamBlock.Parameters|Where-Object {$_.Name.VariablePath.UserPath -ceq 'Mode'})
        Assert-Test ($mode.Count -eq 1 -and $mode[0].DefaultValue.Value -ceq 'PREPARE') 'DEFAULT_MODE_NOT_PREPARE'
    }
    $script:PreparedDestination=Join-Path $fixtureRoot 'ordinary-default-prepare'
    Check-Test 'default-prepare-produces-exact-unsigned-payloads-without-private-key-call' {
        $run=Invoke-TestPrepare $script:PreparedDestination $bootstrapId $controllerId $issued $expires
        Assert-Test ($run.exitCode -eq 0 -and [string]::IsNullOrEmpty($run.stderr)) 'PREPARE_CHILD_FAILED'
        $receipt=$run.stdout|ConvertFrom-Json
        Assert-Test ($receipt.status -ceq 'PREPARED_UNSIGNED_CANDIDATE_ONLY' -and $receipt.protectedReads -eq 0 -and $receipt.privateKeyCalls -eq 0 -and $receipt.grantsPublished -eq 0) 'PREPARE_REPORTED_PRIVILEGED_EFFECT'
        $b=Read-InstallGrantStrictJson ([IO.File]::ReadAllBytes((Join-Path $script:PreparedDestination 'BOOTSTRAP_INSTALL_PAYLOAD.json')))
        $c=Read-InstallGrantStrictJson ([IO.File]::ReadAllBytes((Join-Path $script:PreparedDestination 'CONTROLLER_INSTALLATION_PAYLOAD.json')))
        $binding=Read-InstallGrantStrictJson ([IO.File]::ReadAllBytes((Join-Path $script:PreparedDestination 'SIGNING_BINDINGS.json')))
        Assert-Test (@($b.PSObject.Properties).Count -eq 14 -and @($c.PSObject.Properties).Count -eq 15) 'PREPARE_FIELD_COUNTS_WRONG'
        Assert-Test ($binding.signed -eq $false -and $binding.productionApproval -eq $false -and $binding.status -ceq 'UNSIGNED_CANDIDATE_NOT_APPROVED_NOT_A_GRANT') 'PREPARE_CLAIMED_AUTHORITY'
        $null=Assert-TestBootstrap (New-TestEnvelope $b $rsa)
        $null=Assert-TestController (New-TestEnvelope $c $rsa)
    }
    Check-Test 'prepare-existing-target-rejected-without-overwrite' {
        $path=Join-Path $script:PreparedDestination 'SIGNING_BINDINGS.json'
        $before=Hash-Test ([IO.File]::ReadAllBytes($path))
        $run=Invoke-TestPrepare $script:PreparedDestination $bootstrapId $controllerId $issued $expires
        Assert-Test ($run.exitCode -ne 0 -and $run.stderr.Contains('INSTALL_GRANT_ALREADY_PRESENT_STOP_NO_RETRY')) 'PREPARE_EXISTING_TARGET_NOT_REJECTED'
        Assert-Test ((Hash-Test ([IO.File]::ReadAllBytes($path))) -ceq $before) 'PREPARE_OVERWROTE_EXISTING_BYTES'
    }
    Check-Test 'existing-or-partial-grant-target-rejected-and-preserved' {
        $target=Join-Path $fixtureRoot 'ordinary-partial-grant.json'
        Write-InstallGrantNew $target ($Utf8.GetBytes('{'))
        $before=Hash-Test ([IO.File]::ReadAllBytes($target))
        Reject-Test {Assert-InstallGrantAbsent $target}
        Reject-Test {Write-InstallGrantNew $target ($Utf8.GetBytes('replacement'))}
        Assert-Test ((Hash-Test ([IO.File]::ReadAllBytes($target))) -ceq $before) 'PARTIAL_GRANT_WAS_OVERWRITTEN'
    }
    Check-Test 'grant-query-failure-is-not-absence' {
        $missingParentTarget=Join-Path (Join-Path $fixtureRoot 'no-such-parent') 'grant.json'
        Reject-Test {Assert-InstallGrantAbsent $missingParentTarget}
    }
    Check-Test 'source-did-not-change-during-fixture' {
        Assert-Test ((Hash-Test ([IO.File]::ReadAllBytes($adapterPath))) -ceq $adapterStartHash) 'ADAPTER_CHANGED_DURING_TEST'
    }
}catch{
    $script:Cases.Add([ordered]@{name='fixture-setup';status='FAIL_OFFLINE';error=$_.Exception.Message})
}finally{
    if($null -ne $wrongRsa){$wrongRsa.Dispose()}
    if($null -ne $rsa){$rsa.Dispose()}
}
$failed=@($script:Cases|Where-Object status -ceq 'FAIL_OFFLINE').Count
$result=[ordered]@{schema='causetrail.install-grant-contract-tests.v1';utc=[DateTimeOffset]::UtcNow.ToString('o');result=$(if($failed){'FAIL_OFFLINE'}else{'PASS_OFFLINE'});powerShellVersion=$PSVersionTable.PSVersion.ToString();adapterPath=$adapterPath;adapterSha256=$(if([IO.File]::Exists($adapterPath)){Hash-Test ([IO.File]::ReadAllBytes($adapterPath))}else{$null});passed=@($script:Cases|Where-Object status -ceq 'PASS_OFFLINE').Count;failed=$failed;cases=@($script:Cases);fixtureRoot=$fixtureRoot;productionPrivateKeyCalls=0;productionWrites=0;signModeInvocations=0;limitations='Ephemeral test-key signatures and actual frozen cryptographic verifiers only. No production signer authorization, CurrentUser certificate private-key access, ACL acceptance, production publication, Claim consumption or deployment.'}
$resultPath=Join-Path $fixtureRoot 'CHECK_RESULTS.json'
[IO.File]::WriteAllText($resultPath,($result|ConvertTo-Json -Depth 18),[Text.UTF8Encoding]::new($false))
$result|ConvertTo-Json -Depth 18
if($failed){exit 1}
