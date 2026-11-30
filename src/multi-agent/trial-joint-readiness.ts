import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { TRIAL_LIMITS } from './trial-limits.js'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { JOINT_CODE_FILES, jointCodePaths } from './trial-joint-assets.js'
import { assertFormalLiveBindings } from './trial-formal-live.js'
import { parseFormalTrialGrant, readBoundedTrialConsent, type FormalTrialGrant } from './trial-live-consent.js'
import { isTokenTrialGrant } from './trial-token-contract.js'
import type { TrialTask } from './real-model-coding-trial-v1.js'
import type { NativeCandidateDeployment } from './trial-native-candidate.js'

export const JOINT_STAGE_LIMITS = Object.freeze({
  localPreflightMs: 40000, supervisorMs: TRIAL_LIMITS.timeoutMs, executorMs: TRIAL_LIMITS.timeoutMs,
  candidateReviewMs: 30 * 60 * 1000, hostLeaseMs: 60000, checkerMs: 5000,
  workerSessionMs: 25000, workerCleanupMs: 10000, finalizationMs: 15000,
})

export type JointDeploymentFile = Readonly<{
  role: 'CONTROLLER_PRIVATE' | 'WORKER_RUNTIME' | 'OFFLINE_TOOL'
  source: string; target: string; sha256: string; bytes: number
}>
export type JointDeploymentManifest = Readonly<{
  protocol: 'minicode-joint-deployment-v1'
  node: Readonly<{ source: string; target: string; sha256: string; controllerVersion: string; fileVersion: 'NOT_VERIFIED' }>
  sourceRoot: string
  files: readonly JointDeploymentFile[]
  deployment: 'NOT_VERIFIED'
}>

async function regularFile(file: string, limit: number): Promise<Buffer> {
  if (!path.isAbsolute(file)) throw new Error('TRIAL_JOINT_ABSOLUTE_PATH_REQUIRED')
  let current = path.parse(file).root
  for (const part of path.relative(current, file).split(path.sep)) {
    current = path.join(current, part)
    const stat = await lstat(current)
    if (stat.isSymbolicLink()) throw new Error('TRIAL_JOINT_LINK_REJECTED')
  }
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > limit || await realpath(file) !== file) throw new Error('TRIAL_JOINT_FILE_REJECTED')
  const bytes = await readFile(file)
  const after = await lstat(file)
  if (bytes.length > limit || stat.size !== bytes.length || stat.mtimeMs !== after.mtimeMs || stat.ino !== after.ino) {
    throw new Error('TRIAL_JOINT_FILE_CHANGED')
  }
  return bytes
}

function relativeCodeFile(value: string): void {
  if (typeof value !== 'string' || !(/^(src|scripts|test|node_modules)\/[A-Za-z0-9_@./+-]+\.(?:ts|mts|cts|js|mjs|cjs|json|exe|cs|ps1)$/.test(value)
      || /^(?:package(?:-lock)?|tsconfig)\.json$/.test(value))
    || value.split('/').some(part => part === '..' || part === '.' || !part)
    || /(?:credential|secret|private-key|api-key|password|authorization)[^/]*\.json$/i.test(value)) {
    throw new Error('TRIAL_JOINT_SOURCE_SCOPE_REJECTED')
  }
}

function validateTarget(file: Pick<JointDeploymentFile, 'role' | 'target'>): void {
  const directory = { CONTROLLER_PRIVATE: 'controller', WORKER_RUNTIME: 'worker-runtime', OFFLINE_TOOL: 'offline-tool' }[file.role]
  if (!directory || typeof file.target !== 'string' || !file.target.startsWith(directory + '/')
    || !/^[A-Za-z0-9_@./+-]+$/.test(file.target) || file.target.split('/').some(part => !part || part === '..' || part === '.')) {
    throw new Error('TRIAL_JOINT_TARGET_SCOPE_REJECTED')
  }
}

