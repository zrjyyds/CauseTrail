import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { CURRENT_USER_TRUST, sha, writeNew, regularBytes, need } from '../src/multi-agent/current-user-authority.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { TTL_DEFECTIVE_STARTER, TTL_REQUIREMENTS, createDockerTTLDevelopmentRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { FORMAL_TOKEN_LIMITS } from '../src/multi-agent/trial-token-contract.js'

const output = process.argv[2], source = process.cwd()
need(process.argv.length === 3 && path.isAbsolute(output) && output.startsWith(path.resolve(source, '../outputs')+path.sep), 'USER_BUILD_OUTPUT_SCOPE_REQUIRED')
const candidate = path.join(output, 'candidate'); mkdirSync(candidate)
const base = process.env.LOCALAPPDATA!
need(base && path.isAbsolute(base) && !base.toLowerCase().includes('#!sandbox.'), 'USER_HOST_LOCALAPPDATA_REQUIRED')
const sid = execFileSync('C:\\Windows\\System32\\whoami.exe', ['/user','/fo','csv','/nh'], {encoding:'utf8',windowsHide:true}).match(/S-1-5-21-\d+-\d+-\d+-1002/)?.[0]
need(sid, 'USER_OWNER_SID_REQUIRED')
const runId = randomUUID().replaceAll('-',''), taskId = 'CAUSETRAIL_USER_'+runId
const versionId = 'user-e2e-'+runId.slice(0,12), installationRoot = path.join(base,'Programs','CauseTrail','versions',versionId)
const dataRoot = path.join(base,'CauseTrail'), runRoot = path.join(dataRoot,'runs',runId)
const issuedAtMillis = Date.now(), issuedAt = new Date(issuedAtMillis).toISOString(), expiresAt = new Date(issuedAtMillis+8*3600000).toISOString()
const inputs = new Map<string,{path:string;bytes:number;sha256:string}>()
const compiled = await build({entryPoints:[path.join(source,'src/multi-agent/current-user-controller-entry.ts')],
  absWorkingDir:source,bundle:true,platform:'node',target:'node20',format:'esm',write:false,metafile:true,logLevel:'silent',
  banner:{js:'import {createRequire as userRequire} from "node:module";const require=userRequire(import.meta.url);'},
  outfile:path.join(candidate,'controller.mjs'),plugins:[{name:'freeze-current-user-inputs',setup(builder){
    builder.onLoad({filter:/\.(?:[cm]?js|tsx?|json)$/},async selected=>{
      const bytes=regularBytes(selected.path);inputs.set(selected.path,{path:selected.path,bytes:bytes.length,sha256:sha(bytes)})
      const ext=path.extname(selected.path)
      return {contents:bytes,loader:ext==='.ts'?'ts':ext==='.tsx'?'tsx':ext==='.json'?'json':'js'}
    })
  }}]})
need(compiled.outputFiles.length===1,'USER_SINGLE_BUNDLE_REQUIRED')
writeNew(path.join(candidate,'controller.mjs'),compiled.outputFiles[0].contents)
writeNew(path.join(candidate,'node.exe'),regularBytes(process.execPath))
const worker=JSON.parse(regularBytes(path.join(output,'WORKER_DEPLOYMENT.json')).toString('utf8'))
writeNew(path.join(candidate,'worker.json'),JSON.stringify(worker))
writeNew(path.join(candidate,'coding-v2-network-guard.mjs'),regularBytes(path.join(source,'test/coding-v2-network-guard.mjs')))
const compilerPath='C:\\Program Files\\CauseTrailMaintenanceAuthority-E2E-d5e0c188c963\\fixed-run-e2e-v1\\controller-package\\code\\validator-assets\\trusted\\ttl-compiler.mjs'
const compiler=regularBytes(compilerPath),assets=prepareDockerTTLValidatorAssets(compiler.toString('utf8'))
mkdirSync(path.join(candidate,'validator-assets'));mkdirSync(path.join(candidate,'validator-assets/trusted'))
for(const [name,bytes] of [['trusted/ttl-compiler.mjs',compiler],['ttl-compile.mjs',assets.compileRunner],
  ['ttl-candidate-worker.mjs',assets.candidateWorker],['ttl-candidate-adapter.mjs',assets.candidateAdapter]] as const){writeNew(path.join(candidate,'validator-assets',name),bytes)}
