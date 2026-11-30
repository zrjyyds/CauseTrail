import path from 'node:path'
import { withRuntimeExecutionDispatchGuard } from '../runtime/context/runtime-invocation-lifecycle.js'
import { randomUUID } from 'node:crypto'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { redactTraceValue } from '../debug/trace-redaction.js'
import { budgetGrantDigest } from '../runtime/budget/index.js'
import type { BudgetReservationRecord } from '../runtime/budget/budget-ledger-store.js'
import { createBudgetedToolRegistry, createBudgetOperationSequence } from '../runtime/budget/runtime-budget-adapters.js'
import { assertApprovedCandidateApplication, consumeApprovedCandidateOperation, readApprovedCandidateApplicationReceipt,
  type ApprovedCandidateApplication, type ApprovedCandidateApplicationReceipt } from './approved-candidate-application.js'
import { assertControlledCodingV2CompletionBound } from './coding-v2-completion-adapter.js'
import {
  CheckpointRuntime, DeterministicEvidenceValidator, ExecutionDomainStateError, createCheckpointContract,
  createEvidenceRef, createValidationRequest, type ExecutionDomain, type EvidenceRef,
  type ValidationResult,
} from '../runtime/execution-domain/index.js'
import { FileResourceScope } from '../runtime/permission/file-resource-scope.js'
import { ScopedToolRegistry, createPermissionContext, createScopedModelSession } from '../runtime/permission/index.js'
import type { ToolExecutionFact, ToolExecutionObservation } from '../runtime/permission/scoped-tool-registry.js'
import type { ModelRouter } from '../runtime/provider/model-router.js'
import { assertRuntimeIdentifier } from '../runtime/identity.js'
import { ToolRegistry, type ToolResult } from '../tool.js'
import type { AgentStep, ProviderRequestTelemetry } from '../types.js'
import { SupervisorHandoffBridge, type CandidateHandoff, type ExecutionAuthorizationGuard } from './supervisor-handoff-bridge.js'
import {
  assertCodingValidationCurrent, createCodingValidationIdentity,
  evaluateCodingCriterion, isCodingEvidenceAuthority, isTrustedCodingArtifact, withCodingBinding,
  type CodingArtifact, type CodingBinding, type CodingEvidenceIntegration, type CodingValidationIdentity,
} from './coding-execution-evidence.js'

// Control-side provenance: model-shaped copies cannot expose a runtime Checkpoint.
const issuedCheckpoints = new WeakMap<SingleStepResult, Readonly<{ domain: ExecutionDomain; checkpoints: ReadonlyMap<string, CheckpointRuntime> }>>()
export function getSingleStepCheckpoint(result: SingleStepResult, domain: ExecutionDomain, checkpointId: string): CheckpointRuntime | undefined {
  const issued = issuedCheckpoints.get(result)
  return issued?.domain === domain ? issued.checkpoints.get(checkpointId) : undefined
}
export function getSingleStepCodingEvidence(result: SingleStepResult, domain: ExecutionDomain): readonly CodingArtifact[] {
  return issuedCheckpoints.get(result)?.domain === domain ? result.evidence?.codingArtifacts ?? [] : []
}

export type SingleStepRequest = Readonly<{
  domain: ExecutionDomain
  candidate: CandidateHandoff
  approvalRef: string
  stepId: string
  attemptId: string
  executorId: string
  budgetGrantId: string
  budgetGrantDigest: string
  dependencyCompletions?: readonly TrustedStepCompletion[]
}>
export type WorkflowExecutionRequest = Omit<SingleStepRequest, 'stepId' | 'attemptId' | 'dependencyCompletions'>
export type TrustedStepCompletion = Readonly<{
  completionId: string; taskId: string; runId: string; planDigest: string; planRevision: number
  stepId: string; attemptId: string; domainAttemptId: string; handoffDigest: string
  approvalRef: string; evidenceDigest: string; evidenceRefIds: readonly string[]
  validationId: string; validationDigest: string; decisionId: string; checkpointId: string
  sequence: number; status: 'completed'
}>
export type SingleStepEvidence = Readonly<{
  taskId: string; runId: string; executorId: string; domainAttemptId: string
  attemptId: string; stepId: string; planDigest: string; planRevision: number
  handoffDigest: string; handoffRevision: number
  tools: readonly Readonly<{ callId: string; name: string; ok: boolean; output: string; outputDigest: string;
    executionFact: ToolExecutionFact; executionOutcome: ToolExecutionObservation['outcome'] }>[]
  traceEventIds: readonly string[]
  requests: readonly ProviderRequestTelemetry[]
  approvedCandidateApplication?: ApprovedCandidateApplicationReceipt
  ledgerId: string; reservationIds: readonly string[]
  budgetReservations: readonly BudgetReservationRecord[]
  evidenceDigest: string
  validationScope?: 'STEP_LOCAL' | 'TASK_FINAL'
  dependencyCompletionIds?: readonly string[]
  completionDigests?: readonly string[]
  captureStatus?: 'PARTIAL'
  codingArtifacts?: readonly CodingArtifact[]
  codingValidationIdentity?: CodingValidationIdentity
}>
export type SingleStepResult = Readonly<{
  ok: boolean
  code: string
  runtimeCompleted: boolean
  /** Confirmation that at least one original tool body entered; false alone is
   * not proof of nonexecution. Consult executionFact and executionOutcome. */
  stepExecuted: boolean
  executionFact: ToolExecutionFact
  executionOutcome: ToolExecutionObservation['outcome']
  evidenceComplete: boolean
  deterministicValidation: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'NOT_RUN'
  supervisorApproval: 'NOT_PERFORMED'
  checkpointApproved: false
  evidence?: SingleStepEvidence
  checkpoints: readonly Readonly<{ id: string; status: string; validation?: ValidationResult }>[]
}>
type Attempt = Readonly<{
  authorization: SupervisorHandoffBridge; candidate: CandidateHandoff
  codingAuthority?: CodingEvidenceIntegration['authority']
  fingerprint: string; promise: Promise<SingleStepResult>
}>
// Shared across bridge instances for the same live domain, not a durable exactly-once ledger.
const attempts = new WeakMap<ExecutionDomain, Attempt>()
type WorkflowState = {
  authorization: SupervisorHandoffBridge; candidate: CandidateHandoff; approvalRef: string
  codingAuthority?: CodingEvidenceIntegration['authority']; codingPolicyDigest?: string
  guard: ExecutionAuthorizationGuard; attempts: Map<string, Attempt>
  completions: Map<string, TrustedStepCompletion>; final?: Promise<SingleStepResult>; finalSettled?: boolean
}
const workflows = new WeakMap<ExecutionDomain, WorkflowState>()
const completionOwners = new WeakMap<TrustedStepCompletion, { state: WorkflowState; result: SingleStepResult }>()
const codingAuthorityIdentities = new WeakMap<CodingEvidenceIntegration['authority'], object>()
export type TrustedCodingContract = Readonly<{ policy: CodingEvidenceIntegration['policy']; authorityIdentity: object }>
class WorkflowRejection extends Error {}
function requireWorkflow(condition: unknown, code: string): asserts condition {
  if (!condition) throw new WorkflowRejection(code)
}
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value) }
  return value
}
function rejected(code: string): SingleStepResult {
  return frozen({ ok: false, code, runtimeCompleted: false, stepExecuted: false, evidenceComplete: false,
    executionFact: 'NOT_EXECUTED', executionOutcome: 'NOT_STARTED',
    deterministicValidation: 'NOT_RUN', supervisorApproval: 'NOT_PERFORMED', checkpointApproved: false, checkpoints: [] })
}

