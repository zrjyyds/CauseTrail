import { z } from 'zod'
import { captureTrustedAuthorization, AuthorizationConsistencyError, type TrustedAuthorizationLookup } from './trusted-authorization-lookup.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createCheckpointDecision } from '../runtime/execution-domain/index.js'
import { CheckpointControlDecisionBridge, type CheckpointControlRequest, type CheckpointControlResult,
  type TrustedCheckpointControlRecord, type CheckpointControlBinding, TrustedCheckpointHumanConfirmationSchema } from './checkpoint-control-decision-bridge.js'
import { getSingleStepCheckpoint } from './executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from './supervisor-handoff-bridge.js'
import { SupervisorSemanticReviewService, type SupervisorSemanticReviewResult } from './supervisor-semantic-review-service.js'

const HumanConfirmationSchema = TrustedCheckpointHumanConfirmationSchema
export type TrustedHumanConfirmation = Readonly<z.infer<typeof HumanConfirmationSchema>>
/** Only the trusted control owner injects this source; no UI or second approval state machine. */
export type TrustedHumanConfirmationLookup = TrustedAuthorizationLookup<TrustedHumanConfirmation>
export type SemanticReviewAdoptionRequest = Readonly<Omit<CheckpointControlRequest, 'decisionRef'> & {
  review?: SupervisorSemanticReviewResult; humanConfirmationRef?: string
}>
export type SemanticReviewAdoptionResult = Readonly<{
  ok: boolean; code: string; decisionRef?: string; reviewId?: string; reviewDigest?: string
  controlDecisionAccepted: boolean; checkpointApproved: boolean; checkpointResult?: CheckpointControlResult
}>
type Issued = Readonly<{ request: SemanticReviewAdoptionRequest; record: TrustedCheckpointControlRecord; reviewDigest: string;
  prepareCurrent: () => void; assertCurrent: () => void }>
class AdoptionRejection extends Error {}
function check(condition: unknown, code: string): asserts condition { if (!condition) throw new AdoptionRejection(code) }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}

/** A control-owned provider for the existing Checkpoint decision lookup, not an LLM authorization path. */
export class SemanticReviewControlAdoptionBridge {
  private readonly issued = new Map<string, Issued>()
  private readonly revoked = new Set<string>()
  private readonly decisions: CheckpointControlDecisionBridge
  constructor(private readonly authorization: SupervisorHandoffBridge, private readonly reviews: SupervisorSemanticReviewService,
    private readonly human: TrustedHumanConfirmationLookup = async () => undefined,
    private readonly clock: () => Date = () => new Date()) {
    this.decisions = new CheckpointControlDecisionBridge(authorization, Object.assign((ref: string) => this.lookupDecision(ref), {
      prepareCurrent: (ref: string) => this.prepareDecisionCurrent(ref),
      readCurrent: (ref: string) => this.currentDecision(ref),
    }), clock)
  }

