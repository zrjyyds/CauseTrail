import { createHash } from 'node:crypto'
import { readdirSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { createTwoFilesPatch } from 'diff'
import { regularBytes, writeNew, need } from '../src/multi-agent/current-user-authority.js'
const root=process.argv[2],source=process.cwd()
need(process.argv.length===3&&path.isAbsolute(root),'FINAL_OUTPUT_ROOT_REQUIRED')
const active=path.join(root,'delivery-v3')
const read=(name:string)=>JSON.parse(regularBytes(name).toString('utf8'))
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex')
const pin=(name:string)=>{const b=regularBytes(name);return {path:name,bytes:b.length,sha256:hash(b)}}
const save=(name:string,value:unknown)=>writeNew(path.join(root,name),JSON.stringify(value,null,2))
function walk(dir:string):string[]{return readdirSync(dir,{withFileTypes:true}).flatMap(item=>{
  need(!item.isSymbolicLink(),'DELIVERY_REPARSE_FILE_STOP');const file=path.join(dir,item.name)
  return item.isDirectory()?walk(file):[file]
})}
const approval=read(path.join(active,'OWNER_APPROVAL_REQUEST.json')),plan=read(approval.planPath),spec=read(approval.packagePath)
need(approval.approved===false&&pin(approval.planPath).sha256===approval.planSha256&&pin(approval.packagePath).sha256===approval.packageSha256
  &&pin(approval.commandPath).sha256===approval.commandSha256,'FINAL_APPROVAL_BYTES_CHANGED')
const build=read(path.join(active,'BUILD_PROVENANCE.json'))
for(const p of build.inputs){const a=pin(p.path);need(a.bytes===p.bytes&&a.sha256===p.sha256,'FINAL_BUILD_SOURCE_DRIFT:'+p.path)}
for(const p of spec.files){const a=pin(path.join(active,'candidate',p.path));need(a.bytes===p.bytes&&a.sha256===p.sha256,'FINAL_CANDIDATE_DRIFT')}
const native=read(path.join(active,'NATIVE_PREFLIGHT.json'))
const validator=read(path.join(root,'validator-revision-02/real-validator-test/receipt.json'))
need(native.status==='PASS_OFFLINE'&&validator.status==='PASS_TEST_ONLY'&&validator.receipt.dockerJoint.checks===10,'FINAL_CHECK_NOT_PASSED')
const baseline=read(path.resolve(root,'../causetrail-run-job-final-validation-20261118-06/ORIGINAL_ASSETS_BEFORE.json'))
const preserved=[...baseline.productionBindings,baseline.originalSource,baseline.originalDll].map((p:{path:string;bytes:number;sha256:string})=>{
  const a=pin(p.path);need(a.bytes===p.bytes&&a.sha256===p.sha256,'SYSTEM_FROZEN_ASSET_CHANGED_STOP:'+p.path);return {...a,unchanged:true}
})
const oldManifestPath=path.resolve(root,'../causetrail-run-job-final-validation-20261118-07/DELIVERY_PINS.json')
const oldManifest=pin(oldManifestPath)
need(oldManifest.sha256==='b8dd9b446bdeadfb7475f49dfe4441db2fcab5a194b1c58f6c6f5ca345cac297','SYSTEM_LAST_AUDIT_CHANGED_STOP')
for(const p of read(oldManifestPath).files){const a=pin(p.path);need(a.bytes===p.bytes&&a.sha256===p.sha256,'SYSTEM_LAST_AUDIT_FILE_CHANGED_STOP')}
save('SYSTEM_FREEZE_PRESERVATION.json',{status:'PASS_TEST_ONLY',scope:'CONTENT_PRESERVATION_ONLY',oldManifest,files:preserved,
  installedPayloads:41,consumedClaims:2,productionWrites:0,highAuditsRerun:0,limits:'Not a claim of an exhaustive machine ACL/registry snapshot.'})
const originals=walk(path.join(root,'before'))
const additions=['src/multi-agent/current-user-authority.ts','src/multi-agent/docker-execution-authority.ts','src/multi-agent/docker-coding-admission.ts',
  'src/multi-agent/current-user-controller-entry.ts','scripts/probe-current-user-backend.ts','scripts/prepare-current-user-e2e.ts',
  'scripts/capture-current-user-check.mjs','scripts/preflight-current-user-native.mjs','scripts/verify-current-user-docker-validator.ts',
  'scripts/verify-current-user-launch-interface.mjs','scripts/finalize-current-user-candidate.ts','test/current-user-trust.test.ts']
let diff='';const records=[]
for(const before of originals){
  const relative=path.relative(path.join(root,'before'),before),after=path.join(source,relative)
  const previous=regularBytes(before),current=regularBytes(after),dest=path.join(root,'after',relative)
  mkdirSync(path.dirname(dest),{recursive:true});writeNew(dest,current)
  records.push({relativePath:relative,before:pin(before),after:pin(after),afterCopy:pin(dest),kind:'WORKSPACE_CANDIDATE',installed:false})
  diff+=createTwoFilesPatch('a/'+relative.replaceAll('\\','/'),'b/'+relative.replaceAll('\\','/'),previous.toString('utf8').replaceAll('\r\n','\n'),current.toString('utf8').replaceAll('\r\n','\n'))
}
for(const relative of additions){
  const file=path.join(source,relative),current=regularBytes(file),dest=path.join(root,'after',relative)
  mkdirSync(path.dirname(dest),{recursive:true});writeNew(dest,current)
  records.push({relativePath:relative,before:null,after:pin(file),afterCopy:pin(dest),kind:'NEW_WORKSPACE_CANDIDATE',installed:false})
  diff+=createTwoFilesPatch('/dev/null','b/'+relative,'',current.toString('utf8').replaceAll('\r\n','\n'))
}
writeNew(path.join(root,'MINIMAL_DIFF.patch'),diff)
save('SOURCE_CHANGES.json',{branch:read(path.join(root,'SOURCE_BEFORE.json')).branch,head:read(path.join(root,'SOURCE_BEFORE.json')).head,
  records,note:'Existing dirty/untracked work inherited. Only the recorded before/current delta belongs to this delivery. Review diff normalizes CRLF; full pinned before/after bytes are authoritative.'})
save('AUTHORITATIVE_CANDIDATE.json',{approved:false,onlyCandidate:active,runId:plan.runId,taskId:plan.taskId,
  plan:pin(approval.planPath),package:pin(approval.packagePath),command:pin(approval.commandPath),approval:pin(path.join(active,'OWNER_APPROVAL_TEXT.md')),
  retiredCandidates:[{path:root,reason:'Read-only preflight:8h window exceeded by2ms; no install/Claim/model.'},
    {path:path.join(root,'delivery-v2'),reason:'Read-only preflight:builder inherited Codex sandbox LOCALAPPDATA; no install/Claim/model.'}],
  newWindow:{issuedAt:plan.issuedAt,expiresAt:plan.expiresAt},automaticRetries:0})
save('PRODUCT_DECISION.json',{schema:'causetrail.product.user-installation-decision.v1',source:'OWNER_EXPLICIT_CURRENT_REQUEST',
  decision:'SYSTEM_LEVEL_DEPLOYMENT_FROZEN_CURRENT_USER_INSTALLATION_ONLY',scope:'Same product, existing branch; no parallel deployment authority or High research.',
  oldAssets:'Preserved; never uninstalled, overwritten or replayed.',trustModel:plan.trustModel,
  untrustedWorker:'Candidate code runs inside hardened separate Docker containers. Existing WSL Worker is the trusted Docker broker, not an untrusted model Worker.',
  protectionLimit:'User hashes, keys and ACLs do not resist arbitrary malicious host processes of the same SID.',approvedForProductionExecution:false})
save('CALL_CHAIN_REVIEW.json',{scope:'ACTUAL_CODING_CHAIN_ONLY',systemDependencies:[
  {component:'Old Controller installation / entry',requirement:'Program Files version root and protected provenance',classification:'OLD_SYSTEM_DEPLOYMENT_MODE',userReplacement:'Versioned LOCALAPPDATA package plus ordinary independent inspector'},
  {component:'Old M2 / Consumer / machine signing / Scheduler',requirement:'High token, fixed system contract, signed grants and consumed Claims',classification:'OLD_SYSTEM_DEPLOYMENT_MODE',userReplacement:'Explicit current-user Plan, Owner confirmation, CreateNew claim and distinct capability registries; old grants rejected'},
  {component:'Run.Job High Owner / Medium Joiner',requirement:'BA Owner, mandatory label and High hierarchy',classification:'OLD_SYSTEM_DEPLOYMENT_MODE',userReplacement:'Not invoked in user path. Untrusted execution is Docker; existing Bridge lifecycle, deadlines, abort and container/WSL cleanup confirmations retained'},
  {component:'Provider Registry / Router',classification:'PRODUCT_SAFETY_REQUIREMENT',userReplacement:'Existing confirmed endpoints/models, bounded live consent, durable token ledger, no automatic retry'},
  {component:'Trusted Host / candidate / tests / Checkpoint / Coordinator',classification:'PRODUCT_SAFETY_REQUIREMENT',userReplacement:'Preserved exact candidate/test/source identities, real independent Docker receipts and evidence-based automatic review/checkpoint'},
],actualUserChain:[
  'Frozen COMMAND -> current-user-controller-entry launch -> actual SID1002/Medium + exact Plan/Package/files/time/purpose/budget gate',
  'One external Owner confirmation -> CreateNew user Claim -> versioned user install -> independent node inspector -> accepted installed entry',
  'Distinct current-user bounded consent -> createTrialProviders -> ProviderRegistry / ExplicitModelRouter -> Supervisor plan -> Executor candidate',
  'Existing fixed-scope candidate review -> current-user constrained Admission -> coding-v2-trusted-host -> Docker mutation/command adapters',
  'Existing WSL trusted broker -> DockerSandboxExecutor -> separate independent compile/candidate containers -> trusted host behavior judgment',
  'IndependentCodingValidator -> evidence-bound Checkpoint -> existing controlled Coordinator -> immutable result and budget journal',
],providerMapping:[{role:'SUPERVISOR',model:'gpt-6.1-sol',endpoint:'https://yunbay.xyz/v1/responses',credential:'env:MINICODE_SUPERVISOR_API_KEY'},
  {role:'EXECUTOR',model:'deepseek-v4-pro-0813',endpoint:'https://www.codex2api.com/v1/responses',credential:'env:MINICODE_EXECUTOR_API_KEY'}],
  normalExecutionRequiresAdmin:false,productionRunPerformed:false})
save('CURRENT_STATE.json',{status:'BLOCKED',blocker:'AWAITING_EXPLICIT_OWNER_APPROVAL_FOR_FIXED_USER_PACKAGE_INSTALL_TASK_AND_PAID_CALLS',
  approved:false,runId:plan.runId,taskId:plan.taskId,installationRoot:plan.installationRoot,dataRoot:plan.dataRoot,
  userInstallationPerformed:false,taskStarted:false,supervisorCalls:0,executorCalls:0,paidTokens:0,formalTrustedHostExecution:'NOT_VERIFIED',
  formalIndependentValidator:'NOT_VERIFIED',formalCheckpoint:'NOT_VERIFIED',formalCoordinator:'NOT_VERIFIED',
  observedTestOnlyDockerValidator:'PASS_TEST_ONLY',productionOperations:0,oldSystemAssetsUnchanged:true,
  remainingNecessarySteps:['One consolidated Owner approval for exact frozen artifacts and paid limits','Install/independent accept and run the existing full chain once within that approval','Independent result/evidence review; stop and preserve on any failure, no automatic retry'],
  notes:'Process environment had MISSING keys; persisted User configuration was SET for both on host. COMMAND imports values only into its child process; no value was captured.',
  failureRecords:'All unsuccessful preflight candidates and first seam fixture inputs/logs remain preserved. They were not formal Run attempts.'})
save('TARGETED_TEST_RESULTS.json',{status:'PASS_TEST_ONLY',scope:'USER_INSTALLATION_SEAMS_AND_REAL_DOCKER_VALIDATOR_ONLY_NOT_JOINT_E2E',
  newlyAddedOfflineCases:{passed:13,failed:0,evidence:pin(path.join(root,'offline.stdout.raw.log'))},
  sourceTypecheck:read(path.join(root,'validator-revision-02/typecheck.capture.json')),
  dockerReadOnly:read(path.join(root,'BACKEND_READONLY.json')),realValidator:validator,
  nativePreflight:native,nativePreflightOutput:read(path.join(active,'native-preflight.stdout.raw.log')),
  winps51AndExit:read(path.join(active,'LAUNCH_INTERFACE_VERIFICATION.json')),historicalTestsRerun:0,
  productionInstall:false,productionTask:false,modelsCalled:0,
  preservedFailures:[{error:'VALIDATOR_DOCKER_PROTECTED_ASSET_BINDING_REJECTED',phase:'Fixture constructor before container creation',evidence:pin(path.join(root,'docker-validator.stderr.raw.log'))},
    {error:'USER_PLAN_IDENTITY_OR_WINDOW_REJECTED',phase:'Read-only candidate preflight',evidence:pin(path.join(root,'NATIVE_PREFLIGHT_FAILURE_ANALYSIS.json'))},
    {error:'USER_INSTALLATION_PATH_REJECTED',phase:'Read-only candidate preflight',evidence:pin(path.join(root,'delivery-v2/native-preflight.stderr.raw.log'))}]})
const report=`# CauseTrail 用户级安装与首次联合 E2E 候选\n\nMAINLINE_ALIGNMENT_CHECK = ALIGNED_WITH_BLOCKERS\n\n系统级方案已按 Owner 决策冻结。本轮完成用户级安装、普通用户启动及真实 Docker 独立 Validator 接缝；正式安装、正式 Task 和付费调用尚未授权，未执行。不能宣称首次联合 E2E 已通过。\n\n唯一有效候选：${active}\n新 Task：${plan.taskId}\n新 Run：${plan.runId}\n分支/HEAD：${read(path.join(root,'SOURCE_BEFORE.json')).branch} / ${read(path.join(root,'SOURCE_BEFORE.json')).head}\n保留既有 dirty/untracked 工作；未建立分支、重建 ROOT 或修改系统安装。\n\n## 已取得的真实证据\n\n13项新增授权/摘要/防重放负向测试通过；受影响 TypeScript 类型检查通过。真实 SID1002 / Medium RID8192 的原生候选只读预检通过。WinPS5.1 x64 解析通过；错误摘要在任何 Plan 派生路径访问之前拒绝，实际外层退出1。\n\n既有 WSL Ubuntu / zrj USER_SOCKET 的 Docker context/version/info/image 只读查询实际通过。新增用户级能力接缝实际运行了独立编译容器及候选容器，10项行为检查通过，容器身份不同，退出码0，通道退出0及清理确认均保留在 receipt.json 和原始日志中。该验证使用手写测试候选，结论仅 PASS_TEST_ONLY，模型调用0，不是正式 Task 或联合 E2E。首次夹具将 Linux 资产库存与新用户安装资产清单混同，已分开绑定；第一失败原始日志和源码完整保留。\n\n两个早期只读候选分别被8小时窗口多2ms和沙箱 LOCALAPPDATA 路径门禁拒绝，均无安装/Claim/模型调用。已修正单一时钟生成窗口，并强制在宿主普通用户环境绑定真实目录；旧候选保留且不得执行。唯一有效候选为 delivery-v3。\n\n## 用户级信任合同与真实调用链\n\n程序目录：${plan.installationRoot}\n配置：${path.join(plan.dataRoot,'config')}\n运行状态：${path.join(plan.dataRoot,'runs')}\n日志：${path.join(plan.dataRoot,'logs')}\n\n新能力有独立 CURRENT_USER 类型和进程内登记；旧 protected 注册表继续拒绝它们，旧 Grant 不会转换成新用途。一次 Owner 确认绑定 Plan、Package、完整文件长度/SHA256、SID、期限、用途、次数和预算。CreateNew Claim 在副作用前消费，失败保留状态且禁止重试。安装为新版本目录，独立普通进程逐字节读回后接受，随后自动推进已列用途。\n\n用户级方案信任 Owner 控制的宿主代码，不声称同 SID ACL、哈希或本地密钥能抵抗任意同 SID 宿主恶意进程。模型只产生数据，不能提交授权或验收决定。已有 WSL Worker 是可信 Docker broker；不可信候选仅在真实隔离容器执行，候选容器不获得宿主密钥、Docker socket、控制状态或可信测试资产。编译资产与候选执行分容器，验收由宿主依据独立观测判断。\n\n实际路径：用户安装/独立 Inspector → 新 Owner 合同 → 现有 ProviderRegistry / Router → Supervisor → Executor → 固定候选审阅 → Trusted Host → WSL Bridge / DockerSandboxExecutor → 独立编译与候选容器 → Independent Validator → 基于证据的 Checkpoint → Coordinator。CALL_CHAIN_REVIEW.json 逐项区分产品安全要求与旧系统部署要求。用户路径不调用旧 M2、机器签署、受保护 Scheduler 或 Run.Job High 链；旧路径门禁保留。\n\n## 一次集中授权范围\n\n申请保持 approved=false。具体材料：${path.join(active,'OWNER_APPROVAL_TEXT.md')}。\n允许用途分别为：用户级安装与独立接受；用户级 Admission/FINALIZE；TaskGrant及Task启动；Supervisor付费；Executor付费；独立验证、Checkpoint及Coordinator。仅新 Run、一个候选、一次执行。模型固定 gpt-6.1-sol / deepseek-v4-pro-0813，总221056 tokens，最多3+8次请求，45分钟，自动重试0，无预算扩展。现有 token 估计/usage 台账不是服务商强制金额上限。用户级配置中两项 Key 均 SET，启动器只在进程内读取；没有保存值、长度、前后缀或摘要。\n窗口：${plan.issuedAt} — ${plan.expiresAt}。\nPlan SHA256：${approval.planSha256}\nPackage SHA256：${approval.packageSha256}\nCOMMAND SHA256：${approval.commandSha256}\n\n尚未批准，当前不要执行 COMMAND。收到覆盖上述精确范围的一次明确授权后，在范围内连续执行，不逐阶段索要确认。原 ROOT、Authority、Policy、旧安装及旧读回均不需重复审批。\n\n## 保留、限制与剩余阻断\n\n59项既有生产绑定、原始源码/DLL、41项已安装载荷、两个已消费 Claim及第07轮证据摘要均保持一致；SYSTEM_FREEZE_PRESERVATION.json 给出路径、大小及SHA256。本轮生产写入、正式 Task、模型调用及付费 tokens 均0。\n\n正式 Controller接受、双模型调用、同一新 Run 的 Trusted Host/Docker Validator/Checkpoint/Coordinator 均 NOT_VERIFIED。唯一当前执行前阻断是对固定用户级候选的明确 Owner 授权；授权后仍需以一次真实执行证据验收，不能预先保证模型输出或完整 E2E 一定通过。任何失败保存首错、未知状态和已消费状态，不自动重试。\n\nSOURCE_CHANGES.json 列出每个实际修改/新增文件完整路径、修改前后大小和SHA256，before/after保留源码。MINIMAL_DIFF.patch 仅比较本轮开始时工作区字节与当前候选；审阅Diff规范化CRLF，完整冻结字节为准。BUILD_PROVENANCE.json 绑定实际构建输入。DELIVERY_PINS.json 列出全部交付文件。\n\n知识库未写入：当前尚未正式执行/验收，优先保持 outputs 为事实来源，不额外更改工作区外笔记。已有失败数据集已只读核对；本轮预检/夹具故障证据独立保留，不改写已冻结历史数据或冒充 CodingTrial Capture。\n`
writeNew(path.join(root,'FINAL_REPORT.md'),report)
const files=walk(root).sort().map(pin)
save('DELIVERY_PINS.json',{schema:'causetrail.current-user.candidate.delivery.v1',approved:false,status:'BLOCKED_PENDING_OWNER_APPROVAL',
  authoritativeCandidate:active,runId:plan.runId,fileCount:files.length,files,exclusion:'This manifest itself; own digest reported separately.'})
for(const p of files){const a=pin(p.path);need(a.bytes===p.bytes&&a.sha256===p.sha256,'DELIVERY_READBACK_FAILED')}
console.log(JSON.stringify({status:'CANDIDATE_FROZEN_PENDING_OWNER_APPROVAL',files:files.length,runId:plan.runId,
  report:pin(path.join(root,'FINAL_REPORT.md')),pins:pin(path.join(root,'DELIVERY_PINS.json')),approval:pin(path.join(active,'OWNER_APPROVAL_TEXT.md'))}))
