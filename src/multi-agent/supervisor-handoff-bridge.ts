import {
  ReviewDecisionSchema, createReviewIdempotencyKey, type ReviewDecision,
} from '../integration/supervisor-contract-v1/index.js'
import { canonicalJson, sha256Canonical, validateDerivedBudgetGrant } from '../integration/supervisor-contract-v1/semantics.js'
import { createAgentContext, type AgentContext } from '../runtime/agent-context.js'
import { budgetGrantDigest, createBudgetGrant, type BudgetGrant } from '../runtime/budget/index.js'
import { assertRuntimeInvocationIdentityMatchesAgentContext } from '../runtime/context/index.js'
import { assertRuntimeIdentifier, type ModelIdentity } from '../runtime/identity.js'
import {
  ExecutionDomainRegistry, ExecutionDomainError, HandoffContractError, createHandoffContract, parseHandoffContract,
  type ExecutionDomainRecord, type ExecutionDomain, type HandoffContract,
} from '../runtime/execution-domain/index.js'
import { FileResourceScope } from '../runtime/permission/file-resource-scope.js'
import { assertPermissionContextIdentity, createPermissionContext, type PermissionContext } from '../runtime/permission/permission-context.js'
import { ToolRegistry } from '../tool.js'
import { parsePlannerOutput } from './planner-output-parser.js'
import { PlanValidator } from './plan-validator.js'
import {
  SupervisorPlanEnvelopeSchema, SupervisorPlanningInputSchema,
  RepairPlanningContextSchema, type RepairPlanningContext,
  type SupervisorPlanningInput, type SupervisorPlanningResult, type SupervisorPlanBinding,
} from './supervisor-planning-service.js'
import { captureTrustedAuthorization, AuthorizationConsistencyError, type TrustedAuthorizationLookup } from './trusted-authorization-lookup.js'
import type { TaskPlan } from './types.js'

/** Control-owned classification, fixed before execution approval. Omission never permits release. */
export type CheckpointReviewPolicy = Readonly<{
  checkpointId: string
  semanticReview: 'REQUIRED' | 'NOT_REQUIRED' | 'UNSUPPORTED'
  /** Independent control authorization, pinned in the approved Handoff digest. Omission denies adoption. */
  adoption?: 'AUTOMATIC' | 'HUMAN_REQUIRED'
}>

/** Optional control-owned two-step workflow; never supplied by the model's plan. */
export type WorkflowCheckpointPolicy = Readonly<{
  stepCheckpoints: Readonly<Record<string, string>>
  finalCheckpointId: string
}>

export type CandidateHandoff = Readonly<{
  handoff: HandoffContract
  plan: TaskPlan
  planDigest: string
  planRevision: number
  binding: SupervisorPlanBinding
  approvalRequestId: string
  semanticReview: 'PENDING_REVIEW'
  executionAuthorized: false
  checkpointReviewPolicy: readonly CheckpointReviewPolicy[]
  stepResourceTargets: Readonly<Record<string, readonly string[]>>
  workflow?: WorkflowCheckpointPolicy
}>

/** Supplied by a trusted control owner, never read from the model's plan. */
export type TrustedExecutionApprovalLookup = TrustedAuthorizationLookup<Readonly<{
  decision: ReviewDecision
  expiresAt: string
}>>

export type SupervisorHandoffBridgeOptions = Readonly<{
  baseline: SupervisorPlanningInput
  supervisorContext: AgentContext
  parentPermission: PermissionContext
  parentResourceScope?: FileResourceScope
  parentBudgetGrant: BudgetGrant
  executorBudgetGrant: BudgetGrant
  executorId: string
  executorModelIdentity: ModelIdentity
  mandatoryCheckpoints: readonly string[]
  checkpointReviewPolicy?: readonly CheckpointReviewPolicy[]
  workflow?: WorkflowCheckpointPolicy
  /** Trusted failure lineage supplied by the control owner for a repair revision. */
  repairContext?: RepairPlanningContext
  baseTools: ToolRegistry
  registry: ExecutionDomainRegistry
  lookupApproval: TrustedExecutionApprovalLookup
  clock?: () => Date
}>
export type CandidateHandoffAssignment = Readonly<{
  handoffId: string
  assignmentId: string
  previousHandoff?: HandoffContract
  revisionReason?: string
}>
export type HandoffBridgeFailure = Readonly<{
  ok: false
  stage: 'PLAN' | 'AUTHORITY' | 'APPROVAL' | 'ADMISSION'
  code: string
}>
export type HandoffCandidateResult = HandoffBridgeFailure | Readonly<{ ok: true; candidate: CandidateHandoff }>
export type HandoffAdmissionResult = HandoffBridgeFailure | Readonly<{
  ok: true
  kind: 'ADMITTED' | 'DUPLICATE'
  record: ExecutionDomainRecord
  approvalRef: string
  semanticReview: 'APPROVED_BY_CONTROL'
  executorStarted: false
}>
export type ExecutionAuthorizationGuard = (() => void) & Readonly<{
  prepareCurrent: () => void
  /** Pure check of the captured lease at prepared time for an issued result.
   * Does not advance expiry or authorize dispatch. */
  assertResultCurrent: () => void
}>

