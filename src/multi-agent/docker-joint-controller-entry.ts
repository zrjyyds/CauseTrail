import { prepareDockerJointControllerAdmission } from './docker-coding-admission.js'
export { prepareDockerJointControllerAdmission } from './docker-coding-admission.js'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { loadProtectedDockerJointInstallationAuthority, readProtectedDockerJointInstallationAuthority,
  loadProtectedDockerJointTaskAuthority, assertProtectedDockerJointTaskAuthority, readProtectedDockerJointTaskAuthority,
  claimProtectedDockerJointTaskStart,
  prepareDelegatedDockerJointAdmission, activateAndLoadDelegatedDockerJointAdmission,
  loadProtectedDockerJointAdmissionSelfTestAuthority, readProtectedDockerJointAdmissionSelfTestAuthority,
  runProtectedDockerJointAdmissionSelfTest,
  type ProtectedDockerJointInstallationAuthority, type ProtectedDockerJointTaskAuthority } from './controller-installation.js'
import { createDockerJointBoundedTrialConsent } from './trial-live-consent.js'
import { createCodingV2Admission, type CodingV2Admission, type CodingV2Scope } from './coding-authorization-v2.js'
import { createDockerJointCodingV2Host, type DockerJointCodingV2Host } from './coding-v2-trusted-host.js'
import { createDockerJointValidatorExecution, type TrustedValidatorExecution } from './validator-trusted-execution.js'
import { prepareDockerTTLValidatorAssets } from './ttl-validator-assets.js'
import { createDockerTTLDevelopmentRunner } from './real-model-coding-trial-task.js'
import { runSameProcessLiveTrial, type TrialLauncherOptions } from './same-process-trial-launcher.js'
import { createTrialTerminalInteraction } from './trial-terminal-interaction.js'
import { createDockerJointAutomation } from './docker-joint-automation.js'
import { createTrialFailureEvidence, safeTrialFailureError } from './trial-failure-telemetry.js'
import { TRIAL_TEST_COMMAND } from './trial-coding-application-session.js'
import { DOCKER_JOINT_CODING_BUDGET, DOCKER_JOINT_VALIDATOR_MAX_MS } from './docker-joint-time-limits.js'
import type { TrialTask, TrialCandidate } from './real-model-coding-trial-v1.js'

const argumentsSchema = z.tuple([z.literal('run'), z.literal('--installation'), z.string().regex(/^[a-f0-9]{64}$/),
  z.literal('--task-grant'), z.string().uuid()])
const selfTestArgumentsSchema = z.tuple([z.literal('admission-self-test'), z.literal('--installation'), z.string().regex(/^[a-f0-9]{64}$/),
  z.literal('--task-grant'), z.string().uuid()])
export function parseDockerJointControllerArguments(args: readonly string[]) {
  const checked = argumentsSchema.safeParse(args)
  if (!checked.success) throw new Error('DOCKER_JOINT_CONTROLLER_ARGUMENTS_REJECTED')
  return Object.freeze({ installationDigest: checked.data[2], grantId: checked.data[4] })
}
export function parseDockerJointAdmissionSelfTestArguments(args: readonly string[]) {
  const checked = selfTestArgumentsSchema.safeParse(args)
  if (!checked.success) throw new Error('DOCKER_JOINT_ADMISSION_SELF_TEST_ARGUMENTS_REJECTED')
  return Object.freeze({ installationDigest: checked.data[2], grantId: checked.data[4] })
}
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

/** Reject a worktree/wrapper before invoking any protected getter. The loader
 * still verifies the actual inventory, OS process image and file bytes. */
export function assertInstalledDockerJointControllerEntry(): void {
  const url = new URL(import.meta.url), filename = url.protocol === 'file:' ? fileURLToPath(url) : ''
  const injected = process.execArgv.length || Object.keys(process.env).some(name => ['NODE_OPTIONS', 'NODE_PATH'].includes(name.toUpperCase())
    && process.env[name] !== undefined && process.env[name] !== '')
  if (process.platform !== 'win32' || url.search || url.hash || injected
    || !/^C:\\Program Files\\MiniCodeJointController\\versions\\controller-[A-Za-z0-9_-]{1,100}\\controller\.mjs$/i.test(filename)
    || !process.argv[1] || path.resolve(process.argv[1]).toLowerCase() !== filename.toLowerCase()
    || process.execPath.toLowerCase() !== path.join(path.dirname(filename), 'node.exe').toLowerCase()) {
    throw new Error('DOCKER_JOINT_CONTROLLER_INSTALLED_ENTRY_REQUIRED')
  }
}

