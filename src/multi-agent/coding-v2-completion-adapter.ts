import type { ExecutionDomain } from '../runtime/execution-domain/index.js'
import type { CheckpointControlDecisionBridge } from './checkpoint-control-decision-bridge.js'
import type { ControlledWorkflowCoordinator } from './controlled-workflow-coordinator.js'
import { getSingleStepCheckpoint, getSingleStepCodingEvidence, type WorkflowExecutionRequest } from './executor-single-step-bridge.js'
import { createIndependentCodingValidatorV1, validateAndApproveCodingV1,
  type IndependentCodingCheckpointResult, type IndependentCodingValidatorOptions } from './independent-coding-validator-v1.js'
import type { CodingArtifact } from './coding-execution-evidence.js'

const boundDomains = new WeakSet<ExecutionDomain>()
export function assertControlledCodingV2CompletionBound(domain: ExecutionDomain): void {
  if (!boundDomains.has(domain)) throw new Error('CODING_V2_MANDATORY_COMPLETION_REQUIRED')
}
export type ControlledCodingCompletionResult = Readonly<{
  status: 'TASK_COMPLETED' | 'NOT_COMPLETED'
  reason: string
  approval?: IndependentCodingCheckpointResult
}>

export function createControlledCodingV2Completion(options: Readonly<{
  coordinator: ControlledWorkflowCoordinator
  request: WorkflowExecutionRequest
  checkpointControl: CheckpointControlDecisionBridge
  validator: IndependentCodingValidatorOptions
  independentProcessGate?: (artifacts: readonly CodingArtifact[]) => Promise<void>
  observeFailure?: (error: unknown) => void
  beforeFinalCheckpoint?: (validation: import('./independent-coding-validator-v1.js').IndependentCodingValidation) => void
}>) {
  const { coordinator, checkpointControl } = options
  const independentProcessGate = options.independentProcessGate
  const request = Object.freeze({ ...options.request })
  const { domain, candidate } = request, binding = options.validator.binding
  const current = coordinator.readCurrent(), hostState = options.validator.readState()
  const testBinding = options.validator.testBinding ?? binding
  if (boundDomains.has(domain) || current.status !== 'created' || hostState.operations !== 0
    || !coordinator.matchesCompletionContext(request)
    || binding.taskId !== current.taskId || binding.runId !== current.runId
    || binding.domainAttemptId !== domain.record.execution_attempt_id
    || binding.planDigest !== candidate.planDigest || binding.planRevision !== candidate.planRevision
    || binding.handoffDigest !== domain.handoff.contract_digest || binding.approvalRef !== request.approvalRef
    || ![binding, testBinding].every(item => current.steps.some(step => step.stepId === item.stepId && step.attemptId === item.attemptId))) {
    throw new Error('CODING_V2_COMPLETION_BINDING_REQUIRED_BEFORE_EXECUTION')
  }
  let failureObserved = false, observationFailure: AggregateError | undefined
  // Keep the original exception on the existing private Evidence path before
  // the public result reduces it to a rejection reason. Never serialize it.
  const observeFailure = options.observeFailure && ((error: unknown) => {
    if (observationFailure) throw observationFailure
    if (failureObserved) return
    failureObserved = true
    try { options.observeFailure!(error) }
    catch (evidenceError) {
      observationFailure = new AggregateError([error, evidenceError], 'TRIAL_FAILURE_EVIDENCE_FAILED')
      throw observationFailure
    }
  })
  const validator = createIndependentCodingValidatorV1({ ...options.validator, ...(observeFailure ? { observeFailure } : {}) })
  let running = false, attempted = false, ready: IndependentCodingCheckpointResult | undefined
  boundDomains.add(domain)
  domain.registerCheckpoint('independent-coding-validator-v1-completion', Object.freeze({
    requiredForCompletion: true,
    active: () => false,
    assert: () => undefined,
    assertCompletionCurrent: () => {
      if (!ready || ready.checkpoint !== 'CHECKPOINT_APPROVED') throw new Error('CODING_V2_VALIDATOR_CHECKPOINT_REQUIRED')
      validator.assertAcceptanceCurrent(ready.validation)
    },
  }))
  const denied = (reason: string, approval?: IndependentCodingCheckpointResult): ControlledCodingCompletionResult =>
    Object.freeze({ status: 'NOT_COMPLETED', reason, ...(approval ? { approval } : {}) })
  return Object.freeze({
    async complete(decisionRef: string): Promise<ControlledCodingCompletionResult> {
      if (running || attempted) return denied('CODING_V2_COMPLETION_ALREADY_ATTEMPTED')
      attempted = true
      running = true
      try {
        const pending = coordinator.readCurrent().pending
        if (pending?.phase !== 'TASK_FINAL') return denied('CODING_V2_FINAL_CHECKPOINT_REQUIRED')
        const artifacts = getSingleStepCodingEvidence(pending.result, domain)
        if (independentProcessGate) await independentProcessGate(artifacts)
        const approval = await validateAndApproveCodingV1(validator, artifacts, validation => {
          options.beforeFinalCheckpoint?.(validation)
          return checkpointControl.apply({
          domain, candidate, result: pending.result, approvalRef: request.approvalRef,
          checkpointId: pending.checkpointId, decisionRef,
          })
        }, observeFailure)
        if (approval.checkpoint !== 'CHECKPOINT_APPROVED') return denied(approval.reason, approval)
        const checkpoint = getSingleStepCheckpoint(pending.result, domain, pending.checkpointId)
        if (checkpoint?.status !== 'APPROVED' || checkpoint.currentValidationResult?.status !== 'PASS'
          || checkpoint.decision?.decision_id !== decisionRef || checkpoint.decision.decision_id !== approval.controlResult?.decisionId) {
          return denied('CODING_V2_FINAL_CHECKPOINT_NOT_APPROVED', approval)
        }
        ready = approval
        const done = await coordinator.run()
        if (done.status !== 'completed' || !done.finalTaskApproved || domain.status !== 'COMPLETED') {
          ready = undefined
          return denied(done.code, approval)
        }
        return Object.freeze({ status: 'TASK_COMPLETED', reason: 'VALIDATOR_AND_CHECKPOINT_COMPLETED', approval })
      } catch (error) {
        ready = undefined
        observeFailure?.(error)
        return denied(error instanceof Error ? error.message : 'CODING_V2_COMPLETION_FAILED')
      } finally { running = false }
    },
  })
}