export async function createJointDeploymentManifest(options: Readonly<{
  sourceRoot: string; nodeSource: string; nodeTarget: string
  files: readonly Pick<JointDeploymentFile, 'role' | 'source' | 'target'>[]
}>): Promise<JointDeploymentManifest> {
  if (!path.isAbsolute(options.sourceRoot) || path.resolve(options.sourceRoot) !== options.sourceRoot
    || !path.isAbsolute(options.nodeTarget) || path.resolve(options.nodeTarget) !== options.nodeTarget
    || options.files.length < 1 || options.files.length > 2048) throw new Error('TRIAL_JOINT_MANIFEST_REJECTED')
  const sources = new Set<string>(), targets = new Set<string>()
  const files: JointDeploymentFile[] = []
  let total = 0
  for (const file of options.files) {
    relativeCodeFile(file.source); validateTarget(file)
    if (sources.has(file.source) || targets.has(file.target.toLowerCase())) throw new Error('TRIAL_JOINT_DUPLICATE_FILE')
    sources.add(file.source); targets.add(file.target.toLowerCase())
    const bytes = await regularFile(path.join(options.sourceRoot, file.source), 32 * 1024 * 1024)
    total += bytes.length
    if (total > 128 * 1024 * 1024) throw new Error('TRIAL_JOINT_MANIFEST_SIZE_REJECTED')
    files.push(Object.freeze({ ...file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }))
  }
  const node = await regularFile(options.nodeSource, 128 * 1024 * 1024)
  return Object.freeze({ protocol: 'minicode-joint-deployment-v1', sourceRoot: options.sourceRoot,
    node: Object.freeze({ source: options.nodeSource, target: options.nodeTarget,
      sha256: createHash('sha256').update(node).digest('hex'), controllerVersion: process.version, fileVersion: 'NOT_VERIFIED' }),
    files: Object.freeze(files), deployment: 'NOT_VERIFIED' })
}

export async function inspectJointDeployment(manifest: JointDeploymentManifest, expectedDigest: string,
  paths: Readonly<{ controllerNode: string; hostNode: string; workerNode: string }>) {
  if (!manifest || manifest.protocol !== 'minicode-joint-deployment-v1' || manifest.deployment !== 'NOT_VERIFIED'
    || sha256Canonical(manifest) !== expectedDigest) throw new Error('TRIAL_JOINT_MANIFEST_DIGEST_REJECTED')
  if (![paths.controllerNode, paths.hostNode, paths.workerNode].every(value =>
    path.isAbsolute(value) && value === manifest.node.target) || process.execPath !== paths.controllerNode) {
    throw new Error('TRIAL_JOINT_NODE_PATH_MISMATCH')
  }
  const observed = await createJointDeploymentManifest({ sourceRoot: manifest.sourceRoot,
    nodeSource: manifest.node.source, nodeTarget: manifest.node.target, files: manifest.files })
  if (sha256Canonical(observed) !== expectedDigest) throw new Error('TRIAL_JOINT_SOURCE_CHANGED')
  if (createHash('sha256').update(await regularFile(paths.controllerNode, 128 * 1024 * 1024)).digest('hex') !== manifest.node.sha256) {
    throw new Error('TRIAL_JOINT_NODE_DIGEST_REJECTED')
  }
  return Object.freeze({ status: 'CONTENT_VERIFIED_DEPLOYMENT_NOT_VERIFIED' as const,
    manifestDigest: expectedDigest, acl: 'NOT_VERIFIED' as const, processIdentity: 'NOT_VERIFIED' as const,
    moduleGraphCompleteness: 'NOT_VERIFIED' as const, liveEnabled: false as const,
    reason: 'TRUSTED_DEPLOYMENT_AND_PROCESS_SUPERVISOR_REQUIRED', stages: JOINT_STAGE_LIMITS })
}

