param([Parameter(Mandatory=$true)][string]$FixtureRoot,[ValidateSet('JSON','UPGRADE','FAIL_AFTER_DISABLE','FAIL_AFTER_MODULE','GRANT','COMPARE')][string]$Operation='JSON')
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\scripts\Invoke-DockerJointAdmissionBootstrap.review.ps1')
try{
    if($Operation -ceq 'COMPARE'){
        $left=Read-BootstrapJson ($script:BootstrapUtf8.GetBytes('{"limits":{"tokens":10},"extension":[true,1,"a"]}'))
        $right=Read-BootstrapJson ($script:BootstrapUtf8.GetBytes('{"extension":[true,1,"a"],"limits":{"tokens":10}}'))
        if((ConvertTo-BootstrapComparable $left) -cne (ConvertTo-BootstrapComparable $right)){throw 'SAME_FINAL_POLICY_REJECTED'}
        $right.limits.tokens=11
        if((ConvertTo-BootstrapComparable $left) -ceq (ConvertTo-BootstrapComparable $right)){throw 'EXPANDED_FINAL_POLICY_ACCEPTED'}
        [pscustomobject]@{status='PASS_OFFLINE_EXACT_FINAL_POLICY_SCOPE';authorityEstablished=$false}|ConvertTo-Json -Compress;exit 0
    }
    if($Operation -ceq 'JSON'){
        foreach($text in @('{"a":1,"a":2}','{"a":1,"A":2}','{"a":{"x":1,"x":2}}','{"x":NaN}')){
            $failed=$false;try{$null=Read-BootstrapJson ($script:BootstrapUtf8.GetBytes($text))}catch{$failed=$true};if(-not $failed){throw 'DUPLICATE_OR_INVALID_JSON_ACCEPTED'}
        }
        $good=Read-BootstrapJson ($script:BootstrapUtf8.GetBytes('{"a":[1,true,null],"nested":{"x":"ok"}}'))
        if($good.nested.x -cne 'ok'){throw 'VALID_JSON_REJECTED'}
        [pscustomobject]@{status='PASS_OFFLINE_STRICT_JSON';production=$false}|ConvertTo-Json -Compress;exit 0
    }
    if($Operation -ceq 'GRANT'){
        $f=Read-BootstrapJson ([IO.File]::ReadAllBytes((Join-Path $FixtureRoot 'public-fixture.json')))
        $valid=Assert-BootstrapGrant $f.envelope $f.policy $f.plan 'INSTALL' $f.planHash $f.entryHash
        if($valid.deploymentId -cne $f.plan.deploymentId){throw 'VALID_OFFLINE_GRANT_REJECTED'}
        $rejected=0
        foreach($trialPhase in @('FINALIZE','OTHER')){try{$null=Assert-BootstrapGrant $f.envelope $f.policy $f.plan $trialPhase $f.planHash $f.entryHash}catch{$rejected++}}
        try{$null=Assert-BootstrapGrant $f.envelope $f.policy $f.plan 'INSTALL' ('f'*64) $f.entryHash}catch{$rejected++}
        try{$null=Assert-BootstrapGrant $f.envelope $f.policy $f.plan 'INSTALL' $f.planHash ('e'*64)}catch{$rejected++}
        if($rejected -ne 4){throw 'CROSS_PHASE_OR_SOURCE_GRANT_ACCEPTED'}
        [pscustomobject]@{status='PASS_OFFLINE_RSA_SCOPE';authorityEstablished=$false}|ConvertTo-Json -Compress;exit 0
    }
    $policyPath=Join-Path $FixtureRoot 'policy.json';$modulePath=Join-Path $FixtureRoot 'module.bin';$claimPath=Join-Path $FixtureRoot 'installation.claim'
    $policy=[IO.File]::Open($policyPath,'Open','ReadWrite','None');$module=[IO.File]::Open($modulePath,'Open','ReadWrite','None')
    try{
        $locked=$false;try{$other=[IO.File]::Open($modulePath,'Open','ReadWrite','None');$other.Dispose()}catch{$locked=$true}
        if(-not $locked){throw 'EXCLUSIVE_LOCK_NOT_HELD'}
        Set-BootstrapLockedBytes $policy ($script:BootstrapUtf8.GetBytes('{"enabled":false,"pin":"old"}'))
        if($Operation -ceq 'FAIL_AFTER_DISABLE'){throw 'INJECTED_AFTER_DISABLE'}
        Set-BootstrapLockedBytes $module ($script:BootstrapUtf8.GetBytes('new-reviewed-module'))
        if($Operation -ceq 'FAIL_AFTER_MODULE'){throw 'INJECTED_AFTER_MODULE'}
        Set-BootstrapLockedBytes $policy ($script:BootstrapUtf8.GetBytes('{"enabled":false,"pin":"new"}'))
        $claim=[IO.File]::Open($claimPath,'CreateNew','Write','None');try{$bytes=$script:BootstrapUtf8.GetBytes('CONSUMED_NO_RETRY');$claim.Write($bytes,0,$bytes.Length);$claim.Flush($true)}finally{$claim.Dispose()}
        throw 'INJECTED_AFTER_INSTALLATION_CLAIM'
    }finally{$policy.Dispose();$module.Dispose()}
}catch{[Console]::Error.WriteLine($_.Exception.Message);exit 1}
