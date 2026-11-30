import { assertTrialApiAuthorization, runTestOnlySameProcessTrial, runTestOnlyWindowsValidatorTrial, runSameProcessLiveTrial } from './same-process-trial-launcher.js'
import { inspectJointDeployment, assertJointLiveReady, verifyJointControllerDeployment, readJointDeploymentProof, consumeJointTestOnlyDeployment, type JointDeploymentManifest } from './trial-joint-readiness.js'
import { confirmBoundedTrialInTerminal } from './trial-live-consent.js'
import { appendFileSync, writeFileSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { createSupervisedTrialTransport, type TrialWorkerIO } from './trial-worker-supervision.js'
import { createLocalProcessWorkerIO, type LocalProcessScenario, type LocalProcessEvent } from './trial-local-process.js'
import { inspectIndependentCodingSnapshotV1 } from './independent-coding-validator-v1.js'
import { assertTrialInteractiveTerminal, createTrialTerminalInteraction } from './trial-terminal-interaction.js'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { inspectFrozenTrial } from './real-model-provider-readiness.js'
import { createNativeValidatorPreparation, assertNativeValidatorScope, type NativeValidatorDeployment } from './trial-native-validator.js'
import { JOINT_CODE_FILES, jointCodePaths } from './trial-joint-assets.js'
import { createNativeCandidatePreparation, createOfflineNativeCandidatePreflight, assertNativeCandidatePreparation,
  type NativeCandidatePreparation, type NativeCandidateDeployment, type NativeCandidateLaunchMessage } from './trial-native-candidate.js'
import { startAuthenticatedWindowsPipe } from './windows-coding-v2-native-transport.js'
import { createTrialProviders, preflightTrialProviderCredentials, TRIAL_MODELS, TRIAL_LIMITS } from './real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from './trial-provider-endpoints.js'
import { inspectControllerRunBinding, inspectControllerRunContract,
  type ControllerInstallation, type ControllerRunBinding, type ControllerRunContract } from './controller-installation.js'
import { TRIAL_CODING_BUDGET, TRIAL_TEST_COMMAND } from './trial-coding-application-session.js'
import type { TrialTask } from './real-model-coding-trial-v1.js'
import { createCommandExecutor } from '../execution/index.js'
import type { DockerSandboxConfig } from '../execution/types.js'
import { assertControllerReuseFormalReady, inspectControllerRunPreparation, prepareDailyControllerRun,
  claimDailyControllerRun, readDailyControllerProcessIdentity, type ControllerDailyRunPreparation } from './controller-reuse-readiness.js'
import { inspectTrustedValidatorExecution, type TrustedValidatorExecution } from './validator-trusted-execution.js'
import type { CodingV2Admission } from './coding-authorization-v2.js'

type CurrentCandidateTrial = Omit<Parameters<typeof runTestOnlySameProcessTrial>[0], 'candidateExecution'>

/** The new daily entry does not invoke the legacy SID1035/native preparation.
 * Its accepted path is an ordinary offline contract until protected ReadBack,
 * Docker execution and independent test authorities are actually deployed. */
export async function prepareDailyJointControllerRun(options: Readonly<{
  preparation: Parameters<typeof prepareDailyControllerRun>[0]; validator: TrustedValidatorExecution
}>) {
  const validator = inspectTrustedValidatorExecution(options.validator), scope = options.preparation.securityScope
  if (validator.taskId !== options.preparation.task.taskId || validator.runId !== options.preparation.task.runId
    || validator.testDefinitionDigest !== scope.validator.testDefinitionDigest
    || options.preparation.runtime.validatorAcceptanceScope !== 'INDEPENDENT_TEST_EXECUTION_REQUIRED') {
    throw new Error('CONTROLLER_DAILY_INDEPENDENT_VALIDATOR_SCOPE_REJECTED')
  }
  return prepareDailyControllerRun(options.preparation)
}

export async function startDailyJointControllerRun(options: Readonly<{
  mode: 'OFFLINE_PROTOCOL' | 'WINDOWS_TEST_ONLY' | 'FORMAL'; preparation: ControllerDailyRunPreparation; admission: CodingV2Admission
}>) {
  if (!['OFFLINE_PROTOCOL', 'WINDOWS_TEST_ONLY', 'FORMAL'].includes(options.mode)) throw new Error('CONTROLLER_DAILY_MODE_REJECTED')
  if (options.mode === 'FORMAL') assertControllerReuseFormalReady()
  if (options.mode === 'WINDOWS_TEST_ONLY') readDailyControllerProcessIdentity()
  return claimDailyControllerRun(options)
}

export function jointValidatorDeployment(candidate: NativeCandidateDeployment): NativeValidatorDeployment {
  const paths = jointCodePaths(candidate.versionRoot)
  if (candidate.layout !== 'JOINT_CODE_V1' || !['FORMAL_WINDOWS_JOINT_V1', 'WINDOWS_JOINT_TEST_ONLY_V1'].includes(candidate.executionMode)
    || candidate.attempts.A !== `${candidate.runId}-attempt-A` || candidate.command.program !== paths.node
    || candidate.files.length !== JOINT_CODE_FILES.length
    || candidate.files.find(file => file.path === 'runtime/ttl-runner.mjs')?.sha256 !== candidate.runnerSha256) {
    throw new Error('TRIAL_FORMAL_JOINT_ASSET_CONTRACT_REJECTED')
  }
  const deployment = { root: candidate.versionRoot, taskId: candidate.taskId, runId: candidate.runId,
    executionMode: candidate.executionMode as 'FORMAL_WINDOWS_JOINT_V1' | 'WINDOWS_JOINT_TEST_ONLY_V1',
    taskDigest: candidate.taskDigest, attemptId: candidate.attempts.B, layout: 'JOINT_CODE_V1' as const,
    assets: candidate.files.map(file => ({ file: 'code/' + file.path, bytes: file.length, sha256: file.sha256 })) }
  assertNativeValidatorScope(deployment, sha256Canonical(deployment))
  return Object.freeze({ ...deployment, assets: Object.freeze(deployment.assets.map(file => Object.freeze(file))) })
}

export async function prepareFormalJointNativeController(options: Readonly<{
  root: string; deployment: NativeCandidateDeployment; deploymentDigest: string; signal?: AbortSignal
}>) {
  if (sha256Canonical(options.deployment) !== options.deploymentDigest) throw new Error('TRIAL_FORMAL_DEPLOYMENT_DIGEST_REJECTED')
  const deployment = jointValidatorDeployment(options.deployment)
  const task = JSON.parse(await readFile(path.join(options.root, 'task.json'), 'utf8'))
  if ((await inspectFrozenTrial(options.root)).taskDigest !== deployment.taskDigest
    || task.taskId !== deployment.taskId || task.runId !== deployment.runId
    || task.runnerSha256 !== options.deployment.runnerSha256
    || path.relative(path.dirname(task.runnerPath), task.sourcePath).split(path.sep).join('/') !== options.deployment.sourceFile) {
    throw new Error('TRIAL_FORMAL_JOINT_TASK_REJECTED')
  }
  const candidate = await createNativeCandidatePreparation({ ...options, workspaceRoot: path.dirname(task.runnerPath) })
  let broker: Awaited<ReturnType<typeof startAuthenticatedWindowsPipe>> | undefined
  try {
    broker = await startAuthenticatedWindowsPipe(`\\\\.\\pipe\\minicode-t2-${task.runId}`, {
      reviewerSid: 'S-1-5-21-4275230604-61085315-700931950-1035',
      executorSid: 'S-1-5-21-4275230604-61085315-700931950-1033' }, async () => { throw new Error('NO_METHODS_IN_CANDIDATE_PROBE') },
    () => { void candidate.close().catch(() => undefined) })
    const validator = await createNativeValidatorPreparation({ deployment, deploymentDigest: sha256Canonical(deployment), signal: options.signal })
    let closed: Promise<void> | undefined
    return Object.freeze({ candidate, validator: validator.preparation,
      close: () => closed ??= (async () => {
        try { await validator.close() } finally { try { await candidate.close() } finally { broker?.close(); await broker?.terminated } }
      })() })
  } catch (error) { try { await candidate.close() } finally { broker?.close(); await broker?.terminated }; throw error }
}

async function runCurrentCandidateController(trial: CurrentCandidateTrial, native: NativeCandidatePreparation) {
  assertNativeCandidatePreparation(native)
  const frozen = await inspectFrozenTrial(trial.root)
  const task = JSON.parse(await readFile(path.join(trial.root, 'task.json'), 'utf8'))
  if (frozen.taskDigest !== native.deployment.taskDigest || task.taskId !== native.deployment.taskId
    || task.runId !== native.deployment.runId || task.runnerSha256 !== native.deployment.runnerSha256
    || path.relative(path.dirname(task.runnerPath), task.sourcePath).split(path.sep).join('/') !== native.deployment.sourceFile) {
    throw new Error('TRIAL_NATIVE_CURRENT_CANDIDATE_TASK_REJECTED')
  }
  return runTestOnlySameProcessTrial({ ...trial, candidateExecution: native.execution })
}

export async function runOfflineCurrentCandidatePreflight(options: Readonly<{
  trial: CurrentCandidateTrial; deployment: NativeCandidateDeployment
  beforeProcessStart: (message: NativeCandidateLaunchMessage) => Promise<never>
}>) {
  const task = JSON.parse(await readFile(path.join(options.trial.root, 'task.json'), 'utf8'))
  const native = createOfflineNativeCandidatePreflight({ deployment: options.deployment,
    workspaceRoot: path.dirname(task.runnerPath), beforeProcessStart: options.beforeProcessStart })
  try { return await runCurrentCandidateController(options.trial, native) } finally { await native.close() }
}

export async function runWindowsCurrentCandidateController(options: Readonly<{
  trial: CurrentCandidateTrial; deployment: NativeCandidateDeployment; deploymentDigest: string
}>) {
  if (options.trial.providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
  const task = JSON.parse(await readFile(path.join(options.trial.root, 'task.json'), 'utf8'))
  assertTrialApiAuthorization(options.trial.authorization, task, 'TEST_ONLY')
  const native = await createNativeCandidatePreparation({ ...options, workspaceRoot: path.dirname(task.runnerPath) })
  let broker: Awaited<ReturnType<typeof startAuthenticatedWindowsPipe>> | undefined
  try {
    broker = await startAuthenticatedWindowsPipe(`\\\\.\\pipe\\minicode-t2-${task.runId}`, {
      reviewerSid: 'S-1-5-21-4275230604-61085315-700931950-1035',
      executorSid: 'S-1-5-21-4275230604-61085315-700931950-1033' }, async () => { throw new Error('NO_METHODS_IN_CANDIDATE_PROBE') },
    () => { void native.close().catch(() => undefined) })
    return await runCurrentCandidateController(options.trial, native)
  } finally {
    try { await native.close() } finally { broker?.close(); await broker?.terminated }
  }
}

export function offlineControllerRunPolicy(task: TrialTask, expectedSid: string, nodeOptions: string) {
  return { tools: ['write_file', 'run_command'], sourcePath: task.sourcePath, runnerPath: task.runnerPath,
    runnerSha256: task.runnerSha256, budget: TRIAL_CODING_BUDGET, command: TRIAL_TEST_COMMAND,
    validator: { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid },
    nodeOptions, checkpoint: 'EXPLICIT_TEST_ONLY_CALLBACK' }
}

/** Collects ordinary preparation failures without granting any protected capability. */
export async function inspectStrictJointRunPreparation(options: Readonly<{
  preparation: Parameters<typeof inspectControllerRunPreparation>[0]
  validator: TrustedValidatorExecution
  sandbox: Readonly<{ name: 'docker'; linuxProfile: NonNullable<DockerSandboxConfig['linuxProfile']> }>
}>) {
  const content = await inspectControllerRunPreparation(options.preparation)
  const validator = inspectTrustedValidatorExecution(options.validator)
  const { task, securityScope } = options.preparation
  if (validator.taskId !== task.taskId || validator.runId !== task.runId
    || validator.testDefinitionDigest !== securityScope.validator.testDefinitionDigest) {
    throw new Error('JOINT_VALIDATOR_EXECUTION_SCOPE_REJECTED')
  }
  if (options.sandbox.name !== 'docker' || options.sandbox.linuxProfile.protocol !== 'causetrail-linux-docker-candidate-v1'
    || options.sandbox.linuxProfile.imageId !== securityScope.sandbox.imageDigest) {
    throw new Error('JOINT_SANDBOX_PREPARATION_REJECTED')
  }
  const blockers: string[] = []
  try { assertControllerReuseFormalReady() }
  catch (error) {
    if (!(error instanceof Error) || error.message !== 'CONTROLLER_REUSE_TRUSTED_INSTALLATION_REQUIRED') throw error
    blockers.push(error.message)
  }
  try { createCommandExecutor({ ...options.sandbox, requireStrictWorkspaceWrite: true }) }
  catch (error) {
    if (!(error instanceof Error) || error.message !== 'COMMAND_EXECUTOR_STRICT_S1_UNAVAILABLE: docker') throw error
    blockers.push('COMMAND_EXECUTOR_STRICT_S1_UNAVAILABLE')
  }
  // All current gate modes explicitly lack formal execution acceptance.
  if (validator.formalAcceptance !== 'NOT_VERIFIED' || validator.liveEnabled !== false) {
    throw new Error('JOINT_VALIDATOR_ACCEPTANCE_CONTRACT_REJECTED')
  }
  blockers.push('VALIDATOR_FORMAL_EXECUTION_NOT_READY')
  return Object.freeze({ status: 'BLOCKED' as const, content,
    blockers: Object.freeze(blockers), validatorMode: validator.mode,
    formalAcceptance: 'NOT_VERIFIED' as const, liveEnabled: false as const })
}

export async function runOfflineJointController(options: Readonly<{
  trial: Omit<Parameters<typeof runTestOnlyWindowsValidatorTrial>[0], 'windowsValidatorPreparation'>
  manifest: JointDeploymentManifest; manifestDigest: string
  nodes: Parameters<typeof inspectJointDeployment>[2]
  expectedSid: string; io: TrialWorkerIO
  reuse?: Readonly<{ installation: ControllerInstallation; installationDigest: string;
    binding: ControllerRunBinding; contract: ControllerRunContract; existingRuns: readonly ControllerRunBinding[] }>
  strictPreparation?: Parameters<typeof inspectStrictJointRunPreparation>[0]
}>) {
  if (options.strictPreparation) {
    if (options.trial.providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
    const task = JSON.parse(await readFile(path.join(options.trial.root, 'task.json'), 'utf8')) as TrialTask
    const preparation = options.strictPreparation.preparation, budget = options.trial.providers.runBudget
    if (!budget || preparation.binding.runRoot !== options.trial.root
      || preparation.installationDigest !== options.trial.runtimeDigest
      || sha256Canonical(preparation.task) !== sha256Canonical(task)
      || sha256Canonical(preparation.authorization) !== sha256Canonical(options.trial.authorization)
      || sha256Canonical(preparation.tokenGrant) !== sha256Canonical(budget.grant)
      || sha256Canonical(preparation.policy) !== sha256Canonical(offlineControllerRunPolicy(task, options.expectedSid, options.trial.nodeOptions))) {
      throw new Error('JOINT_STRICT_RUN_SCOPE_REJECTED')
    }
    assertTrialApiAuthorization(options.trial.authorization, task, 'TEST_ONLY')
    budget.assertAuthorization(task.taskId, task.runId)
    const readiness = await inspectStrictJointRunPreparation(options.strictPreparation)
    throw new Error('JOINT_STRICT_PREPARATION_BLOCKED', { cause: readiness })
  }
  // This migration path deliberately stays OFFLINE. The protected LIVE entry
  // continues to require its original signed deployment and one-Run contract.
  if (options.reuse) {
    if (options.trial.providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
    const task = JSON.parse(await readFile(path.join(options.trial.root, 'task.json'), 'utf8')) as TrialTask
    const { binding } = options.reuse, budget = options.trial.providers.runBudget
    if (binding.runRoot !== options.trial.root || options.trial.runtimeDigest !== options.reuse.installationDigest
      || !budget || typeof options.trial.checkpointDecision !== 'function') {
      throw new Error('CONTROLLER_RUN_SCOPE_REQUIRED')
    }
    await inspectControllerRunBinding({ ...options.reuse, task })
    assertTrialApiAuthorization(options.trial.authorization, task, 'TEST_ONLY')
    budget.assertAuthorization(task.taskId, task.runId)
    inspectControllerRunContract(options.reuse.contract, binding, { authorization: options.trial.authorization,
      tokenGrant: budget.grant, policy: offlineControllerRunPolicy(task, options.expectedSid, options.trial.nodeOptions) })
  }
  const preparation = await inspectJointDeployment(options.manifest, options.manifestDigest, options.nodes)
  const result = await runTestOnlyWindowsValidatorTrial({ ...options.trial, windowsValidatorPreparation: {
    mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: options.expectedSid,
    transport: createSupervisedTrialTransport(options.expectedSid, options.io),
  } })
  return { ...result, preparation, controllerMode: 'OFFLINE_SUPERVISION_FIXTURE' as const,
    windowsIdentity: 'NOT_VERIFIED' as const, realModelRequests: 0 as const, liveJointAcceptance: 'NOT_VERIFIED' as const }
}

export async function runTrustedLiveJointController() {
  const proof = await verifyJointControllerDeployment()
  const state = readJointDeploymentProof(proof), root = state.root, runId = state.task.runId
  const control = path.join(root, 'control', runId), evidence = path.join(root, 'evidence')
  for (const directory of [control, evidence]) {
    if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory) throw new Error('TRIAL_JOINT_CONTROL_REDIRECTED')
  }
  if (!state.configuration.testOnly) await preflightTrialProviderCredentials()
  writeFileSync(path.join(control, 'joint-controller-started.json'), JSON.stringify({ taskId: state.task.taskId,
    runId, attempts: state.deployment.attempts, pid: process.pid, controller: state.controller,
    deploymentDigest: state.configuration.deploymentDigest, at: new Date().toISOString() }) + '\n', { flag: 'wx' })
  const journal = path.join(evidence, `joint-controller-${runId}.jsonl`)
  writeFileSync(journal, '', { flag: 'wx' })
  const observe = (event: unknown) => appendFileSync(journal, JSON.stringify({ taskId: state.task.taskId, runId,
    at: new Date().toISOString(), event }) + '\n')
  let native: Awaited<ReturnType<typeof prepareFormalJointNativeController>> | undefined
  let finalRunMetrics: unknown
  let outcome: unknown, firstError: unknown, cleanupError: unknown
  const previousTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP }
  try {
    observe({ kind: 'DEPLOYMENT_AND_CONTROLLER_TOKEN_VERIFIED', controller: state.controller })
    const test = state.configuration.testOnly
    const authorization = test ? (consumeJointTestOnlyDeployment(proof), {
      kind: 'TEST_ONLY_TRIAL_AUTHORIZATION', mode: 'WINDOWS_JOINT_TEST_ONLY_V1', maxPaidRequests: 0,
      taskDigest: sha256Canonical(state.task), configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS),
      models: TRIAL_MODELS, limits: TRIAL_LIMITS, riskAcceptance: 'ZERO_PAID_REQUESTS_TEST_ONLY',
      confirmedBy: 'PROTECTED_TEST_ONLY_SCOPE', expiresAt: test.expiresAt }) : await confirmBoundedTrialInTerminal(proof)
    const jointAdmission = test ? undefined : assertJointLiveReady({ deployment: proof, budget: authorization })
    process.env.TEMP = state.configuration.sessionRoot
    process.env.TMP = state.configuration.sessionRoot
    observe({ kind: 'RUN_TEMP_BOUNDARY_BOUND', root: state.configuration.sessionRoot })
    const interaction = createTrialTerminalInteraction(state.configuration.sessionRoot, test ? 'WINDOWS_JOINT_TEST_ONLY_V1' : 'LIVE')
    const tokenMode = state.task.runBudgetMode === 'TOKEN_V2'
    if (!tokenMode) native = await prepareFormalJointNativeController({ root: state.configuration.sessionRoot,
      deployment: state.deployment, deploymentDigest: state.configuration.deploymentDigest })
    const shared = { root: state.configuration.sessionRoot, authorization,
      nodeOptions: `--import=${pathToFileURL(jointCodePaths(root).preload).href}`,
      ...(native ? { candidateExecution: native.candidate.execution, windowsValidatorPreparation: native.validator } : {}),
      ...(tokenMode ? { runtimeDigest: state.configuration.deploymentDigest, onBudgetExtension: interaction.budgetExtension,
        verifyResume: async () => {
          const current = readJointDeploymentProof(await verifyJointControllerDeployment())
          if (sha256Canonical(current.configuration) !== sha256Canonical(state.configuration) || sha256Canonical(current.task) !== sha256Canonical(state.task)) throw new Error('TRIAL_TOKEN_RUNTIME_CHANGED')
        }, prepareExecution: async (signal?: AbortSignal) => {
          native = await prepareFormalJointNativeController({ root: state.configuration.sessionRoot, deployment: state.deployment,
            deploymentDigest: state.configuration.deploymentDigest, signal })
          return { candidateExecution: native.candidate.execution, windowsValidatorPreparation: native.validator,
            formal: { executionMode: 'WINDOWS_NATIVE' as const, nativeCandidate: native.candidate }, close: native.close }
        } } : {}),
      checkpointDecision: interaction.checkpointDecision, reviewCandidate: async (preview: Parameters<typeof interaction.reviewCandidate>[0], signal?: AbortSignal) => {
        if (test && (preview.candidateSha256 !== test.candidateSha256
          || preview.after !== test.candidateSource)) throw new Error('TRIAL_JOINT_TEST_ONLY_INPUT_REJECTED')
        return interaction.reviewCandidate(preview, signal)
      }, observe: (event: import('./trial-coding-application-session.js').TrialControlEvent) => {
        observe(event)
        if (event.kind === 'LIVE_PROVIDER_ACCOUNTING') finalRunMetrics = (event.detail as { runMetrics?: unknown })?.runMetrics
      } }
    if (test) {
      const transports = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => [role, async (_target: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body))
        const contract = role === 'SUPERVISOR' ? JSON.parse(body.input.find((item: { role: string }) => item.role === 'user').content) : undefined
        const plan = contract && { schemaVersion: '1.0', planId: `${runId}-test-only-plan`, objective: contract.task.objective,
          assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
          createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(stepId => ({ id: stepId, title: `TEST_ONLY ${stepId}`,
            description: 'Current approved deterministic candidate', dependsOn: stepId === 'B' ? ['A'] : [],
            allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'], expectedInputs: [], expectedOutputs: [], maxAttempts: 1, optional: false,
            successCriteria: [{ id: `criterion-${stepId}`, type: 'custom_evaluator', target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) }
        const answer = role === 'EXECUTOR' ? { source: test.candidateSource } : { binding: contract.binding, plan,
          stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }
        observe({ kind: 'DETERMINISTIC_TEST_ONLY_INPUT', role, paidRequests: 0, candidateSha256: test.candidateSha256 })
        return new Response(JSON.stringify({ id: `${runId}-${role}-TEST_ONLY`, model: TRIAL_MODELS[role], status: 'completed',
          output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } }))
      }])) as Record<'SUPERVISOR' | 'EXECUTOR', typeof fetch>
      const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, transports,
        readCredential: () => 'TEST_ONLY_NO_NETWORK_NO_CREDENTIAL', claimRequest: () => undefined })
      try {
        outcome = await runTestOnlyWindowsValidatorTrial({ ...shared, providers,
          windowsValidatorPreparation: native!.validator, formal: { executionMode: 'WINDOWS_NATIVE_TEST_ONLY', nativeCandidate: native!.candidate } })
      } finally { await providers.dispose() }
    } else outcome = await runSameProcessLiveTrial({ ...shared, jointAdmission,
      ...(native ? { formal: { executionMode: 'WINDOWS_NATIVE' as const, nativeCandidate: native.candidate } } : {}) })
  } catch (error) {
    firstError = error
    console.error(JSON.stringify({ kind: 'FIRST_ERROR', error: safeJointError(error) }))
    try { observe({ kind: 'FIRST_ERROR', error: safeJointError(error) }) } catch {}
  }
  finally {
    try { await native?.close() } catch (error) {
      cleanupError = error
      console.error(JSON.stringify({ kind: 'CLEANUP_ERROR', error: safeJointError(error) }))
      try { observe({ kind: 'CLEANUP_ERROR', error: safeJointError(error) }) } catch {}
    }
    for (const name of ['TEMP', 'TMP'] as const) {
      if (previousTemp[name] === undefined) delete process.env[name]
      else process.env[name] = previousTemp[name]
    }
  }
  const completed = !firstError && !cleanupError && (outcome as {status?: string})?.status === 'TASK_COMPLETED'
    && (!finalRunMetrics || (finalRunMetrics as {status?: string}).status === 'COMPLETED')
  if (finalRunMetrics) {
    const report = { protocol: 'formal-live-run-report-v2', taskId: state.task.taskId, runId,
      controllerStatus: completed ? 'TASK_COMPLETED_PENDING_EXTERNAL_REVIEW' : (finalRunMetrics as {status?: string})?.status ?? 'BLOCKED',
      resourcesClosed: !cleanupError, formalAcceptance: 'NOT_VERIFIED', metrics: finalRunMetrics,
      firstError: jointControllerFirstError(firstError, finalRunMetrics), cleanupError: cleanupError ? safeJointError(cleanupError) : null, evidence: path.basename(journal) }
    writeFileSync(path.join(evidence, `run-report-${runId}.json`), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    console.log(JSON.stringify({ kind: 'RUN_METRICS', ...report }))
  }
  observe({ kind: 'CONTROLLER_EXIT_DECISION', mode: state.deployment.executionMode,
    status: completed ? state.configuration.testOnly ? 'TEST_ONLY_COMPLETED_PENDING_EXTERNAL_REVIEW' : 'TASK_COMPLETED_PENDING_EXTERNAL_REVIEW' : 'BLOCKED_OR_FAILED_NO_RETRY',
    exitCode: completed ? 0 : 1, outcome, resourcesClosed: !cleanupError })
  return { completed, exitCode: completed ? 0 : 1, mode: state.deployment.executionMode }
}

