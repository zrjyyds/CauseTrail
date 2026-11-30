import { build, version as esbuildVersion } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { CURRENT_USER_TRUST, regularBytes, sha, writeNew, need } from '../src/multi-agent/current-user-authority.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { versionInventory, versionPackageSchema, runInputPlanSchema, runInputManifestSchema, versionInstallPlanSchema,
  currentUserRunTaskSchema, bindCurrentUserCodingTask } from '../src/multi-agent/current-user-run-input.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { FORMAL_TOKEN_LIMITS } from '../src/multi-agent/trial-token-contract.js'
import { TTL_DEFECTIVE_STARTER, TTL_REQUIREMENTS, createDockerTTLDevelopmentRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import { createGenericTSDevelopmentRunner, genericTSProjectSchema, prepareDockerGenericTSValidatorAssets } from '../src/multi-agent/generic-ts-validator.js'
import { candidateContentSha } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { currentUserRunAutomationSchema } from '../src/multi-agent/docker-joint-run-policy.js'
import { inspectWindowsLinuxDockerWorkerDeployment } from '../src/execution/windows-linux-docker-bridge.js'
import { z } from 'zod'

const [output, projectPath, workerPath] = process.argv.slice(2), source = process.cwd()
need((process.argv.length === 3 || process.argv.length === 5) && path.isAbsolute(output)
  && output.startsWith(path.resolve(source, '../outputs') + path.sep), 'USER_BUILD_OUTPUT_SCOPE_REQUIRED')
const read = (p: string) => JSON.parse(regularBytes(p).toString('utf8'))
const project = projectPath ? z.object({ objective: z.string(), requirements: z.array(z.string()),
  initialFiles: z.record(z.string(), z.string()), project: genericTSProjectSchema }).strict().parse(read(projectPath)) : undefined
const baseline = read(path.join(output, 'BASELINE.json'))
const baseVersion = baseline.versions.find((v: { versionId: string }) => v.versionId === 'user-e2e-7ceed4de8195')
need(baseVersion, 'USER_VERIFIED_BASE_VERSION_REQUIRED')
const basePlan = read(baseVersion.plan.path), baseRoot = basePlan.installationRoot
// Reuse the existing Owner RSA trust root (public key only) from the verified V1 PASS
// controller; injected at build time so verifyUserGrant can resolve the trust root.
const grantRootController = regularBytes(path.join(path.dirname(baseRoot), 'user-grant-69962cd2b700-observer-terminal-wait-v9', 'controller.mjs')).toString('utf8')
const grantRootMatch = grantRootController.match(/define_CAUSETRAIL_USER_GRANT_ROOT_default\s*=\s*\{\s*ownerSid:\s*"([^"]+)",\s*spkiBase64:\s*"([^"]+)"\s*\}/)
need(grantRootMatch && /^S-1-5-21-\d+-\d+-\d+-\d+$/.test(grantRootMatch[1]) && /^[A-Za-z0-9+/=]+$/.test(grantRootMatch[2]), 'USER_GRANT_ROOT_SOURCE_MISSING')
const grantRoot = { ownerSid: grantRootMatch[1], spkiBase64: grantRootMatch[2] } // strict data extraction, no code evaluation
for (const p of baseVersion.installedFiles) need(sha(regularBytes(p.path)) === p.sha256, 'USER_BASE_VERSION_CHANGED')
const candidate = path.join(output, 'candidate'); mkdirSync(candidate)
const pin = (p: string) => { const b = regularBytes(p); return { path: p, bytes: b.length, sha256: sha(b) } }
const save = (n: string, x: unknown) => writeNew(path.join(output, n), JSON.stringify(x, null, 2) + '\n')
const buildInputs = new Map<string, ReturnType<typeof pin>>()
const compiled = await build({ entryPoints: [path.join(source, 'src/multi-agent/current-user-controller-entry.ts')], absWorkingDir: source,
  bundle: true, platform: 'node', target: 'node20', format: 'esm', write: false, metafile: true, logLevel: 'silent',
  outfile: path.join(candidate, 'controller.mjs'), define: { CAUSETRAIL_USER_GRANT_ROOT: JSON.stringify(grantRoot) },
  banner: { js: 'import {createRequire as userRequire} from "node:module";const require=userRequire(import.meta.url);' },
  plugins: [{ name: 'freeze-run-input-consumer-build', setup(builder) {
    builder.onLoad({ filter: /\.(?:[cm]?js|tsx?|json)$/ }, async selected => {
      const b = regularBytes(selected.path); buildInputs.set(selected.path, { path: selected.path, bytes: b.length, sha256: sha(b) })
      const e = path.extname(selected.path)
      return { contents: b, loader: e === '.ts' ? 'ts' : e === '.tsx' ? 'tsx' : e === '.json' ? 'json' : 'js' }
    })
  } }] })
need(compiled.outputFiles.length === 1, 'USER_SINGLE_BUNDLE_REQUIRED')
const external = [...new Set(Object.values(compiled.metafile.outputs).flatMap(x => x.imports.map(i => i.path)))]; need(external.every(isBuiltin), 'USER_EXTERNAL_RUNTIME_SOURCE_REJECTED')
writeNew(path.join(candidate, 'controller.mjs'), Buffer.from(compiled.outputFiles[0].contents))
for (const name of ['node.exe', 'coding-v2-network-guard.mjs', 'validator-assets/trusted/ttl-compiler.mjs',
  ...(!project ? ['worker.json', 'validator-assets/ttl-compile.mjs', 'validator-assets/ttl-candidate-worker.mjs',
    'validator-assets/ttl-candidate-adapter.mjs'] : [])]) {
  const dest = path.join(candidate, name); mkdirSync(path.dirname(dest), { recursive: true }); writeNew(dest, regularBytes(path.join(baseRoot, name)))
}
const compiler = regularBytes(path.join(candidate, 'validator-assets/trusted/ttl-compiler.mjs')).toString('utf8')
const manifestFiles = project && Object.keys(project.initialFiles).sort()
const assets = project && manifestFiles ? prepareDockerGenericTSValidatorAssets(compiler, manifestFiles, project.project) : prepareDockerTTLValidatorAssets(compiler)
if (project) {
  const workerBytes = regularBytes(workerPath)
  inspectWindowsLinuxDockerWorkerDeployment(JSON.parse(workerBytes.toString('utf8')))
  writeNew(path.join(candidate, 'worker.json'), workerBytes)
  for (const [filename, bytes] of [['generic-compile.mjs', assets.compileRunner], ['generic-candidate-worker.mjs', assets.candidateWorker],
    ['generic-candidate-adapter.mjs', assets.candidateAdapter]]) writeNew(path.join(candidate, 'validator-assets', filename), bytes)
}
const worker = read(path.join(candidate, 'worker.json'))
need(sha256Canonical(worker.validatorAssets.files) === sha256Canonical(assets.contract.files), 'USER_VALIDATOR_SOURCE_DRIFT')
const runId = randomUUID().replaceAll('-', ''), taskId = 'CAUSETRAIL_USER_PROXY_' + runId
const versionId = 'user-run-input-' + runId.slice(0, 12), dataRoot = basePlan.dataRoot
const installationRoot = path.join(path.dirname(baseRoot), versionId), runRoot = path.join(dataRoot, 'runs', runId)
const start = Date.now(), issuedAt = new Date(start).toISOString(), expiresAt = new Date(start + 8 * 3600000).toISOString()
const names = ['controller.mjs', 'node.exe', 'worker.json', 'coding-v2-network-guard.mjs', ...assets.contract.files.map(p => 'validator-assets/' + p.path)].sort()
const files = names.map(n => { const p = pin(path.join(candidate, n)); return { path: n, bytes: p.bytes, sha256: p.sha256 } })
const spec = versionPackageSchema.parse({ schema: 'causetrail.current-user.package.v1', versionId, files,
  installationDigest: sha256Canonical(versionInventory({ installationRoot, versionId }, { schema: 'causetrail.current-user.package.v1', versionId, files, installationDigest: '0'.repeat(64) })) })
save('CONTROLLER_PACKAGE.json', spec); const codePackageSha = pin(path.join(output, 'CONTROLLER_PACKAGE.json')).sha256
const installPlan = versionInstallPlanSchema.parse({ schema: 'causetrail.current-user.version-install.v1', trustModel: CURRENT_USER_TRUST,
  ownerSid: basePlan.ownerSid, installationRoot, dataRoot, versionId, issuedAt, expiresAt, maximumUses: 1, automaticRetries: 0,
  controllerPackageSha256: codePackageSha, purposes: ['USER_VERSION_INSTALL', 'USER_VERSION_INDEPENDENT_ACCEPT'] })
save('VERSION_INSTALL_PLAN.json', installPlan); const installPlanSha = pin(path.join(output, 'VERSION_INSTALL_PLAN.json')).sha256
const task = currentUserRunTaskSchema.parse({ taskId, runId, objective: 'Repair TTLCache exact-expiry correctness with an independently validated TypeScript implementation.',
  requirements: TTL_REQUIREMENTS, initialSource: TTL_DEFECTIVE_STARTER, sourcePath: path.join(runRoot, 'workspace/src/ttl-cache.ts'),
  runnerPath: path.join(runRoot, 'workspace/check.mjs'), runnerSha256: sha(createDockerTTLDevelopmentRunner()),
  network: { mode: 'HTTP_CONNECT', proxyUrl: 'http://127.0.0.1:7897' }, modelTimeoutMs: 300000, responsesStreaming: false, runBudgetMode: 'TOKEN_V2',
  ...(project && manifestFiles ? { ...project, manifest: manifestFiles, initialSource: project.initialFiles[project.project.entry],
    sourcePath: path.join(runRoot, 'workspace', project.project.entry), runnerSha256: sha(createGenericTSDevelopmentRunner(manifestFiles)) } : {}) })
const roles = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => {
  const f = CONFIRMED_TRIAL_PROVIDERS[role]
  return [role, { providerId: f.providerId, model: f.model, endpoint: f.allowedEndpoint, contextWindowTokens: 32768,
    maxInputTokens: 24576, maxOutputTokens: 4096, maxWireBytes: 262144, usageFormat: 'RESPONSES', outputLimitParameter: 'max_output_tokens',
    capabilityEvidence: f.capabilityEvidence, capabilityStatus: 'REVIEWED_CONFIGURATION_REMOTE_UNVERIFIED' }]
}))
const grant = { protocol: 'formal-joint-token-grant-v2', grantId: randomUUID(), authorityId: 'CURRENT_USER_OWNER', taskId, runId, taskDigest: sha256Canonical(task),
  attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' }, issuedAt, expiresAt,
  limits: { ...FORMAL_TOKEN_LIMITS, maxRunTokens: 221056, maxOutputTokensPerRequest: 4096 }, roles,
  extensionAuthority: { authorityId: 'CURRENT_USER_OWNER', extensible: false }, riskAcceptance: 'TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP' }
