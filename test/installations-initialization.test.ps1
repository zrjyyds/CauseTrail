Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$source=Join-Path $PSScriptRoot '..\scripts\Invoke-CauseTrailInstallationsInitialization.ps1'
$t=$null;$e=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($source,[ref]$t,[ref]$e)
if($e.Count){throw $e[0].Message}
foreach($fn in @($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst]})){. ([scriptblock]::Create($fn.Extent.Text))}
$script:InitUtf8=[Text.UTF8Encoding]::new($false,$true)
$cases=[Collections.Generic.List[object]]::new()
function Check([string]$Name,[scriptblock]$Body){try{& $Body;$cases.Add(@{name=$Name;state='PASS_OFFLINE'})}catch{$cases.Add(@{name=$Name;state='FAIL_OFFLINE';error=$_.Exception.ToString()})}}
function Reject([scriptblock]$Body,[string]$Code){$caught=$null;try{$null=& $Body}catch{$caught=$_};Need-Init ($null -ne $caught -and $caught.Exception.ToString().Contains($Code)) ('TEST_EXPECTED_REJECTION_'+$Code)}
function Copy-Acl($Acl){$v=[Security.AccessControl.DirectorySecurity]::new();$v.SetSecurityDescriptorSddlForm($Acl.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Group,Access'));$v}
$c=Get-InitContract
$high=[pscustomobject]@{sid=$c.maintenanceSid;elevated=$true;admin=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$true}
$reader=[pscustomobject]@{sid=$c.readbackSid;elevated=$false;admin=$false;integritySid='S-1-16-8192';restorePrivilegePresent=$false}
$root=Join-Path ([IO.Path]::GetTempPath()) ('causetrail-installations-'+[Guid]::NewGuid().ToString('N'))
$null=[IO.Directory]::CreateDirectory($root)
Check 'fixed-target-absent-allowed' {Assert-InitTargetAbsent $false}
Check 'existing-target-rejected-no-adoption' {Reject {Assert-InitTargetAbsent $true} 'INIT_TARGET_EXISTS_NO_ADOPTION_NO_REPAIR'}
Check 'exact-directory-owner-group-dacl-and-oici' {Assert-InitAcl (New-InitAcl)}
Check 'wrong-owner-rejected' {$v=New-InitAcl;$v.SetOwner([Security.Principal.SecurityIdentifier]::new($c.maintenanceSid));Reject {Assert-InitAcl $v} 'INIT_EXACT_OWNER_DACL_REJECTED'}
Check 'inheritance-enabled-rejected' {$v=New-InitAcl;$v.SetAccessRuleProtection($false,$false);Reject {Assert-InitAcl $v} 'INIT_EXACT_OWNER_DACL_REJECTED'}
Check 'unexpected-writer-rejected' {$v=New-InitAcl;$v.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new('Everyone','Modify','Allow'));Reject {Assert-InitAcl $v} 'INIT_EXACT_OWNER_DACL_REJECTED'}
Check 'reader-explicit-modify-rejected' {$v=New-InitAcl;$v.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($c.readbackSid),'Modify','Allow'));Reject {Assert-InitAcl $v} 'INIT_EXACT_OWNER_DACL_REJECTED'}
Check 'explicit-reader-ace-is-not-a-deny-of-admin-group-rights' {
    $rules=@((New-InitAcl).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    foreach($sid in @($c.maintenanceSid,$c.readbackSid)){$r=@($rules|Where-Object {$_.IdentityReference.Value -ceq $sid});Need-Init ($r.Count -eq 1 -and ([int]$r[0].FileSystemRights -band 0x000D0156) -eq 0) 'TEST_EXPLICIT_RX_REQUIRED'}
    $admin=@($rules|Where-Object {$_.IdentityReference.Value -ceq 'S-1-5-32-544'});Need-Init ($admin[0].FileSystemRights -eq [Security.AccessControl.FileSystemRights]::FullControl) 'TEST_ADMIN_EFFECTIVE_WRITE_IS_NOT_EXPLICIT_SID_RX'
    $elevatedReader=[pscustomobject]@{sid=$c.readbackSid;elevated=$true;admin=$true;integritySid='S-1-16-12288';restorePrivilegePresent=$false}
    Reject {Assert-InitIdentity $elevatedReader 'READBACK'} 'INIT_INDEPENDENT_NONADMIN_SID1032_REQUIRED'
}
Check 'legal-high-create-and-independent-medium-readback-roles' {Assert-InitIdentity $high 'CREATE';Assert-InitIdentity $reader 'READBACK'}
Check 'wrong-create-and-readback-identities-rejected' {Reject {Assert-InitIdentity $reader 'CREATE'} 'INIT_SID1001_HIGH_REQUIRED';Reject {Assert-InitIdentity $high 'READBACK'} 'INIT_INDEPENDENT_NONADMIN_SID1032_REQUIRED'}
Check 'wrong-raw-digest-refused-with-preserved-source' {
    $p=Join-Path $root 'raw.txt';[IO.File]::WriteAllText($p,'OFFLINE_FIXED_BYTES');$held=[Collections.Generic.List[IDisposable]]::new()
    try{Reject {Read-InitPin $p ('a'*64) $held} 'INIT_RAW_PIN_REJECTED'}finally{foreach($h in $held){$h.Dispose()}}
    Need-Init ([IO.File]::ReadAllText($p) -ceq 'OFFLINE_FIXED_BYTES') 'TEST_SOURCE_CHANGED'
}
Check 'reparse-rejected-before-opening-file' {
    & {function Get-Item {param($LiteralPath,[switch]$Force,$ErrorAction) [pscustomobject]@{Attributes=[IO.FileAttributes]::ReparsePoint}}
        $held=[Collections.Generic.List[IDisposable]]::new();Reject {Read-InitPin (Join-Path $root 'reparse') ('a'*64) $held} 'INIT_REPARSE_REJECTED'}
}
Check 'atomic-directory-create-refuses-existing-and-keeps-original' {
    Initialize-InitCreateNative
    $acl=[Security.AccessControl.DirectorySecurity]::new();$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl.SetOwner($sid);$acl.SetAccessRuleProtection($true,$false);$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    $target=Join-Path $root 'native-directory';[CauseTrailInstallationsCreateV1]::Create($target,$acl.GetSecurityDescriptorBinaryForm())
    Reject {[CauseTrailInstallationsCreateV1]::Create($target,$acl.GetSecurityDescriptorBinaryForm())} 'INIT_TARGET_EXISTS_NO_ADOPTION_NO_REPAIR'
    Need-Init ([IO.Directory]::Exists($target)) 'TEST_EXISTING_DIRECTORY_LOST'
}
Check 'post-create-readback-failure-retains-partial-directory-no-retry' {
    $target=Join-Path $root 'partial';Reject {Invoke-InitTransaction {$null=[IO.Directory]::CreateDirectory($target)} {throw 'OFFLINE_VERIFY_FAILURE'}} 'OFFLINE_VERIFY_FAILURE'
    Need-Init ([IO.Directory]::Exists($target)) 'TEST_PARTIAL_DIRECTORY_LOST'
}
Check 'missing-authorization-refused-before-protected-access' {
    $info=[Diagnostics.ProcessStartInfo]::new();$info.FileName='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $info.Arguments='-NoLogo -NoProfile -NonInteractive -File "'+$source+'" -Mode CREATE -ApprovedEntrySha256 '+('b'*64)
    $info.UseShellExecute=$false;$info.CreateNoWindow=$true;$info.RedirectStandardOutput=$true;$info.RedirectStandardError=$true
    $p=[Diagnostics.Process]::new();$p.StartInfo=$info
    try{$null=$p.Start();$o=$p.StandardOutput.ReadToEndAsync();$err=$p.StandardError.ReadToEndAsync();Need-Init ($p.WaitForExit(10000)) 'TEST_DENIAL_TIMEOUT';Need-Init ($p.ExitCode -eq 1 -and $err.Result.Contains('INIT_SEPARATE_EXTERNAL_CONFIGURATION_APPROVAL_REQUIRED')) 'TEST_UNAUTHORIZED_DISPATCH'}finally{$p.Dispose()}
}
[pscustomobject]@{scope='OFFLINE_TEMP_ONLY_NO_PROTECTED_CREATE';cases=$cases;pass=@($cases|Where-Object {$_.state -ceq 'PASS_OFFLINE'}).Count;fail=@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count;fixtureRoot=$root}|ConvertTo-Json -Depth 8
if(@($cases|Where-Object {$_.state -ceq 'FAIL_OFFLINE'}).Count){exit 1};exit 0
