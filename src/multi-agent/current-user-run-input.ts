import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { currentUserPlanSchema, CURRENT_USER_TRUST, need, regularBytes, sha, writeNew } from './current-user-authority.js'
import { assertRecordedUserGrant, grantReceiptSchema, userGrantScopeDigest, versionGrantScope } from './current-user-grant.js'
import type { ControllerInstallation } from './controller-installation.js'
import { currentUserRunAutomationSchema } from './docker-joint-run-policy.js'
import { CURRENT_USER_TOKEN_LIMITS, parseTokenTrialGrant, tokenGrantSchema } from './trial-token-contract.js'
import { parseTrialNetwork } from './trial-network-route.js'
import { CONFIRMED_TRIAL_PROVIDERS } from './trial-provider-endpoints.js'
import { createDockerTTLDevelopmentRunner } from './real-model-coding-trial-task.js'
import { prepareDockerTTLValidatorAssets } from './ttl-validator-assets.js'
import { createGenericTSDevelopmentRunner, genericTSProjectSchema, prepareDockerGenericTSValidatorAssets } from './generic-ts-validator.js'
import { candidateContentSha, validateTrialProjectPaths } from './real-model-coding-trial-v1.js'
import { inspectWindowsLinuxDockerWorkerDeployment, type WindowsLinuxDockerWorkerDeployment } from '../execution/windows-linux-docker-bridge.js'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
const filePin = z.object({ path: z.string().regex(/^[A-Za-z0-9_./-]+$/), bytes: z.number().int().positive().max(128 * 1024 * 1024), sha256: digest }).strict()
export const versionPackageSchema = z.object({ schema: z.literal('causetrail.current-user.package.v1'), versionId: id,
  files: z.array(filePin).min(1).max(32), installationDigest: digest }).strict()
export type VersionPackage = z.infer<typeof versionPackageSchema>
const currentRunTokenLimit = z.union([z.literal(CURRENT_USER_TOKEN_LIMITS.strict), z.literal(CURRENT_USER_TOKEN_LIMITS.warnOnRequestOverrun)])
export const runInputPlanSchema = currentUserPlanSchema.extend({ schema: z.literal('causetrail.current-user.run-plan.v2'),
  limits: currentUserPlanSchema.shape.limits.extend({ tokens: currentRunTokenLimit }),
  purposes: z.tuple([z.literal('USER_RUN_ACCEPTED_VERSION'), z.literal('USER_ADMISSION_FINALIZE'), z.literal('USER_TASK_GRANT_START'),
    z.literal('PAID_SUPERVISOR'), z.literal('PAID_EXECUTOR'), z.literal('INDEPENDENT_VALIDATION_CHECKPOINT_COORDINATOR')]) }).strict()
export const versionInstallPlanSchema = currentUserPlanSchema.pick({ trustModel: true, ownerSid: true, installationRoot: true,
  dataRoot: true, versionId: true, issuedAt: true, expiresAt: true, maximumUses: true, automaticRetries: true }).extend({
  schema: z.literal('causetrail.current-user.version-install.v1'), controllerPackageSha256: digest,
  purposes: z.tuple([z.literal('USER_VERSION_INSTALL'), z.literal('USER_VERSION_INDEPENDENT_ACCEPT')]) }).strict()
export const runInputPackageSchema = z.object({ schema: z.literal('causetrail.current-user.run-input-package.v1'),
  taskId: id, runId: z.string().regex(/^[a-f0-9]{32}$/), files: z.array(filePin).length(3) }).strict()
const proxySchema = z.object({ mode: z.literal('HTTP_CONNECT'), proxyUrl: z.literal('http://127.0.0.1:7897'),
  targetAuthority: z.literal('www.codex2api.com:443'), directFallback: z.literal(false) }).strict()
