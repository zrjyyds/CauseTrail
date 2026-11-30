param(
    [Parameter(Mandatory=$true)][string]$FixtureRoot,
    [Parameter(Mandatory=$true)][string]$Scenario
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
try {
    $tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if(-not [IO.Path]::GetFullPath($FixtureRoot).StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase)){throw 'OFFLINE_TEMP_ROOT_REQUIRED'}
    $tokens=$null;$errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '..\scripts\Invoke-DockerJointAdmissionBootstrap.review.ps1'),[ref]$tokens,[ref]$errors)
    if($errors.Count){throw $errors[0].Message}
    foreach($name in @('Require-Bootstrap','Assert-BootstrapNoReparse','Assert-BootstrapExistingControlAcl','Assert-BootstrapTaskSchedulerPreflight')){
        $function=@($ast.EndBlock.Statements|Where-Object {$_ -is [Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $name})
        if($function.Count -ne 1){throw 'OFFLINE_EXACT_SOURCE_FUNCTION_REQUIRED'}
        . ([ScriptBlock]::Create($function[0].Extent.Text))
    }
    Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices;
public sealed class InstallSchedulerFixtureV1 {
  public string folderMode, taskMode, sddl; public int created;
  public InstallSchedulerFixtureV1(string folder,string task,string security){folderMode=folder;taskMode=task;sddl=security;}
  static void Fault(string mode){
    if(mode=="FILE_MISSING")throw new FileNotFoundException("OFFLINE_MISSING");
    if(mode=="COM_MISSING")throw new COMException("OFFLINE_MISSING",unchecked((int)0x80070002));
    if(mode=="COM_DENIED")throw new COMException("OFFLINE_DENIED",unchecked((int)0x80070005));
    if(mode=="IO_OTHER")throw new IOException("OFFLINE_OTHER");
  }
  public InstallSchedulerFixtureV1 GetFolder(string path){if(path=="\\")return this;if(path!="\\CauseTrail")throw new Exception("WRONG_FOLDER");Fault(folderMode);return this;}
  public string GetSecurityDescriptor(int flags){if(flags!=7)throw new Exception("WRONG_FLAGS");return sddl;}
  public object GetTask(string name){if(name!="DockerJointAdmissionV1")throw new Exception("WRONG_TASK");Fault(taskMode);return new object();}
  public InstallSchedulerFixtureV1 CreateFolder(string name,string security){if(name!="CauseTrail")throw new Exception("WRONG_CREATE");created++;sddl=security;return this;}
}
'@
    $sddl='O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)'
    $folderMode='EXISTS';$taskMode='FILE_MISSING';$actualSddl=$sddl
    switch($Scenario){
        'FOLDER_FILE_MISSING' {$folderMode='FILE_MISSING'}
        'FOLDER_COM_MISSING' {$folderMode='COM_MISSING'}
        'TASK_FILE_MISSING' {}
        'TASK_COM_MISSING' {$taskMode='COM_MISSING'}
        'TASK_EXISTS' {$taskMode='EXISTS'}
        'FOLDER_BAD_ACL' {$actualSddl='O:BAG:BAD:(A;;GA;;;WD)'}
        'FOLDER_DENIED' {$folderMode='COM_DENIED'}
        'TASK_DENIED' {$taskMode='COM_DENIED'}
        'FOLDER_OTHER' {$folderMode='IO_OTHER'}
        'REGISTER_FILE_MISSING' {$folderMode='FILE_MISSING'}
        'REGISTER_COM_MISSING' {$folderMode='COM_MISSING'}
        'REGISTER_DENIED' {$folderMode='COM_DENIED'}
        'REGISTER_OTHER' {$folderMode='IO_OTHER'}
        'LEGACY_FILE_MISSING' {$folderMode='FILE_MISSING'}
        'LEGACY_COM_MISSING' {$folderMode='COM_MISSING'}
        'DIRECTORY_MISSING' {}
        'DIRECTORY_BAD_ACL' {}
        'DIRECTORY_VALID' {}
        default {throw 'OFFLINE_SCENARIO_REQUIRED'}
    }
    if($Scenario.StartsWith('DIRECTORY_')){
        # Execute the exact parent-directory gate; fake only ACL readback. No
        # privileged owner/ACL change or production path is used in this fixture.
        $script:BootstrapControl=Join-Path $FixtureRoot 'control'
        $stableParent=Join-Path $FixtureRoot 'versions'
        $null=[IO.Directory]::CreateDirectory($stableParent)
        $null=[IO.Directory]::CreateDirectory($script:BootstrapControl)
        if($Scenario -cne 'DIRECTORY_MISSING'){$null=[IO.Directory]::CreateDirectory((Join-Path $script:BootstrapControl 'installations'))}
        function Get-Acl([string]$LiteralPath){
            if(-not (Test-Path -LiteralPath $LiteralPath)){throw [IO.DirectoryNotFoundException]::new('OFFLINE_INSTALLATIONS_MISSING')}
            $acl=[Security.AccessControl.DirectorySecurity]::new()
            $value=if($Scenario -ceq 'DIRECTORY_BAD_ACL' -and (Split-Path -Leaf $LiteralPath) -ceq 'installations'){'O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;WD)'}else{'O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'}
            $acl.SetSecurityDescriptorSddlForm($value);return $acl
        }
        $plan=[pscustomobject]@{stableTarget=(Join-Path $stableParent 'controller')}
        $gate=@($ast.FindAll({param($n) $n -is [Management.Automation.Language.ForEachStatementAst] -and $n.Extent.Text.StartsWith('foreach($parent in @((Split-Path -Parent $plan.stableTarget)')},$true))
        if($gate.Count -ne 1){throw 'OFFLINE_EXACT_DIRECTORY_GATE_REQUIRED'}
        . ([ScriptBlock]::Create($gate[0].Extent.Text))
    } else {
        $scheduler=[InstallSchedulerFixtureV1]::new($folderMode,$taskMode,$actualSddl)
        if($Scenario.StartsWith('LEGACY_')){
            $legacyPath='D:\MiniCode\minicode-reproduction\outputs\causetrail-install-t0-recovery-20261112\prechange\Invoke-DockerJointAdmissionBootstrap.review.ps1'
            $legacy=[Management.Automation.Language.Parser]::ParseFile($legacyPath,[ref]$tokens,[ref]$errors)
            if($errors.Count){throw $errors[0].Message}
            $queries=@($legacy.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and
                ($n.Body.Extent.Text.StartsWith('{$existingFolder=$scheduler.GetFolder(') -or $n.Body.Extent.Text.StartsWith('{$null=$scheduler.GetFolder('))},$true))
            if($queries.Count -ne 2){throw 'OFFLINE_EXACT_LEGACY_QUERIES_REQUIRED'}
            $plan=[pscustomobject]@{taskManifest=[pscustomobject]@{requiredSddl=$sddl}}
            foreach($query in $queries){. ([ScriptBlock]::Create($query.Extent.Text))}
        }elseif($Scenario.StartsWith('REGISTER_')){
            $reg=[Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '..\scripts\Register-CauseTrailDockerJointAdmission.review.ps1'),[ref]$tokens,[ref]$errors)
            if($errors.Count){throw $errors[0].Message}
            $query=@($reg.FindAll({param($n) $n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Extent.Text -ceq '{$folder=$scheduler.GetFolder(''\CauseTrail'')}'},$true))
            $create=@($reg.FindAll({param($n) $n -is [Management.Automation.Language.IfStatementAst] -and $n.Extent.Text.StartsWith('if($null -eq $folder){$folder=$scheduler.GetFolder(')},$true))
            if($query.Count -ne 1 -or $create.Count -ne 1){throw 'OFFLINE_EXACT_REGISTRATION_QUERY_REQUIRED'}
            $folder=$null
            . ([ScriptBlock]::Create($query[0].Extent.Text+"`n"+$create[0].Extent.Text))
            Require-Bootstrap ($scheduler.created -eq 1 -and $folder.GetSecurityDescriptor(7) -ceq $sddl) 'OFFLINE_REGISTRATION_CREATE_REQUIRED'
        }else{Assert-BootstrapTaskSchedulerPreflight $scheduler $sddl}
    }
    [Console]::WriteLine('PASS_OFFLINE_PREFLIGHT_NO_CLAIM_NO_PROTECTED_ACCESS')
    exit 0
}catch{[Console]::Error.WriteLine($_.Exception.ToString());exit 1}