need(sha256Canonical(assets.contract.files)===sha256Canonical(worker.validatorAssets.files),'USER_EXISTING_WORKER_ASSETS_CHANGED_STOP')
const previousTask=JSON.parse(readFileSync('C:\\Program Files\\CauseTrailMaintenanceAuthority-E2E-d5e0c188c963\\fixed-run-e2e-v1\\task.json','utf8'))
const task={taskId,runId,objective:'Repair TTLCache exact-expiry correctness with an independently validated TypeScript implementation.',
  requirements:TTL_REQUIREMENTS,initialSource:TTL_DEFECTIVE_STARTER,sourcePath:path.join(runRoot,'workspace/src/ttl-cache.ts'),
  runnerPath:path.join(runRoot,'workspace/check.mjs'),runnerSha256:sha(createDockerTTLDevelopmentRunner()),
  network:previousTask.network,modelTimeoutMs:300000,responsesStreaming:previousTask.responsesStreaming??true,runBudgetMode:'TOKEN_V2'}
writeNew(path.join(candidate,'task.json'),JSON.stringify(task,null,2))
const roles=Object.fromEntries((['SUPERVISOR','EXECUTOR'] as const).map(role=>{
  const fixed=CONFIRMED_TRIAL_PROVIDERS[role]
  return [role,{providerId:fixed.providerId,model:fixed.model,endpoint:fixed.allowedEndpoint,contextWindowTokens:32768,
    maxInputTokens:24576,maxOutputTokens:4096,maxWireBytes:262144,usageFormat:'RESPONSES',outputLimitParameter:'max_output_tokens',
    capabilityEvidence:fixed.capabilityEvidence,capabilityStatus:'REVIEWED_CONFIGURATION_REMOTE_UNVERIFIED'}]
}))
const grant={protocol:'formal-joint-token-grant-v2',grantId:randomUUID(),authorityId:'CURRENT_USER_OWNER',taskId,runId,taskDigest:sha256Canonical(task),
  attempts:{A:runId+'-attempt-A',B:runId+'-attempt-B'},issuedAt,expiresAt,limits:{...FORMAL_TOKEN_LIMITS,maxRunTokens:221056,maxOutputTokensPerRequest:4096},
  roles,extensionAuthority:{authorityId:'CURRENT_USER_OWNER',extensible:false},riskAcceptance:'TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP'}
writeNew(path.join(candidate,'token-grant.json'),JSON.stringify(grant,null,2))
const automation={schema:'causetrail.current-user.automation.v1',taskId,runId,baseHead:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
  initialSha256:sha(task.initialSource),runnerSha256:task.runnerSha256,testManifestDigest:assets.testManifestDigest,imageId:worker.accessContract.imageId,
  candidatePath:'src/ttl-cache.ts',candidateReview:'FIXED_TTL_SCOPE_ONLY',checkpoint:'TRUSTED_DOCKER_VALIDATOR_REQUIRED',maximumCandidates:1,maximumUses:1,automaticRetries:0}
writeNew(path.join(candidate,'automation.json'),JSON.stringify(automation,null,2))
const names=['controller.mjs','node.exe','worker.json','task.json','token-grant.json','automation.json','coding-v2-network-guard.mjs',
  ...assets.contract.files.map(file=>'validator-assets/'+file.path)].sort()
const files=names.map(name=>{const bytes=regularBytes(path.join(candidate,name));return {path:name,bytes:bytes.length,sha256:sha(bytes)}})
const inventory={protocol:'causetrail-controller-installation-v1',versionId,root:installationRoot,controllerEntry:'controller.mjs',files}
const spec={schema:'causetrail.current-user.package.v1',versionId,files,installationDigest:sha256Canonical(inventory)}
const specBytes=JSON.stringify(spec,null,2),packageSha256=sha(specBytes)
writeNew(path.join(output,'RUN_PACKAGE.json'),specBytes)
const plan={schema:'causetrail.current-user.run-plan.v1',trustModel:CURRENT_USER_TRUST,taskId,runId,ownerSid:sid,installationRoot,dataRoot,versionId,
  issuedAt,expiresAt,maximumUses:1,automaticRetries:0,purposes:['USER_INSTALL_ACCEPT','USER_ADMISSION_FINALIZE','USER_TASK_GRANT_START','PAID_SUPERVISOR','PAID_EXECUTOR','INDEPENDENT_VALIDATION_CHECKPOINT_COORDINATOR'],
  limits:{tokens:221056,supervisorRequests:3,executorRequests:8,durationMs:2700000},packageSha256}
