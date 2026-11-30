import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { ExecutionDomain } from '../runtime/execution-domain/index.js'
import { PlanValidator } from './plan-validator.js'
import type { MultiAgentStatus } from './types.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint, type SingleStepRequest, type SingleStepResult,
  type TrustedStepCompletion, type WorkflowExecutionRequest } from './executor-single-step-bridge.js'
import { SupervisorHandoffBridge, type ExecutionAuthorizationGuard } from './supervisor-handoff-bridge.js'

export type ControlledWorkflowRequest = WorkflowExecutionRequest & Readonly<{ attempts: Readonly<Record<string, string>> }>
export type WorkflowPendingCheckpoint = Readonly<{
  phase: 'STEP_LOCAL' | 'TASK_FINAL'; stepId: string; checkpointId: string; result: SingleStepResult
}>
export type ControlledWorkflowResult = Readonly<{
  taskId: string; runId: string; planDigest: string; planRevision: number
  status: MultiAgentStatus; code: string; domainStatus: ExecutionDomain['status']
  steps: readonly Readonly<{ stepId: string; attemptId: string; result?: SingleStepResult; completion?: TrustedStepCompletion }>[]
  completions: readonly TrustedStepCompletion[]; pending?: WorkflowPendingCheckpoint
  finalResult?: SingleStepResult; finalTaskApproved: boolean; traceEventIds: readonly string[]
}>
type Session = {
  bridge: ExecutorSingleStepBridge; authorization: SupervisorHandoffBridge; request: ControlledWorkflowRequest; fingerprint: string
  order: readonly string[]; status: MultiAgentStatus; code: string; guard?: ExecutionAuthorizationGuard
  results: Map<string, SingleStepResult>; completions: Map<string, TrustedStepCompletion>
  pending?: WorkflowPendingCheckpoint; finalResult?: SingleStepResult
  running?: Promise<ControlledWorkflowResult>; cancelling?: Promise<ControlledWorkflowResult>; cancelled: boolean
}
// The same admitted task cannot acquire a second coordinator's execution slots.
const sessions = new WeakMap<ExecutionDomain, Session>()
const terminal = (status: MultiAgentStatus) => ['completed', 'failed', 'cancelled'].includes(status)

/** Serial control-plane coordination only. Decisions are supplied through the
 * existing Checkpoint bridges; this class never signs or creates an approval. */
export class ControlledWorkflowCoordinator {
  private readonly session: Session

  constructor(bridge: ExecutorSingleStepBridge, authorization: SupervisorHandoffBridge, raw: ControlledWorkflowRequest) {
    const request = Object.freeze({ ...raw, attempts: Object.freeze({ ...raw.attempts }) })
    const policy = authorization.getApprovedWorkflow(request.candidate)
    if (!policy) throw new Error('APPROVED_WORKFLOW_REQUIRED')
    const validator = new PlanValidator({ registeredTools: request.domain.tools.list().map(tool => tool.name),
      maxSteps: Object.keys(policy.stepCheckpoints).length })
    validator.validateOrThrow(request.candidate.plan)
    const order = validator.topologicalOrder(request.candidate.plan).map(step => step.id)
    if (order.length < 2 || order.length > 10 || Object.keys(request.attempts).length !== order.length
      || order.some(id => !request.attempts[id]) || new Set(Object.values(request.attempts)).size !== order.length) {
      throw new Error('WORKFLOW_ATTEMPTS_INVALID')
    }
    const fingerprint = sha256Canonical({ taskId: request.domain.context.run.task_id, runId: request.domain.context.run.run_id,
      domainId: request.domain.record.execution_domain_id, candidate: request.candidate.handoff.contract_digest,
      plan: request.candidate.planDigest, approvalRef: request.approvalRef, attempts: request.attempts,
      executorId: request.executorId, budgetGrantId: request.budgetGrantId, budgetGrantDigest: request.budgetGrantDigest })
    const existing = sessions.get(request.domain)
    if (existing) {
      if (existing.bridge !== bridge || existing.authorization !== authorization || existing.request.candidate !== request.candidate
        || existing.fingerprint !== fingerprint) throw new Error('WORKFLOW_CONTEXT_CONFLICT')
      this.session = existing
    } else {
      this.session = { bridge, authorization, request, fingerprint, order, status: 'created', code: 'WORKFLOW_NOT_STARTED',
        results: new Map(), completions: new Map(), cancelled: false }
      sessions.set(request.domain, this.session)
    }
  }

