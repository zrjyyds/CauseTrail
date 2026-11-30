import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import ts from 'typescript'

// No formal Controller entry, authorization or real credential is executed/read.
// Reuse the frozen acquisition/cleanup body and the real launcher resolver AST.
it('WinPS51 -> Node -> both real Provider consumers: input, rejection and cleanup contract', async () => {
  assert.equal(process.platform, 'win32')
  const source=path.resolve('.'), temp=mkdtempSync(path.join(os.tmpdir(),'ct-credential-contract-'))
  const packageRoot=path.resolve('../outputs/formal-live-558c74e0d1bb433a8fbc448304652e99/eight-hour-execution-package-01')
  const state=JSON.parse(readFileSync(path.join(packageRoot,'PREPARATION_STATE.json'),'utf8'))
  const launcher=readFileSync(path.join(source,'src/multi-agent/same-process-trial-launcher.ts'),'utf8')
  const tree=ts.createSourceFile('launcher.ts',launcher,ts.ScriptTarget.Latest,true)
  const fn=tree.statements.find(n=>ts.isFunctionDeclaration(n)&&n.name?.text==='runSameProcessLiveTrial')
  assert.ok(fn)
  const readers: string[]=[]
  function visit(n: ts.Node){if(ts.isPropertyAssignment(n)&&n.name.getText(tree)==='readCredential')readers.push(n.initializer.getText(tree));ts.forEachChild(n,visit)}
  visit(fn);assert.equal(readers.length,1)
  const child=path.join(temp,'provider-probe.mjs')
  const entry=`
import ${JSON.stringify(path.join(source,'test/coding-v2-network-guard.mjs').replaceAll('\\','/'))};
import {execFileSync} from 'node:child_process';
import {createTrialProviders} from ${JSON.stringify(path.join(source,'src/multi-agent/real-model-coding-trial-v1.ts').replaceAll('\\','/'))};
import {readTrialCredential} from ${JSON.stringify(path.join(source,'src/multi-agent/trial-provider-credentials.ts').replaceAll('\\','/'))};
import {CONFIRMED_TRIAL_PROVIDERS} from ${JSON.stringify(path.join(source,'src/multi-agent/trial-provider-endpoints.ts').replaceAll('\\','/'))};
const readCredential=${readers[0]};
const identity=execFileSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-NonInteractive','-Command','[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{encoding:'utf8',windowsHide:true,env:{SystemRoot:'C:/Windows',WINDIR:'C:/Windows',PSModulePath:'C:/Windows/System32/WindowsPowerShell/v1.0/Modules'}}).trim();
const summary=[];
for(const role of ['SUPERVISOR','EXECUTOR']){
 let calls=0,credentialBound=false,referenceCorrect=false;
 const transport=async(target,init)=>{calls++;const wire=JSON.parse(String(init.body));credentialBound=new Headers(init.headers).get('authorization')==='Bearer '+process.env['MINICODE_'+role+'_API_KEY'];if(String(target)!==CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint||wire.model!==CONFIRMED_TRIAL_PROVIDERS[role].model||wire.stream!==false)throw Error('PROBE_WIRE_MISMATCH');return new Response(JSON.stringify({id:'offline',model:wire.model,status:'completed',output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'offline synthetic response'}]}],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}));};
 const p=createTrialProviders({mode:'MOCK_PREFLIGHT',configuration:CONFIRMED_TRIAL_PROVIDERS,transports:{SUPERVISOR:transport,EXECUTOR:transport},readCredential:ref=>{referenceCorrect=ref===CONFIRMED_TRIAL_PROVIDERS[role].credentialRef;return readCredential(ref)},claimRequest(){}});
 let succeeded=false;
 try{const model=p.modelFor(role);await p.routerFor(role).select(model).provider.request({model,messages:[{role:'user',content:'offline'}],tools:[],invocation_identity:{task_id:'OFFLINE_TASK',run_id:'OFFLINE_RUN',session_id:'offline',agent_id:role}});succeeded=true}catch{}
 const error=p.snapshot().firstErrors[role]??null;
 await p.dispose();summary.push({role,succeeded,calls,credentialBound,referenceCorrect,error});
}
console.log(JSON.stringify({sameWindowsSid:identity===process.env.CREDENTIAL_PROBE_EXPECTED_SID,roles:summary}));
`
  await build({stdin:{contents:entry,resolveDir:source,loader:'ts',sourcefile:'credential-child.ts'},bundle:true,platform:'node',format:'esm',target:'node20',outfile:child,
    banner:{js:'import {createRequire} from "node:module";const require=createRequire(import.meta.url);'},logLevel:'silent'})
  writeFileSync(path.join(temp,'cleanup-error.mjs'),'process.exit(7)\n',{flag:'wx'})
  const ps=path.join(temp,'launch-probe.ps1')
  writeFileSync(ps,'\ufeff'+String.raw`
param([string]$Card,[string]$Node,[string]$Controller,[string]$Scenario)
$ErrorActionPreference='Stop';Set-StrictMode -Version Latest
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$OutputEncoding=[Text.UTF8Encoding]::new($false)
Import-Module Microsoft.PowerShell.Utility
Import-Module Microsoft.PowerShell.Management
function Require([bool]$c,[string]$why){if(-not $c){throw $why}}
function Write-Host {}
function Read-Host([string]$Prompt,[switch]$AsSecureString){
 $script:prompts++
 $value='OFFLINE_'+[guid]::NewGuid().ToString('N')
 return (ConvertTo-SecureString -String $value -AsPlainText -Force)
}
$script:prompts=0
$names=@('MINICODE_SUPERVISOR_API_KEY','MINICODE_EXECUTOR_API_KEY')
foreach($name in $names){Require (-not [Environment]::GetEnvironmentVariable($name,'Process')) 'AMBIENT_KEY_MUST_NOT_ENTER_TEST'}
$env:CREDENTIAL_PROBE_EXPECTED_SID=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if($Scenario -ne 'prompt' -and $Scenario -ne 'cleanup-error'){
 foreach($name in $names){[Environment]::SetEnvironmentVariable($name,('OFFLINE_'+[guid]::NewGuid().ToString('N')),'Process')}
}
if($Scenario -like 'invalid-*'){
 $role=$Scenario.Substring(8);[Environment]::SetEnvironmentVariable(('MINICODE_'+$role+'_API_KEY'),('OFFLINE_'+[char]32+[guid]::NewGuid().ToString('N')),'Process')
}
if($Scenario -like 'missing-*'){
 $role=$Scenario.Substring(8);[Environment]::SetEnvironmentVariable(('MINICODE_'+$role+'_API_KEY'),$null,'Process')
}
$before=@{};foreach($name in $names){$before[$name]=[Environment]::GetEnvironmentVariable($name,'Process')}
$tt=$null;$ee=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($Card,[ref]$tt,[ref]$ee)
Require ($ee.Count -eq 0) 'FROZEN_CARD_PARSE_FAILED'
$blocks=@($ast.FindAll({param($n)$n -is [Management.Automation.Language.TryStatementAst] -and $n.Extent.Text.Contains("foreach($('$')name in @('MINICODE_SUPERVISOR_API_KEY','MINICODE_EXECUTOR_API_KEY'))") -and $n.Extent.Text.Contains('& $Node $Controller')},$true)|Sort-Object {$_.Extent.Text.Length})
Require ($blocks.Count -gt 0) 'FROZEN_CREDENTIAL_BOUNDARY_NOT_FOUND'
$createdEnvironment=New-Object 'Collections.Generic.List[string]';$exitCode=1;$caught=$false
if($Scenario -like 'missing-*'){
 # No acquisition here: directly exercise actual child Provider missing-value refusal.
 & $Node $Controller
 Require ($LASTEXITCODE -eq 0) 'PROBE_CHILD_FAILED'
}else{
 if($Scenario -eq 'cleanup-error'){$Controller=Join-Path (Split-Path -Parent $Controller) 'cleanup-error.mjs'}
 try{. ([scriptblock]::Create($blocks[0].Extent.Text))}catch{$caught=$true}
}
$unchanged=$true;foreach($name in $names){$unchanged=$unchanged -and ([Environment]::GetEnvironmentVariable($name,'Process') -ceq $before[$name])}
if($Scenario -eq 'prompt' -or $Scenario -eq 'cleanup-error'){
 if($Scenario -eq 'cleanup-error'){$unchanged=$true;foreach($name in $names){$unchanged=$unchanged -and ([Environment]::GetEnvironmentVariable($name,'Process') -ceq $before[$name])}}
}
[Console]::WriteLine((@{cleanupPreserved=$unchanged;prompts=$script:prompts;caught=$caught}|ConvertTo-Json -Compress))
foreach($name in $names){[Environment]::SetEnvironmentVariable($name,$null,'Process')}
`,{flag:'wx'})
  const results=[]
  for(const scenario of ['prompt','inherited','invalid-SUPERVISOR','invalid-EXECUTOR','missing-SUPERVISOR','missing-EXECUTOR','cleanup-error']){
    const env={...process.env,PSModulePath:'C:/Windows/System32/WindowsPowerShell/v1.0/Modules'}
    for(const key of ['MINICODE_SUPERVISOR_API_KEY','MINICODE_EXECUTOR_API_KEY','NODE_OPTIONS','NODE_PATH'])delete env[key]
    const execution=spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-NonInteractive','-File',ps,'-Card',path.join(packageRoot,'SID1035_JOINT_E2E_CARD.ps1'),'-Node',state.node,'-Controller',child,'-Scenario',scenario],{cwd:source,env,encoding:'utf8',windowsHide:true,timeout:30000})
    assert.ok(execution.status===0,'PROBE_PROCESS_FAILED:'+scenario)
    assert.ok(!execution.stderr,'PROBE_STDERR_MUST_BE_EMPTY:'+scenario)
    const lines=execution.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line))
    const cleanup=lines.at(-1);assert.ok(cleanup.cleanupPreserved,'PARENT_CLEANUP_FAILED:'+scenario)
    if(scenario==='cleanup-error'){assert.ok(cleanup.caught);results.push({scenario,cleanup});continue}
    assert.ok(!cleanup.caught,'UNEXPECTED_WRAPPER_FAILURE:'+scenario)
    assert.equal(cleanup.prompts,scenario==='prompt'?2:0)
    const childResult=lines[0];assert.ok(childResult.sameWindowsSid)
    for(const row of childResult.roles){
      assert.ok(row.referenceCorrect)
      const denied=scenario===('invalid-'+row.role)||scenario===('missing-'+row.role)
      assert.equal(row.succeeded,!denied)
      assert.equal(row.calls,denied?0:1)
      assert.equal(row.error,denied?'TRIAL_CREDENTIAL_UNAVAILABLE':null)
      if(!denied)assert.ok(row.credentialBound)
    }
    results.push({scenario,...childResult,cleanup})
  }
  writeFileSync(path.join(temp,'RESULT.json'),JSON.stringify({status:'PASS_OFFLINE',results,formalStarts:0,realRequests:0,identityScope:'Current test identity, same Windows SID in PS and Node; historical SID1035 NOT_VERIFIED'},null,2),{flag:'wx'})
  console.log('CREDENTIAL_CONTRACT_PASS_OFFLINE evidence='+temp)
})