const automation = currentUserRunAutomationSchema.parse({ schema: 'causetrail.current-user.automation.v1', taskId, runId, baseHead: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  initialSha256: candidateContentSha(task.initialSource, task.initialFiles), runnerSha256: task.runnerSha256, testManifestDigest: assets.testManifestDigest, imageId: worker.accessContract.imageId,
  candidatePath: 'src/ttl-cache.ts', candidateReview: 'FIXED_TTL_SCOPE_ONLY', checkpoint: 'TRUSTED_DOCKER_VALIDATOR_REQUIRED', maximumCandidates: 1, maximumUses: 1, automaticRetries: 0,
  ...(project ? { schema: 'causetrail.current-user.project-automation.v1', candidatePath: project.project.entry, candidateReview: 'FIXED_TYPESCRIPT_PROJECT_SCOPE_ONLY',
    projectManifest: manifestFiles, behaviorChecks: project.project.cases.length } : {}) })
bindCurrentUserCodingTask(task, automation, runRoot, compiler)
mkdirSync(path.join(output, 'run-input'))
for (const [n, value] of [['task.json', task], ['token-grant.json', grant], ['automation.json', automation]] as const) writeNew(path.join(output, 'run-input', n), JSON.stringify(value, null, 2) + '\n')
const runFiles = ['task.json', 'token-grant.json', 'automation.json'].map(n => { const p = pin(path.join(output, 'run-input', n)); return { path: n, bytes: p.bytes, sha256: p.sha256 } })
save('RUN_PACKAGE.json', { schema: 'causetrail.current-user.run-input-package.v1', taskId, runId, files: runFiles })
const runPackageSha = pin(path.join(output, 'RUN_PACKAGE.json')).sha256
const plan = runInputPlanSchema.parse({ schema: 'causetrail.current-user.run-plan.v2', trustModel: CURRENT_USER_TRUST,
  taskId, runId, ownerSid: basePlan.ownerSid, installationRoot, dataRoot, versionId, issuedAt, expiresAt, maximumUses: 1, automaticRetries: 0,
  purposes: ['USER_RUN_ACCEPTED_VERSION', 'USER_ADMISSION_FINALIZE', 'USER_TASK_GRANT_START', 'PAID_SUPERVISOR', 'PAID_EXECUTOR', 'INDEPENDENT_VALIDATION_CHECKPOINT_COORDINATOR'],
  limits: { tokens: 221056, supervisorRequests: 3, executorRequests: 8, durationMs: 2700000 }, packageSha256: runPackageSha })
