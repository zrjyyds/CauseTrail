import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { inspectControllerInstallation, type ControllerInstallation } from './controller-installation.js'
import { CURRENT_USER_TRUST, parseCurrentUserPlan, regularBytes, writeNew, sha, need,
  createCurrentUserExecutionAuthority, assertCurrentUserRunClaim,
  type CurrentUserPlan, type CurrentUserRunPlan, type CurrentUserInstallationAuthority } from './current-user-authority.js'
import { beginUserDockerSession, currentUserRunInputMain, RUN_INPUT_MODES, type UserRunPermissions } from './current-user-run-entry.js'
import type { UserGrantIdentity } from './current-user-grant.js'
import type { LoadedRunInput } from './current-user-run-input.js'
export { loadRunInput, runInputManifestSchema } from './current-user-run-input.js'
import { createCurrentUserBoundedTrialConsent } from './trial-live-consent.js'
import { createCurrentUserAutomation } from './docker-joint-automation.js'
import { prepareDockerJointControllerAdmission } from './docker-coding-admission.js'
import { safeTrialFailureError as safeDockerJointControllerError } from './trial-failure-telemetry.js'
import { createDockerJointCodingV2Host } from './coding-v2-trusted-host.js'
import { createDockerJointValidatorExecution, type TrustedValidatorExecution } from './validator-trusted-execution.js'
import { signFormalCodingV2 } from './coding-authorization-v2.js'
import { prepareDockerTTLValidatorAssets } from './ttl-validator-assets.js'
import { createDockerTTLDevelopmentRunner } from './real-model-coding-trial-task.js'
import { createGenericTSDevelopmentRunner, prepareDockerGenericTSValidatorAssets } from './generic-ts-validator.js'
import { runSameProcessLiveTrial, type TrialLauncherOptions } from './same-process-trial-launcher.js'
import { parseTokenTrialGrant } from './trial-token-contract.js'
import { candidateContentSha, trialWriteSteps, type TrialTask } from './real-model-coding-trial-v1.js'
import { inspectWindowsLinuxDockerWorkerDeployment, type WindowsLinuxDockerWorkerDeployment } from '../execution/windows-linux-docker-bridge.js'
import { currentUserAutomationSchema } from './docker-joint-run-policy.js'
import { parseTrialNetwork } from './trial-network-route.js'
import { readTrialCredential, requireTrialCredentialHeader } from './trial-provider-credentials.js'
import { CONFIRMED_TRIAL_PROVIDERS } from './trial-provider-endpoints.js'