  private async eligible(request: SemanticReviewAdoptionRequest): Promise<{ binding: CheckpointControlBinding; reviewId: string; reviewDigest: string;
    humanConfirmation?: TrustedHumanConfirmation; prepareCurrent: () => void; assertCurrent: () => void }> {
    const authorizeCommit = this.authorization.createExecutionAuthorizationGuard(request.candidate, request.approvalRef, request.domain)
    const admission = await this.authorization.validateExecutionAdmission(request.candidate, request.approvalRef, request.domain)
    check(admission.ok, admission.ok ? '' : admission.code)
    const binding = this.decisions.binding(request)
    const policy = request.candidate.checkpointReviewPolicy.find(item => item.checkpointId === request.checkpointId)
    check(policy && policy.semanticReview !== 'UNSUPPORTED', 'REVIEW_POLICY_MISSING_OR_UNSUPPORTED')
    check(policy.adoption, 'CONTROL_ADOPTION_NOT_AUTHORIZED')
    const checkpoint = getSingleStepCheckpoint(request.result, request.domain, request.checkpointId)!
    check(checkpoint.currentValidationResult?.status === 'PASS' && request.result.evidenceComplete, 'DETERMINISTIC_NOT_PASS')
    let reviewId = 'not-required'
    let reviewDigest = sha256Canonical({ review: 'NOT_REQUIRED', binding })
    let humanConfirmation: TrustedHumanConfirmation | undefined
    if (policy.semanticReview === 'REQUIRED') {
      check(request.review, 'REQUIRED_REVIEW_MISSING')
      const verified = await this.reviews.lookupVerifiedReview(request.review, request)
      check(verified.ok, verified.ok ? '' : verified.code)
      check(verified.result.code !== 'STALE_REVIEW_PACKET', 'STALE_REVIEW_PACKET')
      const opinion = verified.result.opinion!
      if (opinion.verdict === 'CONCERNS') throw new AdoptionRejection('REVIEW_CONCERNS')
      if (opinion.verdict === 'INSUFFICIENT_EVIDENCE') throw new AdoptionRejection('REVIEW_EVIDENCE_INSUFFICIENT')
      check(verified.result.opinionAdmissible && verified.result.ok && opinion.verdict === 'SUPPORTS_COMPLETION', 'REVIEW_NOT_ADMISSIBLE')
      check(sha256Canonical(opinion.reviewTarget.binding) === sha256Canonical(binding), 'STALE_REVIEW_PACKET')
      reviewId = verified.result.evidence.reviewId; reviewDigest = verified.reviewDigest
    }
    let humanLease: ReturnType<typeof captureTrustedAuthorization<TrustedHumanConfirmation>> | undefined
    if (policy.adoption === 'HUMAN_REQUIRED') {
      check(request.humanConfirmationRef, 'PENDING_HUMAN_CONFIRMATION')
      humanLease = captureTrustedAuthorization(this.human, request.humanConfirmationRef)
      const value = await this.human(request.humanConfirmationRef)
      check(value, 'PENDING_HUMAN_CONFIRMATION')
      humanLease.prepareCurrent()
      humanLease.assertCurrent(value)
      const confirmation = HumanConfirmationSchema.parse(structuredClone(value))
      humanConfirmation = freeze(confirmation)
      const now = this.clock().getTime()
      check(confirmation.confirmationId === request.humanConfirmationRef && confirmation.authorityId === request.candidate.handoff.source_agent_id
        && confirmation.bindingDigest === sha256Canonical(binding) && confirmation.reviewId === reviewId
        && confirmation.reviewDigest === reviewDigest && Number.isFinite(now)
        && Number.isFinite(Date.parse(confirmation.confirmedAt)) && Date.parse(confirmation.confirmedAt) <= now
        && Number.isFinite(Date.parse(confirmation.expiresAt)) && Date.parse(confirmation.expiresAt) > now, 'HUMAN_CONFIRMATION_INVALID')
    }
    // Recheck after asynchronous review/human queries; decisions also recheck on application.
    const current = await this.authorization.validateExecutionAdmission(request.candidate, request.approvalRef, request.domain)
    check(current.ok, current.ok ? '' : current.code)
    check(sha256Canonical(this.decisions.binding(request)) === sha256Canonical(binding), 'STALE_REVIEW_PACKET')
    if (policy.semanticReview === 'REQUIRED') {
      const currentReview = await this.reviews.lookupVerifiedReview(request.review!, request)
      check(currentReview.ok && currentReview.reviewDigest === reviewDigest, 'STALE_OR_REVOKED_REVIEW')
    }
    if (humanConfirmation) {
      const currentHuman = await this.human(request.humanConfirmationRef!)
      check(currentHuman && sha256Canonical(currentHuman) === sha256Canonical(humanConfirmation)
        && Date.parse(humanConfirmation.expiresAt) > this.clock().getTime(), 'HUMAN_CONFIRMATION_CHANGED_OR_REVOKED')
    }
    check(sha256Canonical(this.decisions.binding(request)) === sha256Canonical(binding), 'STALE_REVIEW_PACKET')
    let preparedNow = NaN
    const prepareCurrent = () => {
      preparedNow = NaN
      authorizeCommit.prepareCurrent()
      if (policy.semanticReview === 'REQUIRED') this.reviews.prepareVerifiedReviewCurrent(request.review!, request)
      humanLease?.prepareCurrent()
      const now = this.clock().getTime()
      check(Number.isFinite(now), 'CONTROL_CLOCK_INVALID')
      if (humanConfirmation) check(Date.parse(humanConfirmation.expiresAt) > now, 'HUMAN_CONFIRMATION_EXPIRED')
      preparedNow = now
    }
    const assertCurrent = () => {
      check(Number.isFinite(preparedNow), 'AUTHORIZATION_NOT_PREPARED')
      authorizeCommit()
      check(sha256Canonical(this.decisions.binding(request)) === sha256Canonical(binding), 'STALE_REVIEW_PACKET')
      if (policy.semanticReview === 'REQUIRED') this.reviews.assertVerifiedReviewCurrent(request.review!, request)
      humanLease?.assertCurrent()
      if (humanConfirmation) check(Date.parse(humanConfirmation.expiresAt) > preparedNow, 'HUMAN_CONFIRMATION_EXPIRED')
    }
    prepareCurrent()
    assertCurrent()
    return { binding, reviewId, reviewDigest, humanConfirmation, prepareCurrent, assertCurrent }
  }

