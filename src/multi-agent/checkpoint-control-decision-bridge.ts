import { z } from 'zod'
import { captureTrustedAuthorization, AuthorizationConsistencyError, type TrustedAuthorizationLookup } from './trusted-authorization-lookup.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createCheckpointDecision, CheckpointValidationError, type CheckpointDecision, type CheckpointRuntime, type ExecutionDomain } from '../runtime/execution-domain/index.js'
import { createRuntimeErrorMetadata } from '../runtime/trace/runtime-event.js'
import { getSingleStepCheckpoint, type SingleStepResult } from './executor-single-step-bridge.js'
import { CodingArtifactVersionError } from './coding-execution-evidence.js'
import { SupervisorHandoffBridge, type CandidateHandoff } from './supervisor-handoff-bridge.js'

const BindingSchema = z.object({
  taskId: z.string(), runId: z.string(), executorId: z.string(), domainAttemptId: z.string(),
  stepId: z.string(), attemptId: z.string(), planDigest: z.string(), planRevision: z.number().int(),
  handoffDigest: z.string(), handoffRevision: z.number().int(), checkpointId: z.string(),
  checkpointDigest: z.string(), validationId: z.string(), validationDigest: z.string(),
  evidenceDigest: z.string(), checkpointEvidenceDigest: z.string(), artifactDigest: z.string(), policyDigest: z.string(),
}).strict()
export { BindingSchema as CheckpointControlBindingSchema }
export type CheckpointControlBinding = Readonly<z.infer<typeof BindingSchema>>
export const TrustedCheckpointHumanConfirmationSchema = z.object({
  confirmationId: z.string().min(1).max(128), authorityId: z.string().min(1).max(128), role: z.literal('supervisor'),
  source: z.literal('TRUSTED_HUMAN_CONFIRMATION'), bindingDigest: z.string(), reviewId: z.string(), reviewDigest: z.string(),
  confirmedAt: z.string(), expiresAt: z.string(), revoked: z.literal(false),
}).strict()
const RecordSchema = z.object({
  binding: BindingSchema,
  source: z.enum(['OFFLINE_CONTROL_FIXTURE', 'TRUSTED_CONTROL']),
  role: z.literal('supervisor'),
  issuedAt: z.string(), expiresAt: z.string(), revoked: z.literal(false),
  decision: z.unknown(),
  humanConfirmation: TrustedCheckpointHumanConfirmationSchema.optional(),
  semanticReview: z.object({
    reviewId: z.string().min(1).max(128), bindingDigest: z.string(),
    source: z.enum(['OFFLINE_REVIEW_FIXTURE', 'TRUSTED_INDEPENDENT_REVIEW']),
    status: z.enum(['APPROVED', 'REJECTED', 'PENDING']),
    reviewDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).strict().optional(),
}).strict()
export type TrustedCheckpointControlRecord = Readonly<Omit<z.infer<typeof RecordSchema>, 'decision'> & { decision: CheckpointDecision }>
/** This lookup is injected by the control owner; never constructed from Executor output. */
export type TrustedCheckpointDecisionLookup = TrustedAuthorizationLookup<TrustedCheckpointControlRecord>
export type CheckpointControlRequest = Readonly<{
  domain: ExecutionDomain; candidate: CandidateHandoff; result: SingleStepResult
  approvalRef: string; checkpointId: string; decisionRef: string
}>
export type CheckpointControlResult = Readonly<{
  ok: boolean; code: string; controlDecisionAccepted: boolean; checkpointApproved: boolean
  checkpointStatus?: string; validationStatus?: string; decisionId?: string
  decisionSource?: TrustedCheckpointControlRecord['source']; semanticReviewSource?: string
  bindingDigest?: string
}>

class ControlRejection extends Error {}
function requireControl(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ControlRejection(code)
}
// Only serializes async control lookups. All Checkpoint transitions remain in CheckpointRuntime.
const decisionQueues = new WeakMap<CheckpointRuntime, Promise<unknown>>()

export class CheckpointControlDecisionBridge {
  constructor(private readonly authorization: SupervisorHandoffBridge,
    private readonly lookup: TrustedCheckpointDecisionLookup,
    private readonly clock: () => Date = () => new Date()) {}

  /** A control-side request projection; this method does not grant approval. */
  binding(request: Omit<CheckpointControlRequest, 'decisionRef'>): CheckpointControlBinding {
    const { domain, candidate, result, checkpointId } = request
    const checkpoint = getSingleStepCheckpoint(result, domain, checkpointId)
    const evidence = result.evidence
    requireControl(checkpoint && evidence && result.stepExecuted && result.executionFact === 'EXECUTED'
      && result.executionOutcome === 'RETURNED', 'INDEPENDENT_STEP_EVIDENCE_REQUIRED')
    // REQUEST_MORE_EVIDENCE clears the active validation. Its identical replay may
    // reference the already-decided result; a new decision still faces applyDecision's current-result gate.
    const validation = checkpoint.currentValidationResult ?? (checkpoint.status === 'WAITING_FOR_EVIDENCE'
      && checkpoint.decision?.decision === 'REQUEST_MORE_EVIDENCE'
      ? checkpoint.validationResults.find(result => result.validation_id === checkpoint.decision?.validation_id) : undefined)
    requireControl(validation, 'CURRENT_VALIDATION_REQUIRED')
    const { evidenceDigest, ...core } = evidence
    requireControl(sha256Canonical(core) === evidenceDigest, 'STEP_EVIDENCE_DIGEST_MISMATCH')
    requireControl(evidence.taskId === domain.context.run.task_id && evidence.runId === domain.context.run.run_id
      && evidence.executorId === domain.context.identity.agent_id && evidence.domainAttemptId === domain.record.execution_attempt_id
      && evidence.planDigest === candidate.planDigest && evidence.planRevision === candidate.planRevision
      && evidence.handoffDigest === domain.handoff.contract_digest && evidence.handoffDigest === candidate.handoff.contract_digest
      && evidence.handoffRevision === domain.handoff.handoff_revision
      && candidate.plan.steps.some(step => step.id === evidence.stepId), 'STEP_BINDING_MISMATCH')
    requireControl(candidate.handoff.context_refs.includes(`checkpoint-review-${sha256Canonical(candidate.checkpointReviewPolicy)}`),
      'APPROVED_REVIEW_POLICY_REQUIRED')
    return Object.freeze({ taskId: evidence.taskId, runId: evidence.runId, executorId: evidence.executorId,
      domainAttemptId: evidence.domainAttemptId, stepId: evidence.stepId, attemptId: evidence.attemptId,
      planDigest: evidence.planDigest, planRevision: evidence.planRevision, handoffDigest: evidence.handoffDigest,
      handoffRevision: evidence.handoffRevision, checkpointId, checkpointDigest: sha256Canonical(checkpoint.contract),
      validationId: validation.validation_id, validationDigest: validation.result_digest, evidenceDigest,
      checkpointEvidenceDigest: sha256Canonical(checkpoint.evidence), artifactDigest: sha256Canonical(checkpoint.currentArtifactRefs),
      policyDigest: sha256Canonical(candidate.checkpointReviewPolicy) })
  }

  async apply(request: CheckpointControlRequest): Promise<CheckpointControlResult> {
    const checkpoint = getSingleStepCheckpoint(request.result, request.domain, request.checkpointId)
    if (!checkpoint) return this.rejected(request, 'INDEPENDENT_STEP_EVIDENCE_REQUIRED')
    const previous = decisionQueues.get(checkpoint) ?? Promise.resolve()
    const pending = previous.catch(() => undefined).then(() => this.applyLocked(request, checkpoint))
    decisionQueues.set(checkpoint, pending)
    try { return await pending } finally {
      if (decisionQueues.get(checkpoint) === pending) decisionQueues.delete(checkpoint)
    }
  }

  private async applyLocked(request: CheckpointControlRequest, checkpoint: CheckpointRuntime): Promise<CheckpointControlResult> {
    try {
      const authorizeCommit = this.authorization.createExecutionAuthorizationGuard(request.candidate, request.approvalRef, request.domain)
      const decisionLease = captureTrustedAuthorization(this.lookup, request.decisionRef)
      const admission = await this.authorization.validateExecutionAdmission(request.candidate, request.approvalRef, request.domain)
      requireControl(admission.ok, admission.ok ? '' : admission.code)
      const binding = this.binding(request)
      const bindingDigest = sha256Canonical(binding)
      const value = await this.lookup(request.decisionRef)
      requireControl(value, 'TRUSTED_DECISION_UNAVAILABLE_OR_REVOKED')
      decisionLease.assertCurrent(value)
      const recordDigest = sha256Canonical(value)
      const record = RecordSchema.parse(structuredClone(value))
      requireControl(sha256Canonical(record.binding) === bindingDigest, 'CONTROL_DECISION_BINDING_MISMATCH')
      const decision = createCheckpointDecision(record.decision as CheckpointDecision)
      requireControl(sha256Canonical(record.decision) === sha256Canonical(decision), 'CONTROL_DECISION_CONTENT_INVALID')
      requireControl(decision.decision_id === request.decisionRef && decision.checkpoint_id === request.checkpointId
        && decision.validation_id === binding.validationId && decision.decided_by === request.candidate.handoff.source_agent_id
        && decision.causal_parent_ref === `binding-${bindingDigest}`, 'CONTROL_DECISION_AUTHORITY_OR_REFERENCE_MISMATCH')
      const now = this.clock().getTime()
      requireControl(Number.isFinite(now) && Number.isFinite(Date.parse(record.issuedAt)) && Number.isFinite(Date.parse(record.expiresAt))
        && Date.parse(record.issuedAt) <= now && Date.parse(record.expiresAt) > now, 'CONTROL_DECISION_EXPIRED_OR_NOT_EFFECTIVE')
      const policy = request.candidate.checkpointReviewPolicy.find(item => item.checkpointId === request.checkpointId)
      if (decision.decision === 'APPROVE_CONTINUE') {
        requireControl(request.result.evidenceComplete, 'INDEPENDENT_EVIDENCE_INCOMPLETE')
        requireControl(checkpoint.currentValidationResult?.status === 'PASS', 'DETERMINISTIC_REVIEW_CONFLICT')
        requireControl(policy && policy.semanticReview !== 'UNSUPPORTED', 'PENDING_REVIEW_POLICY')
        if (policy.semanticReview === 'REQUIRED') {
          requireControl(record.semanticReview?.status === 'APPROVED', 'PENDING_SEMANTIC_REVIEW')
        }
        requireControl(record.semanticReview?.status !== 'REJECTED' && record.semanticReview?.status !== 'PENDING',
          'SEMANTIC_REVIEW_CONFLICT')
        if (policy.adoption === 'HUMAN_REQUIRED') {
          const human = record.humanConfirmation
          const expectedReviewId = record.semanticReview?.reviewId ?? 'not-required'
          const expectedReviewDigest = record.semanticReview?.reviewDigest ?? sha256Canonical({ review: 'NOT_REQUIRED', binding })
          requireControl(human && human.authorityId === decision.decided_by && human.bindingDigest === bindingDigest
            && human.reviewId === expectedReviewId && human.reviewDigest === expectedReviewDigest
            && Number.isFinite(Date.parse(human.confirmedAt)) && Date.parse(human.confirmedAt) <= now
            && Number.isFinite(Date.parse(human.expiresAt)) && Date.parse(human.expiresAt) > now, 'PENDING_HUMAN_CONFIRMATION')
        }
      }
      if (record.semanticReview) requireControl(record.semanticReview.bindingDigest === bindingDigest, 'SEMANTIC_REVIEW_BINDING_MISMATCH')
      if (decision.decision === 'REJECT_RETRY' || decision.decision === 'REJECT_RECOVER') {
        requireControl(checkpoint.currentValidationResult?.status === 'FAIL', 'DETERMINISTIC_REVIEW_CONFLICT')
      }
      // Requery live authority after asynchronous lookup. No await occurs between final checks and applyDecision.
      const currentAdmission = await this.authorization.validateExecutionAdmission(request.candidate, request.approvalRef, request.domain)
      requireControl(currentAdmission.ok, currentAdmission.ok ? '' : currentAdmission.code)
      const currentRecord = await this.lookup(request.decisionRef)
      requireControl(currentRecord && sha256Canonical(currentRecord) === recordDigest, 'CONTROL_DECISION_CHANGED_OR_REVOKED')
      // Coordination can notify subscribers and revoke another authority. Complete
      // every preparation before validating either lease for the final commit.
      authorizeCommit.prepareCurrent()
      decisionLease.prepareCurrent()
      requireControl(Date.parse(record.expiresAt) > this.clock().getTime(), 'CONTROL_DECISION_EXPIRED_OR_NOT_EFFECTIVE')
      if (record.humanConfirmation) requireControl(Date.parse(record.humanConfirmation.expiresAt) > this.clock().getTime(), 'HUMAN_CONFIRMATION_EXPIRED')
      requireControl(sha256Canonical(this.binding(request)) === bindingDigest, 'CONTROL_DECISION_BINDING_CHANGED')
      // Linearization: these synchronous authority checks immediately precede Runtime's synchronous state mutation.
      decisionLease.assertCurrent(currentRecord)
      authorizeCommit()
      const duplicate = checkpoint.decision?.decision_digest === decision.decision_digest
      const applied = await checkpoint.applyDecision(decision)
      if (!duplicate) await request.domain.appendTrace({ event_type: 'CHECKPOINT_DECIDED', status: 'SUCCEEDED', checkpoint_id: request.checkpointId,
        validation_id: binding.validationId, decision_id: applied.decision_id, supervisor_identity: applied.decided_by,
        causal_parent_ref: `${record.source}-${recordDigest}`, evidence_ref_ids: checkpoint.evidence.map(ref => ref.evidence_id) })
      return Object.freeze({ ok: true, code: 'CONTROL_DECISION_ACCEPTED', controlDecisionAccepted: true,
        checkpointApproved: checkpoint.status === 'APPROVED', checkpointStatus: checkpoint.status,
        validationStatus: checkpoint.currentValidationResult?.status, decisionId: applied.decision_id,
        decisionSource: record.source, semanticReviewSource: record.semanticReview?.source, bindingDigest })
    } catch (error) {
      const code = error instanceof AuthorizationConsistencyError ? error.code : error instanceof ControlRejection ? error.message
        : error instanceof CheckpointValidationError || error instanceof CodingArtifactVersionError ? error.code
          : error instanceof z.ZodError ? 'CONTROL_DECISION_SCHEMA_INVALID' : 'CHECKPOINT_CONTROL_DECISION_REJECTED'
      return this.rejected(request, code)
    }
  }

  private async rejected(request: CheckpointControlRequest, code: string): Promise<CheckpointControlResult> {
    const checkpoint = getSingleStepCheckpoint(request.result, request.domain, request.checkpointId)
    let bindingDigest: string | undefined
    try { bindingDigest = sha256Canonical(this.binding(request)) } catch { /* No fabricated provenance on invalid input. */ }
    try {
      await request.domain.appendTrace({ event_type: 'ERROR_OCCURRED', status: 'FAILED', checkpoint_id: request.checkpointId,
        validation_id: checkpoint?.currentValidationResult?.validation_id,
        evidence_ref_ids: checkpoint?.evidence.map(ref => ref.evidence_id),
        supervisor_identity: request.candidate.handoff.source_agent_id,
        causal_parent_ref: bindingDigest ? `binding-${bindingDigest}` : undefined,
        error_metadata: createRuntimeErrorMetadata({ code, message: code }) })
    } catch { /* A trace sink failure cannot be reported as approval. */ }
    return Object.freeze({ ok: false, code, controlDecisionAccepted: false, checkpointApproved: false,
      checkpointStatus: checkpoint?.status, validationStatus: checkpoint?.currentValidationResult?.status, bindingDigest })
  }
}