  matchesCompletionContext(request: WorkflowExecutionRequest): boolean {
    const current = this.session.request
    return current.domain === request.domain && current.candidate === request.candidate
      && current.approvalRef === request.approvalRef && current.executorId === request.executorId
      && current.budgetGrantId === request.budgetGrantId && current.budgetGrantDigest === request.budgetGrantDigest
  }

  /** Historical state only: no clock, authority lookup, state transition or notification. */
  readCurrent(): ControlledWorkflowResult {
    const s = this.session
    const { domain, candidate } = s.request
    return Object.freeze({ taskId: domain.context.run.task_id, runId: domain.context.run.run_id,
      planDigest: candidate.planDigest, planRevision: candidate.planRevision, status: s.status, code: s.code,
      domainStatus: domain.status, steps: Object.freeze(s.order.map(stepId => Object.freeze({ stepId,
        attemptId: s.request.attempts[stepId], ...(s.results.has(stepId) ? { result: s.results.get(stepId) } : {}),
        ...(s.completions.has(stepId) ? { completion: s.completions.get(stepId) } : {}) }))),
      completions: Object.freeze([...s.completions.values()]), ...(s.pending ? { pending: s.pending } : {}),
      ...(s.finalResult ? { finalResult: s.finalResult } : {}), finalTaskApproved: s.status === 'completed',
      traceEventIds: Object.freeze(domain.trace.read().map(event => event.event_id)) })
  }

  run(): Promise<ControlledWorkflowResult> {
    const s = this.session
    if (terminal(s.status)) return Promise.resolve(this.readCurrent())
    if (s.running) return s.running
    // Publish the shared promise before an authority preparation can synchronously reenter run().
    const pending = Promise.resolve().then(() => this.advance())
      .catch(error => this.fail(error instanceof Error ? error.message : 'WORKFLOW_FAILED'))
    s.running = pending
    void pending.finally(() => { if (s.running === pending) s.running = undefined }).catch(() => undefined)
    return pending
  }