export function inspectJointLiveReadiness() {
  const blockers = Object.freeze([
    Object.freeze({ code: 'TRUSTED_JOINT_DEPLOYMENT_REQUIRED', boundary: 'BEFORE_MODEL_REQUEST',
      source: 'trial-joint-readiness.ts:inspectJointDeployment',
      required: 'Current fixed Controller/Host/Worker assets, Owner/DACL, reparse protection and external Controller identity; a content manifest is not deployment authority.' }),
    Object.freeze({ code: 'CURRENT_TOKEN_V2_AUTHORIZATION_REQUIRED', boundary: 'BEFORE_MODEL_REQUEST',
      source: 'trial-live-consent.ts:confirmBoundedTrialInTerminal; real-model-coding-trial-v1.ts:fetchImpl',
      required: 'Current protected token v2 grant, separately reviewed endpoint context/output/usage mapping, pinned extension public key, supported protected maintenance policy and explicit human paid-call approval. Token estimates are not a monetary cap; TEST_ONLY v1 cannot authorize v2.' }),
    Object.freeze({ code: 'CURRENT_TASK_HUMAN_AND_PROVIDER_AUTHORIZATION_REQUIRED', boundary: 'BEFORE_MODEL_REQUEST',
      source: 'same-process-trial-launcher.ts:runSameProcessLiveTrial; trial-coding-application-session.ts:prepareTrialCodingSession',
      required: 'Fresh Task/Run provider/model/request/token/time authorization and explicit human CandidateApproval/Checkpoint policy. No historical consent, injected fixture or auto-approval may grant LIVE access.' }),
  ] as const)
  const completionObligations = Object.freeze([
    Object.freeze({ code: 'CURRENT_CANDIDATE_EXTERNAL_TOKEN_AND_EXECUTION', boundary: 'AFTER_CANDIDATE_EXECUTION',
      source: 'trusted-candidate-execution.ts; trial-native-candidate.ts', required: 'Current SID1036 external Token, PID/creation time, Job, integrity, current source/Runner/snapshot, normal exit and cleanup; never historical Run8.' }),
    Object.freeze({ code: 'CURRENT_AUTHENTICATED_VALIDATOR_AND_ACCEPTANCE', boundary: 'BEFORE_COMPLETION',
      source: 'trial-windows-validator-gate.ts; independent-coding-validator-v1.ts', required: 'Current SID1034 authenticated delivery of FORMAL_WINDOWS_JOINT_V1 over the signed artifact digest, current-file validation and one-shot authority consumption; never historical B.' }),
    Object.freeze({ code: 'EXPLICIT_CHECKPOINT_AND_COORDINATOR', boundary: 'BEFORE_COMPLETION',
      source: 'trial-coding-application-session.ts; coding-v2-completion-adapter.ts', required: 'Explicit successful human decision, current Acceptance and existing Coordinator completion authority. Missing, rejected or exceptional decisions cannot complete.' }),
  ] as const)
  return Object.freeze({ ready: false as const, status: 'NOT_VERIFIED' as const,
    assessment: 'SOURCE_CONTRACT_ONLY_NOT_WINDOWS_ATTESTATION' as const,
    liveEnabled: false as const, blockers, preExecution: blockers, completionObligations })
}

export type JointDeploymentProof = Readonly<{ kind: 'WINDOWS_JOINT_DEPLOYMENT_PROOF' }>
type JointConfiguration = { protocol: 'formal-joint-controller-v1' | 'formal-joint-controller-v2'; sessionRoot: string; deploymentDigest: string;
  feeGrant?: FormalTrialGrant; humanPolicy: 'EXPLICIT_TERMINAL_EACH_CHECKPOINT'; maximumRuns: 1;
  testOnly?: { mode: 'WINDOWS_JOINT_TEST_ONLY_V1'; candidateSource: string; candidateSha256: string;
    snapshotSha256: string; issuedAt: string; expiresAt: string; maxPaidRequests: 0 } }
type JointProofState = { configuration: JointConfiguration; task: TrialTask; deployment: NativeCandidateDeployment;
  root: string; controller: { pid: number; sid: string; createdAt: string }; admitted: boolean }
const deploymentProofs = new WeakMap<object, JointProofState>()
export type JointLiveAdmission = Readonly<{ kind: 'FORMAL_JOINT_LIVE_ADMISSION' }>
const jointAdmissions = new WeakMap<object, { proof: JointDeploymentProof; budget: unknown; taskDigest: string }>()

export function assertJointLiveAdmissionOrigin(value: JointLiveAdmission | undefined): void {
  const state = value && jointAdmissions.get(value)
  if (!state) throw new Error('TRIAL_JOINT_ADMISSION_CAPABILITY_REQUIRED')
  readJointDeploymentProof(state.proof)
}

export function readJointDeploymentProof(proof: JointDeploymentProof) {
  const state = proof && deploymentProofs.get(proof)
  if (!state || state.controller.pid !== process.pid) throw new Error('TRIAL_JOINT_DEPLOYMENT_CAPABILITY_REQUIRED')
  if (state.deployment.executionMode === 'WINDOWS_JOINT_TEST_ONLY_V1') {
    const test = state.configuration.testOnly
    if (!test || state.configuration.feeGrant || Date.now() < Date.parse(test.issuedAt)
      || Date.now() >= Date.parse(test.expiresAt)) throw new Error('TRIAL_JOINT_TEST_ONLY_AUTHORIZATION_REJECTED')
  } else parseFormalTrialGrant(state.configuration.feeGrant, state.task)
  return structuredClone(state)
}