  /** Synchronous authority view for the existing decision bridge's final commit gate. */
  private prepareDecisionCurrent(ref: string): void {
    const issued = this.issued.get(ref)
    if (!issued || this.revoked.has(ref)) return
    try {
      issued.prepareCurrent()
      const now = this.clock().getTime()
      check(Number.isFinite(now) && Date.parse(issued.record.expiresAt) > now, 'CONTROL_DECISION_EXPIRED_OR_NOT_EFFECTIVE')
    } catch (error) { this.revoked.add(ref); throw error }
  }

  private currentDecision(ref: string) {
    const issued = this.issued.get(ref)
    if (!issued || this.revoked.has(ref)) return undefined
    try {
      issued.assertCurrent()
      return Object.freeze({ generation: ref, value: issued.record })
    } catch { return undefined }
  }

  /** Existing decision bridge queries this source again immediately before applying its state transition. */
  private async lookupDecision(ref: string): Promise<TrustedCheckpointControlRecord | undefined> {
    const issued = this.issued.get(ref)
    if (!issued || this.revoked.has(ref) || Date.parse(issued.record.expiresAt) <= this.clock().getTime()) return undefined
    try {
      const current = await this.eligible(issued.request)
      if (this.revoked.has(ref) || current.reviewDigest !== issued.reviewDigest
        || sha256Canonical(current.binding) !== sha256Canonical(issued.record.binding)
        || Date.parse(issued.record.expiresAt) <= this.clock().getTime()) return undefined
      return issued.record
    } catch { return undefined }
  }