type ObservedTool = { -readonly [K in keyof SingleStepEvidence['tools'][number]]: SingleStepEvidence['tools'][number][K] }
type AttemptProgress = {
  observed: ObservedTool[]; responses: ProviderRequestTelemetry[]; evidence?: SingleStepEvidence
  codingArtifacts: CodingArtifact[]
  initialEvents?: Set<string>; initialLedger?: Awaited<ReturnType<ExecutionDomain['budget']['getLedgerSnapshot']>>
  workflow?: boolean; runtimeCompleted?: boolean
}
export function summarizeToolExecutionFacts(tools: SingleStepEvidence['tools']) {
  const stepExecuted = tools.some(tool => tool.executionFact === 'EXECUTED')
  const executionFact: ToolExecutionFact = tools.some(tool => tool.executionFact === 'UNKNOWN') ? 'UNKNOWN'
    : stepExecuted ? 'EXECUTED' : 'NOT_EXECUTED'
  const executionOutcome: ToolExecutionObservation['outcome'] = tools.some(tool => tool.executionOutcome === 'UNKNOWN') ? 'UNKNOWN'
    : stepExecuted ? 'RETURNED' : 'NOT_STARTED'
  return { stepExecuted, executionFact, executionOutcome }
}

/** Executes only one caller-selected ready step; never traverses the rest of the plan. */
export class ExecutorSingleStepBridge {
  private readonly codingContract?: TrustedCodingContract
  constructor(private readonly authorization: SupervisorHandoffBridge, private readonly router: ModelRouter,
    private readonly limits: Readonly<{ maxModelRounds: number; maxToolCalls: number }> = { maxModelRounds: 2, maxToolCalls: 1 },
    private readonly coding?: CodingEvidenceIntegration, private readonly application?: ApprovedCandidateApplication) {
    if (!Number.isInteger(limits.maxModelRounds) || limits.maxModelRounds < 1 || limits.maxModelRounds > 4
      || !Number.isInteger(limits.maxToolCalls) || limits.maxToolCalls < 1 || limits.maxToolCalls > 8) throw new TypeError('Invalid single-step limits')
    this.limits = Object.freeze({ ...limits })
    if (coding) {
      if (!isCodingEvidenceAuthority(coding.authority)) throw new TypeError('Trusted coding evidence authority required')
      this.coding = Object.freeze({ authority: coding.authority, policy: frozen(structuredClone(coding.policy)) })
      let authorityIdentity = codingAuthorityIdentities.get(coding.authority)
      if (!authorityIdentity) {
        authorityIdentity = Object.freeze({})
        codingAuthorityIdentities.set(coding.authority, authorityIdentity)
      }
      this.codingContract = Object.freeze({ policy: this.coding.policy, authorityIdentity })
    }
    if (application) assertApprovedCandidateApplication(application, this.coding)
  }

  /** Control-side projection; exposes neither the issuer capability nor model-provided identity. */
  getTrustedCodingContract(): TrustedCodingContract | undefined { return this.codingContract }

  private workflow(request: WorkflowExecutionRequest, historical = false): WorkflowState | undefined {
    if (!this.authorization.getApprovedWorkflow(request.candidate)) return undefined
    requireWorkflow(request.executorId === request.domain.context.identity.agent_id
      && request.budgetGrantId === request.domain.budget.grant.grant_id
      && request.budgetGrantDigest === budgetGrantDigest(request.domain.budget.grant), 'EXECUTOR_CONTEXT_MISMATCH')
    let state = workflows.get(request.domain)
    if (!state) {
      requireWorkflow(!attempts.has(request.domain), 'DOMAIN_STEP_ATTEMPT_CONFLICT')
      state = { authorization: this.authorization, candidate: request.candidate, approvalRef: request.approvalRef,
        codingAuthority: this.coding?.authority, codingPolicyDigest: this.coding ? sha256Canonical(this.coding.policy) : undefined,
        guard: this.authorization.createExecutionAuthorizationGuard(request.candidate, request.approvalRef, request.domain),
        attempts: new Map(), completions: new Map() }
      workflows.set(request.domain, state)
    }
    requireWorkflow(state.authorization === this.authorization && state.candidate === request.candidate
      && state.approvalRef === request.approvalRef, 'WORKFLOW_CONTEXT_CONFLICT')
    requireWorkflow(state.codingAuthority === this.coding?.authority
      && state.codingPolicyDigest === (this.coding ? sha256Canonical(this.coding.policy) : undefined), 'WORKFLOW_CODING_CONTEXT_CONFLICT')
    if (historical) { state.guard.assertResultCurrent(); return state }
    state.guard.prepareCurrent()
    state.guard()
    return state
  }