function regularFile(filename: string, maximum: number): Buffer {
  if (!path.isAbsolute(filename) || path.resolve(filename) !== filename) throw new Error('DOCKER_JOINT_CONTROLLER_FILE_PATH_REJECTED')
  let cursor = path.parse(filename).root
  for (const part of path.relative(cursor, filename).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    if (lstatSync(cursor).isSymbolicLink()) throw new Error('DOCKER_JOINT_CONTROLLER_FILE_LINK_REJECTED')
  }
  const before = lstatSync(filename)
  if (!before.isFile() || before.nlink !== 1 || before.size > maximum || realpathSync(filename) !== filename) {
    throw new Error('DOCKER_JOINT_CONTROLLER_FILE_REJECTED')
  }
  const bytes = readFileSync(filename), after = lstatSync(filename)
  if (bytes.length !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) {
    throw new Error('DOCKER_JOINT_CONTROLLER_FILE_CHANGED')
  }
  return bytes
}

function loadInstalledAssets(installation: ProtectedDockerJointInstallationAuthority, taskAuthority: ProtectedDockerJointTaskAuthority) {
  installation.assertCurrent(); assertProtectedDockerJointTaskAuthority(taskAuthority)
  const installed = readProtectedDockerJointInstallationAuthority(installation), task = readProtectedDockerJointTaskAuthority(taskAuthority)
  const compilerPath = path.join(installed.installationRoot, 'validator-assets/trusted/ttl-compiler.mjs')
  const compiler = regularFile(compilerPath, 16 * 1024 * 1024)
  if (!compiler.equals(Buffer.from(compiler.toString('utf8')))) throw new Error('DOCKER_JOINT_CONTROLLER_ASSET_UTF8_REJECTED')
  const assets = prepareDockerTTLValidatorAssets(compiler.toString('utf8'))
  if (assets.testManifestDigest !== task.testManifestDigest
    || sha256Canonical(assets.contract.files) !== sha256Canonical(task.validatorAssetManifest.files)) {
    throw new Error('DOCKER_JOINT_CONTROLLER_TEST_DEFINITION_REJECTED')
  }
  for (const file of assets.contract.files) {
    const bytes = regularFile(path.join(installed.installationRoot, 'validator-assets', file.path), 16 * 1024 * 1024)
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw new Error('DOCKER_JOINT_CONTROLLER_ASSET_BYTES_REJECTED')
  }
  const preloadPath = path.join(installed.installationRoot, 'coding-v2-network-guard.mjs')
  const preload = regularFile(preloadPath, 65536)
  const pin = installed.inventory.files.find(file => file.path === 'coding-v2-network-guard.mjs')
  if (!pin || pin.bytes !== preload.length || pin.sha256 !== sha256(preload)) throw new Error('DOCKER_JOINT_CONTROLLER_PRELOAD_REJECTED')
  return { assets, preloadPath, preloadSha256: sha256(preload), nodeOptions: '--import=' + pathToFileURL(preloadPath).href }
}

async function prepareRunRoot(taskAuthority: ProtectedDockerJointTaskAuthority) {
  assertProtectedDockerJointTaskAuthority(taskAuthority)
  const state = readProtectedDockerJointTaskAuthority(taskAuthority), { task, runRoot } = state
  const temp = realpathSync(os.tmpdir()), relative = path.relative(temp, runRoot)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
    || path.resolve(runRoot) !== runRoot || realpathSync(path.dirname(runRoot)) !== path.dirname(runRoot)
    || task.sourcePath !== path.join(runRoot, 'workspace/src/ttl-cache.ts')
    || task.runnerPath !== path.join(runRoot, 'workspace/check.mjs')
    || state.security.paths.evidenceRoot !== path.join(runRoot, 'evidence')
    || state.security.paths.logsRoot !== path.join(runRoot, 'logs')
    || state.security.paths.stateRoot !== path.join(runRoot, 'state')) throw new Error('DOCKER_JOINT_CONTROLLER_RUN_PATH_REJECTED')
  const runner = createDockerTTLDevelopmentRunner()
  if (sha256(runner) !== task.runnerSha256) throw new Error('DOCKER_JOINT_CONTROLLER_RUNNER_REJECTED')
  await mkdir(runRoot, { recursive: false })
  const frozen = { taskDigest: sha256Canonical(task), sourceSha256: sha256(task.initialSource), runnerSha256: sha256(runner) }
  return { runner, frozen }
}

