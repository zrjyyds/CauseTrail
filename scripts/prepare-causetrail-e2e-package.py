"""Ordinary-only package preparation. Reuses existing builders and handoff format.
Never approves, issues Token/JIT, invokes maintenance, signs, deploys or starts roles.
The historical package is an immutable input, not a source of reusable authorization.
"""
from pathlib import Path
import argparse, difflib, hashlib, json, os, re, shutil, subprocess, sys, tempfile
S=Path(__file__).resolve().parent.parent
OLD='8875185879414f389d8fee76413f9742'
B=S.parent/'outputs'/('formal-live-'+OLD)/'eight-hour-execution-package-01'
HISTORY=S.parent/'outputs'
def rd(p): return p.read_text(encoding='utf-8-sig')
def dg(p): return hashlib.sha256(p.read_bytes()).hexdigest()
def js(p): return json.loads(rd(p))
def save(p,text):
 assert not p.exists(), 'CREATE_NEW_REQUIRED:'+str(p)
 p.parent.mkdir(parents=True,exist_ok=True)
 p.write_bytes((b'\xef\xbb\xbf' if p.suffix=='.ps1' else b'')+text.encode('utf-8'))
def replace(p,text):
 # Only the new, unapproved staging package; never used on historical inputs.
 p.write_bytes((b'\xef\xbb\xbf' if p.suffix=='.ps1' else b'')+text.encode('utf-8'))
def put(p,v): save(p,json.dumps(v,ensure_ascii=False,indent=2)+'\n')
def patch(p,old,new):
 t=rd(p);assert old in t, 'EXPECTED_SOURCE_ANCHOR_MISSING:'+str(p);replace(p,t.replace(old,new))