  private dependencies(request: SingleStepRequest, state: WorkflowState): void {
    const step = request.candidate.plan.steps.find(item => item.id === request.stepId)!
    const supplied = request.dependencyCompletions ?? []
    requireWorkflow(supplied.length === step.dependsOn.length, 'DEPENDENCY_COMPLETION_NOT_PROVEN')
    for (const [index, id] of step.dependsOn.entries()) {
      const record = supplied[index]
      requireWorkflow(record && record.stepId === id && state.completions.get(id) === record
        && completionOwners.get(record)?.state === state, 'DEPENDENCY_COMPLETION_NOT_PROVEN')
      const owner = completionOwners.get(record)!
      const checkpoint = getSingleStepCheckpoint(owner.result, request.domain, record.checkpointId)
      requireWorkflow(checkpoint?.status === 'APPROVED' && checkpoint.currentValidationResult?.result_digest === record.validationDigest
        && checkpoint.decision?.decision_id === record.decisionId, 'DEPENDENCY_COMPLETION_NOT_CURRENT')
    }
  }

  /** Records a fact only after the existing Validator and independently owned
   * Checkpoint decision have completed. JSON copies never carry this provenance. */
  async recordWorkflowCompletion(raw: SingleStepRequest, result: SingleStepResult): Promise<TrustedStepCompletion> {
    const request = Object.freeze({ ...raw,
      dependencyCompletions: Object.freeze([...(raw.dependencyCompletions ?? [])]) })
    const state = this.workflow(request)
    requireWorkflow(state, 'APPROVED_WORKFLOW_REQUIRED')
    const attempt = state.attempts.get(request.stepId)
    requireWorkflow(attempt && await attempt.promise === result, 'WORKFLOW_RESULT_NOT_ISSUED')
    this.workflow(request)
    const evidence = result.evidence
    requireWorkflow(result.ok && result.executionFact === 'EXECUTED' && result.executionOutcome === 'RETURNED'
      && result.stepExecuted && result.runtimeCompleted && result.evidenceComplete && result.deterministicValidation === 'PASS'
      && evidence?.validationScope === 'STEP_LOCAL' && evidence.stepId === request.stepId
      && evidence.attemptId === request.attemptId, 'WORKFLOW_STEP_NOT_VERIFIED')
    const checkpointId = this.authorization.getApprovedWorkflow(request.candidate)!.stepCheckpoints[request.stepId]
    const checkpoint = getSingleStepCheckpoint(result, request.domain, checkpointId)
    requireWorkflow(checkpoint?.status === 'APPROVED' && !checkpoint.barrier.active
      && checkpoint.currentValidationResult?.status === 'PASS' && checkpoint.decision?.decision === 'APPROVE_CONTINUE',
    'WORKFLOW_CHECKPOINT_NOT_APPROVED')
    const existing = state.completions.get(request.stepId)
    if (existing) return existing
    this.dependencies(request, state)
    const core = { taskId: evidence.taskId, runId: evidence.runId, planDigest: evidence.planDigest,
      planRevision: evidence.planRevision, stepId: evidence.stepId, attemptId: evidence.attemptId,
      domainAttemptId: evidence.domainAttemptId, handoffDigest: evidence.handoffDigest, approvalRef: request.approvalRef,
      evidenceDigest: evidence.evidenceDigest, evidenceRefIds: checkpoint.evidence.map(ref => ref.evidence_id),
      validationId: checkpoint.currentValidationResult.validation_id, validationDigest: checkpoint.currentValidationResult.result_digest,
      decisionId: checkpoint.decision.decision_id, checkpointId, sequence: state.completions.size + 1, status: 'completed' as const }
    state.guard.prepareCurrent()
    state.guard()
    const record = frozen({ ...core, completionId: `completion-${sha256Canonical(core)}` })
    completionOwners.set(record, { state, result })
    state.completions.set(request.stepId, record)
    return record
  }

  async validateWorkflowFinal(raw: WorkflowExecutionRequest, rawCompletions: readonly TrustedStepCompletion[]): Promise<SingleStepResult> {
    const request = Object.freeze({ ...raw })
    const completions = Object.freeze([...rawCompletions])
    try {
      const state = this.workflow(request, workflows.get(request.domain)?.finalSettled === true)
      requireWorkflow(state, 'APPROVED_WORKFLOW_REQUIRED')
      requireWorkflow(completions.length === request.candidate.plan.steps.length && state.completions.size === completions.length
        && new Set(completions.map(record => record.stepId)).size === completions.length
        && completions.every(record => state.completions.get(record.stepId) === record
          && completionOwners.get(record)?.state === state), 'WORKFLOW_COMPLETIONS_INCOMPLETE')
      if (!state.final) state.final = Promise.resolve().then(() => this.runWorkflowFinal(request, completions))
        .finally(() => { state.finalSettled = true })
      return state.final
    } catch (error) { return rejected(error instanceof WorkflowRejection ? error.message : 'WORKFLOW_FINAL_REJECTED') }
  }

  private async runWorkflowFinal(request: WorkflowExecutionRequest, completions: readonly TrustedStepCompletion[]): Promise<SingleStepResult> {
    const state = this.workflow(request)!
    const ordered = [...completions].sort((a, b) => a.sequence - b.sequence)
    const sources = ordered.map(record => completionOwners.get(record)!.result.evidence!)
    const last = sources.at(-1)!
    const { evidenceDigest: _digest, ...lastCore } = last
    const core = { ...lastCore, attemptId: `workflow-final-${sha256Canonical(ordered).slice(0, 32)}`,
      validationScope: 'TASK_FINAL' as const, completionDigests: ordered.map(record => sha256Canonical(record)),
      tools: sources.flatMap(evidence => evidence.tools), requests: sources.flatMap(evidence => evidence.requests),
      traceEventIds: [...new Set(sources.flatMap(evidence => evidence.traceEventIds))],
      reservationIds: [...new Set(sources.flatMap(evidence => evidence.reservationIds))],
      budgetReservations: sources.flatMap(evidence => evidence.budgetReservations) }
    if (sources.some(evidence => evidence.codingArtifacts)) Object.assign(core, {
      codingArtifacts: sources.flatMap(evidence => evidence.codingArtifacts ?? []),
    })
    if (this.coding) Object.assign(core, {
      codingValidationIdentity: createCodingValidationIdentity(sources.flatMap(evidence => evidence.codingArtifacts ?? []), this.coding),
    })
    const evidence = frozen({ ...core, evidenceDigest: sha256Canonical(core) })
    state.guard.prepareCurrent()
    state.guard()
    return this.validateEvidence({ ...request, stepId: last.stepId, attemptId: core.attemptId }, evidence,
      true, !request.domain.trace.health().incomplete, 'STEP_EXECUTED', 'TASK_FINAL')
  }