save('RUN_PLAN.json', plan); const planSha = pin(path.join(output, 'RUN_PLAN.json')).sha256
const manifest = runInputManifestSchema.parse({ schema: 'causetrail.current-user.run-input.v1', trustModel: CURRENT_USER_TRUST,
  controllerVersionId: versionId, controllerPackageSha256: codePackageSha, taskId, runId, ownerSid: basePlan.ownerSid,
  runPlanFile: 'RUN_PLAN.json', runPlanSha256: planSha, runPackageFile: 'RUN_PACKAGE.json', runPackageSha256: runPackageSha,
  modelProviders: roles, executorProxyContract: { mode: 'HTTP_CONNECT', proxyUrl: 'http://127.0.0.1:7897', targetAuthority: 'www.codex2api.com:443', directFallback: false },
  tokenBudget: 221056, requestBudget: { supervisor: 3, executor: 8 }, timeoutBudget: { runMs: 2700000, modelRequestMs: 300000, toolMs: 120000, validatorMs: 300000 },
  automationPolicy: automation, credentialReferences: { SUPERVISOR: 'env:MINICODE_SUPERVISOR_API_KEY', EXECUTOR: 'env:MINICODE_EXECUTOR_API_KEY' },
  admissionTaskGrant: { taskDigest: sha256Canonical(task), tokenGrantDigest: sha256Canonical(grant), automationDigest: sha256Canonical(automation),
    installationDigest: spec.installationDigest, imageId: automation.imageId, testManifestDigest: automation.testManifestDigest,
    admissionPurpose: 'USER_ADMISSION_FINALIZE', taskPurpose: 'USER_TASK_GRANT_START', maximumCandidates: 1, automaticRetries: 0 }, maximumUses: 1, automaticRetries: 0 })