async function initializeRun(taskAuthority: ProtectedDockerJointTaskAuthority, prepared: Awaited<ReturnType<typeof prepareRunRoot>>) {
  const { task, runRoot } = readProtectedDockerJointTaskAuthority(taskAuthority), { runner, frozen } = prepared
  await mkdir(path.join(runRoot, 'workspace')); await mkdir(path.join(runRoot, 'workspace/src'))
  for (const name of ['evidence', 'logs', 'state']) await mkdir(path.join(runRoot, name))
  await writeFile(task.sourcePath, task.initialSource, { flag: 'wx' })
  await writeFile(task.runnerPath, runner, { flag: 'wx' })
  await writeFile(path.join(runRoot, 'task.json'), JSON.stringify(task, null, 2) + '\n', { flag: 'wx' })
  await writeFile(path.join(runRoot, 'freeze.json'), JSON.stringify(frozen, null, 2) + '\n', { flag: 'wx' })
  assertProtectedDockerJointTaskAuthority(taskAuthority)
  return frozen
}

type DockerPreparationInput = Parameters<NonNullable<TrialLauncherOptions['dockerJoint']>['prepareExecution']>[0]

/** Data preparation only. The result is PENDING and cannot create a FORMAL Host
 * without a delegated signature, protected claim and private Run Authority. */