/** Returned task failures need the same safe first-error projection as thrown exceptions. */
export function jointControllerFirstError(error: unknown, metrics?: unknown) {
  if (error !== undefined && error !== null) return safeJointError(error)
  const code = (metrics as { firstError?: { code?: unknown } } | undefined)?.firstError?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,99}$/.test(code)
    ? safeJointError({ code, message: code }) : null
}
function safeJointError(error: unknown) {
  const value = error as { name?: unknown; message?: unknown; code?: unknown }
  return { category: typeof value?.name === 'string' && /^[A-Za-z]+Error$/.test(value.name) ? value.name : 'Error',
    code: typeof value?.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(value.code) ? value.code : undefined,
    reason: typeof value?.message === 'string' && /^[A-Z][A-Z0-9_:.-]{1,220}$/.test(value.message) ? value.message : 'TRIAL_JOINT_STOPPED_FAIL_CLOSED' }
}

export async function jointControllerMain(): Promise<void> {
  try {
    const result = await runTrustedLiveJointController()
    process.exitCode = result.exitCode
    console.log(result.completed ? result.mode === 'WINDOWS_JOINT_TEST_ONLY_V1'
      ? 'JOINT_TEST_ONLY_COMPLETED_PENDING_EXTERNAL_REVIEW_NOT_LIVE' : 'JOINT_EXECUTION_COMPLETED_PENDING_EXTERNAL_REVIEW' : 'JOINT_BLOCKED_OR_FAILED_NO_RETRY')
  } catch (error) {
    process.exitCode = 1
    console.error(JSON.stringify({ kind: 'JOINT_ENTRY_REJECTED', error: safeJointError(error) }))
  }
}