export function consumeJointTestOnlyDeployment(proof: JointDeploymentProof) {
  const state = readJointDeploymentProof(proof)
  if (state.deployment.executionMode !== 'WINDOWS_JOINT_TEST_ONLY_V1' || !state.configuration.testOnly || state.admitted) {
    throw new Error('TRIAL_JOINT_TEST_ONLY_CAPABILITY_REQUIRED')
  }
  deploymentProofs.get(proof)!.admitted = true
  return state
}

export const JOINT_DEPLOYMENT_PROBE = `$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$inputData=[Console]::In.ReadToEnd()|ConvertFrom-Json
$trusted=@('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
foreach($pin in $inputData.pins){
  $file=$pin.path
  $item=Get-Item -LiteralPath $file -Force
  if($item.PSIsContainer -or $item.Length -ne $pin.bytes -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine $pin.sha256){throw 'DEPLOYMENT_PIN_REJECTED'}
  $cursor=$file
  while($cursor){
    if((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'DEPLOYMENT_REPARSE_REJECTED'}
    if($cursor -eq 'C:\\Program Files' -or $cursor.StartsWith('C:\\Program Files\\',[StringComparison]::OrdinalIgnoreCase)){
      $acl=Get-Acl -LiteralPath $cursor
      if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted){throw 'DEPLOYMENT_OWNER_REJECTED'}
      foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
        if($rule.AccessControlType -eq 'Allow' -and -not($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and ([int]$rule.FileSystemRights -band 0x000D0156) -ne 0 -and $rule.IdentityReference.Value -notin $trusted){throw 'DEPLOYMENT_WRITER_REJECTED'}
      }
    }
    $cursor=[IO.Path]::GetDirectoryName($cursor)
  }
}
$mutableTrusted=$trusted+@('S-1-5-21-4275230604-61085315-700931950-1035')
foreach($directory in $inputData.mutableDirectories){
  $cursor=$directory
  while($cursor){
    $item=Get-Item -LiteralPath $cursor -Force
    if(-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'DEPLOYMENT_CONTROL_PATH_REJECTED'}
    $acl=Get-Acl -LiteralPath $cursor
    if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted){throw 'DEPLOYMENT_CONTROL_OWNER_REJECTED'}
    foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
      if($rule.AccessControlType -eq 'Allow' -and -not($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and ([int]$rule.FileSystemRights -band 0x000D0156) -ne 0 -and $rule.IdentityReference.Value -notin $mutableTrusted){throw 'DEPLOYMENT_CONTROL_WRITER_REJECTED'}
    }
    if($cursor -eq 'C:\\Program Files'){break}
    $cursor=[IO.Path]::GetDirectoryName($cursor)
  }
}
Add-Type -LiteralPath $inputData.nativeSource
$controller=[Diagnostics.Process]::GetProcessById($inputData.controllerPid)
try{
  $token=[MiniCodeT2Job]::Token($controller.Handle)
  $cim=Get-CimInstance Win32_Process -Filter ('ProcessId='+$inputData.controllerPid)
  if($token[0] -cne 'S-1-5-21-4275230604-61085315-700931950-1035' -or $token[1] -cne '0' -or $token[2] -cne 'S-1-16-8192' -or $controller.MainModule.FileName -cne $inputData.node -or $cim.CommandLine -cne ('"'+$inputData.node+'" "'+$inputData.controller+'"')){throw 'DEPLOYMENT_CONTROLLER_TOKEN_REJECTED'}
  [Console]::Out.Write((@{pid=$controller.Id;sid=$token[0];createdAt=$controller.StartTime.ToUniversalTime().ToString('o')}|ConvertTo-Json -Compress))
}finally{$controller.Dispose()}`

