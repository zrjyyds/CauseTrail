# Acquired values stay in this process and its same-identity Node children.
# This complete block replaces only the inherited acquisition/cleanup block.
$createdEnvironment=New-Object 'Collections.Generic.List[string]'
$exitCode=1
try {
    foreach($name in @('MINICODE_SUPERVISOR_API_KEY','MINICODE_EXECUTOR_API_KEY')) {
        if(-not [Environment]::GetEnvironmentVariable($name,'Process')) {
            $secret=Read-Host ('Enter '+$name+' locally (masked; never paste into logs/chat)') -AsSecureString
            $ptr=[IntPtr]::Zero
            try {
                Require ($secret.Length -gt 0) 'PROVIDER_CREDENTIAL_MISSING'
                $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
                # Validate the original input before the Windows environment API
                # could truncate an embedded NUL or otherwise change it.
                Require ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) -cnotmatch '[^\x21-\x7e]') 'PROVIDER_CREDENTIAL_FORMAT_INVALID'
                [Environment]::SetEnvironmentVariable($name,[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr),'Process')
                $createdEnvironment.Add($name)
            } finally {if($ptr -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)};$secret.Dispose()}
        }
        # Same exact, untrimmed visible-ASCII contract as the actual Provider.
        # Do not assign the plaintext to a PS variable or include it in an error.
        Require (-not [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($name,'Process')) -and [Environment]::GetEnvironmentVariable($name,'Process') -cnotmatch '[^\x21-\x7e]') 'PROVIDER_CREDENTIAL_FORMAT_INVALID'
    }
    $Preflight=Join-Path $PSScriptRoot 'Provider-Credential-Preflight.mjs'
    Require ((Hash $Preflight) -ceq '__PREFLIGHT_SHA256__') 'PROVIDER_PREFLIGHT_BYTES_CHANGED'
    # Execute the real resolver and Authorization header consumption with the
    # same installed Node and inherited environment, before entering Controller.
    $preflightResult=@(& $Node $Preflight 2>$null)
    Require ($LASTEXITCODE -eq 0 -and $preflightResult.Count -eq 1 -and $preflightResult[0] -ceq 'TRIAL_CREDENTIAL_PREFLIGHT_OK_BOTH_ROLES_NO_NETWORK') 'PROVIDER_CREDENTIAL_PREFLIGHT_FAILED_NO_START'
    $preflightResult=$null
    # Original interactive formal entry and authorization checks remain.
    & $Node $Controller
    $exitCode=$LASTEXITCODE
    if($exitCode -ne 0){throw ('JOINT_RUN_STOP_PRESERVE_NO_RETRY:'+ $exitCode)}
    Write-Host 'PROCESS_RETURNED: joint execution still requires independent evidence review; not PASS_LIVE.'
} finally {
    $preflightResult=$null
    foreach($name in $createdEnvironment){[Environment]::SetEnvironmentVariable($name,$null,'Process')}
}