class BridgeRejection extends Error {
  constructor(readonly stage: HandoffBridgeFailure['stage'], readonly code: string) { super(code) }
}
function reject(stage: HandoffBridgeFailure['stage'], code: string): never { throw new BridgeRejection(stage, code) }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}
function failure(error: unknown, stage: HandoffBridgeFailure['stage']): HandoffBridgeFailure {
  if (error instanceof AuthorizationConsistencyError) return Object.freeze({ ok: false, stage, code: error.code })
  if (error instanceof BridgeRejection) return Object.freeze({ ok: false, stage: error.stage, code: error.code })
  if (error instanceof ExecutionDomainError || error instanceof HandoffContractError) return Object.freeze({ ok: false, stage, code: error.code })
  return Object.freeze({ ok: false, stage, code: 'HANDOFF_BRIDGE_INVALID_INPUT' })
}

/** Converts a proposal, then obtains independent approval before existing domain admission. */
export class SupervisorHandoffBridge {
  private readonly control: SupervisorHandoffBridgeOptions
  private readonly issued = new WeakMap<CandidateHandoff, readonly string[]>()

  constructor(options: SupervisorHandoffBridgeOptions) {
    // Only data is copied; Registry/Tool/Scope and the trusted lookup retain their existing ownership.
    this.control = Object.freeze({ ...options,
      baseline: freeze(SupervisorPlanningInputSchema.parse(structuredClone(options.baseline))),
      supervisorContext: createAgentContext(options.supervisorContext),
      parentPermission: createPermissionContext(options.parentPermission),
      parentBudgetGrant: createBudgetGrant(options.parentBudgetGrant),
      executorBudgetGrant: createBudgetGrant(options.executorBudgetGrant),
      executorModelIdentity: freeze(structuredClone(options.executorModelIdentity)),
      mandatoryCheckpoints: Object.freeze([...options.mandatoryCheckpoints]),
      checkpointReviewPolicy: freeze(structuredClone(options.checkpointReviewPolicy ?? [])),
      ...(options.workflow === undefined ? {} : { workflow: freeze(structuredClone(options.workflow)) }),
      ...(options.repairContext === undefined ? {} : {
        repairContext: freeze(RepairPlanningContextSchema.parse(structuredClone(options.repairContext))),
      }),
    })
  }