save('RUN_INPUT_MANIFEST.json', manifest); const manifestSha = pin(path.join(output, 'RUN_INPUT_MANIFEST.json')).sha256
writeNew(path.join(output, 'Capture-Run.mjs'), regularBytes(path.join(source, 'scripts/capture-current-user-run.mjs')))
const captureSha = pin(path.join(output, 'Capture-Run.mjs')).sha256
const q = (x: string) => "'" + x.replaceAll("'", "''") + "'"
const approval = `AUTHORIZE_USER_VERSION_AND_RUN ${installPlanSha} ${codePackageSha} ${manifestSha} ${planSha} ${runPackageSha}`
const command = `param([Parameter(Mandatory=$true)][string]$OwnerConfirmation)\n$ErrorActionPreference='Stop'\n$root=${q(output)}\nif($OwnerConfirmation -cne ${q(approval)}){throw 'USER_CONSOLIDATED_OWNER_APPROVAL_REQUIRED'}\nif($env:NODE_OPTIONS -or $env:NODE_PATH -or $env:NODE_TLS_REJECT_UNAUTHORIZED -eq '0'){throw 'USER_NATIVE_RUNTIME_REQUIRED'}\nfunction Read-FixedSha([string]$file){$s=[IO.File]::Open($file,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read);$h=[Security.Cryptography.SHA256]::Create();try{return ([BitConverter]::ToString($h.ComputeHash($s))).Replace('-','').ToLowerInvariant()}finally{$h.Dispose();$s.Dispose()}}\nfunction Assert-Fixed([string]$file,[string]$hash){if((Read-FixedSha $file) -cne $hash){throw 'USER_COMMAND_FIXED_HASH_MISMATCH'}}\n` +
  [[path.join(candidate, 'node.exe'), files.find(p => p.path === 'node.exe')!.sha256], [path.join(candidate, 'controller.mjs'), files.find(p => p.path === 'controller.mjs')!.sha256],
    [path.join(output, 'Capture-Run.mjs'), captureSha], [path.join(output, 'CONTROLLER_PACKAGE.json'), codePackageSha], [path.join(output, 'VERSION_INSTALL_PLAN.json'), installPlanSha],
    [path.join(output, 'RUN_INPUT_MANIFEST.json'), manifestSha], [path.join(output, 'RUN_PLAN.json'), planSha], [path.join(output, 'RUN_PACKAGE.json'), runPackageSha]]
    .map(([p, h]) => `Assert-Fixed ${q(p)} ${q(h)}\n`).join('') +
  `$node=${q(path.join(candidate, 'node.exe'))}\n$entry=${q(path.join(candidate, 'controller.mjs'))}\n$capture=${q(path.join(output, 'Capture-Run.mjs'))}\n$package=${q(path.join(output, 'CONTROLLER_PACKAGE.json'))}\n` +
  `& $node $capture $node $entry 'version-install' ${q(path.join(output, 'VERSION_INSTALL_PLAN.json'))} '${installPlanSha}' $package '${codePackageSha}' ${q(path.join(dataRoot, 'logs', 'version-capture-' + versionId))} 'AUTHORIZE_USER_VERSION ${installPlanSha} ${codePackageSha}'\n$code=$LASTEXITCODE;if($null -eq $code){exit 1};if($code -ne 0){exit $code}\n` +
  `$node=${q(path.join(installationRoot, 'node.exe'))}\n$entry=${q(path.join(installationRoot, 'controller.mjs'))}\nAssert-Fixed $node '${files.find(p => p.path === 'node.exe')!.sha256}'\nAssert-Fixed $entry '${files.find(p => p.path === 'controller.mjs')!.sha256}'\n` +
  `foreach($name in @('MINICODE_SUPERVISOR_API_KEY','MINICODE_EXECUTOR_API_KEY')){$value=[Environment]::GetEnvironmentVariable($name,'User');if($null -ne $value){[Environment]::SetEnvironmentVariable($name,$value,'Process')};$value=$null}\n` +
  `& $node $capture $node $entry 'run-input-preflight' ${q(path.join(output, 'RUN_INPUT_MANIFEST.json'))} '${manifestSha}' $package '${codePackageSha}' ${q(path.join(dataRoot, 'logs', runId, 'preflight-capture'))}\n$code=$LASTEXITCODE;if($null -eq $code){exit 1};if($code -ne 0){exit $code}\n` +
  `& $node $capture $node $entry 'run-input-launch' ${q(path.join(output, 'RUN_INPUT_MANIFEST.json'))} '${manifestSha}' $package '${codePackageSha}' ${q(path.join(dataRoot, 'logs', runId, 'launch-capture'))} 'AUTHORIZE_USER_RUN ${manifestSha} ${planSha} ${runPackageSha}'\n$code=$LASTEXITCODE;if($null -eq $code){exit 1};exit $code\n`