  async execute(raw: SingleStepRequest): Promise<SingleStepResult> {
    const request = Object.freeze({ ...raw,
      ...(raw.dependencyCompletions ? { dependencyCompletions: Object.freeze([...raw.dependencyCompletions]) } : {}) })
    try {
      const { domain, candidate } = request
      assertRuntimeIdentifier('attemptId', request.attemptId)
      if (request.executorId !== domain.context.identity.agent_id
        || request.budgetGrantId !== domain.budget.grant.grant_id
        || request.budgetGrantDigest !== budgetGrantDigest(domain.budget.grant)) return rejected('EXECUTOR_CONTEXT_MISMATCH')
      const step = candidate.plan.steps.find(item => item.id === request.stepId)
      if (!step) return rejected('STEP_NOT_IN_APPROVED_PLAN')
      const workflowPolicy = this.authorization.getApprovedWorkflow(candidate)
      const fingerprint = sha256Canonical({ attemptId: request.attemptId, stepId: step.id,
        approvalRef: request.approvalRef, executorId: request.executorId,
        budgetGrantId: request.budgetGrantId, budgetGrantDigest: request.budgetGrantDigest,
        domainId: domain.record.execution_domain_id, domainAttemptId: domain.record.execution_attempt_id,
        taskId: domain.context.run.task_id, runId: domain.context.run.run_id,
        handoff: candidate.handoff.contract_digest, handoffRevision: candidate.handoff.handoff_revision,
        plan: candidate.planDigest, planRevision: candidate.planRevision,
        maxModelRounds: this.limits.maxModelRounds, maxToolCalls: this.limits.maxToolCalls,
        ...(this.coding ? { codingPolicy: this.coding.policy } : {}),
        ...(workflowPolicy ? { dependencies: request.dependencyCompletions ?? [] } : {}) })
      const replay = (attempt: Attempt, state?: WorkflowState) => {
        if (attempt.authorization !== this.authorization || attempt.candidate !== candidate
          || attempt.codingAuthority !== this.coding?.authority
          || attempt.fingerprint !== fingerprint) return rejected('DOMAIN_STEP_ATTEMPT_CONFLICT')
        if (state) {
          requireWorkflow(state.authorization === this.authorization && state.candidate === candidate
            && state.approvalRef === request.approvalRef, 'WORKFLOW_CONTEXT_CONFLICT')
          this.dependencies(request, state)
          state.guard.assertResultCurrent()
          return attempt.promise
        }
        const current = this.authorization.validateExecutionAdmissionCurrent(candidate, request.approvalRef, domain)
        return current.ok || current.code === 'EXECUTION_DOMAIN_TERMINATED' ? attempt.promise : rejected(current.code)
      }
      // Exact workflow readback uses the original lease and immutable result. It
      // must precede preparation callbacks and execution-only terminal checks.
      const existingWorkflow = workflows.get(domain)
      const existingAttempt = existingWorkflow?.attempts.get(step.id)
      if (existingAttempt) return replay(existingAttempt, existingWorkflow)
      const authorized = await this.authorization.validateExecutionAdmission(candidate, request.approvalRef, domain)
      if (!authorized.ok && authorized.code !== 'EXECUTION_DOMAIN_TERMINATED') return rejected(authorized.code)
      const workflow = this.workflow(request)
      if (workflow) this.dependencies(request, workflow)
      const previous = workflow ? workflow.attempts.get(step.id) : attempts.get(domain)
      // A terminal domain may expose its exact existing outcome after live authority
      // and binding checks, but must never acquire another execution slot.
      if (previous) return replay(previous, workflow)
      if (!authorized.ok) return rejected(authorized.code)
      const ready = () => domain.status === 'ADMITTED' || (workflow && domain.status === 'RUNNING')
      if (!ready()) return rejected('DOMAIN_NOT_READY_FOR_SINGLE_STEP')
      domain.assertExecutionAllowed('single-step admission', true)
      // This first bridge accepts entry steps only; no caller-provided completion strings are trusted.
      if (!workflow && step.dependsOn.length) return rejected('DEPENDENCY_COMPLETION_NOT_PROVEN')
      if (step.allowedTools.some(tool => tool !== 'none'
        && (!candidate.handoff.allowed_tools.includes(tool) || !domain.tools.checkPermission(tool).allowed))) return rejected('STEP_TOOL_NOT_AUTHORIZED')
      const remaining = await domain.budget.remaining()
      if ((!this.application && ((remaining.turns ?? Infinity) < 1 || (remaining.provider_attempts ?? Infinity) < 1
        || (remaining.output_tokens ?? Infinity) < 1 || (remaining.input_tokens ?? Infinity) < 1))
        || (step.allowedTools.some(tool => tool !== 'none') && (remaining.tool_calls ?? Infinity) < 1)) return rejected('STEP_BUDGET_INSUFFICIENT')
      // Recheck after asynchronous preflight, then synchronously claim this domain's one-step slot.
      const current = workflow ? workflow.attempts.get(step.id) : attempts.get(domain)
      if (current) return replay(current, workflow)
      const currentAdmission = this.authorization.validateExecutionAdmissionCurrent(candidate, request.approvalRef, domain)
      if (!currentAdmission.ok) return rejected(currentAdmission.code)
      if (workflow) { this.workflow(request); this.dependencies(request, workflow) }
      if (!ready()) return rejected('DOMAIN_NOT_READY_FOR_SINGLE_STEP')
      domain.assertExecutionAllowed('single-step admission', true)
       const progress: AttemptProgress = { observed: [], responses: [], codingArtifacts: [] }
       const promise = this.run(request, progress).catch(() => this.unknownResult(request, progress))
      const attempt = { authorization: this.authorization, candidate, fingerprint, promise, codingAuthority: this.coding?.authority }
      if (workflow) workflow.attempts.set(step.id, attempt)
      else attempts.set(domain, attempt)
      return promise
    } catch (error) { return rejected(error instanceof WorkflowRejection ? error.message : 'SINGLE_STEP_PREFLIGHT_REJECTED') }
  }

