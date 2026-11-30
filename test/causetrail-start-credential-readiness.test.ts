import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'

it('WinPS51 masked acquisition -> fixed Node actual Provider gate before simulated Start, including cleanup', async () => {
  assert.equal(process.platform, 'win32')
  const source = path.resolve('.'), temp = mkdtempSync(path.join(os.tmpdir(), 'ct-start-readiness-'))
  const state = JSON.parse(readFileSync(path.resolve('../outputs/formal-live-558c74e0d1bb433a8fbc448304652e99/eight-hour-execution-package-01/PREPARATION_STATE.json'), 'utf8'))
  const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
  assert.equal(digest(readFileSync(state.node)), '35b7c95a379beb606f5798ed83081690df13190077630b234163c6607aa4cc94')
  const preflight = path.join(temp, 'Provider-Credential-Preflight.mjs')
  await build({ entryPoints: ['scripts/causetrail-credential-preflight.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node20',
    outfile: preflight, banner: { js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);' }, logLevel: 'silent' })
  const controller = path.join(temp, 'offline-controller.mjs')
  await build({ stdin: { contents: `
import ${JSON.stringify(path.join(source, 'test/coding-v2-network-guard.mjs').replaceAll('\\', '/'))};
import {writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {preflightTrialProviderCredentials,createTrialProviders} from ${JSON.stringify(path.join(source, 'src/multi-agent/real-model-coding-trial-v1.ts').replaceAll('\\', '/'))};
import {readTrialCredential} from ${JSON.stringify(path.join(source, 'src/multi-agent/trial-provider-credentials.ts').replaceAll('\\', '/'))};
import {CONFIRMED_TRIAL_PROVIDERS} from ${JSON.stringify(path.join(source, 'src/multi-agent/trial-provider-endpoints.ts').replaceAll('\\', '/'))};
await preflightTrialProviderCredentials();
writeFileSync(process.env.CREDENTIAL_TEST_MARKER,'SIMULATED_START_ONLY',{flag:'wx'});
const roles=[];
for(const role of ['SUPERVISOR','EXECUTOR']){
 let mapped=false,calls=0;
 const transport=async(target,init)=>{calls++;mapped=new Headers(init.headers).get('authorization')==='Bearer '+process.env['MINICODE_'+role+'_API_KEY']&&String(target)===CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint;return new Response(JSON.stringify({id:'offline',model:CONFIRMED_TRIAL_PROVIDERS[role].model,status:'completed',output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'offline'}]}],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}))};
 const p=createTrialProviders({mode:'MOCK_PREFLIGHT',configuration:CONFIRMED_TRIAL_PROVIDERS,readCredential:readTrialCredential,transports:{SUPERVISOR:transport,EXECUTOR:transport},claimRequest(){}});
 try{const model=p.modelFor(role);await p.routerFor(role).select(model).provider.request({model,messages:[{role:'user',content:'offline'}],tools:[],invocation_identity:{task_id:'OFFLINE_TASK',run_id:'OFFLINE_RUN',session_id:'offline',agent_id:role}})}finally{await p.dispose()}
 roles.push({role,mapped,calls});
}
const sid=execFileSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-NonInteractive','-Command','[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{encoding:'utf8',windowsHide:true,env:{SystemRoot:'C:/Windows',WINDIR:'C:/Windows',PSModulePath:'C:/Windows/System32/WindowsPowerShell/v1.0/Modules'}}).trim();
console.log(JSON.stringify({sameWindowsSid:sid===process.env.CREDENTIAL_TEST_SID,roles}));
if(process.env.CREDENTIAL_TEST_CONTROLLER_FAIL==='1')process.exitCode=7;
`, resolveDir: source, loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: controller,
    banner: { js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);' }, logLevel: 'silent' })
  // The child-only loss case passes parent format checks, then must fail the
  // actual Node consumer. It is never a formal entry or real input.
  const dropping = path.join(temp, 'drop-executor.mjs')
  writeFileSync(dropping, `delete process.env.MINICODE_EXECUTOR_API_KEY;await import(${JSON.stringify(new URL('file:///' + preflight.replaceAll('\\', '/')).href)});\n`)
  const template = readFileSync('scripts/causetrail-e2e/Start-Credential-Gate.template.ps1', 'utf8')
  const harness = path.join(temp, 'exercise.ps1')
  writeFileSync(harness, '\ufeff' + String.raw`
param([string]$Node,[string]$Controller,[string]$Scenario)
$ErrorActionPreference='Stop';Set-StrictMode -Version Latest
$env:PSModulePath='C:/Windows/System32/WindowsPowerShell/v1.0/Modules'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$OutputEncoding=[Text.UTF8Encoding]::new($false)
function Require([bool]$c,[string]$why){if(-not $c){throw $why}}
function Hash([string]$p){(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant()}
function Write-Host {}
Require ($PSVersionTable.PSVersion.Major -eq 5 -and $PSVersionTable.PSVersion.Minor -eq 1 -and [Environment]::Is64BitProcess) 'WINPS51_X64_REQUIRED'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
Require (-not ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'STANDARD_TEST_IDENTITY_REQUIRED'
$names=@('MINICODE_SUPERVISOR_API_KEY','MINICODE_EXECUTOR_API_KEY')
foreach($n in $names){Require (-not [Environment]::GetEnvironmentVariable($n,'Process')) 'NO_AMBIENT_CREDENTIALS'}
$script:prompts=0
function Read-Host([string]$Prompt,[switch]$AsSecureString){
 $script:prompts++
 if($Scenario -eq 'cancel-EXECUTOR' -and $script:prompts -eq 2){throw 'TEST_CANCELLED'}
 if($Scenario -eq 'missing-SUPERVISOR' -and $script:prompts -eq 1){return [Security.SecureString]::new()}
 if($Scenario -eq 'missing-EXECUTOR' -and $script:prompts -eq 2){return [Security.SecureString]::new()}
 $value='OFFLINE_'+[guid]::NewGuid().ToString('N')
 $role=if($script:prompts -eq 1){'SUPERVISOR'}else{'EXECUTOR'}
 if($Scenario -eq ('space-'+$role)){$value+=' '}
 if($Scenario -eq ('crlf-'+$role)){$value+=[char]13;$value+=[char]10}
 if($Scenario -eq ('del-'+$role)){$value+=[char]127}
 if($Scenario -eq ('nul-'+$role)){$value+=[char]0;$value+='suffix'}
 if($Scenario -eq ('unicode-'+$role)){$value+=[char]256}
 $result=ConvertTo-SecureString -String $value -AsPlainText -Force;$value=$null
 return $result
}
if($Scenario -eq 'inherited' -or $Scenario -eq 'inherited-invalid'){
 foreach($n in $names){[Environment]::SetEnvironmentVariable($n,('OFFLINE_'+[guid]::NewGuid().ToString('N')),'Process')}
 if($Scenario -eq 'inherited-invalid'){[Environment]::SetEnvironmentVariable($names[1],('OFFLINE_'+[char]32+[guid]::NewGuid().ToString('N')),'Process')}
}
$before=@{};foreach($n in $names){$before[$n]=[Environment]::GetEnvironmentVariable($n,'Process')}
$env:CREDENTIAL_TEST_SID=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$env:CREDENTIAL_TEST_MARKER=Join-Path $PSScriptRoot ($Scenario+'.marker')
if($Scenario -eq 'controller-error'){$env:CREDENTIAL_TEST_CONTROLLER_FAIL='1'}
$caught=$false
try {
` + template.replace('__PREFLIGHT_SHA256__', digest(readFileSync(preflight))) + String.raw`
}catch{$caught=$true}
$preserved=$true;foreach($n in $names){$preserved=$preserved -and ([Environment]::GetEnvironmentVariable($n,'Process') -ceq $before[$n])}
$before=$null
[Console]::WriteLine((@{scenario=$Scenario;caught=$caught;prompts=$script:prompts;cleanupPreserved=$preserved;markerExists=(Test-Path -LiteralPath $env:CREDENTIAL_TEST_MARKER)}|ConvertTo-Json -Compress))
foreach($n in $names){[Environment]::SetEnvironmentVariable($n,$null,'Process')}
`)
  const results = []
  const scenarios = ['prompt', 'inherited', 'missing-SUPERVISOR', 'missing-EXECUTOR', 'cancel-EXECUTOR',
    ...['space', 'crlf', 'del', 'nul', 'unicode'].flatMap(kind => ['SUPERVISOR', 'EXECUTOR'].map(role => kind + '-' + role)),
    'inherited-invalid', 'child-only-loss', 'controller-error']
  const originalPreflight = readFileSync(preflight)
  for (const scenario of scenarios) {
    if (scenario === 'child-only-loss') {
      // Preserve the actual gate's pinned bytes by swapping its child entry
      // through a separate template instance pinned to this deliberate fault.
      const replacement = readFileSync(harness, 'utf8').replace(digest(originalPreflight), digest(readFileSync(dropping)))
        .replace("'Provider-Credential-Preflight.mjs'", "'drop-executor.mjs'")
      writeFileSync(path.join(temp, 'child-loss.ps1'), replacement)
    }
    const env = { ...process.env, PSModulePath: 'C:/Windows/System32/WindowsPowerShell/v1.0/Modules' }
    for (const key of ['MINICODE_SUPERVISOR_API_KEY', 'MINICODE_EXECUTOR_API_KEY', 'OPENAI_API_KEY', 'ARK_API_KEY', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key]
    const execution = spawnSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-NonInteractive', '-File', scenario === 'child-only-loss' ? path.join(temp, 'child-loss.ps1') : harness,
      '-Node', state.node, '-Controller', controller, '-Scenario', scenario], { cwd: source, env, encoding: 'utf8', windowsHide: true, timeout: 30000 })
    assert.ok(execution.status === 0, 'PROCESS_FAILED:' + scenario)
    assert.ok(!execution.stderr, 'RAW_STDERR_FORBIDDEN:' + scenario)
    assert.ok(!execution.stdout.includes('OFFLINE_'), 'CREDENTIAL_OUTPUT_FORBIDDEN:' + scenario)
    const lines = execution.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
    const cleanup = lines.at(-1)
    const allowed = scenario === 'prompt' || scenario === 'inherited' || scenario === 'controller-error'
    assert.equal(cleanup.markerExists, allowed, 'CONSUMPTION_BOUNDARY:' + scenario)
    assert.equal(existsSync(path.join(temp, scenario + '.marker')), allowed)
    assert.equal(cleanup.caught, scenario !== 'prompt' && scenario !== 'inherited')
    assert.equal(cleanup.cleanupPreserved, true, 'CLEANUP:' + scenario)
    if (allowed) {
      assert.equal(lines[0].sameWindowsSid, true)
      assert.deepEqual(lines[0].roles, [{ role: 'SUPERVISOR', mapped: true, calls: 1 }, { role: 'EXECUTOR', mapped: true, calls: 1 }])
    } else assert.equal(lines.length, 1, 'CONTROLLER_MUST_NOT_ENTER:' + scenario)
    results.push(cleanup)
  }
  writeFileSync(path.join(temp, 'RESULT.json'), JSON.stringify({ status: 'PASS_OFFLINE', scenarios: results.length, results,
    physicalNetworkRequests: 0, formalStarts: 0, identityScope: 'Current standard SID1038 WinPS51 -> fixed Node, same SID confirmed; real SID1035 execution NOT_VERIFIED' }, null, 2), { flag: 'wx' })
  console.log('START_CREDENTIAL_READINESS_PASS_OFFLINE evidence=' + temp)
})