  cancel(): Promise<ControlledWorkflowResult> {
    const s = this.session
    if (terminal(s.status)) return Promise.resolve(this.readCurrent())
    if (['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(s.request.domain.status)) return Promise.resolve(this.readCurrent())
    if (s.cancelling) return s.cancelling
    // This synchronous flag closes continuation before an awaited transition/Trace write.
    s.cancelled = true
    s.status = 'cancelled'
    s.code = 'WORKFLOW_CANCELLED'
    s.cancelling = (async () => {
      if (!['CANCELLED', 'FAILED', 'BLOCKED', 'COMPLETED'].includes(s.request.domain.status)) await s.request.domain.cancel()
      return this.readCurrent()
    })()
    return s.cancelling
  }

  private stepRequest(stepId: string): SingleStepRequest {
    const s = this.session
    const step = s.request.candidate.plan.steps.find(item => item.id === stepId)!
    return Object.freeze({ ...s.request, stepId, attemptId: s.request.attempts[stepId],
      dependencyCompletions: Object.freeze(step.dependsOn.map(id => s.completions.get(id)!)) })
  }

  private async live(): Promise<void> {
    const s = this.session
    if (s.cancelled || s.request.domain.status === 'CANCELLED') throw new Error('WORKFLOW_CANCELLED')
    const admission = await s.authorization.validateExecutionAdmission(s.request.candidate, s.request.approvalRef, s.request.domain)
    if (!admission.ok) throw new Error(admission.code)
    if (!s.guard) s.guard = s.authorization.createExecutionAuthorizationGuard(s.request.candidate, s.request.approvalRef, s.request.domain)
    s.guard.prepareCurrent()
    s.guard()
    if (s.cancelled) throw new Error('WORKFLOW_CANCELLED')
  }

  private async advance(): Promise<ControlledWorkflowResult> {
    const s = this.session
    const { domain, candidate } = s.request
    await this.live()
    const policy = s.authorization.getApprovedWorkflow(candidate)!
    if (s.pending) {
      const pending = s.pending
      const checkpoint = getSingleStepCheckpoint(pending.result, domain, pending.checkpointId)
      if (!checkpoint || checkpoint.currentValidationResult?.status !== 'PASS') return this.fail('WORKFLOW_VALIDATION_NOT_PASS')
      if (checkpoint.status !== 'APPROVED') {
        if (['REJECTED', 'ESCALATED', 'CANCELLED'].includes(checkpoint.status)) return this.fail('WORKFLOW_CHECKPOINT_REJECTED')
        return this.readCurrent()
      }
      await this.live()
      if (pending.phase === 'TASK_FINAL') {
        s.guard!.prepareCurrent()
        s.guard!()
        if (s.cancelled) throw new Error('WORKFLOW_CANCELLED')
        await domain.complete()
        s.pending = undefined
        s.status = 'completed'
        s.code = 'WORKFLOW_COMPLETED'
        return this.readCurrent()
      }
      const completion = await s.bridge.recordWorkflowCompletion(this.stepRequest(pending.stepId), pending.result)
      s.completions.set(pending.stepId, completion)
      s.pending = undefined
      if (s.cancelled) return this.readCurrent()
      s.status = 'step_completed'
      s.code = 'WORKFLOW_STEP_COMPLETED'
      await domain.appendTrace({ event_type: 'STATE_CHANGED', status: 'SUCCEEDED',
        causal_parent_ref: completion.completionId, checkpoint_id: completion.checkpointId, decision_id: completion.decisionId,
        evidence_ref_ids: completion.evidenceRefIds })
      await this.live()
    }
    const next = s.order.find(id => !s.completions.has(id))
    if (next) {
      s.status = 'executing_step'
      s.code = 'WORKFLOW_STEP_RUNNING'
      await domain.appendTrace({ event_type: 'STATE_CHANGED', status: 'STARTED',
        causal_parent_ref: `workflow-step-${sha256Canonical([candidate.planDigest, next, s.request.attempts[next]])}` })
      await this.live()
      const result = await s.bridge.execute(this.stepRequest(next))
      s.results.set(next, result) // Preserve executed facts even if cancellation won the race.
      if (s.cancelled || domain.status === 'CANCELLED') return this.fail('WORKFLOW_CANCELLED')
      if (!result.ok) return this.fail(result.code)
      s.pending = Object.freeze({ phase: 'STEP_LOCAL', stepId: next, checkpointId: policy.stepCheckpoints[next], result })
      s.status = 'reviewing_step'
      s.code = 'WORKFLOW_WAITING_FOR_STEP_CHECKPOINT'
      return this.readCurrent()
    }
    s.status = 'reviewing'
    s.code = 'WORKFLOW_TASK_FINAL_VALIDATING'
    await domain.appendTrace({ event_type: 'STATE_CHANGED', status: 'STARTED',
      causal_parent_ref: `workflow-task-final-${candidate.planDigest}` })
    await this.live()
    const final = await s.bridge.validateWorkflowFinal(s.request, [...s.completions.values()])
    s.finalResult = final
    if (s.cancelled || domain.status === 'CANCELLED') return this.fail('WORKFLOW_CANCELLED')
    if (!final.ok) return this.fail('WORKFLOW_TASK_FINAL_NOT_PASS')
    s.pending = Object.freeze({ phase: 'TASK_FINAL', stepId: final.evidence!.stepId, checkpointId: policy.finalCheckpointId, result: final })
    s.code = 'WORKFLOW_WAITING_FOR_FINAL_CHECKPOINT'
    return this.readCurrent()
  }

  private async fail(code: string): Promise<ControlledWorkflowResult> {
    const s = this.session
    if (s.cancelled || s.request.domain.status === 'CANCELLED') {
      s.status = 'cancelled'
      s.code = 'WORKFLOW_CANCELLED'
      return this.readCurrent()
    }
    s.status = 'failed'
    s.code = code
    if (!['CANCELLED', 'FAILED', 'BLOCKED', 'COMPLETED'].includes(s.request.domain.status)) await s.request.domain.fail()
    return this.readCurrent()
  }
}