  private evidenceSnapshot(request: SingleStepRequest, progress: AttemptProgress,
    ledger: NonNullable<AttemptProgress['initialLedger']>, partial = false): SingleStepEvidence {
    const { domain, candidate } = request
    const trace = domain.trace.read().filter(event => !progress.initialEvents?.has(event.event_id))
    const initialReservations = new Set(progress.initialLedger?.reservations.map(item => item.reservation_id))
    const core = { taskId: domain.context.run.task_id, runId: domain.context.run.run_id,
      executorId: domain.context.identity.agent_id, domainAttemptId: domain.record.execution_attempt_id,
      attemptId: request.attemptId, stepId: request.stepId, planDigest: candidate.planDigest, planRevision: candidate.planRevision,
      handoffDigest: domain.handoff.contract_digest, handoffRevision: domain.handoff.handoff_revision,
      tools: progress.observed, traceEventIds: trace.map(event => event.event_id),
      requests: progress.responses.length ? progress.responses : trace.flatMap(event => event.provider_metadata ? [event.provider_metadata] : []),
      ...(this.application ? { approvedCandidateApplication: readApprovedCandidateApplicationReceipt(this.application) } : {}),
      ledgerId: ledger.ledger_id,
      reservationIds: ledger.reservations.filter(item => !initialReservations.has(item.reservation_id)).map(item => item.reservation_id),
      budgetReservations: ledger.reservations.filter(item => !initialReservations.has(item.reservation_id)),
      ...(progress.codingArtifacts.length ? { codingArtifacts: [...progress.codingArtifacts] } : {}),
      ...(progress.workflow ? { validationScope: 'STEP_LOCAL' as const,
        dependencyCompletionIds: (request.dependencyCompletions ?? []).map(record => record.completionId) } : {}),
      ...(partial ? { captureStatus: 'PARTIAL' as const } : {}) }
    return frozen({ ...core, evidenceDigest: sha256Canonical(core) })
  }

  private async unknownResult(request: SingleStepRequest, progress: AttemptProgress): Promise<SingleStepResult> {
    // An infrastructure failure after dispatch cannot turn history into a new
    // preflight rejection. Preserve all available facts and cache this outcome.
    let evidence = progress.evidence
    if (!evidence && progress.initialLedger) {
      let ledger = progress.initialLedger
      try { ledger = await request.domain.budget.getLedgerSnapshot() } catch { /* Keep the last available snapshot as partial. */ }
      try { evidence = this.evidenceSnapshot(request, progress, ledger, true) } catch { /* No invented evidence if capture itself failed. */ }
    }
    if (request.domain.status === 'RUNNING') {
      try { await request.domain.block() } catch { /* The unknown result still forbids completion and replay. */ }
    }
    return frozen({ ok: false, code: 'STEP_OUTCOME_UNKNOWN_DO_NOT_REPLAY', runtimeCompleted: !!progress.runtimeCompleted,
      ...summarizeToolExecutionFacts(progress.observed), executionOutcome: 'UNKNOWN', evidenceComplete: false,
      deterministicValidation: 'INCONCLUSIVE', supervisorApproval: 'NOT_PERFORMED', checkpointApproved: false,
      ...(evidence ? { evidence } : {}), checkpoints: [] })
  }