export const runInputManifestSchema = z.object({ schema: z.literal('causetrail.current-user.run-input.v1'),
  trustModel: z.literal(CURRENT_USER_TRUST), controllerVersionId: id, controllerPackageSha256: digest,
  taskId: id, runId: z.string().regex(/^[a-f0-9]{32}$/), ownerSid: currentUserPlanSchema.shape.ownerSid,
  runPlanFile: z.literal('RUN_PLAN.json'), runPlanSha256: digest,
  runPackageFile: z.literal('RUN_PACKAGE.json'), runPackageSha256: digest,
  modelProviders: tokenGrantSchema.shape.roles, executorProxyContract: proxySchema,
  tokenBudget: currentRunTokenLimit, requestBudget: z.object({ supervisor: z.literal(3), executor: z.literal(8) }).strict(),
  timeoutBudget: z.object({ runMs: z.literal(2700000), modelRequestMs: z.literal(300000),
    toolMs: z.literal(120000), validatorMs: z.literal(300000) }).strict(),
  automationPolicy: currentUserRunAutomationSchema,
  credentialReferences: z.object({ SUPERVISOR: z.literal('env:MINICODE_SUPERVISOR_API_KEY'),
    EXECUTOR: z.literal('env:MINICODE_EXECUTOR_API_KEY') }).strict(),
  admissionTaskGrant: z.object({ taskDigest: digest, tokenGrantDigest: digest, automationDigest: digest,
    installationDigest: digest, imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/), testManifestDigest: digest,
    admissionPurpose: z.literal('USER_ADMISSION_FINALIZE'), taskPurpose: z.literal('USER_TASK_GRANT_START'),
    maximumCandidates: z.literal(1), automaticRetries: z.literal(0) }).strict(),
  maximumUses: z.literal(1), automaticRetries: z.literal(0) }).strict()
export type RunInputManifest = z.infer<typeof runInputManifestSchema>
export type RunInputIdentity = Readonly<{ sid: string; integrityRid: number; pid?: number }>
type Runtime = Readonly<{ localAppData: string; identity: () => RunInputIdentity; now?: () => number }>
const acceptanceSchema = z.object({ schema: z.literal('causetrail.current-user.version-acceptance.v1'),
  status: z.literal('USER_VERSION_READBACK_ACCEPTED'), ownerSid: currentUserPlanSchema.shape.ownerSid,
  versionId: id, installationRoot: z.string(), controllerPackageSha256: digest, installationDigest: digest,
  inspectorPid: z.number().int().positive(), inspectorIdentity: z.object({ sid: z.string(), integrityRid: z.literal(8192),
    pid: z.number().int().positive(), sessionId: z.literal(1).optional(), administrator: z.literal(false).optional() }).strict(),
  acceptedAt: z.string().datetime(), grantProof: z.object({ install: grantReceiptSchema, finalize: grantReceiptSchema,
    installPlanSha256: digest, inspectorEvidenceSha256: digest }).strict().optional() }).strict()
const absolutePin = z.object({ path: z.string().min(1), sha256: digest }).strict()
export const runAuthorizationBindingSchema = z.object({ schema: z.literal('causetrail.current-user.run-authorization-binding.v1'),
  taskId: id, runId: z.string().regex(/^[a-f0-9]{32}$/), attemptId: id,
  manifestSha256: digest, controllerPackageSha256: digest, predecessor: absolutePin.nullable(),
  guardian: absolutePin, sessionConfig: absolutePin, sessionDirectory: z.string().min(1),
  observer: z.object({ sessionModule: absolutePin, captureModule: absolutePin, verifierModule: absolutePin,
    windowsBinary: absolutePin, windowsDirectory: z.string().min(1), workingDirectory: z.string().min(1) }).strict(),
  fixedAssets: z.array(absolutePin).min(1).max(48) }).strict()
export type RunAuthorizationBinding = z.infer<typeof runAuthorizationBindingSchema>
export const currentUserRunTaskSchema = z.object({ taskId: id, runId: z.string().regex(/^[a-f0-9]{32}$/), objective: z.string().min(1).max(2048),
  requirements: z.array(z.string().min(1).max(4096)).min(1).max(32), initialSource: z.string().max(32768), sourcePath: z.string(),
  runnerPath: z.string(), runnerSha256: digest, network: z.object({ mode: z.literal('HTTP_CONNECT'), proxyUrl: z.literal('http://127.0.0.1:7897') }).strict(),
  modelTimeoutMs: z.literal(300000), responsesStreaming: z.literal(false), runBudgetMode: z.literal('TOKEN_V2'),
  manifest: z.array(z.string()).min(1).max(9).optional(), initialFiles: z.record(z.string(), z.string().max(32768)).optional(),
  project: genericTSProjectSchema.optional() }).strict()