export async function runWindowsSupervisedTestOnlyJointController(options: Readonly<{
  trial: Omit<Parameters<typeof runTestOnlyWindowsValidatorTrial>[0], 'windowsValidatorPreparation'>
  validator: Parameters<typeof createNativeValidatorPreparation>[0]
}>) {
  if (options.trial.providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
  const trial = Object.freeze({ ...options.trial })
  const frozen = await inspectFrozenTrial(trial.root)
  const task = JSON.parse(await readFile(path.join(trial.root, 'task.json'), 'utf8'))
  const deployment = options.validator.deployment
  if (sha256Canonical(task) !== frozen.taskDigest || frozen.taskDigest !== deployment.taskDigest
    || task.taskId !== deployment.taskId || task.runId !== deployment.runId) throw new Error('TRIAL_NATIVE_CONTROLLER_TASK_REJECTED')
  assertTrialApiAuthorization(trial.authorization, task, 'TEST_ONLY')
  const native = await createNativeValidatorPreparation(options.validator)
  let result: Awaited<ReturnType<typeof runTestOnlyWindowsValidatorTrial>>
  try {
    if ((await inspectFrozenTrial(trial.root)).taskDigest !== native.taskDigest) throw new Error('FROZEN_TASK_CHANGED')
    result = await runTestOnlyWindowsValidatorTrial({ ...trial, windowsValidatorPreparation: native.preparation })
  } catch (error) { try { await native.close() } catch {} throw error }
  await native.close()
  return { ...result, controllerMode: 'WINDOWS_SUPERVISED_TEST_ONLY' as const,
    liveJointAcceptance: 'NOT_VERIFIED' as const, realModelRequests: 0 as const }
}

export async function runLocalProcessJointController(options: Omit<Parameters<typeof runOfflineJointController>[0], 'io'> & Readonly<{
  processMode: 'LOCAL_PROCESS_TEST_ONLY'; tempRoot: string; scenario?: LocalProcessScenario; runtimeMs?: number
  observeProcess: (event: LocalProcessEvent) => void
}>) {
  await inspectJointDeployment(options.manifest, options.manifestDigest, options.nodes)
  if (options.trial.providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
  const local = await createLocalProcessWorkerIO({ mode: options.processMode, tempRoot: options.tempRoot,
    nodePath: options.nodes.controllerNode, expectedFixtureSid: options.expectedSid, scenario: options.scenario,
    runtimeMs: options.runtimeMs, observe: options.observeProcess })
  const io: TrialWorkerIO = { ...local.io,
    serve: (dispatch, lost) => local.io.serve(async (body, sid) => {
      const response = await dispatch(body, sid)
      if (JSON.parse(body).operation !== 'REQUEST') return response
      const packet = JSON.parse(response)
      return JSON.stringify({ ...packet, fixtureValidation: await inspectIndependentCodingSnapshotV1(packet.snapshot) })
    }, lost),
  }
  try {
    const result = await runOfflineJointController({ ...options, io })
    await local.close()
    return { ...result, controllerMode: 'REAL_LOCAL_PROCESS_TEST_ONLY' as const,
      processState: local.readState(), osSuspendedCreation: false as const,
      validationSource: 'CONTROLLER_OFFLINE_INSPECTOR_NOT_INDEPENDENT_WORKER' as const }
  } finally { await local.close() }
}

export async function runInteractiveOfflineJointController(options: Omit<Parameters<typeof runLocalProcessJointController>[0], 'trial'> & Readonly<{
  trial: Omit<Parameters<typeof runLocalProcessJointController>[0]['trial'], 'reviewCandidate'>
}>) {
  assertTrialInteractiveTerminal()
  const interaction = createTrialTerminalInteraction(options.trial.root)
  return runLocalProcessJointController({ ...options, trial: { ...options.trial, reviewCandidate: interaction.reviewCandidate } })
}