/** Compose the existing Host/Validator, never expose this control callback as a model tool. */
function prepareInstalledExecution(installation: ProtectedDockerJointInstallationAuthority,
  taskAuthority: ProtectedDockerJointTaskAuthority, installed: ReturnType<typeof loadInstalledAssets>,
  evidence: ReturnType<typeof createTrialFailureEvidence>) {
  const lifetime = new AbortController()
  let host: DockerJointCodingV2Host | undefined, validator: TrustedValidatorExecution | undefined, admission: CodingV2Admission | undefined
  let attempted = false, closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    lifetime.abort(new Error('DOCKER_JOINT_CONTROLLER_CLOSED')); host?.abort(); validator?.cancel?.()
    const settlements = await Promise.allSettled([host?.closeAsync(), validator?.closeAsync?.()])
    admission?.invalidate()
    const errors = settlements.filter((value): value is PromiseRejectedResult => value.status === 'rejected').map(value => value.reason)
    if (errors.length) throw new AggregateError(errors, 'DOCKER_JOINT_CONTROLLER_CLEANUP_UNCONFIRMED')
  })()
  const prepareExecution = async (input: DockerPreparationInput, signal?: AbortSignal) => {
    if (attempted) throw new Error('DOCKER_JOINT_CONTROLLER_PREPARATION_REPLAY_REJECTED')
    attempted = true
    try {
      signal?.throwIfAborted(); lifetime.signal.throwIfAborted(); installation.assertCurrent()
      assertProtectedDockerJointTaskAuthority(taskAuthority)
      const state = readProtectedDockerJointTaskAuthority(taskAuthority), { task, candidate, proposal, approval, runBudget } = input
      if (sha256Canonical(task) !== sha256Canonical(state.task) || candidate.taskDigest !== sha256Canonical(task)
        || candidate.planDigest !== sha256Canonical(proposal.plan) || candidate.sha256 !== sha256(candidate.source)
        || approval.candidateSha256 !== candidate.sha256) throw new Error('DOCKER_JOINT_CONTROLLER_CANDIDATE_REJECTED')
      const workspaceRoot = path.dirname(task.runnerPath)
      const reviewerPublicKey = createPublicKey(state.reviewerPublicKeySpki)
      runBudget.assertExecutionDeadline()
      const parentExpiresAt = new Date(Math.min(Date.parse(state.taskGrant.expiresAt), Date.parse(state.tokenGrant.expiresAt),
        Date.now() + Math.floor(runBudget.absoluteRemainingMs()))).toISOString()
      admission = prepareDockerJointControllerAdmission({ task, candidate, planDigest: candidate.planDigest, planRevision: proposal.plan.revision,
        approvalId: approval.approvalId, reviewerKeyId: state.reviewerKeyId, reviewerPublicKeySpki: state.reviewerPublicKeySpki,
        nodeOptions: installed.nodeOptions, preloadSha256: installed.preloadSha256,
        installationDigest: state.taskGrant.installationDigest, runGrantDigest: state.runGrantDigest,
        workerDeploymentDigest: sha256Canonical(state.workerDeployment), imageId: state.workerDeployment.accessContract!.imageId,
        testManifestDigest: state.testManifestDigest, executionWindow: {
          remainingActiveMs: Math.min(runBudget.remainingActiveMs(), runBudget.absoluteRemainingMs()), absoluteExpiresAt: parentExpiresAt } })
      const scope = admission.request.scope
      evidence.controllerStage('DERIVE_REQUESTED')
      await prepareDelegatedDockerJointAdmission({ taskAuthority, admission, candidateSource: candidate.source, proposal })
      const issued = await activateAndLoadDelegatedDockerJointAdmission({ taskAuthority, admission, signal })
      evidence.controllerStage('DERIVE_VERIFIED')
      signal?.throwIfAborted(); lifetime.signal.throwIfAborted()
      host = await createDockerJointCodingV2Host({ taskId: task.taskId, runId: task.runId, planDigest: candidate.planDigest,
        planRevision: proposal.plan.revision, workspaceRoot, reviewerKeyId: state.reviewerKeyId, reviewerPublicKey,
        files: scope.files, budget: scope.budget, nodeOptions: installed.nodeOptions,
        command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: scope.command.timeoutMs,
          maxOutputBytes: scope.command.maxOutputBytes, requiredFileSha256: [{ path: 'src/ttl-cache.ts', sha256: candidate.sha256 }] },
        runBudget, cancelExecution: close, admission, protectedAuthority: issued.authority })
      validator = createDockerJointValidatorExecution({ mode: 'FORMAL', taskId: task.taskId, runId: task.runId,
        candidatePath: task.sourcePath, candidateSha256: candidate.sha256, installationDigest: state.taskGrant.installationDigest,
        runGrantDigest: state.runGrantDigest, admissionRequestDigest: admission.request.digest,
        imageId: state.workerDeployment.accessContract!.imageId, runtimeSha256: state.workerDeployment.nodeSha256,
        containerProgram: '/usr/local/bin/node', assets: installed.assets, protectedAuthority: issued.authority,
        validForMs: Math.min(DOCKER_JOINT_VALIDATOR_MAX_MS, runBudget.grant.limits.maxValidatorDurationMs),
        observeFailure: evidence.freezeControllerFailure,
        observeFailureSettlement: evidence.settleValidatorFailure,
        assertAuthorized: () => { runBudget.assertExecutionDeadline(); admission!.assertDispatchLease() }, signal: lifetime.signal })
      signal?.throwIfAborted(); assertProtectedDockerJointTaskAuthority(taskAuthority)
      return Object.freeze({ host, validator, authorization: issued.authorization, close })
    } catch (error) {
      let firstError = error
      try { evidence.freezeControllerFailure(error) }
      catch (evidenceError) { firstError = new AggregateError([error, evidenceError], 'DOCKER_JOINT_CONTROLLER_EVIDENCE_FAILED') }
      try { await close() } catch (cleanupError) { throw new AggregateError([firstError, cleanupError], 'DOCKER_JOINT_CONTROLLER_PREPARATION_AND_CLEANUP_FAILED') }
      throw firstError
    }
  }
  return Object.freeze({ prepareExecution, close })
}