export const userPackageSchema = z.object({ schema: z.literal('causetrail.current-user.package.v1'),
  versionId: z.string(), files: z.array(z.object({ path: z.string().regex(/^[A-Za-z0-9_./-]+$/), bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(32), installationDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
type UserPackage = z.infer<typeof userPackageSchema>
/** Check the exact current credentials before confirmation or one-shot Claim.
 * This performs no transport, normalization, persistence or authority issuance. */
export function assertCurrentUserCredentialReadiness(environment: NodeJS.ProcessEnv = process.env): void {
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const value = readTrialCredential(CONFIRMED_TRIAL_PROVIDERS[role].credentialRef, environment)
    need(!!value, `USER_${role}_CREDENTIAL_MISSING`)
    try {
      requireTrialCredentialHeader(value)
    } catch { throw new Error(`USER_${role}_CREDENTIAL_FORMAT_REJECTED`) }
  }
}
export function currentUserIdentity(): UserGrantIdentity & { pid: number } {
  need(process.platform === 'win32' && process.arch === 'x64', 'USER_WINDOWS_X64_REQUIRED')
  const script = [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    '$i=[Security.Principal.WindowsIdentity]::GetCurrent()',
    '$a=[Security.Principal.WindowsPrincipal]::new($i).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    "$g=& 'C:\\Windows\\System32\\whoami.exe' /groups /fo csv /nh",
    "$r=[regex]::Matches(($g -join ' '),'S-1-16-(\\d+)')",
    "if($LASTEXITCODE -ne 0 -or $r.Count -ne 1){throw 'USER_TOKEN_INTEGRITY_UNKNOWN'}",
    '[Console]::WriteLine((@{sid=$i.User.Value;administrator=$a;integrityRid=[int]$r[0].Groups[1].Value;sessionId=[Diagnostics.Process]::GetCurrentProcess().SessionId}|ConvertTo-Json -Compress))',
  ].join(';')
  const output = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATHEXT: '.EXE' } })
  const actual = JSON.parse(output)
  need(typeof actual.sid === 'string' && /^S-1-5-21-\d+-\d+-\d+-1002$/.test(actual.sid)
    && actual.integrityRid === 8192 && actual.sessionId === 1 && actual.administrator === false, 'CURRENT_USER_MEDIUM_IDENTITY_REQUIRED')
  return { sid: actual.sid, integrityRid: 8192, sessionId: 1, administrator: false, pid: process.pid }
}
function runtimeDependencies() {
  let identity: ReturnType<typeof currentUserIdentity> | undefined
  return { identity: () => identity ??= currentUserIdentity(), credentials: assertCurrentUserCredentialReadiness }
}
async function runGrantedGuardian(args: readonly string[]) {
  const launchArgs = ['run-input-launch', ...args]
  const permit = beginUserDockerSession(launchArgs, fileURLToPath(import.meta.url), runtimeDependencies())
  try {
    const { captureGrantedRun } = await import(pathToFileURL(permit.binding.guardian.path).href)
    const result = await captureGrantedRun(permit, launchArgs)
    need(Number.isSafeInteger(result?.osExitCode) && result.osExitCode >= 0 && result.osExitCode <= 0xffffffff,
      'USER_GUARDIAN_OS_EXIT_UNKNOWN')
    process.exitCode = result.osExitCode > 0x7fffffff ? result.osExitCode - 0x100000000 : result.osExitCode
    return result
  } finally { permit.close() }
}
function directory(filename: string) {
  if (!existsSync(filename)) { directory(path.dirname(filename)); mkdirSync(filename) }
  need(realpathSync(filename) === filename, 'USER_DIRECTORY_REDIRECTED')
}
export function inspectUserPackage(root: string, spec: UserPackage) {
  const seen = new Set<string>()
  for (const pin of spec.files) {
    need(pin.path.split('/').every(item => item && item !== '.' && item !== '..') && !seen.has(pin.path.toLowerCase()), 'USER_PACKAGE_PATH_REJECTED')
    seen.add(pin.path.toLowerCase())
    const bytes = regularBytes(path.join(root, pin.path))
    need(bytes.length === pin.bytes && sha(bytes) === pin.sha256, 'USER_PACKAGE_BYTES_REJECTED:' + pin.path)
  }
  for (const file of ['controller.mjs', 'node.exe', 'worker.json', 'task.json', 'token-grant.json', 'automation.json',
    'coding-v2-network-guard.mjs', 'validator-assets/trusted/ttl-compiler.mjs']) need(seen.has(file), 'USER_PACKAGE_INCOMPLETE')
}
function inventory(plan: CurrentUserPlan, spec: UserPackage): ControllerInstallation {
  return { protocol: 'causetrail-controller-installation-v1', root: plan.installationRoot, versionId: plan.versionId,
    controllerEntry: 'controller.mjs', files: spec.files }
}
function inspectUserTaskInputs(root: string, plan: CurrentUserPlan) {
  const task = JSON.parse(regularBytes(path.join(root, 'task.json'), 65536).toString('utf8')) as TrialTask
  const grant = parseTokenTrialGrant(JSON.parse(regularBytes(path.join(root, 'token-grant.json'), 32768).toString('utf8')), task)
  const automation = currentUserAutomationSchema.parse(JSON.parse(regularBytes(path.join(root, 'automation.json'), 16384).toString('utf8')))
  const deployment = JSON.parse(regularBytes(path.join(root, 'worker.json'), 32768).toString('utf8')) as WindowsLinuxDockerWorkerDeployment
  inspectWindowsLinuxDockerWorkerDeployment(deployment); parseTrialNetwork(task.network)
  const runRoot = path.join(plan.dataRoot, 'runs', plan.runId)
  const generic = task.manifest !== undefined && task.manifest.length > 0
  const entry = generic ? (task as { project?: { entry: string } }).project?.entry : undefined
  const runner = generic ? createGenericTSDevelopmentRunner(task.manifest!) : createDockerTTLDevelopmentRunner()
  need(task.taskId === plan.taskId && task.runId === plan.runId && task.runBudgetMode === 'TOKEN_V2'
    && task.runnerPath === path.join(runRoot, 'workspace/check.mjs') && task.runnerSha256 === sha(runner)
    && (!generic || (typeof entry === 'string' && entry.length > 0
      && task.sourcePath === path.join(runRoot, 'workspace', entry)
      && task.initialSource === task.initialFiles![entry]))
    && (generic || task.sourcePath === path.join(runRoot, 'workspace/src/ttl-cache.ts'))
    && automation.taskId === task.taskId && automation.runId === task.runId
    && automation.initialSha256 === (generic ? candidateContentSha('', task.initialFiles!) : sha(task.initialSource)) && automation.runnerSha256 === task.runnerSha256
    && automation.imageId === deployment.accessContract?.imageId && deployment.dockerAccess === 'USER_SOCKET'
    && grant.expiresAt === plan.expiresAt && grant.limits.maxRunTokens === plan.limits.tokens
    && grant.limits.maxSupervisorRequests === plan.limits.supervisorRequests && grant.limits.maxExecutorRequests === plan.limits.executorRequests
    && grant.limits.maxRunDurationMs === plan.limits.durationMs && grant.limits.maxAutomaticRetries === 0 && !grant.extensionAuthority.extensible,
  'USER_TASK_GRANT_AUTOMATION_BINDING_REJECTED')
  const compiler = regularBytes(path.join(root, 'validator-assets/trusted/ttl-compiler.mjs')).toString('utf8')
  const assets = generic
    ? prepareDockerGenericTSValidatorAssets(compiler, task.manifest!, (task as { project: unknown }).project as never)
    : prepareDockerTTLValidatorAssets(compiler)
  need(automation.testManifestDigest === assets.testManifestDigest
    && sha256Canonical(deployment.validatorAssets?.files) === sha256Canonical(assets.contract.files), 'USER_PREFLIGHT_VALIDATOR_ASSETS_REJECTED')
}
async function runUserCoding(plan: CurrentUserRunPlan, spec: UserPackage, installation: CurrentUserInstallationAuthority,
  input: LoadedRunInput, permissions: UserRunPermissions) {
  permissions.assertCurrent()
  const installed = plan.installationRoot, root = path.join(plan.dataRoot, 'runs', plan.runId)
  const { task, grant: tokenGrant, deployment, assets, runner } = input
  inspectWindowsLinuxDockerWorkerDeployment(deployment)
  need(deployment.dockerAccess === 'USER_SOCKET' && deployment.accessContract && deployment.validatorAssets, 'USER_BOUND_DOCKER_WORKER_REQUIRED')
  need(sha256Canonical(assets.contract.files) === sha256Canonical(deployment.validatorAssets.files)
    && assets.testManifestDigest === sha256Canonical(assets.contract), 'USER_VALIDATOR_ASSET_BINDING_REJECTED')
  for (const pin of assets.contract.files) {
    const bytes = regularBytes(path.join(installed, 'validator-assets', pin.path))
    need(bytes.length === pin.bytes && sha(bytes) === pin.sha256, 'USER_VALIDATOR_BYTES_REJECTED')
  }
  need(task.taskId === plan.taskId && task.runId === plan.runId && task.runnerPath === path.join(root, 'workspace/check.mjs')
    && task.runnerSha256 === sha(runner), 'USER_TASK_SCOPE_REJECTED')
  directory(path.dirname(root)); mkdirSync(root)
  for (const part of ['workspace', 'workspace/src', 'evidence', 'state', 'logs']) mkdirSync(path.join(root, part))
  input.persistEvidence(path.join(root, 'evidence', 'run-input'))
  for (const file of trialWriteSteps(task)) {
    const filename = path.join(path.dirname(task.runnerPath), file.path)
    directory(path.dirname(filename))
    writeNew(filename, file.initial)
  }
  writeNew(task.runnerPath, runner)
  writeNew(path.join(root, 'task.json'), JSON.stringify(task))
  writeNew(path.join(root, 'freeze.json'), JSON.stringify({ taskDigest: sha256Canonical(task),
    sourceSha256: candidateContentSha(task.initialSource, task.initialFiles), runnerSha256: sha(runner) }))
  const consent = createCurrentUserBoundedTrialConsent(installation, plan, task, tokenGrant, permissions.paid)
  const automation = createCurrentUserAutomation(installation, plan, task, input.automation)
  const preload = path.join(installed, 'coding-v2-network-guard.mjs'), nodeOptions = '--import=' + pathToFileURL(preload).href
  const keys = generateKeyPairSync('ed25519'), reviewerKeyId = 'user-' + plan.runId
  const guard = () => assertCurrentUserRunClaim(installation, plan, sha256Canonical(task))
  let host: Awaited<ReturnType<typeof createDockerJointCodingV2Host>> | undefined, validator: TrustedValidatorExecution | undefined
  let attempted = false, closed: Promise<void> | undefined
  const lifetime = new AbortController()
  const close = () => closed ??= (async () => {
    lifetime.abort(new Error('USER_RUN_CLOSED')); host?.abort(); validator?.cancel?.()
    const settled = await Promise.allSettled([host?.closeAsync(), validator?.closeAsync?.()])
    const failed = settled.filter((entry): entry is PromiseRejectedResult => entry.status === 'rejected')
    if (failed.length) throw new AggregateError(failed.map(item => item.reason), 'USER_PROCESS_OR_CONTAINER_CLEANUP_NOT_CONFIRMED')
  })()
  const prepareExecution: NonNullable<TrialLauncherOptions['dockerJoint']>['prepareExecution'] = async input => {
    need(!attempted, 'USER_ADMISSION_REPLAY_REJECTED'); attempted = true; guard()
    const { candidate, proposal, approval, runBudget } = input
    need(sha256Canonical(input.task) === sha256Canonical(task), 'USER_CROSS_TASK_REJECTED')
    const admission = prepareDockerJointControllerAdmission({ task, candidate, planDigest: candidate.planDigest,
      planRevision: proposal.plan.revision, approvalId: approval.approvalId, reviewerKeyId,
      reviewerPublicKeySpki: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), nodeOptions, preloadSha256: sha(regularBytes(preload)),
      installationDigest: spec.installationDigest, runGrantDigest: sha256Canonical(plan), workerDeploymentDigest: sha256Canonical(deployment),
      imageId: deployment.accessContract!.imageId, testManifestDigest: assets.testManifestDigest,
      executionWindow: { remainingActiveMs: Math.min(runBudget.remainingActiveMs(), runBudget.absoluteRemainingMs()),
        absoluteExpiresAt: new Date(Math.min(Date.parse(plan.expiresAt), Date.now() + runBudget.absoluteRemainingMs())).toISOString() } })
    guard()
    const authorization = signFormalCodingV2(admission.request, reviewerKeyId, keys.privateKey, 'EXTERNAL_OWNER_BOUNDED_CURRENT_USER_SCOPE')
    admission.authorize(authorization)
    writeNew(path.join(root, 'evidence/user-admission.json'), JSON.stringify({ trustModel: CURRENT_USER_TRUST, request: admission.request, authorization }))
    const authority = createCurrentUserExecutionAuthority({ trustModel: CURRENT_USER_TRUST, taskId: plan.taskId, runId: plan.runId,
      authorizationId: authorization.payload.authorizationId, requestDigest: admission.request.digest, installationDigest: spec.installationDigest,
      installationRoot: installed, runGrantDigest: sha256Canonical(plan), workerDeployment: deployment, workerDeploymentDigest: sha256Canonical(deployment),
      sandbox: { backend: 'linux-docker', imageDigest: deployment.accessContract!.imageId, configurationDigest: sha256Canonical(deployment) },
      testManifestDigest: assets.testManifestDigest, validatorAssetManifest: { protocol: 'causetrail-validator-readonly-assets-v1',
        installationDigest: spec.installationDigest, directory: 'validator-assets', files: assets.contract.files },
      validatorAssetManifestDigest: sha256Canonical({ protocol: 'causetrail-validator-readonly-assets-v1',
        installationDigest: spec.installationDigest, directory: 'validator-assets', files: assets.contract.files }),
      workerAssetInventoryDigest: deployment.validatorAssets!.manifestDigest, expiresAt: admission.request.expiresAt }, guard, permissions.docker)
    const scope = admission.request.scope
    host = await createDockerJointCodingV2Host({ taskId: task.taskId, runId: task.runId, planDigest: candidate.planDigest,
      planRevision: proposal.plan.revision, workspaceRoot: path.dirname(task.runnerPath), reviewerKeyId, reviewerPublicKey: keys.publicKey,
      files: scope.files, budget: scope.budget, nodeOptions, admission, protectedAuthority: authority,
      command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: scope.command.timeoutMs,
        maxOutputBytes: scope.command.maxOutputBytes, requiredFileSha256: trialWriteSteps(task).map(file =>
          ({ path: file.path, sha256: sha(candidate.files?.[file.path] ?? candidate.source) })) },
      runBudget, cancelExecution: close })
    validator = createDockerJointValidatorExecution({ mode: 'FORMAL', taskId: task.taskId, runId: task.runId,
      ...(task.project ? { candidateRoot: path.dirname(task.runnerPath) } : {}),
      candidatePath: task.sourcePath, candidateSha256: candidate.sha256, installationDigest: spec.installationDigest,
      runGrantDigest: sha256Canonical(plan), admissionRequestDigest: admission.request.digest, imageId: deployment.accessContract!.imageId,
      runtimeSha256: deployment.nodeSha256, containerProgram: '/usr/local/bin/node', assets, protectedAuthority: authority,
      validForMs: Math.min(300000, runBudget.grant.limits.maxValidatorDurationMs), assertAuthorized: () => { guard(); runBudget.assertExecutionDeadline(); admission.assertDispatchLease() },
      signal: lifetime.signal })
    return { host, validator, authorization, close }
  }
  let result: Awaited<ReturnType<typeof runSameProcessLiveTrial>> | undefined, failure: unknown, diagnosticsUnavailable: unknown
  try {
    try { mkdirSync(path.join(root, 'diagnostics'), { recursive: true }) }
    catch (error) { diagnosticsUnavailable = error } // separate from task failure; does not abort the run
    result = await runSameProcessLiveTrial({ root, authorization: consent, nodeOptions, runtimeDigest: spec.installationDigest,
      dockerJoint: { installation, automation, prepareExecution },
      reviewCandidate: async () => { throw new Error('USER_AUTOMATION_REQUIRED') }, checkpointDecision: () => 'APPROVE_CONTINUE',
      diagnostics: { outputsRoot: path.join(root, 'diagnostics') },
      observe: event => writeNew(path.join(root, 'logs', randomUUID()+'.json'), JSON.stringify(event)),
      observeFailure: error => { try { writeNew(path.join(root, 'diagnostics', `failure-${randomUUID()}.json`),
        JSON.stringify({ error: safeDockerJointControllerError(error) })) } catch { /* diagnostic observation is read-only */ } } })
    need(result?.status === 'TASK_COMPLETED', 'USER_JOINT_E2E_NOT_COMPLETED')
  } catch (error) { failure = error }
  try { await close() } catch (error) { failure = failure ? new AggregateError([failure, error], 'USER_RUN_AND_CLEANUP_FAILED') : error }
  writeNew(path.join(root, 'controller-result.json'), JSON.stringify({ trustModel: CURRENT_USER_TRUST, result,
    failure: failure ? safeDockerJointControllerError(failure) : null,
    diagnosticsUnavailable: diagnosticsUnavailable ? safeDockerJointControllerError(diagnosticsUnavailable) : null,
    retryAllowed: false }, null, 2))
  if (failure) throw failure
  return result
}

