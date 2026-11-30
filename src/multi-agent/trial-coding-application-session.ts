import { generateKeyPairSync, randomUUID } from 'node:crypto'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { ToolRegistry, type ToolDefinition } from '../tool.js'
import { writeFileTool } from '../tools/write-file.js'
import { runCommandTool } from '../tools/run-command.js'
import { budgetAllocationForLimits, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../integration/supervisor-contract-v1/index.js'
import { ExecutionDomainRegistry, createBudgetGrant, budgetGrantDigest, createPermissionContext, createCheckpointDecision } from '../runtime/index.js'
import { FileResourceScope } from '../runtime/permission/file-resource-scope.js'
import { SupervisorHandoffBridge } from './supervisor-handoff-bridge.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from './checkpoint-control-decision-bridge.js'
import { ControlledWorkflowCoordinator } from './controlled-workflow-coordinator.js'
import { ExecutorSingleStepBridge, getSingleStepCodingEvidence } from './executor-single-step-bridge.js'
import { createControlledCodingV2Completion } from './coding-v2-completion-adapter.js'
import { createOfflineCodingV2Host, assertDockerJointCodingV2Host, type DockerJointCodingV2Host } from './coding-v2-trusted-host.js'
import { signOfflineCodingV2, signFormalCodingV2, signCodingExecutionAttestation, type CodingExecutionAttestation,
  type CodingV2SignedAuthorization } from './coding-authorization-v2.js'
import { assertTrustedValidatorExecution, inspectTrustedValidatorExecution, type TrustedValidatorExecution } from './validator-trusted-execution.js'
import { createApprovedCandidateAuthority, type CandidateApproval } from './approved-candidate-application.js'
import { assertTrialPlan, trialWriteSteps, type createTrialPlanning, type createTrialProviders,
  type TrialTask, type TrialProposal, type TrialCandidate } from './real-model-coding-trial-v1.js'
import type { TrustedAuthorizationLookup } from './trusted-authorization-lookup.js'
import { codingSha256, isTrustedCodingArtifact, assertCodingValidationCurrent, createCodingValidationIdentity } from './coding-execution-evidence.js'
import { assertDockerJointAutomation, type DockerJointAutomation } from './docker-joint-automation.js'
import { bindTrustedCandidateApplication, assertCandidateReceiptIssuedBy } from './trusted-candidate-execution.js'
import { assertNativeCandidatePreparation, type NativeCandidatePreparation } from './trial-native-candidate.js'
import { captureTrialStep } from './trial-step-diagnostics.js'
import { DOCKER_JOINT_COMPLETION_MARGIN_MS, DOCKER_JOINT_VALIDATOR_MAX_MS } from './docker-joint-time-limits.js'
import { runBudgetOperation, runHumanApproval, readTrialResumePoint } from './trial-run-lifecycle.js'
import { assertTrialWindowsValidatorPreparation, runTrialWindowsValidatorGate, assertTrialValidatorDelivery,
  type TrialValidatorDelivery, type TrialWindowsValidatorPreparation } from './trial-windows-validator-gate.js'

export const TRIAL_CODING_BUDGET = Object.freeze({ maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1,
  maxRepairs: 0 as const, maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 as const })
export function trialCodingBudget(task: TrialTask, base = TRIAL_CODING_BUDGET as import('./coding-authorization-v2.js').CodingV2Scope['budget']) {
  const count = trialWriteSteps(task).length
  return { ...base, maxMutations: count, maxOperations: count + 1 }
}
export const TRIAL_TEST_COMMAND = Object.freeze({ program: process.execPath, args: ['check.mjs'] as [string],
  cwd: '.' as const, timeoutMs: 5000, maxOutputBytes: 32768 })
export type TrialControlEvent = Readonly<{ kind: string; detail?: unknown }>

function appendOnlyAuthority<Value>() {
  const records = new Map<string, Value>()
  const lookup: TrustedAuthorizationLookup<Value> = Object.assign(async (ref: string) => records.get(ref), {
    readCurrent: (ref: string) => {
      const value = records.get(ref)
      return value === undefined ? undefined : Object.freeze({ generation: '1', value })
    },
  })
  return { lookup, issue(ref: string, value: Value) {
    if (records.has(ref)) throw new Error('TRIAL_AUTHORITY_REISSUE_DENIED')
    records.set(ref, value)
  } }
}

async function closeTrialApplication(firstFailure: unknown, close: () => void | Promise<void>) {
  try { await close() }
  catch (cleanupError) {
    if (firstFailure) throw new AggregateError([firstFailure, cleanupError], 'TRIAL_APPLICATION_AND_CLEANUP_FAILED')
    throw cleanupError
  }
}

export async function prepareTrialCodingSession(options: Readonly<{
  task: TrialTask; proposal: TrialProposal; planning: Awaited<ReturnType<typeof createTrialPlanning>>
  providers: ReturnType<typeof createTrialProviders>; approvalExpiresAt: string
  nodeOptions: string; emit: (event: TrialControlEvent) => void
  diagnostics?: Readonly<{ outputsRoot: string }>
  candidateExecution?: Parameters<typeof createOfflineCodingV2Host>[0]['candidateExecution']
  formal?: Readonly<{ executionMode: 'WINDOWS_NATIVE' | 'WINDOWS_NATIVE_TEST_ONLY' | 'OFFLINE_PROTOCOL_TEST'; nativeCandidate?: NativeCandidatePreparation }>
  windowsValidatorPreparation?: TrialWindowsValidatorPreparation
  offlineIndependentValidator?: TrustedValidatorExecution
  dockerJoint?: Readonly<{ host: DockerJointCodingV2Host; authorization: CodingV2SignedAuthorization;
    validator: TrustedValidatorExecution; automation?: DockerJointAutomation }>
  cancelExecution?: () => Promise<void>
  observeFailure?: (error: unknown) => void
  checkpointDecision?: (phase: 'STEP_LOCAL' | 'TASK_FINAL', signal?: AbortSignal) => 'APPROVE_CONTINUE' | 'ESCALATE' | Promise<'APPROVE_CONTINUE' | 'ESCALATE'>
}>) {
  const { task, proposal, planning, providers, emit } = options
  const windowsValidatorPreparation = options.windowsValidatorPreparation
  const dockerJoint = options.dockerJoint
  const offlineValidator = options.offlineIndependentValidator
  if (offlineValidator && (dockerJoint || options.formal || providers.snapshot().mode !== 'MOCK_PREFLIGHT'
    || inspectTrustedValidatorExecution(offlineValidator).mode !== 'OFFLINE_PROTOCOL')) {
    throw new Error('TRIAL_OFFLINE_INDEPENDENT_VALIDATOR_SCOPE_REJECTED')
  }
  if (task.manifest !== undefined && !dockerJoint && (!offlineValidator || windowsValidatorPreparation)) {
    throw new Error('TRIAL_PROJECT_INDEPENDENT_VALIDATOR_REQUIRED')
  }
  if (dockerJoint) {
    if (dockerJoint.automation) assertDockerJointAutomation(dockerJoint.automation)
    assertDockerJointCodingV2Host(dockerJoint.host)
    assertTrustedValidatorExecution(dockerJoint.validator)
    const source = inspectTrustedValidatorExecution(dockerJoint.validator), request = dockerJoint.host.request
    if (options.formal || windowsValidatorPreparation || providers.snapshot().mode !== 'EXPLICITLY_AUTHORIZED_LIVE'
      || source.mode !== 'FORMAL' || source.profile !== 'DOCKER_JOINT_E2E_V1'
      || source.taskId !== task.taskId || source.runId !== task.runId || request.scope.taskId !== task.taskId
      || request.scope.runId !== task.runId || request.scope.planDigest !== sha256Canonical(proposal.plan)
      || request.formal?.docker?.testManifestDigest !== source.testDefinitionDigest
      || dockerJoint.authorization.payload.requestDigest !== request.digest
      || dockerJoint.host.readState().authorizationId !== dockerJoint.authorization.payload.authorizationId) {
      throw new Error('DOCKER_JOINT_SESSION_AUTHORITY_BINDING_REJECTED')
    }
    dockerJoint.host.protectedAuthority.assertCurrent()
  }
  if (options.formal) {
    if (!windowsValidatorPreparation || typeof options.checkpointDecision !== 'function') throw new Error('FORMAL_VALIDATOR_AND_CHECKPOINT_REQUIRED')
    if (options.formal.executionMode === 'WINDOWS_NATIVE' || options.formal.executionMode === 'WINDOWS_NATIVE_TEST_ONLY') {
      const testOnly = options.formal.executionMode === 'WINDOWS_NATIVE_TEST_ONLY'
      if (providers.snapshot().mode !== (testOnly ? 'MOCK_PREFLIGHT' : 'EXPLICITLY_AUTHORIZED_LIVE')) throw new Error('FORMAL_LIVE_PROVIDER_REQUIRED')
      const native = options.formal.nativeCandidate
      if (!native) throw new Error('FORMAL_NATIVE_CANDIDATE_REQUIRED')
      assertNativeCandidatePreparation(native)
      if (native.mode !== 'WINDOWS_NATIVE_CURRENT_CANDIDATE' || native.deployment.executionMode !== (testOnly ? 'WINDOWS_JOINT_TEST_ONLY_V1' : 'FORMAL_WINDOWS_JOINT_V1')
        || native.execution.adapter !== options.candidateExecution?.adapter || windowsValidatorPreparation.mode !== 'WINDOWS_SUPERVISED_JOINT') throw new Error('FORMAL_NATIVE_ASSEMBLY_REQUIRED')
    } else if (providers.snapshot().mode !== 'MOCK_PREFLIGHT' || windowsValidatorPreparation.mode !== 'OFFLINE_INJECTED_WINDOWS_VALIDATOR') throw new Error('FORMAL_OFFLINE_ISOLATION_REQUIRED')
  }
  if (windowsValidatorPreparation) {
    assertTrialWindowsValidatorPreparation(windowsValidatorPreparation)
    if (!options.formal && providers.snapshot().mode !== 'MOCK_PREFLIGHT') throw new Error('TEST_ONLY_PROVIDER_ROOT_REQUIRED')
  }
  const cancelExecution = dockerJoint ? async () => {
    dockerJoint.host.abort()
    dockerJoint.validator.cancel?.()
    const settlements = await Promise.allSettled([dockerJoint.host.closeAsync(), dockerJoint.validator.closeAsync?.()])
    const failures = settlements.filter((item): item is PromiseRejectedResult => item.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(item => item.reason), 'DOCKER_JOINT_CLEANUP_UNCONFIRMED')
  } : options.cancelExecution
  const diagnosticsRoot = options.diagnostics?.outputsRoot
  const root = path.dirname(task.runnerPath), sourceFile = path.relative(root, task.sourcePath).split(path.sep).join('/')
  if (path.basename(task.runnerPath) !== 'check.mjs' || proposal.plan.revision !== 1) throw new Error('TRIAL_FIXED_SCOPE_REQUIRED')
  const writes = trialWriteSteps(task)
  if (task.manifest !== undefined) assertTrialPlan(proposal, task)
  const stepIds = [...writes.map(file => file.id), 'B']
  const stepCheckpoints = Object.fromEntries(stepIds.map(id => [id, 'trial-checkpoint-' + id]))
  const checkpoints = [...Object.values(stepCheckpoints), 'trial-checkpoint-final']
  const budget = trialCodingBudget(task)
  let host: Awaited<ReturnType<typeof createOfflineCodingV2Host>> | undefined
  let attempted = false
  const delegated = [writeFileTool, runCommandTool].map(definition => ({ ...definition,
    run: (input: unknown, context: Parameters<ToolDefinition<unknown>['run']>[1]) => {
      const target = host?.definitions.find(tool => tool.name === definition.name)
      if (!target) throw new Error('TRIAL_HOST_NOT_AUTHORIZED')
      return target.run(input, context)
    } }))
  const tools = new ToolRegistry(delegated)
  const parent = planning.grant
  const child = createBudgetGrant({ ...parent, grant_id: `${task.runId}-application`, parent_grant_id: parent.grant_id,
    parent_usage_ack_id: `${task.runId}-application-ack`, scope: 'REVISION_EXECUTION', revision_no: 1,
    allocation_sequence: 1, allocated_before: budgetAllocationForLimits(parent),
    limits: { ...parent.limits, max_provider_attempts: 0, max_input_tokens: 0, max_output_tokens: 0 } })
  const registry = new ExecutionDomainRegistry()
  const approvals = appendOnlyAuthority<{ decision: ReviewDecision; expiresAt: string }>()
  const scope = await FileResourceScope.create({ context: planning.context, policy_version: 'trial-coding-files-v1',
    resolution_base: root, allowed_roots: [], allowed_files: [...writes.map(file => path.join(root, file.path)), task.runnerPath] })
  const handoff = new SupervisorHandoffBridge({ baseline: planning.baseline, supervisorContext: planning.context,
    parentPermission: createPermissionContext({ agent_id: planning.context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['write_file', 'run_command'], policy_version: 'trial-coding-control-v1' }), parentResourceScope: scope,
    parentBudgetGrant: parent, executorBudgetGrant: child, executorId: 'trial-coding-executor',
    executorModelIdentity: { routing_profile: 'trial-executor' }, mandatoryCheckpoints: checkpoints,
    checkpointReviewPolicy: checkpoints.map(checkpointId => ({ checkpointId, semanticReview: 'NOT_REQUIRED', adoption: 'AUTOMATIC' })),
    workflow: { stepCheckpoints, finalCheckpointId: 'trial-checkpoint-final' },
    baseTools: tools, registry, lookupApproval: approvals.lookup })
  const prepared = await handoff.createCandidate(proposal, { handoffId: `handoff-${randomUUID()}`, assignmentId: `assignment-${randomUUID()}` })
  if (!prepared.ok) throw new Error('TRIAL_HANDOFF_REJECTED')
  const candidate = prepared.candidate, approvalRef = `plan-approval-${randomUUID()}`, now = new Date().toISOString()
  approvals.issue(approvalRef, { expiresAt: options.approvalExpiresAt, decision: {
    schema_version: INTEGRATION_SCHEMA_VERSION, review_id: approvalRef, request_id: candidate.approvalRequestId,
    task_id: task.taskId, run_id: task.runId, revision_no: candidate.planRevision, review_stage: 'REVISION_REVIEW',
    idempotency_key: createReviewIdempotencyKey(task.taskId, task.runId, candidate.planRevision, 'REVISION_REVIEW'),
    decision: 'APPROVED', summary: 'Trusted frozen task and validated plan; tool bodies remain unavailable until candidate approval', decided_at: now,
  } })
  const admission = await handoff.admitCandidate(candidate, approvalRef)
  if (!admission.ok) throw new Error('TRIAL_HANDOFF_ADMISSION_REJECTED')
  const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
  emit({ kind: 'HANDOFF_ADMITTED_NO_CODING_SIGNATURE', detail: { taskId: domain.record.task_id, runId: domain.record.run_id,
    executionDomainId: domain.record.execution_domain_id, domainAttemptId: domain.record.execution_attempt_id } })
  return Object.freeze({
    async apply(authority: ReturnType<typeof createApprovedCandidateAuthority>, approval: CandidateApproval, source: TrialCandidate) {
      if (attempted) throw new Error('TRIAL_APPLICATION_ALREADY_ATTEMPTED')
      attempted = true
      authority.assertApprovalCurrent(approval, source)
      const keys = generateKeyPairSync('ed25519'), reviewerKeyId = dockerJoint?.host.reviewerKeyId
        ?? (options.formal ? 'joint-current-run-reviewer' : 'trial-TEST_ONLY-reviewer')
      const reviewerPublicKey = dockerJoint?.host.reviewerPublicKey ?? keys.publicKey
      const afterFiles = source.files ?? { [sourceFile]: source.source }
      const snapshotDigest = sha256Canonical({ ...afterFiles, 'check.mjs': await readFile(task.runnerPath, 'utf8') })
      const formal = dockerJoint?.host.request.formal ?? (options.formal && { version: 1 as const, executionMode: options.formal.executionMode,
        taskId: task.taskId, runId: task.runId, attemptId: `${task.runId}-attempt-B`, approvalId: approval.approvalId,
        candidateSha256: source.sha256, runnerSha256: task.runnerSha256,
        snapshotSha256: snapshotDigest })
      if (dockerJoint && (formal?.candidateSha256 !== source.sha256 || formal.runnerSha256 !== task.runnerSha256
        || formal.approvalId !== approval.approvalId || formal.attemptId !== `${task.runId}-attempt-B`
        || formal.snapshotSha256 !== snapshotDigest
        || dockerJoint.host.request.scope.planDigest !== candidate.planDigest)) throw new Error('DOCKER_JOINT_APPROVED_SOURCE_REJECTED')
      host = dockerJoint?.host ?? await createOfflineCodingV2Host({ taskId: task.taskId, runId: task.runId, planDigest: candidate.planDigest,
        formal,
        candidateExecution: options.candidateExecution,
        planRevision: candidate.planRevision, workspaceRoot: root, reviewerKeyId, reviewerPublicKey: keys.publicKey,
        files: [...writes.map(file => ({ path: file.path, access: 'WRITE' as const, sha256: codingSha256(file.initial) })),
          { path: 'check.mjs', access: 'READ', sha256: task.runnerSha256 }], budget,
        runBudget: providers.runBudget, cancelExecution,
        command: { command: TRIAL_TEST_COMMAND.program, args: TRIAL_TEST_COMMAND.args, cwd: '.', timeoutMs: TRIAL_TEST_COMMAND.timeoutMs,
          maxOutputBytes: TRIAL_TEST_COMMAND.maxOutputBytes,
          requiredFileSha256: writes.map(file => ({ path: file.path, sha256: codingSha256(afterFiles[file.path]) })) }, nodeOptions: options.nodeOptions })
      const stageTimeout = (maximumMs: number) => {
        if (!dockerJoint) return maximumMs
        providers.runBudget!.assertExecutionDeadline()
        const remaining = Math.floor(Math.min(maximumMs, Date.parse(host!.request.expiresAt) - Date.now(),
          providers.runBudget!.absoluteRemainingMs(), providers.runBudget!.remainingActiveMs()))
        if (remaining <= 0) throw new Error('DOCKER_JOINT_EXECUTION_DEADLINE_EXCEEDED')
        return remaining
      }
      let observation: ReturnType<typeof captureTrialStep> | undefined
      const finishObservation = (outcome: 'FAILED' | 'SUCCEEDED' | 'NOT_VERIFIED') => {
        const current = observation
        observation = undefined
        if (!current) return
        try { emit({ kind: 'TRIAL_STEP_CAPTURED', detail: current.finish(outcome) }) }
        catch { try { emit({ kind: 'TRIAL_STEP_CAPTURE_UNAVAILABLE' }) } catch {} }
      }
      let firstFailure: unknown
      try {
        const signed = dockerJoint?.authorization ?? (formal ? signFormalCodingV2(host.request, reviewerKeyId, keys.privateKey, 'Current approved joint candidate')
          : signOfflineCodingV2(host.request, reviewerKeyId, keys.privateKey, 'APPROVED', 'Trusted approval of exact trial candidate'))
        if (!dockerJoint) host.authorize(signed)
        emit({ kind: 'CODING_AUTHORIZATION_SIGNED', detail: { createdAt: host.request.createdAt, expiresAt: signed.payload.expiresAt,
          authorizationId: signed.payload.authorizationId, purpose: signed.payload.purpose } })
        const coding = { authority: host.authority, policy: { workspaceRoot: root, targetPath: sourceFile,
          expectedBeforeSha256: codingSha256(task.initialSource), expectedAfterSha256: codingSha256(afterFiles[sourceFile]),
          ...(source.files ? { candidateSha256: source.sha256, writes: writes.map(file => ({
            path: file.path, stepId: file.id, beforeSha256: codingSha256(file.initial), afterSha256: codingSha256(afterFiles[file.path]),
          })) } : {}),
          testCommand: { command: process.execPath, args: ['check.mjs'], cwd: '.' }, testFiles: [{ path: 'check.mjs', sha256: task.runnerSha256 }] } }
        const base = { domain, candidate, approvalRef, executorId: domain.context.identity.agent_id,
          budgetGrantId: child.grant_id, budgetGrantDigest: budgetGrantDigest(child) }
        const attempts = Object.fromEntries(stepIds.map(id => [id, `${task.runId}-attempt-${id}`]))
        const application = authority.bind(approval, { request: base, hostRequest: host.request, coding, attempts })
        providers.runBudget?.recordAcceptance({ candidateVersion: application.applicationId, candidateSha256: source.sha256 })
        const candidateExecution = dockerJoint?.host.candidateExecution ?? options.candidateExecution
        if (candidateExecution?.adapter) bindTrustedCandidateApplication(candidateExecution.adapter, application, coding)
        const bridge = new ExecutorSingleStepBridge(handoff, providers.routerFor('EXECUTOR'), undefined, coding, application)
        const coordinator = new ControlledWorkflowCoordinator(bridge, handoff, { ...base, attempts })
        const records = appendOnlyAuthority<TrustedCheckpointControlRecord>()
        const control = new CheckpointControlDecisionBridge(handoff, records.lookup)
        const binding = { taskId: task.taskId, runId: task.runId, domainAttemptId: domain.record.execution_attempt_id,
          planDigest: candidate.planDigest, planRevision: candidate.planRevision, handoffDigest: domain.handoff.contract_digest,
          approvalRef, stepId: 'A', attemptId: attempts.A }
        let executionAttestation: CodingExecutionAttestation | undefined, delivery: TrialValidatorDelivery | undefined
        let finalDecision: ((validation: import('./independent-coding-validator-v1.js').IndependentCodingValidation) => void) | undefined
        const completion = createControlledCodingV2Completion({ coordinator, request: base, checkpointControl: control,
          ...(dockerJoint?.automation ? { beforeFinalCheckpoint: validation => {
            if (!finalDecision) throw new Error('RUN_AUTO_FINAL_DECISION_NOT_BOUND')
            finalDecision(validation)
          } } : {}),
          observeFailure: options.observeFailure,
          ...(windowsValidatorPreparation ? { independentProcessGate: async (artifacts: Parameters<typeof runTrialWindowsValidatorGate>[0]['artifacts']) => {
            if (formal) {
              const test = artifacts.find(item => item.kind === 'TEST_COMMAND')
              if (!test || test.kind !== 'TEST_COMMAND' || !test.candidateExecution || !options.candidateExecution?.adapter) throw new Error('FORMAL_EXECUTION_RECEIPT_REQUIRED')
              assertCandidateReceiptIssuedBy(options.candidateExecution.adapter, test.candidateExecution)
              executionAttestation = signCodingExecutionAttestation(host!.request, signed, sha256Canonical(artifacts), keys.privateKey)
            }
            delivery = await runBudgetOperation(providers.runBudget, { kind: 'VALIDATOR', name: 'WindowsIndependentValidator', attemptId: attempts.B,
              timeoutMs: Math.min(providers.runBudget?.grant.limits.maxValidatorDurationMs ?? 25000, windowsValidatorPreparation.timeoutMs ?? 25000),
              cancel: cancelExecution, execute: signal => runTrialWindowsValidatorGate({ request: host!.request, authorization: signed, reviewerKeyId,
              reviewerPublicKeySpki: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
              binding, testBinding: { ...binding, stepId: 'B', attemptId: attempts.B }, policy: coding.policy,
              hostState: host!.readState(), artifacts, ...(executionAttestation ? { executionAttestation } : {}) }, windowsValidatorPreparation, signal),
              classify: value => ({ ok: value.validation.acceptance === 'VALIDATOR_ACCEPTED', exitCode: null, result: value }) })
            providers.runBudget?.recordAcceptance({ validator: delivery.validation.acceptance === 'VALIDATOR_ACCEPTED' ? 'ACCEPTED' : 'REJECTED',
              candidateSha256: source.sha256, sourceSha256: codingSha256(await readFile(task.sourcePath)) })
          } } : {}),
          validator: { request: host.request, authorization: signed, reviewerKeyId, reviewerPublicKey,
            binding, testBinding: { ...binding, stepId: 'B', attemptId: attempts.B }, integration: coding, readState: host.readState,
            ...(dockerJoint ? { protectedDockerAuthority: dockerJoint.host.protectedAuthority,
              trustedTestExecution: dockerJoint.validator,
              trustedTestDefinitionDigest: dockerJoint.host.request.formal!.docker!.testManifestDigest,
              acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED' as const }
              : offlineValidator ? { trustedTestExecution: offlineValidator,
                trustedTestDefinitionDigest: inspectTrustedValidatorExecution(offlineValidator).testDefinitionDigest,
                acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED' as const }
              : formal ? { readExecutionAttestation: () => executionAttestation,
                assertIndependentDelivery: validation => assertTrialValidatorDelivery(delivery, validation) } : {}) } })
        for (const [index, stepId] of [...stepIds, 'B'].entries()) {
          const phase = index < stepIds.length ? 'STEP_LOCAL' : 'TASK_FINAL'
          if (diagnosticsRoot) {
            finishObservation('NOT_VERIFIED')
            try { observation = captureTrialStep({ outputsRoot: diagnosticsRoot, domain, application, hostRequest: host.request,
              stepId }) }
            catch { try { emit({ kind: 'TRIAL_STEP_CAPTURE_UNAVAILABLE' }) } catch {} }
          }
          const state = await runBudgetOperation(providers.runBudget, { kind: 'COORDINATOR', name: 'run', attemptId: attempts[stepId],
            observeFailure: options.observeFailure,
            timeoutMs: stageTimeout(host.request.scope.budget.maxDurationMs), execute: () => coordinator.run(), cancel: cancelExecution,
            classify: value => ({ ok: !!value.pending, exitCode: null, result: { status: value.status, code: value.code } }) }), pending = state.pending
          if (!pending || pending.phase !== phase || pending.stepId !== stepId) return { status: 'NOT_COMPLETED' as const, reason: state.code,
            coordinatorStatus: state.status, domainStatus: domain.status, hostState: host.readState() }
          const request = { ...base, result: pending.result, checkpointId: pending.checkpointId }
          const controlBinding = control.binding(request), decisionRef = `trial-decision-${randomUUID()}`
          const automatic = dockerJoint?.automation
          if (automatic) {
            automatic.assertCurrent(providers.runBudget!.snapshot())
            const artifacts = getSingleStepCodingEvidence(pending.result, domain)
            if (!artifacts.length || artifacts.some(artifact => !isTrustedCodingArtifact(artifact, coding.authority)
              || artifact.executionOutcome !== 'RETURNED'
              || artifact.binding.taskId !== task.taskId || artifact.binding.runId !== task.runId)) {
              throw new Error('RUN_AUTO_LOCAL_EVIDENCE_REQUIRED')
            }
            assertCodingValidationCurrent(artifacts, coding, createCodingValidationIdentity(artifacts, coding))
          }
          const checkpointDecision = automatic ? 'APPROVE_CONTINUE' : dockerJoint
            // Human wait is accounted separately from active execution. It still
            // expires with the exact signed lease; no timer or claim is renewed.
            ? await runHumanApproval(providers.runBudget, 'CHECKPOINT_' + phase,
              async humanSignal => options.checkpointDecision ? options.checkpointDecision(phase, humanSignal) : 'APPROVE_CONTINUE', signed.payload.expiresAt)
            : await runBudgetOperation(providers.runBudget, { kind: 'CHECKPOINT', name: phase, attemptId: attempts[stepId],
            timeoutMs: Math.max(1, Math.min(TRIAL_CODING_BUDGET.maxDurationMs, Date.parse(signed.payload.expiresAt) - Date.now())),
            execute: async signal => runHumanApproval(providers.runBudget, 'CHECKPOINT_' + phase,
              async humanSignal => options.checkpointDecision ? options.checkpointDecision(phase, humanSignal) : 'APPROVE_CONTINUE', signed.payload.expiresAt, signal), cancel: cancelExecution,
            classify: value => ({ ok: value === 'APPROVE_CONTINUE', exitCode: null, result: value }) })
          if (checkpointDecision !== 'APPROVE_CONTINUE' && checkpointDecision !== 'ESCALATE') {
            throw new Error('TRIAL_CHECKPOINT_DECISION_REQUIRED')
          }
          if (dockerJoint) { providers.runBudget!.assertExecutionDeadline(); dockerJoint.host.protectedAuthority.assertCurrent() }
          const issueDecision = () => records.issue(decisionRef, { binding: controlBinding, source: 'TRUSTED_CONTROL', role: 'supervisor', revoked: false,
            issuedAt: new Date().toISOString(), expiresAt: signed.payload.expiresAt,
            decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
              validation_id: controlBinding.validationId, decision: checkpointDecision,
              decided_by: candidate.handoff.source_agent_id, reason_code: automatic ? 'TRUSTED_FIXED_RUN_DETERMINISTIC_GATE' : 'TRUSTED_TRIAL_CANDIDATE_APPROVAL',
              logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(controlBinding)}` }) })
          if (automatic && phase === 'TASK_FINAL') {
            // No formal decision exists until the private Independent Validator
            // has actually executed, consumed its acceptance and checked logs.
            finalDecision = validation => {
              automatic.finalCheckpoint(source.sha256, validation, providers.runBudget!.snapshot())
              issueDecision()
            }
          } else issueDecision()
          if (phase === 'TASK_FINAL') {
            const result = await runBudgetOperation(providers.runBudget, { kind: 'COORDINATOR', name: 'FINAL_COMPLETION', attemptId: attempts.B,
              observeFailure: options.observeFailure,
              timeoutMs: stageTimeout(dockerJoint ? Math.min(DOCKER_JOINT_VALIDATOR_MAX_MS,
                providers.runBudget!.grant.limits.maxValidatorDurationMs) + DOCKER_JOINT_COMPLETION_MARGIN_MS : TRIAL_CODING_BUDGET.maxDurationMs),
              execute: () => completion.complete(decisionRef), cancel: cancelExecution,
              classify: value => ({ ok: value.status === 'TASK_COMPLETED', exitCode: null,
                code: /^[A-Z][A-Z0-9_]{1,120}$/.test(value.reason) ? value.reason : undefined,
                result: { status: value.status, reason: value.reason } }) })
            if (providers.runBudget) {
              const point = providers.runBudget.snapshot().resumePoint!
              const sourceSha256 = source.files
                ? (await readTrialResumePoint(task, point.runtimeDigest, { ...point, stage: 'TASK_FINAL' })).sourceSha256
                : codingSha256(await readFile(task.sourcePath))
              providers.runBudget.recordAcceptance({ checkpoint: result.approval?.checkpoint === 'CHECKPOINT_APPROVED' ? 'ACCEPTED' : 'REJECTED',
                validator: result.approval?.validation.acceptance === 'VALIDATOR_ACCEPTED' ? 'ACCEPTED' : 'REJECTED',
                coordinator: result.status, candidateSha256: source.sha256, sourceSha256 })
            }
            return { ...result, coordinatorStatus: coordinator.readCurrent().status, domainStatus: domain.status,
              artifacts: getSingleStepCodingEvidence(pending.result, domain), hostState: host.readState(),
              ledger: await domain.budget.getLedgerSnapshot() }
          }
          const decision = await control.apply({ ...request, decisionRef })
          if (!decision.ok) return { status: 'NOT_COMPLETED' as const, reason: decision.code,
            coordinatorStatus: coordinator.readCurrent().status, domainStatus: domain.status, hostState: host.readState() }
          if (providers.runBudget) {
            const point = providers.runBudget.snapshot().resumePoint!
            providers.runBudget.setResumePoint(await readTrialResumePoint(task, point.runtimeDigest, { attemptId: attempts.B,
              stage: 'CHECKPOINT_ACCEPTED', candidateSha256: source.sha256, checkpoint: pending.checkpointId, validatorSourceSha256: null }))
          }
        }
        throw new Error('TRIAL_FINAL_CHECKPOINT_MISSING')
      } catch (error) {
        firstFailure = error
        try { options.observeFailure?.(error) }
        catch (evidenceError) { firstFailure = new AggregateError([error, evidenceError], 'TRIAL_FAILURE_EVIDENCE_FAILED') }
        throw firstFailure
      } finally {
        finishObservation(domain.status === 'COMPLETED' ? 'SUCCEEDED' : 'FAILED')
        await closeTrialApplication(firstFailure, async () => {
          if (dockerJoint) await cancelExecution!()
          else host?.close()
        })
      }
    },
    close() { if (dockerJoint) { dockerJoint.host.abort(); dockerJoint.validator.cancel?.() } else host?.close() },
  })
}