  private async run(request: SingleStepRequest, progress: AttemptProgress): Promise<SingleStepResult> {
    const { domain, candidate } = request
    const workflow = this.workflow(request)
    progress.workflow = !!workflow
    const step = candidate.plan.steps.find(item => item.id === request.stepId)!
    const initialEvents = new Set(domain.trace.read().map(event => event.event_id))
    progress.initialEvents = initialEvents
    const initialLedger = await domain.budget.getLedgerSnapshot()
    progress.initialLedger = initialLedger
    const operationId = `single-step-${randomUUID()}`
    const observed = progress.observed
    const callIds = new Map<string, string[]>()
    const modelResponses = progress.responses
    let runtimeCompleted = false
    let code = 'STEP_RUNTIME_FAILED'
    let toolCalls = 0
    const assertToolOutcomeKnown = () => {
      if (observed.some(tool => tool.executionFact === 'UNKNOWN' || tool.executionOutcome === 'UNKNOWN')) {
        throw new Error('STEP_TOOL_OUTCOME_UNKNOWN_DO_NOT_REPLAY')
      }
    }
    const authorize = async (allowAdmission = false) => {
      const result = await this.authorization.validateExecutionAdmission(candidate, request.approvalRef, domain)
      if (!result.ok) throw new Error(result.code)
      if (workflow) this.workflow(request)
      domain.assertExecutionAllowed('single-step execution', allowAdmission)
    }
    try {
      await authorize(true)
      const authorizationGuard = this.authorization.createExecutionAuthorizationGuard(candidate, request.approvalRef, domain)
      const authorizeDispatch = () => {
        authorizationGuard.prepareCurrent()
        workflow?.guard.prepareCurrent()
        workflow?.guard()
        authorizationGuard()
      }
      const files = []
      for (const target of candidate.stepResourceTargets[step.id] ?? []) {
        if (!domain.resource_scope) throw new Error('STEP_RESOURCE_SCOPE_MISSING')
        const result = await domain.resource_scope.authorize(target)
        if (!result.allowed) throw new Error('STEP_RESOURCE_OUTSIDE_SCOPE')
        files.push(result.canonical_target)
      }
      const scope = domain.resource_scope && await FileResourceScope.create({ context: domain.context,
        policy_version: domain.resource_scope.policy_version, resolution_base: domain.resource_scope.resolution_base,
        allowed_roots: [], allowed_files: files, scope_id: `step-resource-${sha256Canonical([candidate.planDigest, step.id]).slice(0, 24)}` })
      const definitions = domain.tools.list().filter(definition => step.allowedTools.includes(definition.name)).map(definition => ({
        ...definition,
        run: async (input: unknown, context: Parameters<typeof domain.tools.execute>[2]): Promise<ToolResult> => {
          await authorize()
          // Preserve the domain's permission gate even after narrowing its visible tool catalog.
          const delegated = definition.resource_policy === 'read_existing_file' || definition.name === 'read_file'
            ? { ...(input as Record<string, unknown>), path: path.resolve(context.cwd, String((input as Record<string, unknown>).path)) } : input
          const callId = callIds.get(definition.name)?.shift() ?? 'unlinked'
          const tool: ObservedTool = { callId, name: definition.name, ok: false,
            output: 'TOOL_OUTCOME_UNKNOWN', outputDigest: sha256Canonical('TOOL_OUTCOME_UNKNOWN'),
            executionFact: 'UNKNOWN', executionOutcome: 'UNKNOWN' }
          observed.push(tool)
          const binding = this.codingBinding(request)
          const dispatch = () => withRuntimeExecutionDispatchGuard(authorizeDispatch,
            () => domain.tools.executeWithFacts(definition.name, delegated, context))
          const outcome = await (this.coding ? withCodingBinding(binding, dispatch) : dispatch())
          tool.executionFact = outcome.execution.fact
          tool.executionOutcome = outcome.execution.outcome
          if (outcome.returned && outcome.result.codingEvidence?.length) {
            if (!this.coding || !outcome.result.codingEvidence.every(artifact =>
              isTrustedCodingArtifact(artifact, this.coding!.authority)
              && sha256Canonical(artifact.binding) === sha256Canonical(binding))) {
              tool.executionOutcome = 'UNKNOWN'
              throw new Error('CODING_EVIDENCE_NOT_TRUSTED')
            }
            progress.codingArtifacts.push(...outcome.result.codingEvidence)
            if (outcome.result.codingEvidence.some(artifact => artifact.executionOutcome === 'UNKNOWN')) {
              tool.executionOutcome = 'UNKNOWN'
            }
          }
          const rejectionCode = outcome.execution.fact === 'NOT_EXECUTED' ? outcome.execution.rejectionCode : undefined
          const output = rejectionCode ?? (outcome.returned ? outcome.result.output
            : outcome.error instanceof Error ? outcome.error.message : 'TOOL_DISPATCH_REJECTED')
          tool.output = String(redactTraceValue(output)).slice(0, 4096)
          tool.outputDigest = sha256Canonical(output)
          if (rejectionCode) {
            try {
              await domain.appendTrace({ event_type: 'ERROR_OCCURRED', status: 'FAILED', tool_name: definition.name,
                tool_call_id: callId, error_metadata: { name: 'ToolDispatchRejected', code: rejectionCode,
                  message: 'Trusted tool boundary rejected dispatch before body entry' } })
            } catch { /* Missing telemetry cannot turn a refusal into execution. */ }
          }
          if (!outcome.returned) throw outcome.error
          tool.ok = outcome.result.ok
          return outcome.result
        },
      }))
      const tools = new ScopedToolRegistry({ base: new ToolRegistry(definitions), context: domain.context,
        trace: domain.trace, permission: createPermissionContext({ ...domain.permission,
          allowed_tools: step.allowedTools.filter(tool => tool !== 'none'), policy_version: 'single-step-v1' }),
        file_resource_scope: scope, execution_fact_source: domain.tools,
        execution_guard: operation => {
          // Check every tool entry, including later calls in the same model batch,
          // before Budget reserves or a new pending observation is created.
          assertToolOutcomeKnown()
          domain.assertExecutionAllowed(operation); authorizeDispatch()
        } })
      if (this.application) {
        assertControlledCodingV2CompletionBound(domain)
        const operation = consumeApprovedCandidateOperation(this.application, request, this.coding)
        if (!step.allowedTools.includes(operation.name)) throw new Error('STEP_TOOL_NOT_AUTHORIZED')
        if (domain.status === 'ADMITTED') await domain.start()
        const localTools = tools.withExecutionDelegate(base => createBudgetedToolRegistry({ base, budget: domain.budget,
          sequence: createBudgetOperationSequence({ run_id: domain.context.run.run_id,
            identity: domain.context.identity, parent_operation_id: operationId }), executionFactSource: domain.tools,
          executionGuard: authorizeDispatch }))
        const callId = `approved-tool-${randomUUID()}`
        callIds.set(operation.name, [callId])
        await domain.appendTrace({ event_type: 'TOOL_CALLED', status: 'STARTED', tool_name: operation.name, tool_call_id: callId })
        let returned = false
        try {
          const result = await localTools.execute(operation.name, operation.input, { cwd: scope?.resolution_base ?? '.' })
          returned = result.ok
        } finally {
          await domain.appendTrace({ event_type: 'TOOL_COMPLETED', status: returned ? 'SUCCEEDED' : 'FAILED',
            tool_name: operation.name, tool_call_id: callId })
        }
      } else {
        const route = this.router.routeForAgent('executor')
        const session = createScopedModelSession(tools, scoped => this.router.createModelAdapter(route, domain.runtime.invocationIdentity, scoped))
        if (domain.status === 'ADMITTED') await domain.start()
        await domain.runtime.runTurn({ model: session.model, tools, cwd: scope?.resolution_base ?? '.',
          maxSteps: this.limits.maxModelRounds,
          messages: [{ role: 'system', content: 'Execute ONLY the selected approved step. Do not change goals, tools, resources, acceptance or budget. Tool evidence is required; a completion claim is insufficient.' },
            { role: 'user', content: JSON.stringify({ objective: candidate.plan.objective, constraints: candidate.plan.constraints,
              taskId: domain.context.run.task_id, planDigest: candidate.planDigest, planRevision: candidate.planRevision,
              handoffDigest: domain.handoff.contract_digest, step, resources: candidate.stepResourceTargets[step.id],
              acceptance: step.successCriteria, attemptId: request.attemptId,
              ...(workflow ? { dependencyResults: (request.dependencyCompletions ?? []).map(record => ({
                completion: record, evidence: completionOwners.get(record)!.result.evidence,
              })) } : {}),
              bounds: this.limits }) }],
          observer: { onEvent: async event => {
            if (event.event_type === 'tool_call_started') {
              const name = String(event.tool_name)
              const ids = callIds.get(name) ?? []
              ids.push(String(event.tool_call_id)); callIds.set(name, ids)
            }
          } },
        }, { operation_id: operationId, before_model_request: authorize, execution_authorization: authorizeDispatch,
          validate_model_step: (response: AgentStep) => {
            if (response.provider_telemetry) modelResponses.push(response.provider_telemetry)
            if (response.type === 'tool_calls') {
              assertToolOutcomeKnown()
              toolCalls += response.calls.length
              if (toolCalls > this.limits.maxToolCalls) throw new Error('STEP_TOOL_CALL_LIMIT_EXCEEDED')
              if (response.calls.some(call => !step.allowedTools.includes(call.toolName))) throw new Error('STEP_TOOL_NOT_AUTHORIZED')
            }
          } })
      }
      runtimeCompleted = true
      progress.runtimeCompleted = true
      const facts = summarizeToolExecutionFacts(observed)
      code = facts.executionFact === 'UNKNOWN' || facts.executionOutcome === 'UNKNOWN' ? 'STEP_TOOL_OUTCOME_UNKNOWN_DO_NOT_REPLAY'
        : observed.some(tool => !tool.ok) ? 'STEP_TOOL_FAILED' : facts.stepExecuted ? 'STEP_EXECUTED' : 'STEP_EVIDENCE_MISSING'
    } catch (error) {
      const known = ['STEP_TOOL_NOT_AUTHORIZED', 'STEP_TOOL_CALL_LIMIT_EXCEEDED', 'STEP_RESOURCE_OUTSIDE_SCOPE',
        'APPROVAL_UNAVAILABLE_OR_REVOKED', 'APPROVAL_EXPIRED_OR_NOT_EFFECTIVE', 'STEP_TOOL_OUTCOME_UNKNOWN_DO_NOT_REPLAY']
      code = error instanceof ExecutionDomainStateError ? error.code
        : error instanceof Error && known.includes(error.message) ? error.message
        : error instanceof Error && ['BudgetExceeded', 'PermissionDenied', 'RuntimeInvocationDispatchError'].includes(error.name) ? error.name : 'STEP_RUNTIME_FAILED'
    }
    const trace = domain.trace.read().filter(event => !initialEvents.has(event.event_id))
    const ledger = await domain.budget.getLedgerSnapshot()
    const evidence = this.evidenceSnapshot(request, progress, ledger)
    progress.evidence = evidence
    const facts = summarizeToolExecutionFacts(observed)
    const evidenceComplete = facts.executionFact === 'EXECUTED' && facts.executionOutcome === 'RETURNED'
      && observed.every(tool => tool.callId !== 'unlinked'
      && trace.some(event => event.event_type === 'TOOL_COMPLETED' && event.tool_call_id === tool.callId))
      && evidence.requests.length === trace.filter(event => event.event_type === 'MODEL_REQUESTED').length
      && (this.application ? evidence.requests.length === 0 : evidence.requests.length > 0 && evidence.requests.every(request => request.logical_request_id
        && request.physical_attempts.length > 0 && request.physical_attempts.every(attempt => attempt.physical_attempt_id)))
      && !domain.trace.health().incomplete && ledger.reservations.every(item => item.state !== 'RESERVED')
    if (code === 'STEP_EXECUTED' && !evidenceComplete) code = 'STEP_EVIDENCE_INCOMPLETE'
    return this.validateEvidence(request, evidence, runtimeCompleted, evidenceComplete, code, workflow ? 'STEP_LOCAL' : undefined)
  }