export async function currentUserMain(args: readonly string[]) {
  if (args[0] === 'run-input-guardian') return runGrantedGuardian(args.slice(1))
  if ((RUN_INPUT_MODES as readonly string[]).includes(args[0])) return currentUserRunInputMain(args,
    { ...runtimeDependencies(), execute: runUserCoding })
  need(args[0] !== 'launch' && args[0] !== 'run', 'USER_LEGACY_MUTATING_MODE_DISABLED')
  need(args.length === 5 && ['inspect', 'preflight'].includes(args[0]), 'USER_FIXED_ARGUMENTS_REQUIRED')
  const [mode, planPath, planSha256, packagePath, packageSha256] = args
  const planBytes = regularBytes(planPath, 16384), packageBytes = regularBytes(packagePath, 32768)
  need(sha(planBytes) === planSha256 && sha(packageBytes) === packageSha256, 'USER_FROZEN_INPUT_HASH_MISMATCH')
  const identity = currentUserIdentity(), local = process.env.LOCALAPPDATA
  need(local && realpathSync(local) === local && process.execArgv.length === 0 && !process.env.NODE_OPTIONS && !process.env.NODE_PATH, 'USER_NATIVE_RUNTIME_REQUIRED')
  const plan = parseCurrentUserPlan(JSON.parse(planBytes.toString('utf8')), local, identity.sid)
  const spec = userPackageSchema.parse(JSON.parse(packageBytes.toString('utf8')))
  need(plan.packageSha256 === packageSha256 && spec.versionId === plan.versionId
    && sha256Canonical(inventory(plan, spec)) === spec.installationDigest, 'USER_PACKAGE_PLAN_BINDING_REJECTED')
  if (mode === 'preflight') {
    const source = path.join(path.dirname(packagePath), 'candidate')
    inspectUserPackage(source, spec); inspectUserTaskInputs(source, plan)
    return { status: 'PASS_OFFLINE', scope: 'USER_CANDIDATE_NATIVE_READONLY_PREFLIGHT', identity,
      installationDigest: spec.installationDigest, runId: plan.runId, deployed: false, claimConsumed: false, modelsCalled: 0 }
  }
  need(process.execPath === path.join(plan.installationRoot, 'node.exe')
    && path.resolve(process.argv[1]) === path.join(plan.installationRoot, 'controller.mjs'), 'USER_INSTALLED_ENTRY_REQUIRED')
  inspectUserPackage(plan.installationRoot, spec)
  await inspectControllerInstallation(inventory(plan, spec), spec.installationDigest)
  return { status: 'USER_INSTALLATION_READBACK_ACCEPTED', installationDigest: spec.installationDigest, identity, trustModel: CURRENT_USER_TRUST }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(await currentUserMain(process.argv.slice(2)))) }
  catch (error) {
    const safe = error instanceof Error && /^(USER|CURRENT_USER)_[A-Z0-9_]{1,120}$/.test(error.message)
      ? { status: 'NOT_COMPLETED', firstUnderlyingError: error.message, retryAllowed: false }
      : safeDockerJointControllerError(error)
    console.error(JSON.stringify(safe)); process.exitCode = 1
  }
}