  async prepareDecision(rawRequest: SemanticReviewAdoptionRequest): Promise<SemanticReviewAdoptionResult> {
    const request = Object.freeze({ ...rawRequest })
    try {
      const { binding, reviewId, reviewDigest, humanConfirmation, prepareCurrent, assertCurrent } = await this.eligible(request)
      prepareCurrent()
      assertCurrent() // eligibility returned asynchronously; recheck before issuing control authority
      const decisionRef = `adoption-${sha256Canonical({ binding, reviewDigest, humanRef: request.humanConfirmationRef ?? null }).slice(0, 48)}`
      const checkpoint = getSingleStepCheckpoint(request.result, request.domain, request.checkpointId)!
      const existing = this.issued.get(decisionRef)
      check(!this.revoked.has(decisionRef), 'CONTROL_DECISION_REVOKED')
      if (!existing) {
        check(checkpoint.status === 'VALIDATING' && checkpoint.barrier.active, 'CHECKPOINT_ALREADY_DECIDED')
        const now = this.clock()
        const record: TrustedCheckpointControlRecord = freeze({ binding, source: 'TRUSTED_CONTROL', role: 'supervisor', revoked: false,
          issuedAt: now.toISOString(), expiresAt: new Date(Math.min(now.getTime() + 5 * 60 * 1000,
            humanConfirmation ? Date.parse(humanConfirmation.expiresAt) : Infinity)).toISOString(),
          ...(humanConfirmation ? { humanConfirmation } : {}),
          decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: request.checkpointId,
            validation_id: binding.validationId, decision: 'APPROVE_CONTINUE', decided_by: request.candidate.handoff.source_agent_id,
            reason_code: 'CONTROL_POLICY_ADOPTED', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }),
          ...(reviewId === 'not-required' ? {} : { semanticReview: { reviewId, reviewDigest, bindingDigest: sha256Canonical(binding),
            source: 'TRUSTED_INDEPENDENT_REVIEW', status: 'APPROVED' } }),
        })
        this.issued.set(decisionRef, Object.freeze({ request, record, reviewDigest, prepareCurrent, assertCurrent }))
        await request.domain.appendTrace({ event_type: 'VALIDATION_COMPLETED', status: 'SUCCEEDED', checkpoint_id: request.checkpointId,
          validation_id: binding.validationId, validator_identity: 'semantic-review-control-adoption-v1', decision_id: decisionRef,
          supervisor_identity: request.candidate.handoff.source_agent_id, causal_parent_ref: `review-${reviewDigest}`,
          evidence_ref_ids: checkpoint.evidence.map(ref => ref.evidence_id) })
      } else check(Date.parse(existing.record.expiresAt) > this.clock().getTime(), 'CONTROL_DECISION_EXPIRED')
      return Object.freeze({ ok: true, code: 'CONTROL_DECISION_PREPARED', decisionRef, reviewId, reviewDigest,
        controlDecisionAccepted: false, checkpointApproved: false })
    } catch (error) { return this.reject(request, error instanceof AuthorizationConsistencyError ? error.code : error instanceof AdoptionRejection ? error.message : 'CONTROL_ADOPTION_INVALID') }
  }

  async applyPrepared(request: SemanticReviewAdoptionRequest, decisionRef: string): Promise<SemanticReviewAdoptionResult> {
    const issued = this.issued.get(decisionRef)
    if (!issued || issued.request.domain !== request.domain || issued.request.candidate !== request.candidate
      || issued.request.result !== request.result || issued.request.review !== request.review
      || issued.request.approvalRef !== request.approvalRef || issued.request.checkpointId !== request.checkpointId
      || issued.request.humanConfirmationRef !== request.humanConfirmationRef) return this.reject(request, 'DECISION_NOT_ISSUED_FOR_CONTEXT')
    const applied = await this.decisions.apply({ ...request, decisionRef })
    return Object.freeze({ ok: applied.ok, code: applied.code, decisionRef,
      controlDecisionAccepted: applied.controlDecisionAccepted, checkpointApproved: applied.checkpointApproved, checkpointResult: applied })
  }

  async adopt(request: SemanticReviewAdoptionRequest): Promise<SemanticReviewAdoptionResult> {
    const snapshot = Object.freeze({ ...request })
    const prepared = await this.prepareDecision(snapshot)
    return prepared.ok ? this.applyPrepared(snapshot, prepared.decisionRef!) : prepared
  }

  revokeDecision(ref: string): void { this.revoked.add(ref) }

  private async reject(request: SemanticReviewAdoptionRequest, code: string): Promise<SemanticReviewAdoptionResult> {
    await request.domain.appendTrace({ event_type: 'ERROR_OCCURRED', status: 'FAILED', checkpoint_id: request.checkpointId,
      error_metadata: { name: 'ControlAdoptionRejected', message: code, code } })
    return Object.freeze({ ok: false, code, controlDecisionAccepted: false, checkpointApproved: false })
  }
}