export async function runInstalledDockerJointController(args: readonly string[]) {
  const selected = parseDockerJointControllerArguments(args)
  assertInstalledDockerJointControllerEntry()
  const installation = loadProtectedDockerJointInstallationAuthority({ installationDigest: selected.installationDigest })
  const taskAuthority = loadProtectedDockerJointTaskAuthority({ installationAuthority: installation, grantId: selected.grantId })
  const state = readProtectedDockerJointTaskAuthority(taskAuthority)
  // A local Evidence root is reserved before the first protected consumption.
  // It is never an authority or replay ledger and is not automatically removed.
  const prepared = await prepareRunRoot(taskAuthority)
  const inventory = readProtectedDockerJointInstallationAuthority(installation).inventory
  const evidence = createTrialFailureEvidence(state.runRoot, prepared.frozen, { taskId: state.task.taskId, runId: state.task.runId,
    initialAttemptId: state.task.runId + '-attempt-A', installationDigest: selected.installationDigest, grantId: selected.grantId,
    taskGrantDigest: state.taskGrantDigest, nodeSha256: inventory.files.find(file => file.path === 'node.exe')!.sha256,
    entrySha256: inventory.files.find(file => file.path === 'controller.mjs')!.sha256 }, state.tokenGrant.limits)
  let execution: ReturnType<typeof prepareInstalledExecution> | undefined
  let result: Awaited<ReturnType<typeof runSameProcessLiveTrial>> | undefined, firstError: unknown
  try {
    evidence.controllerStage('PRE_START')
    const installed = loadInstalledAssets(installation, taskAuthority)
    // Windows review is interactive; the Linux Worker still uses non-TTY pipes.
    const automation = state.taskGrant.automation ? createDockerJointAutomation(taskAuthority) : undefined
    const interaction = automation ?? createTrialTerminalInteraction(state.runRoot)
    evidence.controllerStage('START_REQUESTED')
    await claimProtectedDockerJointTaskStart({ taskAuthority })
    evidence.controllerStage('START_VERIFIED')
    const authorization = createDockerJointBoundedTrialConsent(taskAuthority)
    evidence.controllerStage('RUN_INITIALIZATION')
    await initializeRun(taskAuthority, prepared)
    execution = prepareInstalledExecution(installation, taskAuthority, installed, evidence)
    evidence.controllerStage('MODEL_AND_CODING')
    result = await runSameProcessLiveTrial({ root: state.runRoot, authorization, runtimeDigest: selected.installationDigest,
      nodeOptions: installed.nodeOptions, dockerJoint: { installation, prepareExecution: execution.prepareExecution, automation },
      reviewCandidate: interaction.reviewCandidate, checkpointDecision: automation ? undefined : (interaction as ReturnType<typeof createTrialTerminalInteraction>).checkpointDecision,
      diagnostics: { outputsRoot: path.join(state.runRoot, 'evidence') }, observe: evidence.observe,
      observeFailure: evidence.freezeControllerFailure })
    if (result.status !== 'TASK_COMPLETED') evidence.freezeControllerFailure(new Error(result.reason ?? 'DOCKER_JOINT_CONTROLLER_NOT_COMPLETED'))
  } catch (error) {
    firstError = error
    try { evidence.freezeControllerFailure(error) }
    catch (evidenceError) { firstError = new AggregateError([error, evidenceError], 'DOCKER_JOINT_CONTROLLER_EVIDENCE_FAILED') }
  }
  try { evidence.controllerStage('CLEANUP') }
  catch (evidenceError) {
    firstError = firstError ? new AggregateError([firstError, evidenceError], 'DOCKER_JOINT_CONTROLLER_EVIDENCE_FAILED') : evidenceError
  }
  try { await execution?.close() }
  catch (cleanupError) {
    firstError = firstError ? new AggregateError([firstError, cleanupError], 'DOCKER_JOINT_CONTROLLER_EXECUTION_AND_CLEANUP_FAILED') : cleanupError
  }
  try {
    if (firstError) evidence.freezeControllerFailure(firstError)
    evidence.controllerStage('TERMINAL')
    evidence.finish(!firstError && result?.status === 'TASK_COMPLETED' ? 'TASK_COMPLETED' : 'NOT_COMPLETED', firstError ? 'CLI_EXCEPTION' : 'RETURNED_RESULT')
    await writeFile(path.join(state.runRoot, 'controller-result.json'), JSON.stringify({ result,
      ...(firstError ? { failure: safeDockerJointControllerError(firstError) } : {}) }, null, 2) + '\n', { flag: 'wx' })
  } catch (evidenceError) {
    firstError = firstError ? new AggregateError([firstError, evidenceError], 'DOCKER_JOINT_CONTROLLER_EVIDENCE_FAILED') : evidenceError
  }
  if (firstError) throw firstError
  return result!
}

