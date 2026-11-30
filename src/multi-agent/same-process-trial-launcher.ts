import { openSync, closeSync } from 'node:fs'
import { readFile, open } from 'node:fs/promises'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createTrialProviders, createTrialPlanning, generateTrialCandidate, assertTrialPlan,
  TRIAL_LIMITS, TRIAL_MODELS, type TrialTask, type TrialProposal } from './real-model-coding-trial-v1.js'
import { createApprovedCandidateAuthority, type CandidateApproval } from './approved-candidate-application.js'
import { prepareTrialCodingSession, trialCodingBudget, TRIAL_CODING_BUDGET, TRIAL_TEST_COMMAND, type TrialControlEvent } from './trial-coding-application-session.js'
import { DOCKER_JOINT_CODING_BUDGET } from './docker-joint-time-limits.js'
import { inspectFrozenTrial, inspectProviderReadiness, assertTrialLiveLaunch } from './real-model-provider-readiness.js'
import { CONFIRMED_TRIAL_PROVIDERS, confirmedTrialEnvironment } from './trial-provider-endpoints.js'
import { readLiveTrialAuthorization, readBoundedTrialConsent } from './trial-live-consent.js'
import { safeTrialPlanningOutcome } from './trial-failure-telemetry.js'
import { observeTrialControl } from '../runtime/provider/diagnostic-observation.js'
import { assertTrialWindowsValidatorPreparation, snapshotTrialWindowsValidatorPreparation, type TrialWindowsValidatorPreparation } from './trial-windows-validator-gate.js'
import { assertTrustedCandidateExecution } from './trusted-candidate-execution.js'
import { assertJointLiveReady, assertJointLiveAdmission, assertJointLiveAdmissionOrigin, type JointLiveAdmission } from './trial-joint-readiness.js'
import { isTrialBudgetPause, type BudgetExtensionRequest } from './trial-token-budget.js'
import { admitRunTime, awaitBudgetApproval, readTrialResumePoint, runBudgetOperation, runHumanApproval } from './trial-run-lifecycle.js'
import { readTrialCredential } from './trial-provider-credentials.js'
import { assertDockerInstallationAuthority, readDockerInstallationAuthority,
  type DockerInstallationAuthority } from './docker-execution-authority.js'
import { assertDockerJointCodingV2Host } from './coding-v2-trusted-host.js'
import { assertDockerJointAutomation, type DockerJointAutomation } from './docker-joint-automation.js'

type Providers = ReturnType<typeof createTrialProviders>
type Preview = ReturnType<ReturnType<typeof createApprovedCandidateAuthority>['preview']>
export type TrialHumanPreview = Preview & Readonly<{ modelAccounting: ReturnType<Providers['snapshot']>;
  supervisorModel: string; executorModel: string; codingAuthorization: 'NOT_ISSUED'; planSummary: unknown }>
export type TrialLauncherOptions = Readonly<{ root: string; authorization: unknown; nodeOptions: string;
  runtimeDigest?: string
  onBudgetExtension?: (request: BudgetExtensionRequest, signal: AbortSignal) => Promise<unknown>
  verifyResume?: () => Promise<void>
  prepareExecution?: (signal?: AbortSignal) => Promise<{ candidateExecution: NonNullable<TrialLauncherOptions['candidateExecution']>;
    windowsValidatorPreparation: TrialWindowsValidatorPreparation; formal: NonNullable<TrialLauncherOptions['formal']>; close: () => Promise<void> }>
  jointAdmission?: JointLiveAdmission
  diagnostics?: Readonly<{ outputsRoot: string }>
  candidateExecution?: Parameters<typeof prepareTrialCodingSession>[0]['candidateExecution']
  formal?: Parameters<typeof prepareTrialCodingSession>[0]['formal']
  windowsValidatorPreparation?: TrialWindowsValidatorPreparation
  dockerJoint?: Readonly<{ installation: DockerInstallationAuthority;
    automation?: DockerJointAutomation
    prepareExecution: (input: Readonly<{ task: TrialTask; proposal: TrialProposal;
      candidate: Awaited<ReturnType<typeof generateTrialCandidate>>; approval: CandidateApproval;
      runBudget: NonNullable<Providers['runBudget']> }>, signal?: AbortSignal) =>
      Promise<NonNullable<Parameters<typeof prepareTrialCodingSession>[0]['dockerJoint']> & { close: () => Promise<void> }> }>
  checkpointDecision?: Parameters<typeof prepareTrialCodingSession>[0]['checkpointDecision']
  reviewCandidate: (preview: TrialHumanPreview, signal?: AbortSignal) => Promise<unknown>; observe?: (event: TrialControlEvent) => void
  observeFailure?: (error: unknown) => void }>