export function bindCurrentUserCodingTask(task: z.infer<typeof currentUserRunTaskSchema>, policy: z.infer<typeof currentUserRunAutomationSchema>,
  runRoot: string, compiler: string) {
  const workspace = path.join(runRoot, 'workspace')
  need(task.taskId === policy.taskId && task.runId === policy.runId && task.runnerPath === path.join(workspace, 'check.mjs'),
    'USER_RUN_INPUT_TASK_AUTOMATION_MISMATCH')
  if (policy.schema === 'causetrail.current-user.project-automation.v1') {
    need(task.project && task.manifest && task.initialFiles, 'USER_RUN_INPUT_PROJECT_REQUIRED')
    const initialFiles = task.initialFiles
    const manifest = validateTrialProjectPaths(task.manifest)
    need(sha256Canonical(manifest) === sha256Canonical(policy.projectManifest)
      && Object.keys(initialFiles).length === manifest.length && manifest.every(file => Object.hasOwn(initialFiles, file)
        && Buffer.byteLength(initialFiles[file]) <= 32768 && !initialFiles[file].includes('\0'))
      && task.sourcePath === path.join(workspace, task.project.entry) && policy.candidatePath === task.project.entry
      && task.initialSource === task.initialFiles[task.project.entry]
      && policy.initialSha256 === candidateContentSha('', task.initialFiles)
      && policy.behaviorChecks === task.project.cases.length, 'USER_RUN_INPUT_PROJECT_BINDING_REJECTED')
    const runner = createGenericTSDevelopmentRunner(manifest)
    const assets = prepareDockerGenericTSValidatorAssets(compiler, manifest, task.project)
    need(task.runnerSha256 === sha(runner) && policy.runnerSha256 === task.runnerSha256
      && policy.testManifestDigest === assets.testManifestDigest, 'USER_RUN_INPUT_PROJECT_TESTS_REJECTED')
    return { runner, assets }
  }
  const runner = createDockerTTLDevelopmentRunner()
  need(task.manifest === undefined && task.initialFiles === undefined && task.project === undefined
    && task.sourcePath === path.join(workspace, 'src/ttl-cache.ts') && task.runnerSha256 === sha(runner)
    && policy.initialSha256 === sha(task.initialSource) && policy.runnerSha256 === task.runnerSha256,
  'USER_RUN_INPUT_TASK_AUTOMATION_MISMATCH')
  return { runner, assets: prepareDockerTTLValidatorAssets(compiler) }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}
