import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { ExecutionDomain } from '../runtime/execution-domain/index.js'
import type { CheckpointControlRequest } from './checkpoint-control-decision-bridge.js'
import type { ControlledWorkflowResult } from './controlled-workflow-coordinator.js'
import { getSingleStepCheckpoint, getSingleStepCodingEvidence, type SingleStepResult } from './executor-single-step-bridge.js'
import { SupervisorSemanticReviewService, type SupervisorSemanticReviewResult } from './supervisor-semantic-review-service.js'

export type RepairFailureClassification = 'CODING_TEST_FAILED' | 'VALIDATOR_FAILED' | 'SEMANTIC_REWORK'
  | 'PERMISSION_DENIED' | 'BUDGET_EXHAUSTED' | 'AUTHORIZATION_REVOKED' | 'UNKNOWN' | 'CANCELLED'
  | 'EXECUTION_EXCEPTION' | 'EVIDENCE_MISSING'

const permissionFailures = new Set(['PermissionDenied', 'STEP_TOOL_NOT_AUTHORIZED', 'STEP_RESOURCE_OUTSIDE_SCOPE',
  'STEP_RESOURCE_SCOPE_MISSING', 'FILE_SCOPE_EXCEEDED', 'RESOURCE_AUTHORITY_EXCEEDED', 'RESOURCE_TARGET_EXCEEDED',
  'TOOL_AUTHORITY_EXCEEDED', 'CODING_WRITE_NOT_GRANTED', 'CODING_COMMAND_NOT_GRANTED', 'CODING_PATH_NOT_ALLOWED'])
const authorizationFailures = new Set(['APPROVAL_UNAVAILABLE_OR_REVOKED', 'APPROVAL_EXPIRED_OR_NOT_EFFECTIVE',
  'APPROVAL_BINDING_MISMATCH', 'AUTHORIZATION_UNAVAILABLE_OR_REVOKED', 'AUTHORIZATION_NOT_PREPARED',
  'INDEPENDENT_APPROVAL_REQUIRED', 'EXECUTION_ADMISSION_BINDING_MISMATCH', 'CANDIDATE_NOT_ISSUED_BY_CONTROL'])
const budgetFailures = new Set(['BudgetExceeded', 'BudgetReconciliationRequired', 'STEP_BUDGET_INSUFFICIENT',
  'BUDGET_AUTHORITY_EXPIRED', 'EXECUTOR_BUDGET_LINEAGE_INVALID', 'PARENT_BUDGET_BINDING_MISMATCH'])
const unknownFailures = new Set(['STEP_OUTCOME_UNKNOWN_DO_NOT_REPLAY', 'STEP_TOOL_OUTCOME_UNKNOWN_DO_NOT_REPLAY',
  'RuntimeInvocationAmbiguousError', 'CODING_UNKNOWN_OUTCOME_REQUIRES_RECOVERY'])

function results(workflow: ControlledWorkflowResult): readonly SingleStepResult[] {
  return [...new Set([...workflow.steps.flatMap(step => step.result ? [step.result] : []),
    ...(workflow.finalResult ? [workflow.finalResult] : []), ...(workflow.pending ? [workflow.pending.result] : [])])]
}

function boundResult(result: SingleStepResult, workflow: ControlledWorkflowResult, domain: ExecutionDomain): boolean {
  const evidence = result.evidence
  if (!evidence || evidence.captureStatus === 'PARTIAL' || !result.evidenceComplete || !result.runtimeCompleted
    || result.executionFact !== 'EXECUTED' || result.executionOutcome !== 'RETURNED') return false
  const { evidenceDigest, ...core } = evidence
  return sha256Canonical(core) === evidenceDigest && evidence.taskId === domain.context.run.task_id
    && evidence.runId === domain.context.run.run_id && evidence.taskId === workflow.taskId && evidence.runId === workflow.runId
    && evidence.executorId === domain.context.identity.agent_id && evidence.domainAttemptId === domain.record.execution_attempt_id
    && evidence.handoffDigest === domain.handoff.contract_digest && evidence.handoffRevision === domain.handoff.handoff_revision
    && evidence.planDigest === workflow.planDigest && evidence.planRevision === workflow.planRevision
    && (workflow.finalResult === result && evidence.validationScope === 'TASK_FINAL'
      || workflow.steps.some(step => step.result === result && step.stepId === evidence.stepId && step.attemptId === evidence.attemptId))
}