function freeze<Value>(value: Value): Value {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}

export function assertTrialApiAuthorization(value: unknown, task: TrialTask, kind: 'LIVE' | 'TEST_ONLY') {
  if (kind === 'LIVE' && (value as {kind?: unknown})?.kind === 'BOUNDED_LIVE_CONSENT') {
    const { grant } = readBoundedTrialConsent(value, task, 'LIVE')
    return Object.freeze({ expiresAt: grant.expiresAt, confirmedBy: grant.authorityId })
  }
  const record = value as Record<string, unknown> | null
  const expected = kind === 'LIVE' ? 'REAL_MODEL_CODING_TRIAL_V1_USER_AUTHORIZATION' : 'TEST_ONLY_TRIAL_AUTHORIZATION'
  if (!record || record.kind !== expected || record.taskDigest !== sha256Canonical(task)
    || record.configurationDigest !== sha256Canonical(CONFIRMED_TRIAL_PROVIDERS)
    || sha256Canonical(record.models ?? null) !== sha256Canonical(TRIAL_MODELS)
    || sha256Canonical(record.limits ?? null) !== sha256Canonical(TRIAL_LIMITS)
    || (record.mode === 'WINDOWS_JOINT_TEST_ONLY_V1'
      ? kind !== 'TEST_ONLY' || record.maxPaidRequests !== 0 || record.riskAcceptance !== 'ZERO_PAID_REQUESTS_TEST_ONLY'
      : record.riskAcceptance !== 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST')
    || typeof record.confirmedBy !== 'string' || !record.confirmedBy.trim()
    || typeof record.expiresAt !== 'string' || !Number.isFinite(Date.parse(record.expiresAt))
    || Date.now() >= Date.parse(record.expiresAt)) throw new Error('TRIAL_API_AUTHORIZATION_REJECTED')
  return Object.freeze({ expiresAt: record.expiresAt, confirmedBy: record.confirmedBy })
}

async function runSession(options: TrialLauncherOptions, providers: Providers, kind: 'LIVE' | 'TEST_ONLY',
  checkpointDecision?: Parameters<typeof prepareTrialCodingSession>[0]['checkpointDecision']) {
  let session: Awaited<ReturnType<typeof prepareTrialCodingSession>> | undefined
  let preparedExecution: Awaited<ReturnType<NonNullable<TrialLauncherOptions['prepareExecution']>>> | undefined
  let preparedDocker: (NonNullable<Parameters<typeof prepareTrialCodingSession>[0]['dockerJoint']> & { close: () => Promise<void> }) | undefined
  let successful = false, terminationReason: string | undefined
  let returnedAccounting: ReturnType<Providers['snapshot']> | undefined
  let completionResult: { status: string; reason?: string } | undefined
  let firstFailure: unknown
  const cleanupExecution = async () => {
    try { session?.close(); try { await preparedDocker?.close() } finally { await preparedExecution?.close() } }
    catch (error) {
      successful = false; providers.runBudget?.block('TRIAL_NATIVE_CLEANUP_FAILED')
      if (firstFailure) throw new AggregateError([firstFailure, error], 'TRIAL_EXECUTION_AND_CLEANUP_FAILED')
      throw error
    }
  }
  const accounting = () => returnedAccounting = providers.snapshot()
  const events: TrialControlEvent[] = []
  let diagnosticIdentity: { taskId: string; runId: string } | undefined
  const emit = (event: TrialControlEvent) => { const frozen = freeze(structuredClone(event)); events.push(frozen); observeTrialControl(diagnosticIdentity, frozen); options.observe?.(frozen) }
  try {
    const frozen = await inspectFrozenTrial(options.root)
    const task: TrialTask = freeze(JSON.parse(await readFile(path.join(options.root, 'task.json'), 'utf8')))
    diagnosticIdentity = { taskId: task.taskId, runId: task.runId }
    if (frozen.taskDigest !== sha256Canonical(task)) throw new Error('FROZEN_TASK_CHANGED')
    const authorization = assertTrialApiAuthorization(options.authorization, task, kind)
    const execution = options.candidateExecution
    const validExecution = execution?.mode === 'TEST_ONLY_ISOLATED' || (execution?.mode === 'WINDOWS_NATIVE'
      && ((kind === 'LIVE' && options.formal?.executionMode === 'WINDOWS_NATIVE')
        || (kind === 'TEST_ONLY' && options.formal?.executionMode === 'WINDOWS_NATIVE_TEST_ONLY')))
    if (options.dockerJoint) {
      assertDockerInstallationAuthority(options.dockerJoint.installation)
      if (options.dockerJoint.automation) assertDockerJointAutomation(options.dockerJoint.automation)
      if (kind !== 'LIVE' || !providers.runBudget || execution || options.prepareExecution || options.formal
        || options.windowsValidatorPreparation) throw new Error('DOCKER_JOINT_LIVE_ASSEMBLY_REQUIRED')
    }
    if (!options.dockerJoint && !options.prepareExecution && !validExecution) throw new Error('TRIAL_CANDIDATE_EXECUTION_REQUIRED')
    const adapter = execution?.adapter
    if ((!options.dockerJoint && !options.prepareExecution) || adapter) assertTrustedCandidateExecution(adapter)
    let candidateExecution: TrialLauncherOptions['candidateExecution'] = execution && Object.freeze({ mode: execution.mode, adapter: adapter! })
    const preparation = options.windowsValidatorPreparation
    let windowsValidatorPreparation: TrialWindowsValidatorPreparation | undefined
    if (preparation !== undefined) {
      assertTrialWindowsValidatorPreparation(preparation)
      if (!options.formal && (kind !== 'TEST_ONLY' || providers.snapshot().mode !== 'MOCK_PREFLIGHT')) throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
      if (options.formal?.executionMode === 'WINDOWS_NATIVE' && kind !== 'LIVE') throw new Error('FORMAL_LIVE_ENTRY_REQUIRED')
      if (options.formal?.executionMode === 'WINDOWS_NATIVE_TEST_ONLY' && (kind !== 'TEST_ONLY' || providers.snapshot().mode !== 'MOCK_PREFLIGHT')) throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
      windowsValidatorPreparation = snapshotTrialWindowsValidatorPreparation(preparation)
    }
    const claim = await open(path.join(options.root, 'SAME_PROCESS_LAUNCH_CLAIM'), 'wx'); await claim.close()
    const current = async () => {
      if ((await inspectFrozenTrial(options.root)).taskDigest !== frozen.taskDigest) throw new Error('FROZEN_TASK_CHANGED')
    }
    emit({ kind: 'API_AUTHORIZATION_VALIDATED', detail: { kind, taskDigest: frozen.taskDigest } })
    const budget = providers.runBudget
    const updatePoint = async (stage: string, candidateSha256: string | null = null) => {
      if (budget) budget.setResumePoint(await readTrialResumePoint(task, options.runtimeDigest ?? frozen.taskDigest, {
        attemptId: task.runId + '-attempt-A', stage, candidateSha256, checkpoint: null, validatorSourceSha256: null }))
    }
    await updatePoint('SUPERVISOR_PLANNING')
    const planning = await createTrialPlanning(task, providers)
    const proposal = await planning.service.createPlan(planning.baseline)
    emit({ kind: 'SUPERVISOR_PLANNING_OUTCOME', detail: safeTrialPlanningOutcome(proposal) })
    if (!proposal.ok) throw new Error('TRIAL_SUPERVISOR_PLAN_REJECTED')
    assertTrialPlan(proposal, task)
    await current()
    emit({ kind: 'SUPERVISOR_PLAN_VALIDATED', detail: { model: providers.modelFor('SUPERVISOR'), plan: proposal.plan } })
    if (!budget && !options.dockerJoint) session = await prepareTrialCodingSession({ task, proposal, planning, providers, approvalExpiresAt: authorization.expiresAt,
      nodeOptions: options.nodeOptions, emit, checkpointDecision, diagnostics: options.diagnostics, windowsValidatorPreparation,
      candidateExecution, formal: options.formal, observeFailure: options.observeFailure })
    await updatePoint('EXECUTOR_CANDIDATE')
    let candidate: Awaited<ReturnType<typeof generateTrialCandidate>>
    let revision: import('./real-model-coding-trial-v1.js').TrialCandidateRevision | undefined
    let preview: Preview, decision: Record<string, unknown> | null
    const authority = createApprovedCandidateAuthority({ task, proposal, providers, kind,
      ...(options.dockerJoint ? { purpose: 'DOCKER_JOINT_E2E_V1' as const } : {}),
      budget: trialCodingBudget(task, options.dockerJoint ? DOCKER_JOINT_CODING_BUDGET : TRIAL_CODING_BUDGET), command: TRIAL_TEST_COMMAND })
    while (true) {
    try { candidate = await generateTrialCandidate(task, proposal, providers, revision) }
    catch (error) {
      observeTrialControl(task, { kind: 'CANDIDATE_VALIDATION_REJECTED', detail: {
        code: error instanceof Error && ['TRIAL_CANDIDATE_SCHEMA', 'TRIAL_CANDIDATE_SIZE', 'TRIAL_CANDIDATE_RESPONSE_REQUIRED'].includes(error.message)
          ? error.message : 'CANDIDATE_REJECTED' } })
      throw error
    }
    await current()
    preview = authority.preview(candidate)
    emit({ kind: 'CANDIDATE_REVIEW_WAITING', detail: { candidateSha256: candidate.sha256, provenance: preview.provenance } })
    const reviewPreview = freeze({ ...preview, modelAccounting: providers.snapshot(),
      supervisorModel: providers.modelFor('SUPERVISOR').model_id, executorModel: providers.modelFor('EXECUTOR').model_id,
      codingAuthorization: 'NOT_ISSUED' as const, planSummary: proposal.plan })
    decision = await (options.dockerJoint?.automation
      ? options.dockerJoint.automation.reviewCandidate(reviewPreview)
      : runHumanApproval(budget, 'CANDIDATE_REVIEW', signal => options.reviewCandidate(reviewPreview, signal))) as Record<string, unknown> | null
    if (!decision || !(budget ? ['APPROVE', 'REJECT', 'REVISE'] : ['APPROVE', 'REJECT']).includes(String(decision.decision))
      || decision.reviewDigest !== preview.reviewDigest || decision.candidateSha256 !== candidate.sha256
      || typeof decision.confirmedBy !== 'string' || !decision.confirmedBy.trim()) throw new Error('TRIAL_HUMAN_CANDIDATE_CONFIRMATION_REQUIRED')
    if (decision.decision !== 'REVISE') break
    if (typeof decision.feedback !== 'string' || !decision.feedback.trim() || Buffer.byteLength(decision.feedback) > 16000) throw new Error('TRIAL_CANDIDATE_REVISION_REJECTED')
    revision = { previousSource: candidate.source, ...(candidate.files ? { previousFiles: candidate.files } : {}),
      previousCandidateSha256: candidate.sha256, feedback: decision.feedback }
    emit({ kind: 'HUMAN_CANDIDATE_REVISION_REQUESTED', detail: { candidateSha256: candidate.sha256, feedbackDigest: sha256Canonical(decision.feedback) } })
    await updatePoint('EXECUTOR_REVISION', candidate.sha256)
    }
    const approval = authority.review(candidate, { decision: decision.decision as 'APPROVE' | 'REJECT',
      reviewedBy: decision.confirmedBy, reviewDigest: preview.reviewDigest })
    if (!approval) { terminationReason = 'TRIAL_HUMAN_CANDIDATE_REJECTED'; return { status: 'NOT_COMPLETED' as const, reason: 'HUMAN_CANDIDATE_REJECTED', events,
      providerAccounting: accounting(), kind, codingAuthorizationIssued: false } }
    await current()
    authority.assertApprovalCurrent(approval, candidate)
    emit({ kind: options.dockerJoint?.automation ? 'TRUSTED_SCOPE_CANDIDATE_APPROVED' : 'HUMAN_CANDIDATE_APPROVED',
      detail: { candidateSha256: candidate.sha256, reviewDigest: preview.reviewDigest } })
    await updatePoint('APPROVED_CANDIDATE_BEFORE_HOST', candidate.sha256)
    if (budget && !options.dockerJoint) {
      // Do not hold native identities, Host pins or IPC while waiting for an extension.
      await admitRunTime(budget, budget.grant.limits.maxModelRequestDurationMs + TRIAL_CODING_BUDGET.maxDurationMs + budget.grant.limits.maxValidatorDurationMs,
        options.onBudgetExtension ? async error => awaitBudgetApproval(budget, error.request, options.onBudgetExtension!, async () => {
          await options.verifyResume?.(); const point = budget.snapshot().resumePoint!
          return readTrialResumePoint(task, options.runtimeDigest ?? frozen.taskDigest, point)
        }) : undefined)
    }
    if (options.prepareExecution) {
      preparedExecution = await runBudgetOperation(budget, { kind: 'COORDINATOR', name: 'PREPARE_NATIVE_RESOURCES', attemptId: task.runId + '-attempt-A',
        timeoutMs: budget?.grant.limits.maxModelRequestDurationMs ?? 300000, execute: signal => options.prepareExecution!(signal) })
      candidateExecution = preparedExecution.candidateExecution; windowsValidatorPreparation = preparedExecution.windowsValidatorPreparation
    }
    if (options.dockerJoint) {
      const installation = readDockerInstallationAuthority(options.dockerJoint.installation)
      preparedDocker = await runBudgetOperation(budget, { kind: 'COORDINATOR', name: 'PREPARE_DOCKER_JOINT_RESOURCES', attemptId: task.runId + '-attempt-A',
        timeoutMs: budget!.grant.limits.maxModelRequestDurationMs,
        observeFailure: options.observeFailure,
        execute: signal => options.dockerJoint!.prepareExecution({ task, proposal, candidate, approval, runBudget: budget! }, signal) })
      assertDockerJointCodingV2Host(preparedDocker.host)
      if (preparedDocker.host.request.formal?.docker?.installationDigest !== installation.installationDigest) {
        throw new Error('DOCKER_JOINT_INSTALLATION_CHANGED')
      }
      options.dockerJoint.installation.assertCurrent()
    }
    session ??= await prepareTrialCodingSession({ task, proposal, planning, providers, approvalExpiresAt: authorization.expiresAt,
      nodeOptions: options.nodeOptions, emit, checkpointDecision, diagnostics: options.diagnostics, windowsValidatorPreparation,
      candidateExecution, formal: preparedExecution?.formal ?? options.formal,
      dockerJoint: preparedDocker && { ...preparedDocker, automation: options.dockerJoint?.automation }, cancelExecution: preparedDocker?.close ?? preparedExecution?.close,
      observeFailure: options.observeFailure })
    const result = await session.apply(authority, approval, candidate)
    if (budget?.snapshot().status === 'PAUSED_AWAITING_HUMAN_APPROVAL') budget.block('TRIAL_TOKEN_ACTIVE_HOST_RESUME_REQUIRES_REAUTHORIZATION')
    emit({ kind: result.status, detail: { reason: result.reason, domainStatus: result.domainStatus, coordinatorStatus: result.coordinatorStatus } })
    successful = result.status === 'TASK_COMPLETED'; terminationReason = successful ? undefined : result.reason
    const returned = { ...result, ...(budget?.snapshot().status === 'BLOCKED_UNSAFE_RESUME' ? { status: 'BLOCKED_UNSAFE_RESUME' as const } : {}), events, kind, candidateSha256: candidate.sha256, provenance: preview.provenance,
      providerAccounting: accounting(), codingAuthorizationIssued: true }
    completionResult = returned
    return returned
  } catch (error) {
    firstFailure = error
    try { options.observeFailure?.(error) }
    catch (evidenceError) { firstFailure = new AggregateError([error, evidenceError], 'TRIAL_FAILURE_EVIDENCE_FAILED'); throw firstFailure }
    if (isTrialBudgetPause(error)) {
      emit({ kind: 'PAUSED_AWAITING_HUMAN_APPROVAL', detail: error.request })
      return { status: 'PAUSED_AWAITING_HUMAN_APPROVAL' as const, reason: error.message, events, kind, providerAccounting: accounting(), codingAuthorizationIssued: false }
    }
    const reason = error instanceof Error && /^(TRIAL|CODING|FROZEN|CANDIDATE|DOCKER|CONTROLLER|VALIDATOR)_[A-Z0-9_]{1,100}$/.test(error.message)
      ? error.message : 'TRIAL_STOPPED_FAIL_CLOSED_NO_RETRY'
    const cause = error instanceof Error ? error.cause : undefined
    const firstError = providers.runBudget?.snapshot().firstError?.code ?? (cause instanceof Error && /^TRIAL_[A-Z0-9_]{1,100}$/.test(cause.message) ? cause.message : reason)
    emit({ kind: 'NOT_COMPLETED', detail: { reason, firstError } })
    terminationReason = firstError
    const budgetStatus = providers.runBudget?.snapshot().status
    return { status: budgetStatus && !['RUNNING', 'FAILED', 'COMPLETED'].includes(budgetStatus) ? budgetStatus : 'NOT_COMPLETED' as const, reason, events, kind,
      providerAccounting: accounting(), codingAuthorizationIssued: events.some(event => event.kind === 'CODING_AUTHORIZATION_SIGNED') }
  } finally {
    try { await cleanupExecution() }
    finally {
      try {
        providers.runBudget?.finish(successful, terminationReason)
        if (returnedAccounting && providers.runBudget) Object.assign(returnedAccounting, providers.snapshot())
        const finalMetrics = returnedAccounting?.runMetrics
        if (completionResult?.status === 'TASK_COMPLETED' && finalMetrics && finalMetrics.status !== 'COMPLETED') {
          completionResult.status = 'NOT_COMPLETED'
          completionResult.reason = finalMetrics.firstError?.code ?? 'TRIAL_TOKEN_TRUSTED_COMPLETION_MISSING'
        }
      } finally { await providers.dispose() }
    }
  }
}

export async function runTestOnlySameProcessTrial(options: TrialLauncherOptions & Readonly<{ providers: Providers;
  checkpointDecision?: Parameters<typeof prepareTrialCodingSession>[0]['checkpointDecision'] }>) {
  if (options.providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
  const windowsValidatorPreparation = options.windowsValidatorPreparation
  if (windowsValidatorPreparation !== undefined) return runTestOnlyWindowsValidatorTrial({ ...options, windowsValidatorPreparation })
  return runSession(options, options.providers, 'TEST_ONLY', options.checkpointDecision)
}

export async function runTestOnlyWindowsValidatorTrial(options: TrialLauncherOptions & Readonly<{
  providers: Providers; windowsValidatorPreparation: TrialWindowsValidatorPreparation
  checkpointDecision?: Parameters<typeof prepareTrialCodingSession>[0]['checkpointDecision']
}>) {
  assertTrialWindowsValidatorPreparation(options.windowsValidatorPreparation)
  if (options.providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
  const preparation = snapshotTrialWindowsValidatorPreparation(options.windowsValidatorPreparation)
  const result = await runSession({ ...options, windowsValidatorPreparation: preparation }, options.providers, 'TEST_ONLY', options.checkpointDecision)
  return { ...result, validationMode: preparation.mode }
}

export async function runSameProcessLiveTrial(options: TrialLauncherOptions) {
  const dockerJoint = options.dockerJoint
  if (dockerJoint) {
    assertDockerInstallationAuthority(dockerJoint.installation)
    const installation = readDockerInstallationAuthority(dockerJoint.installation)
    if (options.jointAdmission || options.prepareExecution || options.formal || options.windowsValidatorPreparation
      || options.candidateExecution || options.runtimeDigest !== installation.installationDigest) {
      throw new Error('DOCKER_JOINT_LIVE_ASSEMBLY_REQUIRED')
    }
  }
  const formal = !!dockerJoint || options.windowsValidatorPreparation !== undefined || options.formal !== undefined || options.prepareExecution !== undefined
  if (formal && !dockerJoint && !options.jointAdmission) assertJointLiveReady()
  if (formal && !dockerJoint) assertJointLiveAdmissionOrigin(options.jointAdmission)
  if (!formal) assertTrialLiveLaunch(inspectProviderReadiness(confirmedTrialEnvironment()), options.authorization)
  await inspectFrozenTrial(options.root)
  const task = JSON.parse(await readFile(path.join(options.root, 'task.json'), 'utf8')) as TrialTask
  if (formal && !dockerJoint) {
    assertJointLiveAdmission(options.jointAdmission, task, options.authorization)
    if (!options.prepareExecution && (options.formal?.executionMode !== 'WINDOWS_NATIVE' || options.windowsValidatorPreparation?.mode !== 'WINDOWS_SUPERVISED_JOINT')) throw new Error('TRIAL_FORMAL_NATIVE_ASSEMBLY_REQUIRED')
  }
  const apiAuthorization = formal ? options.authorization : readLiveTrialAuthorization(options.authorization, options.root, task)
  const authorization = assertTrialApiAuthorization(apiAuthorization, task, 'LIVE')
  if (typeof options.checkpointDecision !== 'function') throw new Error('TRIAL_LIVE_CHECKPOINT_POLICY_REQUIRED')
  const providers = createTrialProviders({ mode: 'EXPLICITLY_AUTHORIZED_LIVE', configuration: CONFIRMED_TRIAL_PROVIDERS,
    ...(formal ? { boundedConsent: options.authorization, feePolicy: 'FORMAL_FINITE' as const } : { liveConsent: options.authorization }), liveTask: task,
    observeBudget: state => options.observe?.({ kind: 'FINITE_PROVIDER_BUDGET', detail: state }),
    onBudgetExtension: options.onBudgetExtension, readResumePoint: async () => {
      await options.verifyResume?.()
      const point = providers.runBudget!.snapshot().resumePoint!
      return readTrialResumePoint(task, options.runtimeDigest ?? sha256Canonical(task), point)
    },
    observeTelemetry: state => options.observe?.({ kind: 'TRIAL_PROVIDER_STATE', detail: state }),
    transports: { SUPERVISOR: globalThis.fetch, EXECUTOR: globalThis.fetch },
    readCredential: reference => readTrialCredential(reference), claimRequest: role => {
      if (Date.now() >= Date.parse(authorization.expiresAt)) throw new Error('TRIAL_API_AUTHORIZATION_EXPIRED')
      if (task.runBudgetMode !== 'TOKEN_V2') { const descriptor = openSync(path.join(options.root, `${role}_PHYSICAL_REQUEST_CLAIM`), 'wx'); closeSync(descriptor) }
      options.observe?.({ kind: 'LIVE_PHYSICAL_REQUEST_ATTEMPTED', detail: { role, at: new Date().toISOString(),
        endpoint: CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint } })
    } })
  try { return await runSession({ ...options, authorization: apiAuthorization }, providers, 'LIVE', options.checkpointDecision) }
  finally { options.observe?.({ kind: 'LIVE_PROVIDER_ACCOUNTING', detail: providers.snapshot() }) }
}
