import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { admitBudgetGrant, createEmptyBudgetAllocationLedger, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { BudgetAllocationLedgerState } from '../integration/supervisor-contract-v1/index.js'
import { budgetGrantDigest, type BudgetManager, type BudgetGrant, type BudgetContext } from '../runtime/budget/index.js'
import type { BudgetLedgerSnapshot } from '../runtime/budget/budget-ledger-store.js'
import { assertRuntimeInvocationIdentityMatchesAgentContext } from '../runtime/context/index.js'
import { codingSha256, type CodingArtifact } from './coding-execution-evidence.js'
import { ControlledWorkflowCoordinator, type ControlledWorkflowRequest, type ControlledWorkflowResult } from './controlled-workflow-coordinator.js'
import { ExecutorSingleStepBridge, getSingleStepCodingEvidence, type TrustedCodingContract } from './executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from './supervisor-handoff-bridge.js'
import type { RepairPlanningContext } from './supervisor-planning-service.js'
import type { SupervisorSemanticReviewService, SupervisorSemanticReviewResult } from './supervisor-semantic-review-service.js'
import type { CheckpointControlRequest } from './checkpoint-control-decision-bridge.js'
import { classifyRepairFailure, classifyVerifiedSemanticRework, type RepairFailureClassification } from './repair-failure-classification.js'

export type RepairWorkflowAttempt = Readonly<{
  request: ControlledWorkflowRequest; coordinator: ControlledWorkflowCoordinator; authorization: SupervisorHandoffBridge
  codingContract?: TrustedCodingContract
}>
const issuedAttempts = new WeakSet<RepairWorkflowAttempt>()
const owners = new WeakSet<ControlledWorkflowRequest['domain']>()

/** Trusted composition only. Model proposals cannot construct an admitted execution. */
export function createRepairWorkflowAttempt(input: Readonly<{
  bridge: ExecutorSingleStepBridge; authorization: SupervisorHandoffBridge; request: ControlledWorkflowRequest
}>): RepairWorkflowAttempt {
  if (!(input.bridge instanceof ExecutorSingleStepBridge) || !(input.authorization instanceof SupervisorHandoffBridge)) {
    throw new Error('REPAIR_TRUSTED_WORKFLOW_REQUIRED')
  }
  const request = Object.freeze({ ...input.request, attempts: Object.freeze({ ...input.request.attempts }) })
  const attempt = Object.freeze({ request, authorization: input.authorization, codingContract: input.bridge.getTrustedCodingContract(),
    coordinator: new ControlledWorkflowCoordinator(input.bridge, input.authorization, request) })
  issuedAttempts.add(attempt)
  return attempt
}

export type RepairHistoryEntry = Readonly<{
  workflow: ControlledWorkflowResult; classification?: RepairFailureClassification
  artifacts: readonly CodingArtifact[]; ledger: BudgetLedgerSnapshot
  semanticReview?: Readonly<{ result: SupervisorSemanticReviewResult; digest: string }>
}>
export type RepairDiagnosticPacket = Readonly<{
  failureId: string; failureDigest: string; taskId: string; runId: string
  classification: RepairFailureClassification; planRevision: number; planDigest: string
  failedAttemptIds: readonly string[]; history: readonly RepairHistoryEntry[]
  currentFiles: readonly Readonly<{ path: string; sha256: string }>[]
  remainingBudget: Readonly<{ control: BudgetContext; execution: BudgetContext; allocation: BudgetAllocationLedgerState }>
}>
export type RepairMode = 'EXECUTOR_REPAIR' | 'SUPERVISOR_REPLAN' | 'SUPERVISOR_TAKEOVER'
export type RepairCoordinatorOptions = Readonly<{
  maxExecutorAttempts: number; maxSupervisorAttempts: number
  budgetLineage: readonly BudgetGrant[]; controlBudget: BudgetManager
  repairSource: Readonly<{ decide(packet: RepairDiagnosticPacket): Promise<Readonly<{ action: 'REPAIR' | 'STOP' }>> }>
  supervisorSource: Readonly<{ diagnose(packet: RepairDiagnosticPacket): Promise<Readonly<{ action: 'REPLAN' | 'REQUEST_TAKEOVER' | 'STOP' }>> }>
  prepareRevision(input: Readonly<{ mode: RepairMode; packet: RepairDiagnosticPacket;
    repairContext: RepairPlanningContext }>): Promise<RepairWorkflowAttempt | undefined>
}>
export type RepairCoordinatorState = 'EXECUTING' | 'VALIDATING' | 'DIAGNOSING' | 'REPAIR_DECISION'
  | 'SUPERVISOR_ESCALATION' | 'WAITING_STEP_APPROVAL' | 'WAITING_FINAL_APPROVAL'
  | 'COMPLETED' | 'FAILED' | 'SAFE_STOP' | 'CANCELLED'
export type RepairCoordinatorResult = Readonly<{
  state: RepairCoordinatorState; code: string; current: ControlledWorkflowResult
  history: readonly RepairHistoryEntry[]; executorAttempts: number; supervisorAttempts: number
  packet?: RepairDiagnosticPacket
}>
function check(value: unknown, code: string): asserts value { if (!value) throw new Error(code) }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
const stopped = (state: RepairCoordinatorState) => ['COMPLETED', 'FAILED', 'SAFE_STOP', 'CANCELLED'].includes(state)
const repairable = (kind: RepairFailureClassification) => ['CODING_TEST_FAILED', 'VALIDATOR_FAILED', 'SEMANTIC_REWORK'].includes(kind)

/** Bounded control-plane scheduling around the existing Workflow/Runtime.
 * Checkpoint approval always remains with the separately injected control owner. */
export class ControlledRepairCoordinator {
  private current: RepairWorkflowAttempt
  private readonly options: RepairCoordinatorOptions
  private readonly initial: RepairWorkflowAttempt
  private allocation = createEmptyBudgetAllocationLedger()
  private readonly grants: BudgetGrant[] = []
  private readonly history: RepairHistoryEntry[] = []
  private state: RepairCoordinatorState = 'EXECUTING'
  private code = 'REPAIR_WORKFLOW_READY'
  private executorAttempts = 1
  private supervisorAttempts = 0
  private packet?: RepairDiagnosticPacket
  private running?: Promise<RepairCoordinatorResult>
  private cancelling?: Promise<RepairCoordinatorResult>
  private cancelled = false
  private semanticRework?: Readonly<{ result: SupervisorSemanticReviewResult; digest: string }>
  private readonly recorded = new WeakSet<RepairWorkflowAttempt>()
  private readonly consumed = new WeakSet<RepairDiagnosticPacket>()
  private readonly id = `repair-${randomUUID()}`

  constructor(initial: RepairWorkflowAttempt, options: RepairCoordinatorOptions) {
    check(issuedAttempts.has(initial) && !owners.has(initial.request.domain), 'REPAIR_WORKFLOW_OWNER_CONFLICT')
    check(Number.isInteger(options.maxExecutorAttempts) && options.maxExecutorAttempts >= 1 && options.maxExecutorAttempts <= 5
      && Number.isInteger(options.maxSupervisorAttempts) && options.maxSupervisorAttempts >= 0
      && options.maxSupervisorAttempts <= 2, 'REPAIR_ATTEMPT_LIMIT_INVALID')
    check(initial.coordinator.readCurrent().status === 'created', 'REPAIR_FRESH_WORKFLOW_REQUIRED')
    const planningIdentity = initial.authorization.getApprovedPlanningBaseline(initial.request.candidate).identity
    check(options.controlBudget.contextIdentity.identity.agent_role === 'supervisor', 'REPAIR_CONTROL_BUDGET_IDENTITY_MISMATCH')
    try { assertRuntimeInvocationIdentityMatchesAgentContext(planningIdentity, options.controlBudget.contextIdentity) }
    catch { throw new Error('REPAIR_CONTROL_BUDGET_IDENTITY_MISMATCH') }
    this.initial = this.current = initial
    this.options = Object.freeze({ ...options, budgetLineage: Object.freeze([...options.budgetLineage]) })
    check(options.budgetLineage.length >= 2, 'REPAIR_BUDGET_LINEAGE_REQUIRED')
    for (const grant of options.budgetLineage) this.addGrant(grant)
    check(budgetGrantDigest(this.grants.at(-1)!) === budgetGrantDigest(initial.request.domain.budget.grant)
      && budgetGrantDigest(this.grants[0]) === budgetGrantDigest(options.controlBudget.grant), 'REPAIR_BUDGET_BINDING_MISMATCH')
    check(this.grants[0].task_id === initial.request.domain.context.run.task_id
      && this.grants[0].run_id === initial.request.domain.context.run.run_id, 'REPAIR_TASK_BINDING_MISMATCH')
    owners.add(initial.request.domain)
  }

  readCurrent(): RepairCoordinatorResult {
    return Object.freeze({ state: this.state, code: this.code, current: this.current.coordinator.readCurrent(),
      history: Object.freeze([...this.history]), executorAttempts: this.executorAttempts,
      supervisorAttempts: this.supervisorAttempts, ...(this.packet ? { packet: this.packet } : {}) })
  }

  run(): Promise<RepairCoordinatorResult> {
    if (stopped(this.state)) return Promise.resolve(this.readCurrent())
    if (this.running) return this.running
    const promise = Promise.resolve().then(() => this.advance()).catch(error => {
      this.state = this.cancelled ? 'CANCELLED' : 'SAFE_STOP'
      this.code = this.cancelled ? 'REPAIR_CANCELLED' : error instanceof Error ? error.message : 'REPAIR_INFRASTRUCTURE_FAILED'
      return this.readCurrent()
    })
    this.running = promise
    void promise.finally(() => { if (this.running === promise) this.running = undefined }).catch(() => undefined)
    return promise
  }

  cancel(): Promise<RepairCoordinatorResult> {
    if (this.cancelling) return this.cancelling
    if (stopped(this.state)) return Promise.resolve(this.readCurrent())
    // Domain completion has already committed synchronously; a late cancellation cannot undo it.
    if (this.current.request.domain.status === 'COMPLETED') return this.running ?? this.run()
    this.cancelled = true
    this.state = 'CANCELLED'
    this.code = 'REPAIR_CANCELLED'
    this.cancelling = (async () => {
      await this.current.coordinator.cancel()
      // Capture settled evidence after an in-flight tool has returned.
      if (this.running) await this.running
      await this.record(this.current.coordinator.readCurrent(), 'CANCELLED')
      return this.readCurrent()
    })()
    return this.cancelling
  }

  /** Only a provenance-checked advisory can request rework, never authorize it. */
  async requestRework(service: SupervisorSemanticReviewService, review: SupervisorSemanticReviewResult,
    context: Omit<CheckpointControlRequest, 'decisionRef'>): Promise<RepairCoordinatorResult> {
    check(!this.running && !stopped(this.state), 'REPAIR_REWORK_NOT_READY')
    const owner = this.current
    const pending = owner.coordinator.readCurrent().pending
    check(pending && context.domain === owner.request.domain && context.candidate === owner.request.candidate
      && context.result === pending.result && context.checkpointId === pending.checkpointId, 'REPAIR_REWORK_CONTEXT_MISMATCH')
    const promise = Promise.resolve().then(async () => {
      const classification = await classifyVerifiedSemanticRework(service, review, context)
      check(classification === 'SEMANTIC_REWORK' && !this.cancelled && this.current === owner
        && owner.coordinator.readCurrent().pending === pending, 'REPAIR_VERIFIED_REWORK_REQUIRED')
      this.semanticRework = freeze({ result: review, digest: sha256Canonical(review) })
      await owner.request.domain.fail()
      check(!this.cancelled, 'REPAIR_CANCELLED')
      return this.advance()
    }).catch(error => {
      this.state = this.cancelled ? 'CANCELLED' : 'SAFE_STOP'
      this.code = this.cancelled ? 'REPAIR_CANCELLED' : error instanceof Error ? error.message : 'REPAIR_REWORK_FAILED'
      return this.readCurrent()
    })
    this.running = promise
    void promise.finally(() => { if (this.running === promise) this.running = undefined }).catch(() => undefined)
    return promise
  }

  private addGrant(grant: BudgetGrant): void {
    const admission = admitBudgetGrant(this.allocation, grant)
    check(admission.kind === 'ACCEPTED', 'REPAIR_BUDGET_ALLOCATION_REJECTED')
    this.allocation = admission.state
    this.grants.push(grant)
  }

  private async record(workflow: ControlledWorkflowResult, classification?: RepairFailureClassification): Promise<void> {
    const attempt = this.current
    if (this.recorded.has(attempt)) return
    const results = [...workflow.steps.flatMap(step => step.result ? [step.result] : []),
      ...(workflow.finalResult ? [workflow.finalResult] : [])]
    const artifacts = [...new Set(results.flatMap(result => getSingleStepCodingEvidence(result, attempt.request.domain))) ]
    const ledger = await attempt.request.domain.budget.getLedgerSnapshot()
    this.history.push(freeze({ workflow, ...(classification ? { classification } : {}), artifacts, ledger,
      ...(this.semanticRework ? { semanticReview: this.semanticRework } : {}) }))
    this.recorded.add(attempt)
  }

  private async liveOwner(): Promise<void> {
    check(!this.cancelled, 'REPAIR_CANCELLED')
    const { authorization, request } = this.current
    const admission = await authorization.validateExecutionAdmission(request.candidate, request.approvalRef, request.domain)
    check(admission.ok || admission.code === 'EXECUTION_DOMAIN_TERMINATED', admission.ok ? '' : admission.code)
    check(!this.cancelled, 'REPAIR_CANCELLED')
    const budget = await request.domain.budget.getContext()
    check(!budget.blocked && !budget.deadline_exceeded, 'REPAIR_EXECUTION_BUDGET_BLOCKED')
  }

  private async failurePacket(kind: RepairFailureClassification): Promise<RepairDiagnosticPacket> {
    const workflow = this.current.coordinator.readCurrent()
    const { domain, candidate } = this.current.request
    const currentFiles = []
    for (const resource of this.current.authorization.getApprovedPlanningBaseline(candidate).authorizedResources) {
      const permitted = await domain.resource_scope?.authorize(resource.target)
      check(permitted?.allowed, 'REPAIR_RESOURCE_OBSERVATION_DENIED')
      currentFiles.push({ path: permitted.canonical_target, sha256: codingSha256(await readFile(permitted.canonical_target)) })
    }
    const remainingBudget = { control: await this.options.controlBudget.getContext(),
      execution: await domain.budget.getContext(), allocation: structuredClone(this.allocation) }
    const failedAttemptIds = workflow.steps.filter(step => step.result && !step.result.ok).map(step => step.attemptId)
    if (!failedAttemptIds.length) failedAttemptIds.push(domain.record.execution_attempt_id)
    const core = { taskId: workflow.taskId, runId: workflow.runId, classification: kind,
      planRevision: workflow.planRevision, planDigest: workflow.planDigest, failedAttemptIds,
      history: [...this.history], currentFiles, remainingBudget }
    const failureDigest = sha256Canonical(core)
    return freeze({ failureId: `failure-${failureDigest}`, failureDigest, ...core })
  }

  private context(packet: RepairDiagnosticPacket): RepairPlanningContext {
    return freeze({ taskId: packet.taskId, runId: packet.runId, previousPlanDigest: packet.planDigest,
      previousPlanRevision: packet.planRevision, failedAttemptIds: [...packet.failedAttemptIds],
      failureEvidenceDigests: [...new Set([packet.failureDigest, ...packet.history.flatMap(entry => [
        ...entry.workflow.steps.flatMap(step => step.result?.evidence ? [step.result.evidence.evidenceDigest] : []),
        ...(entry.workflow.finalResult?.evidence ? [entry.workflow.finalResult.evidence.evidenceDigest] : [])])])],
      traceEventIds: [...new Set(packet.history.flatMap(entry => entry.workflow.traceEventIds))],
      remainingBudgetDigest: sha256Canonical(packet.remainingBudget),
      classification: repairable(packet.classification) ? packet.classification as 'CODING_TEST_FAILED' | 'VALIDATOR_FAILED' | 'SEMANTIC_REWORK'
        : 'EXECUTION_EXCEPTION' })
  }

  private async advance(): Promise<RepairCoordinatorResult> {
    const workflow = await this.current.coordinator.run()
    if (this.cancelled) { await this.record(workflow, 'CANCELLED'); return this.readCurrent() }
    if (workflow.status === 'completed') {
      await this.record(workflow)
      this.state = 'COMPLETED'; this.code = 'REPAIR_WORKFLOW_COMPLETED'
      return this.readCurrent()
    }
    if (!['failed', 'cancelled'].includes(workflow.status)) {
      this.state = workflow.pending?.phase === 'TASK_FINAL' ? 'WAITING_FINAL_APPROVAL' : 'WAITING_STEP_APPROVAL'
      this.code = workflow.code
      return this.readCurrent()
    }
    const kind = this.semanticRework ? 'SEMANTIC_REWORK' : classifyRepairFailure(workflow, this.current.request.domain)
    await this.record(workflow, kind)
    this.semanticRework = undefined
    if (['UNKNOWN', 'CANCELLED', 'PERMISSION_DENIED', 'BUDGET_EXHAUSTED', 'AUTHORIZATION_REVOKED'].includes(kind)) {
      this.state = kind === 'CANCELLED' ? 'CANCELLED' : 'SAFE_STOP'; this.code = `REPAIR_STOP_${kind}`
      return this.readCurrent()
    }
    await this.liveOwner()
    this.state = 'DIAGNOSING'
    const packet = await this.failurePacket(kind)
    check(!this.cancelled, 'REPAIR_CANCELLED')
    this.packet = packet
    check(!this.consumed.has(packet), 'REPAIR_FEEDBACK_ALREADY_CONSUMED')
    this.consumed.add(packet)
    await this.current.request.domain.appendTrace({ event_type: 'STATE_CHANGED', status: 'FAILED', causal_parent_ref: packet.failureId })
    check(!this.cancelled, 'REPAIR_CANCELLED')
    const useExecutor = repairable(kind) && this.executorAttempts < this.options.maxExecutorAttempts && this.supervisorAttempts === 0
    if (!useExecutor && this.supervisorAttempts >= this.options.maxSupervisorAttempts) {
      this.state = 'FAILED'; this.code = 'REPAIR_ATTEMPTS_EXHAUSTED'
      return this.readCurrent()
    }
    await this.options.controlBudget.consume({ operation_id: `${this.id}-decision-${this.history.length}`, kind: 'SUPERVISOR_REVISION' }, { revisions: 1 })
    await this.liveOwner()
    let mode: RepairMode
    if (useExecutor) {
      this.state = 'REPAIR_DECISION'
      const decision = await this.options.repairSource.decide(packet)
      check(!this.cancelled, 'REPAIR_CANCELLED')
      if (decision.action !== 'REPAIR') { this.state = 'FAILED'; this.code = 'REPAIR_DECISION_STOP'; return this.readCurrent() }
      mode = 'EXECUTOR_REPAIR'
    } else {
      this.state = 'SUPERVISOR_ESCALATION'
      const decision = await this.options.supervisorSource.diagnose(packet)
      check(!this.cancelled, 'REPAIR_CANCELLED')
      if (decision.action === 'STOP') { this.state = 'FAILED'; this.code = 'SUPERVISOR_DIAGNOSIS_STOP'; return this.readCurrent() }
      check(['REPLAN', 'REQUEST_TAKEOVER'].includes(decision.action), 'SUPERVISOR_DECISION_INVALID')
      mode = decision.action === 'REPLAN' ? 'SUPERVISOR_REPLAN' : 'SUPERVISOR_TAKEOVER'
    }
    await this.liveOwner()
    const repairContext = this.context(packet)
    const originApproval = this.current.authorization.createRepairRevisionApprovalGuard(this.current.request.candidate,
      this.current.request.approvalRef, this.current.request.domain)
    const next = await this.options.prepareRevision(Object.freeze({ mode, packet, repairContext }))
    if (this.cancelled) {
      if (next && issuedAttempts.has(next)) await next.coordinator.cancel()
      return this.readCurrent()
    }
    if (!next) { this.state = 'SAFE_STOP'; this.code = 'REPAIR_REVISION_NOT_AUTHORIZED'; return this.readCurrent() }
    check(issuedAttempts.has(next), 'REPAIR_TRUSTED_WORKFLOW_REQUIRED')
    originApproval.prepareCurrent()
    originApproval.assertCurrent()
    const originBudget = await this.current.request.domain.budget.getContext()
    check(!this.cancelled, 'REPAIR_CANCELLED')
    check(!originBudget.blocked && !originBudget.deadline_exceeded, 'REPAIR_EXECUTION_BUDGET_BLOCKED')
    this.assertNext(next, repairContext, mode, packet)
    const admission = await next.authorization.validateExecutionAdmission(next.request.candidate, next.request.approvalRef, next.request.domain)
    if (this.cancelled) { await next.coordinator.cancel(); return this.readCurrent() }
    check(admission.ok, admission.ok ? '' : admission.code)
    const nextGuard = next.authorization.createExecutionAuthorizationGuard(next.request.candidate, next.request.approvalRef, next.request.domain)
    originApproval.prepareCurrent()
    nextGuard.prepareCurrent()
    originApproval.assertCurrent()
    nextGuard()
    check(!this.cancelled, 'REPAIR_CANCELLED')
    this.addGrant(next.request.domain.budget.grant)
    if (mode === 'EXECUTOR_REPAIR') this.executorAttempts++
    else this.supervisorAttempts++
    this.current = next
    this.state = 'EXECUTING'; this.code = `REPAIR_NEW_ATTEMPT_${mode}`
    return this.readCurrent()
  }

  private assertNext(next: RepairWorkflowAttempt, context: RepairPlanningContext, mode: RepairMode, packet: RepairDiagnosticPacket): void {
    const previous = this.current.request
    const request = next.request
    const a = previous.candidate.handoff
    const b = request.candidate.handoff
    check(!owners.has(request.domain) && request.domain !== previous.domain
      && next.coordinator.readCurrent().status === 'created', 'REPAIR_FRESH_WORKFLOW_REQUIRED')
    check(b.task_id === a.task_id && request.domain.context.run.run_id === previous.domain.context.run.run_id
      && b.assignment_id === a.assignment_id && b.previous_contract_digest === a.contract_digest
      && b.supersedes_handoff_id === a.handoff_id && b.handoff_revision === a.handoff_revision + 1
      && request.candidate.planRevision === previous.candidate.planRevision + 1, 'REPAIR_REVISION_LINEAGE_MISMATCH')
    check(request.domain.record.execution_attempt_id !== previous.domain.record.execution_attempt_id
      && request.executorId !== previous.executorId && request.executorId !== b.source_agent_id
      && request.domain.context.identity.agent_role === 'executor'
      && request.approvalRef !== previous.approvalRef, 'REPAIR_NEW_EXECUTION_IDENTITY_REQUIRED')
    const oldAttempts = new Set(this.history.flatMap(entry => entry.workflow.steps.map(step => step.attemptId)))
    check(Object.values(request.attempts).every(attempt => !oldAttempts.has(attempt)), 'REPAIR_ATTEMPT_ID_REUSED')
    const initialBaseline = this.initial.authorization.getApprovedPlanningBaseline(this.initial.request.candidate)
    const baseline = next.authorization.getApprovedPlanningBaseline(request.candidate)
    check(sha256Canonical(baseline.authorizedResources) === sha256Canonical(initialBaseline.authorizedResources)
      && sha256Canonical(baseline.identity) === sha256Canonical(initialBaseline.identity)
      && baseline.authorizedTools.every(tool => initialBaseline.authorizedTools.includes(tool))
      && baseline.objective === initialBaseline.objective
      && sha256Canonical(baseline.requiredConstraints) === sha256Canonical(initialBaseline.requiredConstraints)
      && sha256Canonical(baseline.acceptanceBaseline) === sha256Canonical(initialBaseline.acceptanceBaseline), 'REPAIR_AUTHORITY_EXPANSION')
    check(b.context_refs.includes(`repair-lineage-${sha256Canonical(context)}`), 'REPAIR_FAILURE_LINEAGE_REQUIRED')
    check(b.revision_reason === mode, 'REPAIR_EXECUTION_MODE_MISMATCH')
    const initialCoding = this.initial.codingContract
    const nextCoding = next.codingContract
    check(!!initialCoding === !!nextCoding, 'REPAIR_CODING_CONTRACT_MISMATCH')
    if (initialCoding && nextCoding) {
      const fixed = ({ workspaceRoot, targetPath, testCommand, testFiles }: TrustedCodingContract['policy']) =>
        ({ workspaceRoot, targetPath, testCommand, testFiles: testFiles ?? [] })
      check(initialCoding.authorityIdentity === nextCoding.authorityIdentity
        && sha256Canonical(fixed(initialCoding.policy)) === sha256Canonical(fixed(nextCoding.policy)), 'REPAIR_CODING_CONTRACT_MISMATCH')
      const target = packet.currentFiles.find(file => path.resolve(file.path)
        === path.resolve(initialCoding.policy.workspaceRoot, initialCoding.policy.targetPath))
      check(target?.sha256 === nextCoding.policy.expectedBeforeSha256, 'REPAIR_CURRENT_SOURCE_MISMATCH')
    }
    owners.add(request.domain)
  }
}