export function versionInventory(plan: { installationRoot: string; versionId: string }, spec: VersionPackage): ControllerInstallation {
  return { protocol: 'causetrail-controller-installation-v1', root: plan.installationRoot, versionId: plan.versionId,
    controllerEntry: 'controller.mjs', files: spec.files }
}
export function inspectVersionPackage(root: string, spec: VersionPackage) {
  const names = new Set<string>()
  for (const p of spec.files) {
    need(p.path.split('/').every(x => x && x !== '.' && x !== '..') && !names.has(p.path.toLowerCase()), 'USER_VERSION_PATH_REJECTED')
    names.add(p.path.toLowerCase())
    const b = regularBytes(path.join(root, p.path), 128 * 1024 * 1024)
    need(b.length === p.bytes && sha(b) === p.sha256, 'USER_VERSION_FILE_HASH_MISMATCH')
  }
  const common = ['controller.mjs', 'node.exe', 'worker.json', 'coding-v2-network-guard.mjs', 'validator-assets/trusted/ttl-compiler.mjs']
  need(names.size === 8 && common.every(n => names.has(n)) && (
    ['ttl-compile.mjs', 'ttl-candidate-worker.mjs', 'ttl-candidate-adapter.mjs'].every(n => names.has('validator-assets/' + n))
    || ['generic-compile.mjs', 'generic-candidate-worker.mjs', 'generic-candidate-adapter.mjs'].every(n => names.has('validator-assets/' + n))),
  'USER_VERSION_CODE_ONLY_PACKAGE_REQUIRED')
}
export function assertUserLocations(plan: { installationRoot: string; dataRoot: string; versionId: string; ownerSid: string;
  issuedAt: string; expiresAt: string }, runtime: Runtime) {
  const identity = runtime.identity(), now = runtime.now?.() ?? Date.now()
  need(identity.sid === plan.ownerSid && identity.integrityRid === 8192, 'USER_RUN_INPUT_IDENTITY_CHANGED')
  need(Date.parse(plan.issuedAt) <= now && now < Date.parse(plan.expiresAt)
    && Date.parse(plan.expiresAt) - Date.parse(plan.issuedAt) <= 8 * 3600000, 'USER_RUN_INPUT_WINDOW_REJECTED')
  need(plan.installationRoot === path.join(runtime.localAppData, 'Programs', 'CauseTrail', 'versions', plan.versionId)
    && plan.dataRoot === path.join(runtime.localAppData, 'CauseTrail'), 'USER_RUN_INPUT_LOCATION_REJECTED')
}
export function assertAbsent(filename: string, code: string) {
  try { lstatSync(filename) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new Error(code)
  }
  throw new Error(code)
}
export function userDirectory(filename: string) {
  if (!existsSync(filename)) {
    userDirectory(path.dirname(filename))
    try { mkdirSync(filename) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  need(lstatSync(filename).isDirectory() && !lstatSync(filename).isSymbolicLink()
    && realpathSync(filename) === filename, 'USER_RUN_DIRECTORY_REJECTED')
}

/** Hold descriptors and private input bytes; never reparse run inputs during execution. */
function snapshots() {
  const rows: { path: string; bytes: Buffer; fd: number; stat: ReturnType<typeof fstatSync> }[] = []
  let closed = false
  const same = (a: ReturnType<typeof fstatSync>, b: ReturnType<typeof fstatSync>) => a.dev === b.dev && a.ino === b.ino
    && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.nlink === 1 && b.nlink === 1
  const close = () => { if (closed) return; closed = true; for (const r of rows) closeSync(r.fd) }
  return {
    take(filename: string, maximum = 65536) {
      need(!closed, 'USER_INPUT_SNAPSHOT_CLOSED')
      const bytes = regularBytes(filename, maximum), fd = openSync(filename, 'r')
      try {
        const stat = fstatSync(fd)
        need(same(stat, lstatSync(filename)) && sha(readFileSync(fd)) === sha(bytes), 'USER_INPUT_CHANGED_DURING_READ')
        rows.push({ path: filename, bytes, fd, stat }); return Buffer.from(bytes)
      } catch (error) { closeSync(fd); throw error }
    },
    assertCurrent() {
      need(!closed, 'USER_INPUT_SNAPSHOT_CLOSED')
      for (const r of rows) {
        need(same(r.stat, fstatSync(r.fd)) && same(r.stat, lstatSync(r.path))
          && sha(regularBytes(r.path, Math.max(r.bytes.length, 1))) === sha(r.bytes), 'USER_INPUT_FILE_REPLACED')
      }
    },
    evidence: () => rows.map(r => ({ path: r.path, bytes: r.bytes.length, sha256: sha(r.bytes),
      fileIdentity: { dev: r.stat.dev, ino: r.stat.ino, mtimeMs: r.stat.mtimeMs, ctimeMs: r.stat.ctimeMs } })),
    persist(directory: string, paths: readonly string[]) {
      mkdirSync(directory)
      for (const p of paths) { const r = rows.find(r => r.path === p); need(r, 'USER_INPUT_SNAPSHOT_MISSING'); writeNew(path.join(directory, path.basename(p)), r.bytes) }
      writeNew(path.join(directory, 'INPUT_READBACK.json'), JSON.stringify(this.evidence(), null, 2))
    }, close,
  }
}

export function loadRunInput(options: Runtime & Readonly<{ manifestPath: string; manifestSha256: string;
  controllerPackagePath: string; controllerPackageSha256: string }>) {
  need(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'USER_RUN_INPUT_TLS_VERIFICATION_REQUIRED')
  const captured = snapshots()
  try {
    const manifestBytes = captured.take(options.manifestPath)
    need(sha(manifestBytes) === options.manifestSha256, 'USER_RUN_INPUT_MANIFEST_HASH_MISMATCH')
    const manifest = runInputManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')))
    const base = path.dirname(options.manifestPath), planPath = path.join(base, manifest.runPlanFile), packagePath = path.join(base, manifest.runPackageFile)
    const planBytes = captured.take(planPath), packageBytes = captured.take(packagePath), codeBytes = captured.take(options.controllerPackagePath)
    need(sha(planBytes) === manifest.runPlanSha256, 'USER_RUN_INPUT_PLAN_HASH_MISMATCH')
    need(sha(packageBytes) === manifest.runPackageSha256, 'USER_RUN_INPUT_PACKAGE_HASH_MISMATCH')
    need(sha(codeBytes) === options.controllerPackageSha256 && sha(codeBytes) === manifest.controllerPackageSha256, 'USER_RUN_INPUT_CONTROLLER_PACKAGE_MISMATCH')
    const plan = runInputPlanSchema.parse(JSON.parse(planBytes.toString('utf8')))
    const runPackage = runInputPackageSchema.parse(JSON.parse(packageBytes.toString('utf8')))
    const spec = versionPackageSchema.parse(JSON.parse(codeBytes.toString('utf8')))
    assertUserLocations(plan, options)
    need(spec.versionId === manifest.controllerVersionId && spec.versionId === plan.versionId
      && sha256Canonical(versionInventory(plan, spec)) === spec.installationDigest, 'USER_RUN_INPUT_CONTROLLER_VERSION_MISMATCH')
    need(plan.packageSha256 === manifest.runPackageSha256 && plan.taskId === manifest.taskId && plan.runId === manifest.runId
      && manifest.ownerSid === plan.ownerSid && runPackage.taskId === plan.taskId && runPackage.runId === plan.runId, 'USER_RUN_INPUT_TASK_RUN_MISMATCH')
    inspectVersionPackage(plan.installationRoot, spec)
    const versionBytes = new Map(spec.files.map(p => {
      const bytes = captured.take(path.join(plan.installationRoot, p.path), 128 * 1024 * 1024)
      need(bytes.length === p.bytes && sha(bytes) === p.sha256, 'USER_VERSION_FILE_HASH_MISMATCH')
      return [p.path, bytes]
    }))
    const acceptedPath = path.join(plan.dataRoot, 'config', 'versions', plan.versionId, 'accepted.json')
    const acceptanceBytes = captured.take(acceptedPath)
    const acceptance = acceptanceSchema.parse(JSON.parse(acceptanceBytes.toString('utf8')))
    need(acceptance.versionId === spec.versionId && acceptance.controllerPackageSha256 === manifest.controllerPackageSha256
      && acceptance.installationDigest === spec.installationDigest && acceptance.installationRoot === plan.installationRoot
      && acceptance.ownerSid === plan.ownerSid && acceptance.inspectorIdentity.sid === plan.ownerSid
      && acceptance.inspectorIdentity.pid === acceptance.inspectorPid, 'USER_RUN_INPUT_VERSION_NOT_ACCEPTED')
    const files = new Map<string, Buffer>(), inputPaths: string[] = []
    for (const p of runPackage.files) {
      need(['task.json', 'token-grant.json', 'automation.json'].includes(p.path) && !files.has(p.path), 'USER_RUN_INPUT_FILE_SET_REJECTED')
      const filename = path.join(base, 'run-input', p.path), bytes = captured.take(filename)
      need(bytes.length === p.bytes && sha(bytes) === p.sha256, 'USER_RUN_INPUT_FILE_HASH_MISMATCH')
      files.set(p.path, bytes); inputPaths.push(filename)
    }
    const json = (name: string) => JSON.parse(files.get(name)!.toString('utf8'))
    const task = currentUserRunTaskSchema.parse(json('task.json')), grant = parseTokenTrialGrant(json('token-grant.json'), task, options.now?.())
    const automation = currentUserRunAutomationSchema.parse(json('automation.json'))
    const deployment = JSON.parse(versionBytes.get('worker.json')!.toString('utf8')) as WindowsLinuxDockerWorkerDeployment
    inspectWindowsLinuxDockerWorkerDeployment(deployment)
    const compiler = versionBytes.get('validator-assets/trusted/ttl-compiler.mjs')!.toString('utf8')
    const runRoot = path.join(plan.dataRoot, 'runs', plan.runId)
    const { assets, runner } = bindCurrentUserCodingTask(task, automation, runRoot, compiler)
    parseTrialNetwork(task.network)
    const limits = grant.limits, bound = manifest.admissionTaskGrant
    const relaxed = limits.usageOverrunPolicy === 'WARN_AND_CONTINUE'
    need(!!grant.roles.EXECUTOR.responseContract === plan.versionId.startsWith('user-p2-3-exec-'),
      'USER_RUN_INPUT_EXECUTOR_RESPONSE_CONTRACT_MISMATCH')
    need(task.taskId === plan.taskId && task.runId === plan.runId, 'USER_RUN_INPUT_TASK_AUTOMATION_MISMATCH')
    need(grant.issuedAt === plan.issuedAt && grant.expiresAt === plan.expiresAt && !grant.extensionAuthority.extensible
      && (!relaxed || automation.schema === 'causetrail.current-user.project-automation.v1')
      && limits.maxRunTokens === (relaxed ? CURRENT_USER_TOKEN_LIMITS.warnOnRequestOverrun : CURRENT_USER_TOKEN_LIMITS.strict)
      && limits.maxRunTokens === plan.limits.tokens && limits.maxRunTokens === manifest.tokenBudget
      && limits.maxSupervisorRequests === plan.limits.supervisorRequests && limits.maxSupervisorRequests === manifest.requestBudget.supervisor
      && limits.maxExecutorRequests === plan.limits.executorRequests && limits.maxExecutorRequests === manifest.requestBudget.executor
      && limits.maxRunDurationMs === plan.limits.durationMs && limits.maxRunDurationMs === manifest.timeoutBudget.runMs
      && limits.maxModelRequestDurationMs === manifest.timeoutBudget.modelRequestMs
      && limits.maxToolExecutionDurationMs === manifest.timeoutBudget.toolMs && limits.maxValidatorDurationMs === manifest.timeoutBudget.validatorMs
      && limits.maxAutomaticRetries === 0 && limits.maxOutputTokensPerRequest === 4096, 'USER_RUN_INPUT_BUDGET_MISMATCH')
    need(sha256Canonical(manifest.modelProviders) === sha256Canonical(grant.roles)
      && sha256Canonical(manifest.automationPolicy) === sha256Canonical(automation), 'USER_RUN_INPUT_POLICY_MISMATCH')
    for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
      const r = grant.roles[role], fixed = CONFIRMED_TRIAL_PROVIDERS[role]
      need(r.model === fixed.model && r.providerId === fixed.providerId && r.endpoint === fixed.allowedEndpoint
        && r.maxInputTokens === 24576 && r.maxOutputTokens === 4096 && r.contextWindowTokens === 32768
        && r.maxWireBytes === 262144 && r.usageFormat === 'RESPONSES', 'USER_RUN_INPUT_PROVIDER_MISMATCH')
    }
    need(task.network.mode === manifest.executorProxyContract.mode && task.network.proxyUrl === manifest.executorProxyContract.proxyUrl,
      'USER_RUN_INPUT_PROXY_MISMATCH')
    need(deployment.dockerAccess === 'USER_SOCKET' && deployment.accessContract && deployment.validatorAssets
      && sha256Canonical(deployment.validatorAssets.files) === sha256Canonical(assets.contract.files)
      && automation.imageId === deployment.accessContract.imageId && automation.testManifestDigest === assets.testManifestDigest
      && bound.installationDigest === spec.installationDigest && bound.imageId === automation.imageId
      && bound.testManifestDigest === automation.testManifestDigest && bound.taskDigest === sha256Canonical(task)
      && bound.tokenGrantDigest === sha256Canonical(grant) && bound.automationDigest === sha256Canonical(automation), 'USER_RUN_INPUT_ADMISSION_BINDING_REJECTED')
    for (const p of assets.contract.files) {
      const b = versionBytes.get('validator-assets/' + p.path)!
      need(b && b.length === p.bytes && sha(b) === p.sha256, 'USER_RUN_INPUT_VALIDATOR_BYTES_REJECTED')
    }
    const assertCurrent = () => { assertUserLocations(plan, options); captured.assertCurrent() }
    const assertUnused = () => {
      assertCurrent()
      assertAbsent(path.join(plan.dataRoot, 'config', 'claims', plan.runId + '.json'), 'USER_RUN_INPUT_CLAIM_ALREADY_CONSUMED')
      assertAbsent(runRoot, 'USER_RUN_INPUT_PRIOR_RUN_STOP')
    }
    assertUnused()
    deepFreeze(manifest); deepFreeze(plan); deepFreeze(spec); deepFreeze(task); deepFreeze(grant); deepFreeze(automation); deepFreeze(deployment); deepFreeze(assets)
    return Object.freeze({ manifest, plan, spec, task, grant, automation, deployment, runRoot, assets, runner,
      controllerPackageSha256: options.controllerPackageSha256, acceptanceSha256: sha(acceptanceBytes),
      tokenGrantSha256: sha(files.get('token-grant.json')!),
      binding: Object.freeze({ manifestSha256: options.manifestSha256, planSha256: manifest.runPlanSha256, packageSha256: manifest.runPackageSha256 }),
      confirmation: `AUTHORIZE_USER_RUN ${options.manifestSha256} ${manifest.runPlanSha256} ${manifest.runPackageSha256}`,
      assertCurrent, assertUnused, evidence: captured.evidence,
      assertGrantFinalized() {
        need(acceptance.grantProof && acceptance.inspectorIdentity.sessionId === 1 && acceptance.inspectorIdentity.administrator === false,
          'USER_SIGNED_FINALIZE_REQUIRED')
        const proof = acceptance.grantProof
        const target = { versionId: plan.versionId, installationRoot: plan.installationRoot, installationDigest: spec.installationDigest,
          controllerPackageSha256: manifest.controllerPackageSha256 }
        need(proof.install.scopeSha256 === userGrantScopeDigest(versionGrantScope(target, proof.installPlanSha256, 'INSTALL'))
          && proof.finalize.scopeSha256 === userGrantScopeDigest(versionGrantScope(target, proof.installPlanSha256, 'FINALIZE')),
        'USER_SIGNED_FINALIZE_SCOPE_REJECTED')
        assertRecordedUserGrant(plan.dataRoot, proof.install, 'INSTALL')
        assertRecordedUserGrant(plan.dataRoot, proof.finalize, 'FINALIZE')
      },
      checkReady(credentials: () => void) { assertUnused(); credentials(); assertUnused() },
      persistEvidence(directory: string) {
        captured.persist(directory, [options.manifestPath, planPath, packagePath, ...inputPaths])
        writeNew(path.join(directory, 'CONTROLLER_PACKAGE.json'), codeBytes)
        writeNew(path.join(directory, 'VERSION_ACCEPTANCE.json'), acceptanceBytes)
      },
      close: captured.close })
  } catch (error) { captured.close(); throw error }
}
export type LoadedRunInput = ReturnType<typeof loadRunInput>

export function loadRunAuthorizationBinding(input: LoadedRunInput, filename: string, expected: string) {
  const bytes = regularBytes(filename, 65536)
  need(sha(bytes) === expected, 'USER_RUN_AUTHORIZATION_BINDING_HASH_REJECTED')
  const binding = runAuthorizationBindingSchema.parse(JSON.parse(bytes.toString('utf8')))
  need(binding.taskId === input.plan.taskId && binding.runId === input.plan.runId
    && binding.manifestSha256 === input.binding.manifestSha256 && binding.controllerPackageSha256 === input.controllerPackageSha256,
  'USER_RUN_AUTHORIZATION_BINDING_REJECTED')
  const { observer } = binding
  const pins = [binding.guardian, binding.sessionConfig, observer.sessionModule, observer.captureModule, observer.verifierModule,
    observer.windowsBinary, ...(binding.predecessor ? [binding.predecessor] : []), ...binding.fixedAssets]
  need(new Set(pins.map(pin => pin.path.toLowerCase())).size === pins.length, 'USER_RUN_AUTHORIZATION_DUPLICATE_ASSETS')
  const readPin = (pin: z.infer<typeof absolutePin>) => {
    const raw = regularBytes(pin.path)
    need(sha(raw) === pin.sha256, 'USER_RUN_AUTHORIZATION_ASSET_CHANGED')
    return raw
  }
  const session = JSON.parse(readPin(binding.sessionConfig).toString('utf8'))
  const observationRoot = path.dirname(observer.sessionModule.path)
  need(observer.sessionModule.path === path.join(observationRoot, 'Cross-Domain-Guardian.mjs')
    && observer.captureModule.path === path.join(observationRoot, 'Capture-Observed-Run.mjs')
    && observer.verifierModule.path === path.join(observationRoot, 'Verify-Cross-Domain.mjs')
    && binding.fixedAssets.some(pin => pin.path === path.join(observationRoot, 'Capture-Run.mjs')),
  'USER_RUN_AUTHORIZATION_OBSERVER_BINDING_REJECTED')
  need(input.deployment.independentObservation && session.schema === 'causetrail.cross-domain-observer.v1'
    && session.taskId === binding.taskId && session.runId === binding.runId
    && session.scriptSha256 === input.deployment.independentObservation.scriptSha256
    && session.leaseMs === 5000 && session.timeoutMs === 3600000
    && sha256Canonical(session.deployment) === sha256Canonical(input.deployment)
    && [binding.sessionDirectory, observer.windowsDirectory, observer.workingDirectory].every(p => path.isAbsolute(p) && path.resolve(p) === p),
  'USER_RUN_AUTHORIZATION_SESSION_REJECTED')
  const assertCurrent = () => {
    need(sha(regularBytes(filename, 65536)) === expected, 'USER_RUN_AUTHORIZATION_BINDING_CHANGED')
    for (const pin of pins) readPin(pin)
    if (binding.predecessor) {
      const prior = JSON.parse(readPin(binding.predecessor).toString('utf8'))
      need(prior.runId === binding.runId && prior.automaticRetries === 0 && prior.attemptId !== binding.attemptId
        && prior.launchContractSha256 !== expected, 'USER_PREDECESSOR_ATTEMPT_REJECTED')
    }
  }
  assertCurrent()
  const target = { versionId: input.plan.versionId, installationRoot: input.plan.installationRoot,
    installationDigest: input.spec.installationDigest, controllerPackageSha256: input.controllerPackageSha256 }
  const common = { ...target, taskId: binding.taskId, runId: binding.runId, attemptId: binding.attemptId,
    ...input.binding, launchBindingSha256: expected, automaticRetries: 0 }
  return { binding: deepFreeze(binding), sha256: expected, assertCurrent,
    scopes: deepFreeze({
      TASK_START: { ...common, taskDigest: input.manifest.admissionTaskGrant.taskDigest, maximumCandidates: 1 },
      DOCKER_ENVIRONMENT: { ...common, workerDeploymentDigest: sha256Canonical(input.deployment),
        sessionConfigSha256: binding.sessionConfig.sha256, imageId: input.manifest.admissionTaskGrant.imageId,
        testManifestDigest: input.manifest.admissionTaskGrant.testManifestDigest,
        operations: ['OBSERVE_READY', 'RUN_FIXED_CANDIDATE_AND_VALIDATOR', 'CLEAN_UP_RUN_OWNED_RESOURCES'] },
      PAID_MODEL_CALL: { ...common, tokenGrantSha256: input.tokenGrantSha256, tokenGrantDigest: sha256Canonical(input.grant),
        modelProviders: input.manifest.modelProviders, limits: input.grant.limits, proxy: input.manifest.executorProxyContract },
    }) }
}