def main():
 ap=argparse.ArgumentParser(description=__doc__);ap.add_argument('--run-id',required=True);ap.add_argument('--resume-ordinary-build',action='store_true');args=ap.parse_args()
 run=args.run_id;assert re.fullmatch('[a-f0-9]{32}',run) and run not in (OLD,'558c74e0d1bb433a8fbc448304652e99')
 assert dg(B/'OPERATION_PINS.json')=='c262729924850682e7b6ba2dbdcb81124ccc02357dc0b0da881907da8fb6658d'
 assert dg(B/'SID_ACTION_CARD.ps1')=='787203c2d8e9c7c72040bf444d5edc798c7b66ba08f53dbfcea4a5750c4e8a61'
 oldpins=js(B/'OPERATION_PINS.json')
 for pin in oldpins: assert dg(B/pin['file'])==pin['sha256'],pin['file']
 assert dg(B/'evidence/Create-Handoffs-And-Guide.py')=='f36972b0542e9d7d4c07a7407ef59fc7899692dafff3485f196005f11cab2556'
 R=HISTORY/('formal-live-'+run)
 if R.exists():
  assert args.resume_ordinary_build and {p.name for p in R.iterdir()}=={'ordinary-assets','task-preview'},'ONLY_EXACT_UNAPPROVED_ORDINARY_BUILD_CAN_RESUME'
 else:assert not args.resume_ordinary_build,'NO_ORDINARY_BUILD_TO_RESUME'
 canonical=R/'eight-hour-execution-package-01';target='C:\\Program Files\\MiniCodeJointController\\versions\\joint-live-'+run
 W=Path(tempfile.mkdtemp(prefix='causetrail-revised-package-'+run+'-'));P=W/'package';P.mkdir()
 state=js(B/'PREPARATION_STATE.json');node=state['node'];env=dict(os.environ)
 env.pop('NODE_PATH',None);env.pop('NODE_OPTIONS',None)
 def node_call(argv,log):
  result=subprocess.run([node,'--import','tsx',*argv],cwd=S,env=env,capture_output=True,text=True,encoding='utf-8',timeout=180)
  save(W/(log+'.stdout.txt'),result.stdout);save(W/(log+'.stderr.txt'),result.stderr)
  assert result.returncode==0,log+':'+result.stderr[:1000]
 # Existing ordinary assets/task builders, no --candidate or live generation.
 if not args.resume_ordinary_build:
  node_call(['scripts/build-joint-validator-test-only.ts','--formal-assets',str(R/'ordinary-assets'),target,node],'ordinary-build')
  node_call(['scripts/prepare-causetrail-formal-live.ts','--task',str(R/'task-preview'),run],'task-preview')
 contract=js(R/'ordinary-assets/build-contract.json');preview=js(R/'task-preview/AUTHORIZATION_STATUS.json')
 assert contract['versionRoot']==target and contract['status']=='ORDINARY_ASSETS_ONLY_NOT_DEPLOYED' and preview['runId']==run
 for item in contract['inputs']:assert dg(S/item['file'])==item['sha256'],'ORDINARY_BUILD_INPUT_CHANGED'
 for item in contract['files']:assert dg(R/'ordinary-assets'/item['path'])==item['sha256'],'ORDINARY_BUILD_ASSET_CHANGED'
 names=[x['file'] for x in oldpins]+['SID_ACTION_CARD.ps1','SID1032_CONFIGURATION_REVIEW.ps1','OPERATION_PINS.json']
 for name in names: save(P/name,rd(B/name).replace(OLD,run))
 # Existing source and actual Provider resolver are bundled as an ordinary,
 # independently pinned offline operation; no protected asset or ACL is added.
 build_preflight="""import {build} from 'esbuild';
await build({entryPoints:['scripts/causetrail-credential-preflight.ts'],bundle:true,platform:'node',format:'esm',target:'node20',outfile:process.argv[1],banner:{js:'import {createRequire} from "node:module";const require=createRequire(import.meta.url);'},logLevel:'silent'});
"""
 result=subprocess.run([node,'--input-type=module','-e',build_preflight,str(P/'Provider-Credential-Preflight.mjs')],cwd=S,env=env,capture_output=True,text=True,encoding='utf-8',timeout=60)
 assert result.returncode==0,'OFFLINE_PREFLIGHT_BUILD_FAILED'
 start=P/'SID1035_JOINT_E2E_CARD.ps1';start_text=rd(start)
 begin=start_text.index("$createdEnvironment=New-Object 'Collections.Generic.List[string]'")
 end=start_text.index('exit $exitCode',begin)
 gate=rd(S/'scripts/causetrail-e2e/Start-Credential-Gate.template.ps1').replace('__PREFLIGHT_SHA256__',dg(P/'Provider-Credential-Preflight.mjs'))
 replace(start,start_text[:begin]+gate+'\n'+start_text[end:])
 # The current ordinary build changes Controller bytes. Rebind every inherited
 # exact code pin, rather than retaining a historical installed binary hash.
 old_contract=js(Path(js(B/'PREPARATION_STATE.json')['assets'])/'build-contract.json')
 old_count=len(old_contract['inputs']);current_count=len(contract['inputs'])
 for name,anchor in [('Invoke-EightHourPolicy.ps1','$Scope.inputCount -eq '),('Invoke-EightHourPolicy.ps1','@($Build.inputs).Count -eq '),('LIVE-SID1001-Accept-Deployment.template.ps1','$gate.buildInputs -eq ')]:
  expected=anchor+str(old_count)
  assert rd(P/name).count(expected)==1,'BUILD_INPUT_COUNT_ANCHOR_CHANGED:'+name
  patch(P/name,expected,anchor+str(current_count))
 for old_asset in old_contract['files']:
  current=next(x for x in contract['files'] if x['path']==old_asset['path'])
  if current['sha256']!=old_asset['sha256']:
   for q in P.iterdir():
    if q.suffix in ('.ps1','.mjs') and old_asset['sha256'] in rd(q):patch(q,old_asset['sha256'],current['sha256'])
 st=js(P/'PREPARATION_STATE.json');st['prep']=str(canonical);replace(P/'PREPARATION_STATE.json',json.dumps(st,ensure_ascii=False,indent=2)+'\n')
 # Inventory the actual current source using exactly the generator's enumeration.
 snap=js(B/'SOURCE_SNAPSHOT.json');rg=js(B/'PREPARATION_PINS.json')['rg']
 out=subprocess.run([rg,'--files','--hidden','src','scripts','test','docs','web','-g','!node_modules/**','-g','!**/node_modules/**','-g','!web/dist/**','-g','!**/.git/**'],cwd=S,capture_output=True,text=True,check=True)
 files=sorted([x.replace('\\','/') for x in out.stdout.strip().splitlines()]+snap['rootFiles'])
 assert len(files)==len(set(files)), 'DUPLICATE_SOURCE_SNAPSHOT_PATH'
 entries=[dict(length=(S/f).stat().st_size,path=f,sha256=dg(S/f)) for f in files]
 snap.update(files=len(entries),entries=entries,digest=hashlib.sha256(json.dumps(entries,ensure_ascii=False,separators=(',',':')).encode()).hexdigest())
 replace(P/'SOURCE_SNAPSHOT.json',json.dumps(snap,ensure_ascii=False,indent=2)+'\n')
 cfg=js(P/'CONFIGURATION_REVIEW.json');oldcfg=dg(B/'CONFIGURATION_REVIEW.json');oldbuild=cfg['buildContractSha256'];olddigest=cfg['sourceSnapshot']['digest']
 cfg.update(buildContractSha256=dg(R/'ordinary-assets/build-contract.json'),taskDigest=preview['taskDigest'],runnerSha256=contract['runnerSha256'],sourceSnapshot={'files':len(entries),'digest':snap['digest']})
 cfg['credentialReadinessGate']=dict(requiredBefore='Controller process and joint-controller-started.json CreateNew',roles=['SUPERVISOR','EXECUTOR'],format='Nonempty exact visible ASCII 0x21-0x7e; no trim',preflightFile='Provider-Credential-Preflight.mjs',preflightSha256=dg(P/'Provider-Credential-Preflight.mjs'),actualProviderResolver=True,networkRequests=0,persistence=False,controllerRechecksBeforeMarker=True,authorization='NEW_CONFIGURATION_REVIEW_AND_NEW_RUN_REQUIRED_NO_REUSE')
 cfg['tokenFieldsForReview']['taskDigest']=preview['taskDigest']
 replace(P/'CONFIGURATION_REVIEW.json',json.dumps(cfg,ensure_ascii=False,indent=2)+'\n');newcfg=dg(P/'CONFIGURATION_REVIEW.json')
 # Existing approved renderer derives launcher/deployment pins without Token/Candidate.
 derive=rd(B/'evidence/Derive-PackagePins.mjs')
 save(W/'BUILD_STATE.json',json.dumps(dict(runId=run,runRoot=str(R),prep=str(canonical),target=target,node=node)))
 save(W/'Derive-PackagePins.mjs',derive)
 node_call([str(W/'Derive-PackagePins.mjs')],'static-render')
 oldstatic=js(B/'STATIC_DEPLOYMENT_CODE_PINS.json');static=js(W/'STATIC_DEPLOYMENT_CODE_PINS.json')
 replace(P/'STATIC_DEPLOYMENT_CODE_PINS.json',json.dumps(static,ensure_ascii=False,indent=2)+'\n')
 mapping={oldcfg:newcfg,oldbuild:cfg['buildContractSha256'],olddigest:snap['digest']}
 mapping.update({oldstatic[k]:static[k] for k in ['launcher','deployment','helper']})
 for name in names:
  if name.endswith('.ps1') or name.endswith('.mjs'):
   t=rd(P/name)
   for before,after in mapping.items():t=t.replace(before,after)
   replace(P/name,t)
 # Bind the frozen comparison to the independently enumerated source snapshot.
 # The inherited literal is an exact source anchor, not an approved runtime value.
 policy=P/'Invoke-EightHourPolicy.ps1'
 count_anchor='$Config.sourceSnapshot.files -eq 689'
 assert rd(policy).count(count_anchor)==1, 'POLICY_SOURCE_COUNT_ANCHOR_CHANGED'
 patch(policy,count_anchor,'$Config.sourceSnapshot.files -eq '+str(len(entries)))
 # Mandatory actual-function gate runs before preflight success AND before generation.
 generator=P/'Fresh-Token-Candidate-NewRun.mjs'
 gate="""const contractGate=spawnSync(s.node,['--import','tsx',path.join(s.source,'scripts/Test-CauseTrailPolicyContract.mjs'),dir],{cwd:s.source,env:process.env,encoding:'utf8',windowsHide:true,timeout:150000});
if(contractGate.status!==0){console.error(contractGate.stdout??'');console.error(contractGate.stderr??'');throw Error('ACTUAL_POLICY_CONTRACT_PREFLIGHT_FAILED')}
console.log(contractGate.stdout.trim());
"""
 patch(generator,'if(!generate){',gate+'if(!generate){')
 # Authoritative revision templates; historical approved artifacts remain immutable.
 replace(P/'Inspect-FinalEvidence.mjs',rd(S/'scripts/causetrail-e2e/Inspect-FinalEvidence.template.mjs').replace('__RUN_ID__',run))
 card=P/'SID_ACTION_CARD.ps1';guard=rd(S/'scripts/causetrail-e2e/Generation-Baseline.template.ps1')
 patch(card,'function Read-Generation {',guard+'\nfunction Read-Generation {')
 patch(card,"$proof=Read-Proof 'baseline';Write-Host", "$proof=Assert-GenerationBaseline;Write-Host")
 patch(card,'try{\n Require ($PSVersionTable',"$FailurePhase='ENTRY_VALIDATION';$RequiredAsset=$null\ntry{\n Require ($PSVersionTable")
 patch(card,"code=$safe;exceptionType=", "code=$safe;phase=$FailurePhase;requiredAsset=$RequiredAsset;exceptionType=")
 # Update the existing acyclic pin graph from leaves to consumers.
 def propagate(name):
  before=dg(B/name);after=dg(P/name)
  for q in P.iterdir():
   if q.name!=name and q.suffix in ('.ps1','.mjs') and before in rd(q):patch(q,before,after)
 propagate('EightHour-ApprovedConfiguration.ps1');propagate('Invoke-EightHourPolicy.ps1')
 pp=js(P/'PREPARATION_PINS.json')
 for pin in pp['files']:pin['sha256']=dg(P/pin['file'])
 pp['files'].append(dict(file='Provider-Credential-Preflight.mjs',sha256=dg(P/'Provider-Credential-Preflight.mjs')))
 replace(P/'PREPARATION_PINS.json',json.dumps(pp,ensure_ascii=False,indent=2)+'\n');propagate('PREPARATION_PINS.json');propagate('Fresh-Token-Candidate-NewRun.mjs')
 op=[dict(file=x['file'],sha256=dg(P/x['file'])) for x in oldpins]+[dict(file='Provider-Credential-Preflight.mjs',sha256=dg(P/'Provider-Credential-Preflight.mjs'))]
 replace(P/'OPERATION_PINS.json',json.dumps(op,ensure_ascii=False,indent=2)+'\n')
 for name in ['SID_ACTION_CARD.ps1','SID1032_CONFIGURATION_REVIEW.ps1']:patch(P/name,dg(B/'OPERATION_PINS.json'),dg(P/'OPERATION_PINS.json'))
 patch(P/'SID1032_CONFIGURATION_REVIEW.ps1',dg(B/'SID_ACTION_CARD.ps1'),dg(card))
 # Reuse handoff generation (CreateNew, fixed identities, per-file SHA256), not its frozen outputs.
 save(W/'Create-Handoffs-And-Guide.py',rd(B/'evidence/Create-Handoffs-And-Guide.py'))
 result=subprocess.run([sys.executable,str(W/'Create-Handoffs-And-Guide.py')],capture_output=True,text=True,check=True)
 save(W/'handoff-build.stdout.txt',result.stdout)
 guide=rd(W/'OPERATOR_COMMANDS_COMPLETE.md')
 guide=guide.replace('## 先交接并独立批准配置', '## 强制前置顺序\n\n配置审阅与批准记录交接 → SID1001 当前新 Run Baseline → 核验 LIVE_POLICY_BASELINE_READONLY_OK、handleCleanupSucceeded=true 和 RESULT SHA256 → SID1038 Generate。Baseline 不是本包已有产物；不得跳过、复制历史 RESULT 或预先执行 Generate。缺失或不合格时总入口报告 BASELINE_RESULT_PREREQUISITE 与实际 requiredAsset，生成器、Token 计时及 Candidate 均不会启动；失败仍 STOP_PRESERVE_NO_RETRY，不自动重试。\n\n## 先交接并独立批准配置')
 save(P/'OPERATOR_COMMANDS_COMPLETE.md',guide);shutil.copytree(W/'handoff-complete',P/'handoff');shutil.copyfile(W/'HANDOFF_INDEX.json',P/'HANDOFF_INDEX.json')
 E=P/'evidence';E.mkdir()
 dif=[]
 for name in ['Inspect-FinalEvidence.mjs','SID_ACTION_CARD.ps1','Invoke-EightHourPolicy.ps1','Fresh-Token-Candidate-NewRun.mjs','SID1035_JOINT_E2E_CARD.ps1','LIVE-SID1001-Accept-Deployment.template.ps1']:
  before=rd(B/name).replace(OLD,run)
  dif.extend(difflib.unified_diff(before.splitlines(True),rd(P/name).splitlines(True),fromfile='inherited/'+name,tofile='candidate/'+name))
 save(E/'BEHAVIOR_CHANGES.diff',''.join(dif))
 put(E/'SOURCE_PROVENANCE.json',dict(basePackage=str(B),baseOperationPinsSha256=dg(B/'OPERATION_PINS.json'),historicalAssemblySource=str(Path(os.environ['TEMP'])/'causetrail-eight-hour-build-46497a9740584a69b46ed13c544294ec/Assemble-Package.py'),inheritedAssemblySource=str(B/'evidence/Assemble-New.py'),authoritativeRevisionSources=[dict(file=str(S/f),sha256=dg(S/f)) for f in ['scripts/prepare-causetrail-e2e-package.py','scripts/causetrail-e2e/Inspect-FinalEvidence.template.mjs','scripts/causetrail-e2e/Generation-Baseline.template.ps1','scripts/causetrail-e2e/Start-Credential-Gate.template.ps1','scripts/causetrail-credential-preflight.ts','scripts/Test-CauseTrailPolicyContract.mjs','test/causetrail-policy-contract.test.ps1']],sourceCountBinding={'snapshotFiles':len(entries),'actualEntries':len(snap['entries']),'engineExpectedFiles':len(entries)},status='UNAPPROVED_ORDINARY_CANDIDATE_NO_TOKEN_NO_JIT'))
 save(P/'CREDENTIAL_GATE_REVIEW.md',f'''# 正式 Start 凭据门禁候选审批摘要

MAINLINE_ALIGNMENT_CHECK：仅修复 SID1035 Start → 同身份 Node → 两角色 Provider 凭据就绪；不重开架构审计、部署实验或历史 Run。

本包为新 Run `{run}`，状态为未批准候选。旧 Run 558c74e0d1bb433a8fbc448304652e99 保留且禁止重启，旧配置批准、Token、JIT 与 Grant 均不能复用。新配置 SHA256 `{newcfg}`；操作 pins SHA256 `{dg(P/'OPERATION_PINS.json')}`；总入口 SHA256 `{dg(card)}`。

继续复用两次本地 Read-Host -AsSecureString，仅在当前账户 Process 环境中传入；既有值也须校验。拒绝空值以及可见 ASCII 0x21–0x7e 之外字符，不裁剪或打印输入。Start 卡用安装后同一个固定 Node 执行普通包中被哈希固定的 Provider-Credential-Preflight.mjs，经过实际 createTrialProviders credentialResolver、requireProviderCredential 和 Authorization Headers。预检不执行 request/transport/claim/budget，不读写 Start 标记。两角色通过才进入原 Controller；Controller 在 joint-controller-started.json 的 CreateNew 前用相同逻辑再次预检。失败清理本卡创建的 Process 变量，不持久化、不跨账户复制；继承值保持原状。

无消费保证仅覆盖正式 Controller Start。配置、签署、部署授权的消费保持原合同；Controller marker 创建之后的失败仍不可重试。离线检查只证明读取与字符合同，不证明远端 Key 有效性或联合 E2E 成功。

真实输入只能在 SID1035 本地受控掩码提示中检查和重新输入，完整值不得进入终端输出、历史、日志、证据或磁盘。人工准备唯一入口为本包 handoff/PASTE_HANDOFF_AND_REVIEW_SID1032.ps1，重新独立审批配置后才按原顺序逐项授权 Baseline、Generate、JIT、Review/Sign、Dispatch、独立 ReadBack、Start。本轮未改生产 Policy/ACL/角色隔离；继承的 Baseline 仍固定要求历史 disabled 状态，当前生产状态不在本轮核验范围，若不符须停止并另行审批，不得自动 Disable 或绕过。

准确入口行为差异见 evidence/BEHAVIOR_CHANGES.diff；源码和预检 bundle 已纳入 SOURCE_SNAPSHOT、PREPARATION_PINS 及 OPERATION_PINS。正式 Start、真实请求、Token/JIT/签署/部署均为零。
''')
 for log in W.glob('*.stdout.txt'):shutil.copyfile(log,E/log.name)
 for log in W.glob('*.stderr.txt'):shutil.copyfile(log,E/log.name)
 # Gate the actual staged functions before publication or any human review.
 node_call([str(P/'Fresh-Token-Candidate-NewRun.mjs'),'--preflight'],'staged-contract-preflight')
 for kind in ['stdout','stderr']:shutil.copyfile(W/('staged-contract-preflight.'+kind+'.txt'),E/('staged-contract-preflight.'+kind+'.txt'))
 # Publish only a new ordinary package; historical roots remain inputs only.
 assert not canonical.exists();shutil.copytree(P,canonical)
 node_call([str(canonical/'Fresh-Token-Candidate-NewRun.mjs'),'--preflight'],'published-preflight')
 for kind in ['stdout','stderr']:shutil.copyfile(W/('published-preflight.'+kind+'.txt'),canonical/'evidence'/('published-preflight.'+kind+'.txt'))
 put(canonical/'PREPARATION_RESULT.json',dict(status='UNAPPROVED_CANDIDATE_REQUIRES_INDEPENDENT_REVIEW',runId=run,taskId=st['taskId'],package=str(canonical),work=str(W),configurationSha256=dg(canonical/'CONFIGURATION_REVIEW.json'),operationPinsSha256=dg(canonical/'OPERATION_PINS.json'),entrySha256=dg(canonical/'SID_ACTION_CARD.ps1'),sourceFiles=len(entries),sourceDigest=snap['digest'],formalTokensCreated=0,jitsCreated=0,protectedWrites=0,modelRequests=0))
 manifest=[dict(file=str(f.relative_to(canonical)).replace('\\','/'),sha256=dg(f),length=f.stat().st_size) for f in sorted(canonical.rglob('*')) if f.is_file()]
 put(canonical/'DELIVERY_MANIFEST.json',dict(status='UNAPPROVED_ORDINARY_DELIVERY_NOT_AUTHORIZATION',runId=run,files=manifest))
 print(json.dumps(js(canonical/'PREPARATION_RESULT.json'),ensure_ascii=False,indent=2))
if __name__=='__main__':main()