export async function verifyJointControllerDeployment(): Promise<JointDeploymentProof> {
  const filename = fileURLToPath(import.meta.url), root = path.resolve(path.dirname(filename), '../../..')
  const paths = jointCodePaths(root)
  if (process.platform !== 'win32' || filename !== paths.controller || process.execPath !== paths.node
    || process.argv.length !== 2 || process.argv[1] !== paths.controller) throw new Error('TRIAL_JOINT_PROTECTED_ENTRY_REQUIRED')
  const code = path.join(root, 'code'), manifestPath = path.join(code, 'assets.json')
  const manifestBytes = await regularFile(manifestPath, 65536)
  const deployment = JSON.parse(manifestBytes.toString('utf8')) as NativeCandidateDeployment
  if (!['FORMAL_WINDOWS_JOINT_V1', 'WINDOWS_JOINT_TEST_ONLY_V1'].includes(deployment.executionMode) || deployment.layout !== 'JOINT_CODE_V1'
    || deployment.versionRoot !== root || deployment.files.length !== JOINT_CODE_FILES.length
    || new Set(deployment.files.map(file => file.path)).size !== JOINT_CODE_FILES.length
    || deployment.files.some(file => !JOINT_CODE_FILES.includes(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !Number.isSafeInteger(file.length) || file.length < 1 || file.length > 128 * 1024 * 1024)
    || !/^[A-Za-z0-9_-]{1,100}$/.test(deployment.runId)) throw new Error('TRIAL_JOINT_MANIFEST_REJECTED')
  const configPath = path.join(code, 'joint-authorization.json'), configBytes = await regularFile(configPath, 65536)
  const config = z.object({ protocol: z.enum(['formal-joint-controller-v1', 'formal-joint-controller-v2']), sessionRoot: z.string(),
    deploymentDigest: z.string().regex(/^[a-f0-9]{64}$/), feeGrant: z.unknown().optional(),
    testOnly: z.object({ mode: z.literal('WINDOWS_JOINT_TEST_ONLY_V1'), candidateSource: z.string().min(1).max(65536),
      candidateSha256: z.string().regex(/^[a-f0-9]{64}$/), snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
      issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), maxPaidRequests: z.literal(0) }).strict().optional(),
    humanPolicy: z.literal('EXPLICIT_TERMINAL_EACH_CHECKPOINT'), maximumRuns: z.literal(1) }).strict().parse(JSON.parse(configBytes.toString('utf8')))
  if (config.deploymentDigest !== sha256Canonical(deployment)
    || config.sessionRoot !== path.join(root, 'control', deployment.runId, 'session')) throw new Error('TRIAL_JOINT_CONFIGURATION_REJECTED')
  const task = JSON.parse((await regularFile(path.join(config.sessionRoot, 'task.json'), 131072)).toString('utf8')) as TrialTask
  const test = config.testOnly
  if ((deployment.executionMode === 'WINDOWS_JOINT_TEST_ONLY_V1') !== !!test
    || (test && config.feeGrant !== undefined)) throw new Error('TRIAL_JOINT_MODE_REJECTED')
  const feeGrant = test ? undefined : parseFormalTrialGrant(config.feeGrant, task)
  const tokenMode = isTokenTrialGrant(feeGrant)
  if ((config.protocol === 'formal-joint-controller-v2') !== tokenMode || (!!task.runBudgetMode !== tokenMode)) throw new Error('TRIAL_JOINT_V1_V2_MODE_REJECTED')
  if (feeGrant) assertFormalLiveBindings(task, root, feeGrant)
  if (sha256Canonical(task) !== deployment.taskDigest || task.taskId !== deployment.taskId || task.runId !== deployment.runId
    || task.responsesStreaming === true || task.modelTimeoutMs !== (tokenMode ? feeGrant.limits.maxModelRequestDurationMs : TRIAL_LIMITS.timeoutMs)) throw new Error('TRIAL_JOINT_TASK_REJECTED')
  const pin = (filename: string, bytes: Buffer) => ({ path: filename, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  const pins = [pin(manifestPath, manifestBytes), pin(configPath, configBytes)]
  if (test) {
    const runner = await regularFile(path.join(config.sessionRoot, 'workspace/check.mjs'), 131072)
    if (Date.now() < Date.parse(test.issuedAt) || Date.now() >= Date.parse(test.expiresAt)
      || Date.parse(test.expiresAt) - Date.parse(test.issuedAt) > 24 * 60 * 60 * 1000
      || createHash('sha256').update(test.candidateSource).digest('hex') !== test.candidateSha256
      || sha256Canonical({ [deployment.sourceFile]: test.candidateSource, 'check.mjs': runner.toString('utf8') }) !== test.snapshotSha256
      || createHash('sha256').update(runner).digest('hex') !== task.runnerSha256) throw new Error('TRIAL_JOINT_TEST_ONLY_INPUT_REJECTED')
  }
  for (const file of deployment.files) {
    const filename = path.join(code, file.path), bytes = await regularFile(filename, 128 * 1024 * 1024)
    const observed = pin(filename, bytes)
    if (observed.bytes !== file.length || observed.sha256 !== file.sha256) throw new Error('TRIAL_JOINT_ASSET_REJECTED')
    pins.push(observed)
  }
  const legacyFee = feeGrant && !isTokenTrialGrant(feeGrant) ? feeGrant : undefined
  for (const role of legacyFee ? ['SUPERVISOR', 'EXECUTOR'] as const : []) {
    const file = path.join(code, `billing-${role.toLowerCase()}.json`), bytes = await regularFile(file, 65536)
    const observed = pin(file, bytes)
    if (observed.sha256 !== legacyFee!.roles[role].evidenceSha256
      || sha256Canonical(JSON.parse(bytes.toString('utf8'))) !== sha256Canonical(legacyFee!.roles[role].billing)) throw new Error('TRIAL_JOINT_BILLING_EVIDENCE_REJECTED')
    pins.push(observed)
  }
  const raw = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(JOINT_DEPLOYMENT_PROBE, 'utf16le').toString('base64')],
    { input: JSON.stringify({ pins, node: paths.node, controller: paths.controller, controllerPid: process.pid,
      mutableDirectories: [path.join(root, 'control', deployment.runId), config.sessionRoot, path.join(root, 'evidence')],
      nativeSource: path.join(code, 'scripts/t2-owned-process-native.cs') }), encoding: 'utf8', windowsHide: true,
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', TEMP: process.env.TEMP, TMP: process.env.TMP },
      timeout: 15000, maxBuffer: 16384 })
  const controller = z.object({ pid: z.literal(process.pid), sid: z.literal('S-1-5-21-4275230604-61085315-700931950-1035'), createdAt: z.string().datetime({ offset: true }) }).strict().parse(JSON.parse(raw))
  const proof = Object.freeze({ kind: 'WINDOWS_JOINT_DEPLOYMENT_PROOF' as const })
  deploymentProofs.set(proof, { root, deployment, task, configuration: { ...config, feeGrant }, controller, admitted: false })
  return proof
}