  private assertAuthority(now = (this.control.clock ?? (() => new Date()))().getTime()): void {
    const c = this.control
    const policies = c.checkpointReviewPolicy ?? []
    if (new Set(policies.map(item => item.checkpointId)).size !== policies.length
      || policies.some(item => !c.mandatoryCheckpoints.includes(item.checkpointId)
        || !['REQUIRED', 'NOT_REQUIRED', 'UNSUPPORTED'].includes(item.semanticReview)
        || (item.adoption !== undefined && !['AUTOMATIC', 'HUMAN_REQUIRED'].includes(item.adoption)))) {
      reject('AUTHORITY', 'CHECKPOINT_REVIEW_POLICY_INVALID')
    }
    if (c.supervisorContext.identity.agent_role !== 'supervisor') reject('AUTHORITY', 'SUPERVISOR_ROLE_REQUIRED')
    assertRuntimeInvocationIdentityMatchesAgentContext(c.baseline.identity, c.supervisorContext)
    assertPermissionContextIdentity(c.parentPermission, c.supervisorContext.identity)
    c.parentResourceScope?.assertOwner(c.supervisorContext)
    assertRuntimeIdentifier('executorId', c.executorId)
    if (c.executorId === c.supervisorContext.identity.agent_id) reject('AUTHORITY', 'EXECUTOR_IDENTITY_CONFLICT')
    const parent = c.parentBudgetGrant
    const child = c.executorBudgetGrant
    if (parent.task_id !== c.baseline.identity.task_id || parent.run_id !== c.baseline.identity.run_id
      || parent.grant_id !== c.baseline.callBudget.grantId || budgetGrantDigest(parent) !== c.baseline.callBudget.grantDigest) {
      reject('AUTHORITY', 'PARENT_BUDGET_BINDING_MISMATCH')
    }
    if (validateDerivedBudgetGrant(parent, child).length) reject('AUTHORITY', 'EXECUTOR_BUDGET_LINEAGE_INVALID')
    if (!Number.isFinite(now) || [parent, child].some(grant => grant.deadline && Date.parse(grant.deadline) <= now)) {
      reject('AUTHORITY', 'BUDGET_AUTHORITY_EXPIRED')
    }
  }