export async function runInstalledDockerJointAdmissionSelfTest(args: readonly string[]) {
  const selected = parseDockerJointAdmissionSelfTestArguments(args)
  assertInstalledDockerJointControllerEntry()
  const installationAuthority = loadProtectedDockerJointInstallationAuthority({ installationDigest: selected.installationDigest })
  const taskAuthority = loadProtectedDockerJointAdmissionSelfTestAuthority({ installationAuthority, grantId: selected.grantId })
  const state = readProtectedDockerJointAdmissionSelfTestAuthority(taskAuthority)
  await initializeDockerJointAdmissionSelfTestEvidence(state.runRoot, { installationDigest: selected.installationDigest,
    grantId: selected.grantId, taskGrantDigest: state.taskGrantDigest, definitionDigest: sha256Canonical(state.selfTest) })
  try {
    const result = await runProtectedDockerJointAdmissionSelfTest({ taskAuthority })
    const controllerEvidencePath = path.join(state.runRoot, 'admission-self-test-result.json')
    await writeFile(controllerEvidencePath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
    return Object.freeze({ ...result, controllerEvidencePath })
  } catch (error) {
    try {
      await writeFile(path.join(state.runRoot, 'admission-self-test-failure.json'), JSON.stringify(safeDockerJointControllerError(error), null, 2) + '\n', { flag: 'wx' })
    } catch (evidenceError) { throw new AggregateError([error, evidenceError], 'DOCKER_JOINT_ADMISSION_SELF_TEST_EVIDENCE_FAILED') }
    throw error
  }
}

/** Ordinary Evidence only, never an authority or replay ledger. No workspace,
 * candidate file, Node runner, compiler or model input is created here. */
export async function initializeDockerJointAdmissionSelfTestEvidence(root: string, binding: Readonly<{
  installationDigest: string; grantId: string; taskGrantDigest: string; definitionDigest: string
}>) {
  const checked = z.object({ installationDigest: z.string().regex(/^[a-f0-9]{64}$/), grantId: z.string().uuid(),
    taskGrantDigest: z.string().regex(/^[a-f0-9]{64}$/), definitionDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(binding)
  const temp = realpathSync(os.tmpdir()), relative = path.relative(temp, root)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
    || path.resolve(root) !== root || realpathSync(path.dirname(root)) !== path.dirname(root)) {
    throw new Error('DOCKER_JOINT_ADMISSION_SELF_TEST_EVIDENCE_PATH_REJECTED')
  }
  let cursor = path.parse(root).root
  for (const part of path.relative(cursor, path.dirname(root)).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    const stat = lstatSync(cursor)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('DOCKER_JOINT_ADMISSION_SELF_TEST_EVIDENCE_PATH_REJECTED')
  }
  await mkdir(root, { recursive: false })
  await writeFile(path.join(root, 'admission-self-test-inputs.json'), JSON.stringify({ protocol: 'causetrail.admission-self-test-local-inputs.v1',
    ...checked, scope: 'NONPAYING_CONTROL_PLANE_SELF_TEST_ONLY', formalAcceptance: 'NOT_VERIFIED' }, null, 2) + '\n', { flag: 'wx' })
}

export function safeDockerJointControllerError(error: unknown) {
  return safeTrialFailureError(error)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2)
    if (args[0] === 'admission-self-test') {
      console.log(JSON.stringify(await runInstalledDockerJointAdmissionSelfTest(args)))
    } else {
      const result = await runInstalledDockerJointController(args)
      console.log(JSON.stringify({ status: result.status, formalAcceptance: 'NOT_VERIFIED' }))
      if (result.status !== 'TASK_COMPLETED') process.exitCode = 1
    }
  } catch (error) { console.error(JSON.stringify(safeDockerJointControllerError(error))); process.exitCode = 1 }
}