export function assertJointLiveReady(input?: Readonly<{ deployment: JointDeploymentProof; budget: unknown }>): JointLiveAdmission {
  try {
    if (!input) throw new Error('MISSING')
    const state = readJointDeploymentProof(input.deployment)
    if (state.deployment.executionMode !== 'FORMAL_WINDOWS_JOINT_V1' || state.configuration.testOnly) throw new Error('TEST_ONLY_NOT_LIVE')
    const budget = readBoundedTrialConsent(input.budget, state.task, 'LIVE')
    if (state.admitted || budget.root !== state.configuration.sessionRoot
      || sha256Canonical(budget.grant) !== sha256Canonical(state.configuration.feeGrant)) throw new Error('MISMATCH')
    deploymentProofs.get(input.deployment)!.admitted = true
    const admission = Object.freeze({ kind: 'FORMAL_JOINT_LIVE_ADMISSION' as const })
    jointAdmissions.set(admission, { proof: input.deployment, budget: input.budget, taskDigest: sha256Canonical(state.task) })
    return admission
  } catch {
    throw Object.assign(new Error('TRIAL_JOINT_TRUSTED_DEPLOYMENT_AND_SUPERVISOR_NOT_VERIFIED'), { readiness: inspectJointLiveReadiness() })
  }
}

export function assertJointLiveAdmission(value: JointLiveAdmission | undefined, task: TrialTask, budget: unknown): void {
  const state = value && jointAdmissions.get(value)
  if (!state || state.budget !== budget || state.taskDigest !== sha256Canonical(task)) throw new Error('TRIAL_JOINT_ADMISSION_CAPABILITY_REQUIRED')
  readJointDeploymentProof(state.proof); readBoundedTrialConsent(budget, task, 'LIVE')
}