  private assertWorkflow(plan: TaskPlan): void {
    const workflow = this.control.workflow
    if (workflow === undefined) return
    const invalid = () => reject('AUTHORITY', 'WORKFLOW_CHECKPOINT_POLICY_INVALID')
    const entries = plan.steps.filter(step => step.dependsOn.length === 0)
    if (entries.length !== 1 || (plan.steps.length === 2
      ? plan.steps.some(step => step.id !== entries[0].id
        && (step.dependsOn.length !== 1 || step.dependsOn[0] !== entries[0].id))
      : plan.steps.some((step, index) => index > 0
        && (step.dependsOn.length !== 1 || step.dependsOn[0] !== plan.steps[index - 1].id)))) invalid()
    if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)
      || Object.keys(workflow).length !== 2 || !Object.hasOwn(workflow, 'stepCheckpoints')
      || !Object.hasOwn(workflow, 'finalCheckpointId') || plan.steps.length < 2 || plan.steps.length > 10
      || !workflow.stepCheckpoints || typeof workflow.stepCheckpoints !== 'object'
      || Array.isArray(workflow.stepCheckpoints)) invalid()
    const stepIds = Object.keys(workflow.stepCheckpoints)
    if (stepIds.length !== plan.steps.length || plan.steps.some(step => !Object.hasOwn(workflow.stepCheckpoints, step.id))) invalid()
    const checkpointIds = [...plan.steps.map(step => workflow.stepCheckpoints[step.id]), workflow.finalCheckpointId]
    try { checkpointIds.forEach(id => assertRuntimeIdentifier('workflow.checkpointId', id)) } catch { invalid() }
    if (new Set(checkpointIds).size !== checkpointIds.length
      || this.control.mandatoryCheckpoints.length !== checkpointIds.length
      || checkpointIds.some(id => !this.control.mandatoryCheckpoints.includes(id))
      || checkpointIds.some(id => !this.control.checkpointReviewPolicy?.some(policy => policy.checkpointId === id))) invalid()
  }

  async createCandidate(result: SupervisorPlanningResult, assignment: CandidateHandoffAssignment): Promise<HandoffCandidateResult> {
    try {
      this.assertAuthority()
      const c = this.control
      const b = c.baseline
      if (!result.ok || result.executionAuthorized !== false || result.semanticReview !== 'PENDING_REVIEW') {
        reject('PLAN', 'VALIDATED_UNAUTHORIZED_PROPOSAL_REQUIRED')
      }
      const repair = c.repairContext
      if (repair !== undefined || result.evidence.purpose === 'REPAIR_REPLAN' || result.evidence.repairContext !== undefined) {
        if (!repair || result.evidence.purpose !== 'REPAIR_REPLAN' || result.evidence.validation !== 'PASSED'
          || !result.evidence.repairContext
          || sha256Canonical(RepairPlanningContextSchema.parse(result.evidence.repairContext)) !== sha256Canonical(repair)
          || repair.taskId !== b.identity.task_id || repair.runId !== b.identity.run_id) {
          reject('PLAN', 'REPAIR_CONTEXT_BINDING_MISMATCH')
        }
      }
      const envelope = SupervisorPlanEnvelopeSchema.parse(structuredClone({
        binding: result.binding, plan: result.plan, stepResources: result.stepResources,
      }))
      const plan = parsePlannerOutput(JSON.stringify(envelope.plan)).plan
      const errors = new PlanValidator({ registeredTools: b.authorizedTools, maxSteps: b.maxSteps }).validate(plan)
      if (errors.length) reject('PLAN', errors[0].split(':')[0])
      this.assertWorkflow(plan)
      const expectedBinding = {
        identity: b.identity, baselineRevision: b.baselineRevision,
        baselineDigest: sha256Canonical({ objective: b.objective, constraints: b.requiredConstraints,
          acceptance: b.acceptanceBaseline, revision: b.baselineRevision }),
        authorityDigest: sha256Canonical({ tools: b.authorizedTools, resources: b.authorizedResources,
          maxSteps: b.maxSteps, maxStepAttempts: b.maxStepAttempts }),
        grantId: b.callBudget.grantId, grantDigest: b.callBudget.grantDigest,
      }
      if (sha256Canonical(envelope.binding) !== sha256Canonical(expectedBinding)
        || plan.objective !== b.objective || canonicalJson(plan.constraints) !== canonicalJson(b.requiredConstraints)
        || canonicalJson(plan.successCriteria) !== canonicalJson(b.acceptanceBaseline)) {
        reject('PLAN', 'PLAN_BASELINE_BINDING_MISMATCH')
      }
      if (plan.steps.some(step => step.maxAttempts > b.maxStepAttempts)) reject('PLAN', 'STEP_ATTEMPT_LIMIT_EXCEEDED')
      const allowedTools = [...new Set(plan.steps.flatMap(step => step.allowedTools).filter(tool => tool !== 'none'))]
      const availableTools = new Set(c.baseTools.list().map(tool => tool.name))
      if (allowedTools.some(tool => !b.authorizedTools.includes(tool) || !c.parentPermission.allowed_tools.includes(tool)
        || c.parentPermission.denied_tools.includes(tool) || !availableTools.has(tool))) {
        reject('AUTHORITY', 'TOOL_AUTHORITY_EXCEEDED')
      }
      const claims = new Map(envelope.stepResources.map(claim => [claim.stepId, claim.resourceIds]))
      const resources = new Map(b.authorizedResources.map(resource => [resource.id, resource.target]))
      if (resources.size !== b.authorizedResources.length || claims.size !== envelope.stepResources.length
        || claims.size !== plan.steps.length || plan.steps.some(step => !claims.has(step.id))
        || envelope.stepResources.some(claim => claim.resourceIds.some(id => !resources.has(id)))) {
        reject('AUTHORITY', 'RESOURCE_AUTHORITY_EXCEEDED')
      }
      for (const step of plan.steps) {
        const targets = new Set(claims.get(step.id)!.map(id => resources.get(id)))
        if (step.successCriteria.some(criterion => ['file_exists', 'file_not_exists', 'text_contains', 'text_not_contains'].includes(criterion.type)
          && (!criterion.target || !targets.has(criterion.target)))) reject('AUTHORITY', 'RESOURCE_TARGET_EXCEEDED')
      }
      const files: string[] = []
      for (const resourceId of new Set(envelope.stepResources.flatMap(claim => claim.resourceIds))) {
        if (!c.parentResourceScope) reject('AUTHORITY', 'PARENT_FILE_SCOPE_REQUIRED')
        const authorization = await c.parentResourceScope.authorize(resources.get(resourceId)!)
        if (!authorization.allowed) reject('AUTHORITY', 'FILE_SCOPE_EXCEEDED')
        files.push(authorization.canonical_target)
      }
      // Never inherit a broad root implicitly when the proposal declares only exact files.
      if (allowedTools.includes('read_file') && files.length === 0) reject('AUTHORITY', 'FILE_SCOPE_REQUIRED')
      const previous = assignment.previousHandoff && parseHandoffContract(assignment.previousHandoff)
      if (previous && (previous.task_id !== b.identity.task_id || previous.assignment_id !== assignment.assignmentId)) {
        reject('AUTHORITY', 'HANDOFF_LINEAGE_MISMATCH')
      }
      const current = c.registry.getCurrent(assignment.assignmentId, b.identity.task_id)
      if (previous && (!current || current.contract_digest !== previous.contract_digest
        || current.handoff_id !== previous.handoff_id || current.revision !== previous.handoff_revision)) {
        reject('AUTHORITY', 'PREVIOUS_HANDOFF_NOT_CURRENT')
      }
      const previousPlanRevision = previous?.inputs.find(input => input.name === 'plan-revision')?.value
      if (previous && (previousPlanRevision === undefined || !Number.isInteger(Number(previousPlanRevision))
        || plan.revision <= Number(previousPlanRevision))) reject('AUTHORITY', 'PLAN_REVISION_NOT_ADVANCED')
      if (repair && (!previous || previous.inputs.find(input => input.name === 'task-plan')?.ref !== `plan-${repair.previousPlanDigest}`
        || Number(previousPlanRevision) !== repair.previousPlanRevision
        || plan.revision !== repair.previousPlanRevision + 1)) {
        reject('AUTHORITY', 'REPAIR_HANDOFF_LINEAGE_MISMATCH')
      }
      const planDigest = sha256Canonical(plan)
      const handoff = createHandoffContract({
        schema_version: 'minicode-execution-domain/v1', handoff_id: assignment.handoffId,
        assignment_id: assignment.assignmentId, handoff_revision: previous ? previous.handoff_revision + 1 : 0,
        task_id: b.identity.task_id, parent_task_id: b.identity.task_id, source_agent_id: b.identity.agent_id,
        target_agent_id: c.executorId, target_role: 'executor', objective: plan.objective,
        constraints: plan.constraints,
        inputs: [{ name: 'task-plan', ref: `plan-${planDigest}` }, { name: 'plan-revision', value: String(plan.revision) }],
        artifact_refs: [], allowed_tools: allowedTools,
        resource_scope_ref: `resource-${sha256Canonical(files)}`,
        budget_ref: c.executorBudgetGrant.grant_id, budget_limit: c.executorBudgetGrant.limits,
        expected_outputs: [...new Set(plan.steps.flatMap(step => step.expectedOutputs))],
        // Retain the typed criterion payload canonically; do not replace it with model summaries.
        acceptance_criteria: plan.successCriteria.map(criterion => ({ id: criterion.id, description: canonicalJson(criterion) })),
        mandatory_checkpoints: c.mandatoryCheckpoints,
        context_refs: [`baseline-${envelope.binding.baselineDigest}`, `authority-${envelope.binding.authorityDigest}`,
          `checkpoint-review-${sha256Canonical(c.checkpointReviewPolicy ?? [])}`,
          `executor-budget-${budgetGrantDigest(c.executorBudgetGrant)}`,
          ...(repair === undefined ? [] : [`repair-lineage-${sha256Canonical(repair)}`]),
          ...(c.workflow === undefined ? [] : [`workflow-checkpoints-${sha256Canonical(c.workflow)}`])],
        dependency_refs: [],
        ...(previous ? { previous_contract_digest: previous.contract_digest,
          supersedes_handoff_id: previous.handoff_id, revision_reason: assignment.revisionReason } : {}),
      })
      const candidate = freeze({ handoff, plan, planDigest, planRevision: plan.revision, binding: envelope.binding,
        checkpointReviewPolicy: c.checkpointReviewPolicy ?? [],
        ...(c.workflow === undefined ? {} : { workflow: c.workflow }),
        stepResourceTargets: Object.fromEntries(envelope.stepResources.map(claim =>
          [claim.stepId, claim.resourceIds.map(id => resources.get(id)!)])),
        approvalRequestId: `approval-${sha256Canonical({ handoff: handoff.contract_digest, planDigest, planRevision: plan.revision,
          stepResources: envelope.stepResources })}`,
        semanticReview: 'PENDING_REVIEW' as const, executionAuthorized: false as const })
      this.issued.set(candidate, Object.freeze([...new Set(files)].sort()))
      return Object.freeze({ ok: true, candidate })
    } catch (error) { return failure(error, 'PLAN') }
  }

  async admitCandidate(candidate: CandidateHandoff, approvalRef?: string): Promise<HandoffAdmissionResult> {
    try {
      // Validate serialized content even before checking this bridge's issuance provenance.
      parseHandoffContract(candidate.handoff)
      const files = this.issued.get(candidate)
      if (!files) reject('APPROVAL', 'CANDIDATE_NOT_ISSUED_BY_CONTROL')
      this.assertAuthority()
      if (!approvalRef) reject('APPROVAL', 'INDEPENDENT_APPROVAL_REQUIRED')
      await this.assertApproval(candidate, approvalRef)
      this.assertAuthority()
      const c = this.control
      const existing = c.registry.getByHandoffId(candidate.handoff.handoff_id)
      if (existing && existing.status !== 'ADMITTED') reject('ADMISSION', 'DOMAIN_ALREADY_PROGRESSED')
      const current = c.registry.getCurrent(candidate.handoff.assignment_id, candidate.handoff.task_id)
      if (!existing && candidate.handoff.handoff_revision > 0
        && (!current || current.contract_digest !== candidate.handoff.previous_contract_digest
          || current.handoff_id !== candidate.handoff.supersedes_handoff_id
          || candidate.handoff.handoff_revision !== current.revision + 1)) {
        reject('ADMISSION', 'PREVIOUS_HANDOFF_NOT_CURRENT')
      }
      const admission = await c.registry.admit({ handoff: candidate.handoff,
        supervisor_context: c.supervisorContext, parent_permission: c.parentPermission,
        parent_resource_scope: c.parentResourceScope,
        resource_scope: { ref: candidate.handoff.resource_scope_ref, allowed_roots: [], allowed_files: files },
        parent_budget_grant: c.parentBudgetGrant, child_budget_grant: c.executorBudgetGrant,
        base_tools: c.baseTools, model_identity: c.executorModelIdentity })
      return Object.freeze({ ok: true, kind: admission.kind, record: admission.domain.record,
        approvalRef, semanticReview: 'APPROVED_BY_CONTROL', executorStarted: false })
    } catch (error) { return failure(error, 'ADMISSION') }
  }

  private async assertApproval(candidate: CandidateHandoff, approvalRef: string): Promise<void> {
    const lease = this.captureApproval(candidate, approvalRef)
    const approval = await this.control.lookupApproval(approvalRef)
    if (!approval) reject('APPROVAL', 'APPROVAL_UNAVAILABLE_OR_REVOKED')
    lease.prepareCurrent()
    lease.assertCurrent(approval)
    this.validateApproval(candidate, approvalRef, approval)
  }

  private captureApproval(candidate: CandidateHandoff, approvalRef: string) {
    let lease: ReturnType<typeof captureTrustedAuthorization<NonNullable<Awaited<ReturnType<TrustedExecutionApprovalLookup>>>>>
    try { lease = captureTrustedAuthorization(this.control.lookupApproval, approvalRef) }
    catch (error) {
      if (error instanceof AuthorizationConsistencyError && error.code === 'AUTHORIZATION_UNAVAILABLE_OR_REVOKED')
        throw new AuthorizationConsistencyError('APPROVAL_UNAVAILABLE_OR_REVOKED')
      throw error
    }
    this.validateApproval(candidate, approvalRef, lease.value)
    return lease
  }

  private validateApproval(candidate: CandidateHandoff, approvalRef: string, approval: NonNullable<Awaited<ReturnType<TrustedExecutionApprovalLookup>>>,
    now = (this.control.clock ?? (() => new Date()))().getTime()): void {
    const decision = ReviewDecisionSchema.parse(approval.decision)
    if (!Number.isFinite(now) || !Number.isFinite(Date.parse(approval.expiresAt)) || Date.parse(approval.expiresAt) <= now
      || Date.parse(decision.decided_at) > now) reject('APPROVAL', 'APPROVAL_EXPIRED_OR_NOT_EFFECTIVE')
    const stage = candidate.planRevision === 0 ? 'EXECUTION_REVIEW' : 'REVISION_REVIEW'
    if (decision.review_id !== approvalRef || decision.decision !== 'APPROVED'
      || decision.task_id !== candidate.handoff.task_id || decision.run_id !== this.control.baseline.identity.run_id
      || decision.revision_no !== candidate.planRevision || decision.review_stage !== stage
      || decision.request_id !== candidate.approvalRequestId
      || decision.idempotency_key !== createReviewIdempotencyKey(decision.task_id, decision.run_id, candidate.planRevision, stage)) {
      reject('APPROVAL', 'APPROVAL_BINDING_MISMATCH')
    }
  }

  /** Prepare may synchronously notify/cancel. The callable guard only validates the
   * captured generation, so multiple authorities can all prepare before final checks. */
  createExecutionAuthorizationGuard(candidate: CandidateHandoff, approvalRef: string, domain: ExecutionDomain): ExecutionAuthorizationGuard {
    return this.createAuthorizationGuard(candidate, approvalRef, domain, false)
  }

  /** Retains the failed revision's approval across admission of its successor.
   * This is an origin-approval check, never an execution permit for the old domain. */
  createRepairRevisionApprovalGuard(candidate: CandidateHandoff, approvalRef: string, domain: ExecutionDomain):
    Readonly<{ prepareCurrent(): void; assertCurrent(): void }> {
    if (!this.issued.has(candidate) || this.control.registry.getByHandoffId(candidate.handoff.handoff_id) !== domain
      || domain.handoff.contract_digest !== candidate.handoff.contract_digest
      || !['FAILED', 'BLOCKED'].includes(domain.status)) reject('ADMISSION', 'REPAIR_FAILED_ORIGIN_REQUIRED')
    const lease = this.captureApproval(candidate, approvalRef)
    let preparedNow = NaN
    const prepareCurrent = () => {
      preparedNow = NaN
      lease.prepareCurrent()
      preparedNow = (this.control.clock ?? (() => new Date()))().getTime()
    }
    const assertCurrent = () => {
      lease.assertCurrent()
      this.validateApproval(candidate, approvalRef, lease.value, preparedNow)
      this.assertAuthority(preparedNow)
      if (this.control.registry.getByHandoffId(candidate.handoff.handoff_id) !== domain
        || domain.handoff.contract_digest !== candidate.handoff.contract_digest
        || !['FAILED', 'BLOCKED'].includes(domain.status)) reject('ADMISSION', 'REPAIR_FAILED_ORIGIN_REQUIRED')
    }
    prepareCurrent()
    assertCurrent()
    return Object.freeze({ prepareCurrent, assertCurrent })
  }

  private createAuthorizationGuard(candidate: CandidateHandoff, approvalRef: string, domain: ExecutionDomain,
    allowTerminalResult: boolean): ExecutionAuthorizationGuard {
    if (!this.issued.has(candidate)) reject('APPROVAL', 'CANDIDATE_NOT_ISSUED_BY_CONTROL')
    const lease = this.captureApproval(candidate, approvalRef)
    let preparedNow = NaN
    const prepareCurrent = () => {
      preparedNow = NaN
      lease.prepareCurrent()
      const now = (this.control.clock ?? (() => new Date()))().getTime()
      if (!Number.isFinite(now)) reject('APPROVAL', 'APPROVAL_EXPIRED_OR_NOT_EFFECTIVE')
      preparedNow = now
    }
    const check = (readback: boolean) => {
      if (!Number.isFinite(preparedNow)) reject('APPROVAL', 'AUTHORIZATION_NOT_PREPARED')
      lease.assertCurrent()
      this.validateApproval(candidate, approvalRef, lease.value, preparedNow)
      this.assertAuthority(preparedNow)
      this.assertAdmissionBinding(candidate, domain, readback)
    }
    prepareCurrent()
    check(allowTerminalResult)
    return Object.freeze(Object.assign(() => check(allowTerminalResult), {
      prepareCurrent, assertResultCurrent: () => check(true),
    }))
  }

  private assertAdmissionBinding(candidate: CandidateHandoff, domain: ExecutionDomain, allowTerminalResult = false): void {
    const registered = this.control.registry.getByHandoffId(candidate.handoff.handoff_id)
    const current = this.control.registry.getCurrent(candidate.handoff.assignment_id, candidate.handoff.task_id)
    if (registered !== domain || current?.contract_digest !== candidate.handoff.contract_digest
      || domain.handoff.contract_digest !== candidate.handoff.contract_digest
      || domain.context.identity.agent_id !== this.control.executorId || domain.context.identity.agent_role !== 'executor'
      || domain.context.run.task_id !== candidate.handoff.task_id || sha256Canonical(candidate.plan) !== candidate.planDigest
      || candidate.plan.revision !== candidate.planRevision) reject('ADMISSION', 'EXECUTION_ADMISSION_BINDING_MISMATCH')
    domain.assertCurrentHandoff()
    // Terminal readback may reuse an existing result only after these bindings
    // pass. Execution admission and dispatch guards still reject this state.
    if (!allowTerminalResult && ['CANCELLED', 'FAILED', 'BLOCKED', 'COMPLETED'].includes(domain.status)) reject('ADMISSION', 'EXECUTION_DOMAIN_TERMINATED')
  }

  /** Read the pinned control-owned baseline for an actually issued candidate. */
  getApprovedPlanningBaseline(candidate: CandidateHandoff): SupervisorPlanningInput {
    if (!this.issued.has(candidate)) reject('APPROVAL', 'CANDIDATE_NOT_ISSUED_BY_CONTROL')
    return this.control.baseline
  }

  /** Reads only workflow configuration issued and digest-bound by this control owner. */
  getApprovedWorkflow(candidate: CandidateHandoff): WorkflowCheckpointPolicy | undefined {
    if (!this.issued.has(candidate)) reject('APPROVAL', 'CANDIDATE_NOT_ISSUED_BY_CONTROL')
    parseHandoffContract(candidate.handoff)
    const workflow = this.control.workflow
    const refs = candidate.handoff.context_refs.filter(ref => ref.startsWith('workflow-checkpoints-'))
    if (workflow === undefined) {
      if (candidate.workflow !== undefined || refs.length) reject('APPROVAL', 'WORKFLOW_CHECKPOINT_POLICY_BINDING_MISMATCH')
      return undefined
    }
    if (candidate.workflow === undefined || sha256Canonical(candidate.workflow) !== sha256Canonical(workflow)
      || refs.length !== 1 || refs[0] !== `workflow-checkpoints-${sha256Canonical(workflow)}`) {
      reject('APPROVAL', 'WORKFLOW_CHECKPOINT_POLICY_BINDING_MISMATCH')
    }
    return workflow
  }

  /** Final synchronous check after awaited preflight or before result readback.
   * The execution guard still rejects terminal domains after all pure bindings. */
  validateExecutionAdmissionCurrent(candidate: CandidateHandoff, approvalRef: string, domain: ExecutionDomain):
    HandoffBridgeFailure | Readonly<{ ok: true }> {
    try {
      this.createAuthorizationGuard(candidate, approvalRef, domain, true)
      // Only successful completion of every live check can classify readback.
      if (['CANCELLED', 'FAILED', 'BLOCKED', 'COMPLETED'].includes(domain.status))
        return Object.freeze({ ok: false, stage: 'ADMISSION', code: 'EXECUTION_DOMAIN_TERMINATED' })
      return Object.freeze({ ok: true })
    } catch (error) {
      const rejected = failure(error, 'ADMISSION')
      return rejected.code === 'EXECUTION_DOMAIN_TERMINATED'
        ? Object.freeze({ ok: false, stage: 'ADMISSION', code: 'HANDOFF_BRIDGE_INVALID_INPUT' }) : rejected
    }
  }

  /** Recheck live control authority without admitting again or starting execution. */
  async validateExecutionAdmission(candidate: CandidateHandoff, approvalRef: string, domain: ExecutionDomain): Promise<
    HandoffBridgeFailure | Readonly<{ ok: true }>> {
    try {
      parseHandoffContract(candidate.handoff)
      if (!this.issued.has(candidate)) reject('APPROVAL', 'CANDIDATE_NOT_ISSUED_BY_CONTROL')
      this.assertAuthority()
      if (!approvalRef) reject('APPROVAL', 'INDEPENDENT_APPROVAL_REQUIRED')
      await this.assertApproval(candidate, approvalRef)
      this.assertAuthority()
      this.assertAdmissionBinding(candidate, domain, true)
      if (['CANCELLED', 'FAILED', 'BLOCKED', 'COMPLETED'].includes(domain.status))
        return Object.freeze({ ok: false, stage: 'ADMISSION', code: 'EXECUTION_DOMAIN_TERMINATED' })
      return Object.freeze({ ok: true })
    } catch (error) {
      const rejected = failure(error, 'ADMISSION')
      return rejected.code === 'EXECUTION_DOMAIN_TERMINATED'
        ? Object.freeze({ ok: false, stage: 'ADMISSION', code: 'HANDOFF_BRIDGE_INVALID_INPUT' }) : rejected
    }
  }
}