const planBytes=JSON.stringify(plan,null,2),planSha256=sha(planBytes)
writeNew(path.join(output,'RUN_PLAN.json'),planBytes)
const confirmation=`AUTHORIZE_USER_E2E ${planSha256} ${packageSha256}`
const quote=(value:string)=>"'"+value.replaceAll("'","''")+"'"
const command=`$ErrorActionPreference='Stop'\n$root=${quote(output)}\nfunction Read-UserLaunchSha256([string]$path){\n  $stream=[IO.File]::Open($path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)\n  $algorithm=[Security.Cryptography.SHA256]::Create()\n  try{return ([BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace('-','').ToLowerInvariant()}\n  finally{$algorithm.Dispose();$stream.Dispose()}\n}\n$node=Join-Path $root 'candidate\\node.exe'\n$entry=Join-Path $root 'candidate\\controller.mjs'\nif((Read-UserLaunchSha256 $node) -cne '${files.find(f=>f.path==='node.exe')!.sha256}' -or (Read-UserLaunchSha256 $entry) -cne '${files.find(f=>f.path==='controller.mjs')!.sha256}'){throw 'USER_LAUNCH_BYTES_CHANGED_STOP'}\nforeach($name in @('MINICODE_SUPERVISOR_API_KEY','MINICODE_EXECUTOR_API_KEY')){if(-not [Environment]::GetEnvironmentVariable($name,'Process')){[Environment]::SetEnvironmentVariable($name,[Environment]::GetEnvironmentVariable($name,'User'),'Process')}}\n& $node $entry launch (Join-Path $root 'RUN_PLAN.json') '${planSha256}' (Join-Path $root 'RUN_PACKAGE.json') '${packageSha256}'\n$childCode=$LASTEXITCODE\nif($null -eq $childCode -or $childCode -ne 0){if($null -eq $childCode){exit 1};exit $childCode}\nexit 0\n`
writeNew(path.join(output,'COMMAND.ps1'),command)
writeNew(path.join(output,'OWNER_APPROVAL_REQUEST.json'),JSON.stringify({schema:'causetrail.current-user.owner-approval-request.v1',approved:false,
  planPath:path.join(output,'RUN_PLAN.json'),planSha256,packagePath:path.join(output,'RUN_PACKAGE.json'),packageSha256,
  commandPath:path.join(output,'COMMAND.ps1'),commandSha256:sha(command),confirmation,plan},null,2))
writeNew(path.join(output,'OWNER_APPROVAL_TEXT.md'),`# Current-user consolidated Owner approval request\n\napproved=false\n\nRun: ${runId}\nTask: ${taskId}\nWindow: ${issuedAt} through ${expiresAt}\n\nApprove once: current-user versioned installation and independent acceptance; current-user Admission/FINALIZE; TaskGrant/start; paid Supervisor gpt-6.1-sol (up to3 requests); paid Executor deepseek-v4-pro-0813 (up to8); Trusted Host; independent Docker validation; evidence-based Checkpoint and Coordinator. Total221056 tokens,45 minutes,0 retries,one candidate. No system installation, High execution, old Grant or Claim reuse.\n\nToken estimates and reported usage are enforced by the existing budget ledger. This is not a provider-enforced monetary ceiling. No budget extension is allowed. Same-SID host malware is outside this user trust model; candidate containers get no host credentials/socket/control or acceptance files.\n\nProgram: ${installationRoot}\nState: ${runRoot}\nPlan: ${path.join(output,'RUN_PLAN.json')}\nSHA256: ${planSha256}\nPackage: ${path.join(output,'RUN_PACKAGE.json')}\nSHA256: ${packageSha256}\nCommand: ${path.join(output,'COMMAND.ps1')}\nSHA256: ${sha(command)}\n\nExact confirmation (not authorized yet):\n\n${confirmation}\n`)
for(const selected of ['scripts/prepare-current-user-e2e.ts','scripts/probe-current-user-backend.ts','package.json','package-lock.json','test/coding-v2-network-guard.mjs']){
  const full=path.join(source,selected),bytes=regularBytes(full);inputs.set(full,{path:full,bytes:bytes.length,sha256:sha(bytes)})
}
for(const pin of inputs.values()){const bytes=regularBytes(pin.path);need(bytes.length===pin.bytes&&sha(bytes)===pin.sha256,'USER_BUILD_INPUT_DRIFT_STOP')}
writeNew(path.join(output,'BUILD_PROVENANCE.json'),JSON.stringify({entry:'src/multi-agent/current-user-controller-entry.ts',nodeVersion:process.version,
  inputs:[...inputs.values()],metafile:compiled.metafile,files,compilerSource:{path:compilerPath,bytes:compiler.length,sha256:sha(compiler)},
  bundled:true,modelsCalled:0,deployed:false,approved:false},null,2))
console.log(JSON.stringify({status:'USER_CANDIDATE_FROZEN_NOT_AUTHORIZED',runId,taskId,planSha256,packageSha256,files:files.length}))