writeNew(path.join(output, 'COMMAND.ps1'), command)
save('OWNER_APPROVAL_REQUEST.json', { schema: 'causetrail.current-user.consolidated-request.v2', approved: false,
  status: 'DRAFT_PENDING_TARGETED_INDEPENDENT_REVIEW', taskId, runId, versionId, issuedAt, expiresAt, maximumUses: 1, automaticRetries: 0,
  confirmation: approval, versionInstallConfirmation: `AUTHORIZE_USER_VERSION ${installPlanSha} ${codePackageSha}`,
  runConfirmation: `AUTHORIZE_USER_RUN ${manifestSha} ${planSha} ${runPackageSha}`,
  files: ['CONTROLLER_PACKAGE.json', 'VERSION_INSTALL_PLAN.json', 'RUN_INPUT_MANIFEST.json', 'RUN_PLAN.json', 'RUN_PACKAGE.json', 'COMMAND.ps1', 'Capture-Run.mjs'].map(n => pin(path.join(output, n))),
  purposes: { version: installPlan.purposes, run: plan.purposes }, limits: plan.limits })
writeNew(path.join(output, 'OWNER_APPROVAL_TEXT.md'), `# CauseTrail 一次集中授权草案\n\napproved=false；待一次定向独立差异审查，当前不得执行。\n\nTask：${taskId}\nRun：${runId}\n新并行版本：${versionId}\n窗口：${issuedAt} — ${expiresAt}。仅此固定版本、此Run、一次安装及一次Run，失败/UNKNOWN立即停止，自动重试0；到期不得重放旧确认。\n\n分别请求授权：\n\n1. 用户级新并行版本安装${installationRoot}，保留7ceed与4dde旧版本；普通独立进程逐字节读回并接受。不覆盖旧版本。\n2. 使用已接受版本消费固定RUN_INPUT_MANIFEST，执行Claim前凭据/摘要/身份/代理/预算/Validator资产门禁，创建一次新的Run Claim并启动Task。\n3. 用户级Admission/FINALIZE及固定TaskGrant用途，保留旧系统授权和已消费Claim。\n4. Supervisor gpt-6.1-sol真实付费请求最多3次；Executor deepseek-v4-pro-0813最多8次；合计221056 tokens，45分钟，一个候选，不扩额，零自动重试。\n5. Trusted Host、独立Docker Validator、证据约束Checkpoint与Coordinator连续推进。\n\n双方使用同一固定task.network：HTTP_CONNECT → http://127.0.0.1:7897 → ProxyAgent；Executor目标https://www.codex2api.com/v1/responses，禁止DIRECT回退。Supervisor目标https://yunbay.xyz/v1/responses也使用此显式路由。此前只验证Executor主机CONNECT/TLS，未冒充Supervisor代理或API认证成功。不得额外付费连通性测试。\n\n两项现有User Key仅在进程内读取，不写合同/日志；不要求重输。Token估计和usage台账不是服务商强制金额上限；未知usage失败停止。用户级信任不抵御任意同SID宿主恶意进程。不可信候选由现有隔离Docker链执行，不获取宿主凭据、Docker socket、授权状态或可信测试资产。\n\n` +
  ['CONTROLLER_PACKAGE.json', 'VERSION_INSTALL_PLAN.json', 'RUN_INPUT_MANIFEST.json', 'RUN_PLAN.json', 'RUN_PACKAGE.json', 'COMMAND.ps1', 'Capture-Run.mjs'].map(n => {
    const p = pin(path.join(output, n)); return `${p.path}\n${p.bytes} bytes；SHA256 ${p.sha256}\n`
  }).join('\n') + `\n安装与Run为不同用途/不同Claim，仅在收到本完整固定范围的一次明确批准后由受信执行方连续执行内部阶段，不追加人工确认。任何失败保留首错和已消费状态。\n\n集中确认字符串（尚未授权）：\n${approval}\n`)
for (const name of ['scripts/prepare-current-user-run-input.ts', 'scripts/capture-current-user-run.mjs', 'package.json', 'package-lock.json']) buildInputs.set(path.join(source, name), pin(path.join(source, name)))
for (const p of buildInputs.values()) need(sha(regularBytes(p.path)) === p.sha256, 'USER_BUILD_SOURCE_CHANGED')
save('BUILD_PROVENANCE.json', { esbuildVersion, node: process.version, entry: 'src/multi-agent/current-user-controller-entry.ts', inputs: [...buildInputs.values()],
  metafile: compiled.metafile, externalImports: external, controller: pin(path.join(candidate, 'controller.mjs')),
  immutableAssetSource: baseVersion, candidateFiles: files, approved: false, installed: false, claimsConsumed: 0, modelsCalled: 0 })
console.log(JSON.stringify({ status: 'CANDIDATE_BUILT_NOT_INSTALLED', versionId, taskId, runId, manifestSha256: manifestSha,
  controllerPackageSha256: codePackageSha, installationRoot, candidateFiles: files.length, expiresAt }))