  private async validateEvidence(request: SingleStepRequest, evidence: SingleStepEvidence, runtimeCompleted: boolean,
    evidenceComplete: boolean, initialCode: string, scope?: 'STEP_LOCAL' | 'TASK_FINAL'): Promise<SingleStepResult> {
    const { domain, candidate } = request
    const step = candidate.plan.steps.find(item => item.id === request.stepId)!
    const observed = evidence.tools
    const facts = summarizeToolExecutionFacts(observed)
    let code = initialCode
    const checkpoints: { id: string; status: string; validation?: ValidationResult }[] = []
    const runtimes = new Map<string, CheckpointRuntime>()
    let validationStatus: SingleStepResult['deterministicValidation'] = 'NOT_RUN'
    try {
      // Retain settled evidence, but never validate cancelled/failed work as completion.
      domain.assertExecutionAllowed('single-step evidence validation')
      // Handoff mandatory checkpoints are completion boundaries, not automatic pre-step barriers.
      const workflow = this.authorization.getApprovedWorkflow(candidate)
      const checkpointIds = scope && workflow ? [scope === 'STEP_LOCAL' ? workflow.stepCheckpoints[step.id] : workflow.finalCheckpointId]
        : candidate.handoff.mandatory_checkpoints.length ? candidate.handoff.mandatory_checkpoints
        : [`checkpoint-step-${sha256Canonical([domain.record.execution_domain_id, request.attemptId]).slice(0, 24)}`]
      const localCriteria = scope === 'TASK_FINAL' ? [] : step.successCriteria
      const prefix = scope ? `workflow-${sha256Canonical([scope, step.id]).slice(0, 16)}` : 'step'
      const stepCriterionIds = [`${prefix}-evidence`, ...localCriteria.map((_, index) => `${prefix}-criterion-${index}`)]
      const baselineCriteria = scope === 'STEP_LOCAL' ? [] : candidate.plan.successCriteria
      const criterionIds = [...stepCriterionIds, ...baselineCriteria.map(item => item.id)]
      const codingChecks = new Map<string, boolean | undefined>()
      for (const criterion of [...localCriteria, ...baselineCriteria]) {
        if (criterion.type === 'custom_evaluator' && criterion.target?.startsWith('coding:')) {
          codingChecks.set(criterion.target, this.coding ? await evaluateCodingCriterion(criterion.target,
            evidence.codingArtifacts ?? [], this.coding, this.codingBinding(request), scope === 'TASK_FINAL') : undefined)
        }
      }
      const evaluate = (criterion: typeof step.successCriteria[number]): boolean | undefined =>
        criterion.type === 'tool_called' ? observed.some(tool => tool.name === criterion.target && tool.ok
          && tool.executionFact === 'EXECUTED' && tool.executionOutcome === 'RETURNED')
          : criterion.type === 'tool_not_called' ? !observed.some(tool => tool.name === criterion.target && tool.executionFact !== 'NOT_EXECUTED')
            : criterion.type === 'custom_evaluator' && criterion.target ? codingChecks.get(criterion.target) : undefined
      const checks: (boolean | undefined)[] = [runtimeCompleted && evidenceComplete && facts.executionFact === 'EXECUTED'
        && facts.executionOutcome === 'RETURNED' && observed.every(tool => tool.ok),
        ...localCriteria.map(evaluate), ...baselineCriteria.map(evaluate)]
      const assertions = [
        ...stepCriterionIds.map(id => ({ criterion_id: id, description: 'Independent single-step observation', check: 'SCHEMA_VALID' as const, evidence_type: 'STATE_ASSERTION' as const })),
        ...candidate.handoff.acceptance_criteria.filter(item => baselineCriteria.some(criterion => criterion.id === item.id))
          .map(item => ({ criterion_id: item.id, description: item.description, check: 'SCHEMA_VALID' as const, evidence_type: 'STATE_ASSERTION' as const })),
      ]
      for (const checkpointId of checkpointIds) {
        const checkpoint = new CheckpointRuntime({ execution_domain: domain, handoff: domain.handoff,
          ...(scope === 'TASK_FINAL' && this.coding ? { assert_approval_current: () => {
            if (!evidence.codingValidationIdentity) throw new Error('CODING_VALIDATION_IDENTITY_REQUIRED')
            assertCodingValidationCurrent(evidence.codingArtifacts ?? [], this.coding!, evidence.codingValidationIdentity)
          } } : {}),
          control_authority_id: candidate.handoff.source_agent_id,
          contract: createCheckpointContract({ checkpoint_id: checkpointId, checkpoint_type: 'MANDATORY',
            execution_domain_id: domain.record.execution_domain_id, handoff_id: domain.handoff.handoff_id,
            handoff_revision: domain.handoff.handoff_revision, handoff_contract_digest: domain.handoff.contract_digest,
            trigger: { code: 'SINGLE_STEP_EVIDENCE_READY' }, required_evidence: criterionIds.map(id => ({ criterion_id: id, evidence_type: 'STATE_ASSERTION' })),
            acceptance_criteria_ref: { handoff_criteria_ids: baselineCriteria.map(item => item.id),
              checkpoint_criteria: assertions.slice(0, stepCriterionIds.length) },
            created_by: candidate.handoff.source_agent_id, logical_sequence: 1 }) })
        await checkpoint.reach()
        runtimes.set(checkpointId, checkpoint)
        const refs: EvidenceRef[] = []
        for (const [index, criterionId] of criterionIds.entries()) {
          const ref = createEvidenceRef({ evidence_id: `evidence-${sha256Canonical([evidence.evidenceDigest, checkpointId, criterionId]).slice(0, 24)}`,
            evidence_type: 'STATE_ASSERTION', produced_by: 'executor-step-evidence-authority',
            execution_domain_id: domain.record.execution_domain_id, checkpoint_id: checkpointId,
            handoff_id: domain.handoff.handoff_id, handoff_revision: domain.handoff.handoff_revision,
            content_identity: sha256Canonical({ evidence: evidence.evidenceDigest, criterionId, check: checks[index] ?? null }),
            assertion_supported: [criterionId], logical_sequence: index + 1 })
          refs.push(ref); await checkpoint.submitEvidence(ref)
        }
        const validator = new DeterministicEvidenceValidator({ identity: 'executor-single-step-validator',
          observe_evidence: ref => {
            const index = refs.findIndex(item => item.evidence_id === ref.evidence_id)
            return index < 0 ? undefined : { content_identity: refs[index].content_identity, schema_valid: checks[index] }
          } })
        const validation = await checkpoint.validate(createValidationRequest({
          validation_id: `validation-${sha256Canonical([evidence.evidenceDigest, checkpointId]).slice(0, 24)}`,
          checkpoint_id: checkpointId, execution_domain_id: domain.record.execution_domain_id,
          handoff_id: domain.handoff.handoff_id, handoff_revision: domain.handoff.handoff_revision,
          handoff_contract_digest: domain.handoff.contract_digest, validator_identity: validator.identity,
          assertions,
          evidence_refs: refs, context_projection: { step_id: step.id, attempt_id: request.attemptId },
          requested_by: candidate.handoff.source_agent_id, logical_sequence: 2 }), validator)
        checkpoints.push({ id: checkpointId, status: checkpoint.status, validation })
      }
      validationStatus = checkpoints.some(item => item.validation?.status === 'FAIL') ? 'FAIL'
        : checkpoints.some(item => item.validation?.status !== 'PASS') ? 'INCONCLUSIVE' : 'PASS'
    } catch (error) {
      code = error instanceof ExecutionDomainStateError ? error.code : 'STEP_CHECKPOINT_PENDING'
      if (domain.status === 'RUNNING') await domain.waitForCheckpoint()
    }
    if (['CANCELLED', 'FAILED', 'BLOCKED', 'COMPLETED'].includes(domain.status)) code = 'EXECUTION_DOMAIN_STATE_FAILURE'
    const result: SingleStepResult = frozen({ ok: code === 'STEP_EXECUTED' && validationStatus === 'PASS'
      && facts.executionFact === 'EXECUTED' && facts.executionOutcome === 'RETURNED', code,
      runtimeCompleted, ...facts, evidenceComplete, deterministicValidation: validationStatus,
      supervisorApproval: 'NOT_PERFORMED', checkpointApproved: false, evidence, checkpoints })
    issuedCheckpoints.set(result, { domain, checkpoints: runtimes })
    return result
  }

  private codingBinding(request: SingleStepRequest): CodingBinding {
    return { taskId: request.domain.context.run.task_id, runId: request.domain.context.run.run_id,
      domainAttemptId: request.domain.record.execution_attempt_id, planDigest: request.candidate.planDigest,
      planRevision: request.candidate.planRevision, handoffDigest: request.domain.handoff.contract_digest,
      stepId: request.stepId, attemptId: request.attemptId, approvalRef: request.approvalRef }
  }
}