function hasIssuedValidationFailure(result: SingleStepResult, workflow: ControlledWorkflowResult, domain: ExecutionDomain): boolean {
  if (result.deterministicValidation !== 'FAIL' || !boundResult(result, workflow, domain)
    || !result.checkpoints.length || domain.trace.health().incomplete) return false
  return result.checkpoints.every(snapshot => {
    const checkpoint = getSingleStepCheckpoint(result, domain, snapshot.id)
    const validation = checkpoint?.currentValidationResult
    return !!checkpoint && !!validation && !!snapshot.validation
      && validation.result_digest === snapshot.validation.result_digest
      && validation.validation_id === snapshot.validation.validation_id
      && validation.status === snapshot.validation.status
      && validation.failure_classification !== 'VALIDATOR_FAILURE'
  }) && result.checkpoints.some(snapshot => getSingleStepCheckpoint(result, domain, snapshot.id)?.currentValidationResult?.status === 'FAIL')
}

/** Classification is diagnostic data, never an execution or retry authorization.
 * Only owner-issued evidence can establish a repairable objective failure. */
export function classifyRepairFailure(workflow: ControlledWorkflowResult, domain: ExecutionDomain): RepairFailureClassification {
  const observations = results(workflow)
  const codes = [workflow.code, ...observations.map(result => result.code)]
  if (observations.some(result => result.executionFact === 'UNKNOWN' || result.executionOutcome === 'UNKNOWN'
    || result.evidence?.tools.some(tool => tool.executionFact === 'UNKNOWN' || tool.executionOutcome === 'UNKNOWN')
    || getSingleStepCodingEvidence(result, domain).some(artifact => artifact.executionOutcome === 'UNKNOWN'))
    || codes.some(code => unknownFailures.has(code))) return 'UNKNOWN'
  if (workflow.status === 'cancelled' || domain.status === 'CANCELLED' || codes.includes('WORKFLOW_CANCELLED')) return 'CANCELLED'
  if (codes.some(code => permissionFailures.has(code))) return 'PERMISSION_DENIED'
  if (codes.some(code => authorizationFailures.has(code))) return 'AUTHORIZATION_REVOKED'
  if (codes.some(code => budgetFailures.has(code))) return 'BUDGET_EXHAUSTED'
  if (workflow.status !== 'failed' || workflow.finalTaskApproved) return 'EXECUTION_EXCEPTION'
  const failures = observations.filter(result => hasIssuedValidationFailure(result, workflow, domain))
  for (const result of failures) {
    if (getSingleStepCodingEvidence(result, domain).some(artifact => artifact.kind === 'TEST_COMMAND'
      && artifact.executionOutcome === 'RETURNED' && Number.isInteger(artifact.exitCode) && artifact.exitCode !== 0
      && !artifact.timedOut && !artifact.signal)) return 'CODING_TEST_FAILED'
  }
  if (codes.some(code => ['STEP_RUNTIME_FAILED', 'STEP_TOOL_FAILED', 'RuntimeInvocationDispatchError',
    'STEP_TOOL_CALL_LIMIT_EXCEEDED', 'SINGLE_STEP_PREFLIGHT_REJECTED'].includes(code))) return 'EXECUTION_EXCEPTION'
  if (failures.length) return 'VALIDATOR_FAILED'
  return 'EVIDENCE_MISSING'
}

/** A genuine current review may recommend rework. It grants no tool permission
 * and does not replace the owner's Checkpoint, new-plan or budget gates. */
export async function classifyVerifiedSemanticRework(service: SupervisorSemanticReviewService,
  review: SupervisorSemanticReviewResult, context: Omit<CheckpointControlRequest, 'decisionRef'>): Promise<'SEMANTIC_REWORK' | undefined> {
  if (!(service instanceof SupervisorSemanticReviewService)) return undefined
  try {
    const verified = await service.lookupVerifiedReview(review, context)
    if (!verified.ok || verified.result !== review || !review.ok || !review.opinionAdmissible
      || !review.reviewOpinionProduced || review.opinion?.verdict !== 'CONCERNS'
      || review.opinion.suggestedNextAction !== 'REWORK_RECOMMENDATION') return undefined
    service.assertVerifiedReviewCurrent(review, context)
    return 'SEMANTIC_REWORK'
  } catch { return undefined }
}
