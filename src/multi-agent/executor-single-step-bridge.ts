import path from 'node:path'
import { withRuntimeExecutionDispatchGuard } from '../runtime/context/runtime-invocation-lifecycle.js'
import { randomUUID } from 'node:crypto'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { redactTraceValue } from '../debug/trace-redaction.js'
import { budgetGrantDigest } from '../runtime/budget/index.js'
import type { BudgetReservationRecord } from '../runtime/budget/budget-ledger-store.js'
import {
  CheckpointRuntime, DeterministicEvidenceValidator, ExecutionDomainStateError, createCheckpointContract,
  createEvidenceRef, createValidationRequest, type ExecutionDomain, type EvidenceRef,
  type ValidationResult,
} from '../runtime/execution-domain/index.js'
import { FileResourceScope } from '../runtime/permission/file-resource-scope.js'
import { ScopedToolRegistry, createPermissionContext, createScopedModelSession } from '../runtime/permission/index.js'
import type { ModelRouter } from '../runtime/provider/model-router.js'
import { assertRuntimeIdentifier } from '../runtime/identity.js'
import { ToolRegistry, type ToolResult } from '../tool.js'
import type { AgentStep, ProviderRequestTelemetry } from '../types.js'
import { SupervisorHandoffBridge, type CandidateHandoff } from './supervisor-handoff-bridge.js'

// Control-side provenance: model-shaped copies cannot expose a runtime Checkpoint.
const issuedCheckpoints = new WeakMap<SingleStepResult, Readonly<{ domain: ExecutionDomain; checkpoints: ReadonlyMap<string, CheckpointRuntime> }>>()
export function getSingleStepCheckpoint(result: SingleStepResult, domain: ExecutionDomain, checkpointId: string): CheckpointRuntime | undefined {
  const issued = issuedCheckpoints.get(result)
  return issued?.domain === domain ? issued.checkpoints.get(checkpointId) : undefined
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
}>
export type SingleStepEvidence = Readonly<{
  taskId: string; runId: string; executorId: string; domainAttemptId: string
  attemptId: string; stepId: string; planDigest: string; planRevision: number
  handoffDigest: string; handoffRevision: number
  tools: readonly Readonly<{ callId: string; name: string; ok: boolean; output: string; outputDigest: string }>[]
  traceEventIds: readonly string[]
  requests: readonly ProviderRequestTelemetry[]
  ledgerId: string; reservationIds: readonly string[]
  budgetReservations: readonly BudgetReservationRecord[]
  evidenceDigest: string
}>
export type SingleStepResult = Readonly<{
  ok: boolean
  code: string
  runtimeCompleted: boolean
  stepExecuted: boolean
  evidenceComplete: boolean
  deterministicValidation: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'NOT_RUN'
  supervisorApproval: 'NOT_PERFORMED'
  checkpointApproved: false
  evidence?: SingleStepEvidence
  checkpoints: readonly Readonly<{ id: string; status: string; validation?: ValidationResult }>[]
}>
type Attempt = Readonly<{
  authorization: SupervisorHandoffBridge; candidate: CandidateHandoff
  fingerprint: string; promise: Promise<SingleStepResult>
}>
// Shared across bridge instances for the same live domain, not a durable exactly-once ledger.
const attempts = new WeakMap<ExecutionDomain, Attempt>()
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value) }
  return value
}
function rejected(code: string): SingleStepResult {
  return frozen({ ok: false, code, runtimeCompleted: false, stepExecuted: false, evidenceComplete: false,
    deterministicValidation: 'NOT_RUN', supervisorApproval: 'NOT_PERFORMED', checkpointApproved: false, checkpoints: [] })
}

/** Executes only one caller-selected ready step; never traverses the rest of the plan. */
export class ExecutorSingleStepBridge {
  constructor(private readonly authorization: SupervisorHandoffBridge, private readonly router: ModelRouter,
    private readonly limits: Readonly<{ maxModelRounds: number; maxToolCalls: number }> = { maxModelRounds: 2, maxToolCalls: 1 }) {
    if (!Number.isInteger(limits.maxModelRounds) || limits.maxModelRounds < 1 || limits.maxModelRounds > 4
      || !Number.isInteger(limits.maxToolCalls) || limits.maxToolCalls < 1 || limits.maxToolCalls > 8) throw new TypeError('Invalid single-step limits')
    this.limits = Object.freeze({ ...limits })
  }

  async execute(raw: SingleStepRequest): Promise<SingleStepResult> {
    const request = Object.freeze({ ...raw })
    try {
      const authorized = await this.authorization.validateExecutionAdmission(request.candidate, request.approvalRef, request.domain)
      if (!authorized.ok && authorized.code !== 'EXECUTION_DOMAIN_TERMINATED') return rejected(authorized.code)
      const { domain, candidate } = request
      assertRuntimeIdentifier('attemptId', request.attemptId)
      if (request.executorId !== domain.context.identity.agent_id
        || request.budgetGrantId !== domain.budget.grant.grant_id
        || request.budgetGrantDigest !== budgetGrantDigest(domain.budget.grant)) return rejected('EXECUTOR_CONTEXT_MISMATCH')
      const step = candidate.plan.steps.find(item => item.id === request.stepId)
      if (!step) return rejected('STEP_NOT_IN_APPROVED_PLAN')
      const fingerprint = sha256Canonical({ attemptId: request.attemptId, stepId: step.id,
        approvalRef: request.approvalRef, executorId: request.executorId,
        budgetGrantId: request.budgetGrantId, budgetGrantDigest: request.budgetGrantDigest,
        domainId: domain.record.execution_domain_id, domainAttemptId: domain.record.execution_attempt_id,
        taskId: domain.context.run.task_id, runId: domain.context.run.run_id,
        handoff: candidate.handoff.contract_digest, handoffRevision: candidate.handoff.handoff_revision,
        plan: candidate.planDigest, planRevision: candidate.planRevision,
        maxModelRounds: this.limits.maxModelRounds, maxToolCalls: this.limits.maxToolCalls })
      const replay = (attempt: Attempt) => {
        if (attempt.authorization !== this.authorization || attempt.candidate !== candidate
          || attempt.fingerprint !== fingerprint) return rejected('DOMAIN_STEP_ATTEMPT_CONFLICT')
        const current = this.authorization.validateExecutionAdmissionCurrent(candidate, request.approvalRef, domain)
        return current.ok || current.code === 'EXECUTION_DOMAIN_TERMINATED' ? attempt.promise : rejected(current.code)
      }
      const previous = attempts.get(domain)
      // A terminal domain may expose its exact existing outcome after live authority
      // and binding checks, but must never acquire another execution slot.
      if (previous) return replay(previous)
      if (!authorized.ok) return rejected(authorized.code)
      if (domain.status !== 'ADMITTED') return rejected('DOMAIN_NOT_READY_FOR_SINGLE_STEP')
      domain.assertExecutionAllowed('single-step admission', true)
      // This first bridge accepts entry steps only; no caller-provided completion strings are trusted.
      if (step.dependsOn.length) return rejected('DEPENDENCY_COMPLETION_NOT_PROVEN')
      if (step.allowedTools.some(tool => tool !== 'none'
        && (!candidate.handoff.allowed_tools.includes(tool) || !domain.tools.checkPermission(tool).allowed))) return rejected('STEP_TOOL_NOT_AUTHORIZED')
      const remaining = await domain.budget.remaining()
      if ((remaining.turns ?? Infinity) < 1 || (remaining.provider_attempts ?? Infinity) < 1
        || (remaining.output_tokens ?? Infinity) < 1 || (remaining.input_tokens ?? Infinity) < 1
        || (step.allowedTools.some(tool => tool !== 'none') && (remaining.tool_calls ?? Infinity) < 1)) return rejected('STEP_BUDGET_INSUFFICIENT')
      // Recheck after asynchronous preflight, then synchronously claim this domain's one-step slot.
      const current = attempts.get(domain)
      if (current) return replay(current)
      const currentAdmission = this.authorization.validateExecutionAdmissionCurrent(candidate, request.approvalRef, domain)
      if (!currentAdmission.ok) return rejected(currentAdmission.code)
      if (domain.status !== 'ADMITTED') return rejected('DOMAIN_NOT_READY_FOR_SINGLE_STEP')
      domain.assertExecutionAllowed('single-step admission', true)
      const promise = this.run(request).catch(() => rejected('STEP_OUTCOME_UNKNOWN_DO_NOT_REPLAY'))
      attempts.set(domain, { authorization: this.authorization, candidate, fingerprint, promise })
      return promise
    } catch { return rejected('SINGLE_STEP_PREFLIGHT_REJECTED') }
  }

  private async run(request: SingleStepRequest): Promise<SingleStepResult> {
    const { domain, candidate } = request
    const step = candidate.plan.steps.find(item => item.id === request.stepId)!
    const initialEvents = new Set(domain.trace.read().map(event => event.event_id))
    const initialLedger = await domain.budget.getLedgerSnapshot()
    const initialReservations = new Set(initialLedger.reservations.map(item => item.reservation_id))
    const operationId = `single-step-${randomUUID()}`
    const observed: { callId: string; name: string; ok: boolean; output: string; outputDigest: string }[] = []
    const callIds = new Map<string, string[]>()
    const modelResponses: ProviderRequestTelemetry[] = []
    let runtimeCompleted = false
    let code = 'STEP_RUNTIME_FAILED'
    let toolCalls = 0
    const authorize = async (allowAdmission = false) => {
      const result = await this.authorization.validateExecutionAdmission(candidate, request.approvalRef, domain)
      if (!result.ok) throw new Error(result.code)
      domain.assertExecutionAllowed('single-step execution', allowAdmission)
    }
    try {
      await authorize(true)
      const authorizationGuard = this.authorization.createExecutionAuthorizationGuard(candidate, request.approvalRef, domain)
      const authorizeDispatch = () => { authorizationGuard.prepareCurrent(); authorizationGuard() }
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
          const result = await withRuntimeExecutionDispatchGuard(authorizeDispatch, () => domain.tools.execute(definition.name, delegated, context))
          const callId = callIds.get(definition.name)?.shift() ?? 'unlinked'
          observed.push({ callId, name: definition.name, ok: result.ok,
            output: String(redactTraceValue(result.output)).slice(0, 4096), outputDigest: sha256Canonical(result.output) })
          return result
        },
      }))
      const tools = new ScopedToolRegistry({ base: new ToolRegistry(definitions), context: domain.context,
        trace: domain.trace, permission: createPermissionContext({ ...domain.permission,
          allowed_tools: step.allowedTools.filter(tool => tool !== 'none'), policy_version: 'single-step-v1' }),
        file_resource_scope: scope, execution_guard: operation => { domain.assertExecutionAllowed(operation); authorizeDispatch() } })
      const route = this.router.routeForAgent('executor')
      const session = createScopedModelSession(tools, scoped => this.router.createModelAdapter(route, domain.runtime.invocationIdentity, scoped))
      await domain.start()
      await domain.runtime.runTurn({ model: session.model, tools, cwd: scope?.resolution_base ?? '.',
        maxSteps: this.limits.maxModelRounds,
        messages: [{ role: 'system', content: 'Execute ONLY the selected approved step. Do not change goals, tools, resources, acceptance or budget. Tool evidence is required; a completion claim is insufficient.' },
          { role: 'user', content: JSON.stringify({ objective: candidate.plan.objective, constraints: candidate.plan.constraints,
            taskId: domain.context.run.task_id, planDigest: candidate.planDigest, planRevision: candidate.planRevision,
            handoffDigest: domain.handoff.contract_digest, step, resources: candidate.stepResourceTargets[step.id],
            acceptance: step.successCriteria, attemptId: request.attemptId,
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
            toolCalls += response.calls.length
            if (toolCalls > this.limits.maxToolCalls) throw new Error('STEP_TOOL_CALL_LIMIT_EXCEEDED')
            if (response.calls.some(call => !step.allowedTools.includes(call.toolName))) throw new Error('STEP_TOOL_NOT_AUTHORIZED')
          }
        } })
      runtimeCompleted = true
      code = observed.some(tool => !tool.ok) ? 'STEP_TOOL_FAILED' : observed.length ? 'STEP_EXECUTED' : 'STEP_EVIDENCE_MISSING'
    } catch (error) {
      const known = ['STEP_TOOL_NOT_AUTHORIZED', 'STEP_TOOL_CALL_LIMIT_EXCEEDED', 'STEP_RESOURCE_OUTSIDE_SCOPE',
        'APPROVAL_UNAVAILABLE_OR_REVOKED', 'APPROVAL_EXPIRED_OR_NOT_EFFECTIVE']
      code = error instanceof ExecutionDomainStateError ? error.code
        : error instanceof Error && known.includes(error.message) ? error.message
        : error instanceof Error && ['BudgetExceeded', 'PermissionDenied', 'RuntimeInvocationDispatchError'].includes(error.name) ? error.name : 'STEP_RUNTIME_FAILED'
    }
    const trace = domain.trace.read().filter(event => !initialEvents.has(event.event_id))
    const ledger = await domain.budget.getLedgerSnapshot()
    const evidenceCore = { taskId: domain.context.run.task_id, runId: domain.context.run.run_id,
      executorId: domain.context.identity.agent_id, domainAttemptId: domain.record.execution_attempt_id,
      attemptId: request.attemptId, stepId: step.id, planDigest: candidate.planDigest, planRevision: candidate.planRevision,
      handoffDigest: domain.handoff.contract_digest, handoffRevision: domain.handoff.handoff_revision,
      tools: observed, traceEventIds: trace.map(event => event.event_id),
      requests: modelResponses.length ? modelResponses : trace.flatMap(event => event.provider_metadata ? [event.provider_metadata] : []),
      ledgerId: ledger.ledger_id,
      reservationIds: ledger.reservations.filter(item => !initialReservations.has(item.reservation_id)).map(item => item.reservation_id),
      budgetReservations: ledger.reservations.filter(item => !initialReservations.has(item.reservation_id)) }
    const evidence: SingleStepEvidence = frozen({ ...evidenceCore, evidenceDigest: sha256Canonical(evidenceCore) })
    const evidenceComplete = observed.length > 0 && observed.every(tool => tool.callId !== 'unlinked'
      && trace.some(event => event.event_type === 'TOOL_COMPLETED' && event.tool_call_id === tool.callId))
      && evidence.requests.length === trace.filter(event => event.event_type === 'MODEL_REQUESTED').length
      && evidence.requests.length > 0 && evidence.requests.every(request => request.logical_request_id
        && request.physical_attempts.length > 0 && request.physical_attempts.every(attempt => attempt.physical_attempt_id))
      && !domain.trace.health().incomplete && ledger.reservations.every(item => item.state !== 'RESERVED')
    if (code === 'STEP_EXECUTED' && !evidenceComplete) code = 'STEP_EVIDENCE_INCOMPLETE'
    const checkpoints: { id: string; status: string; validation?: ValidationResult }[] = []
    const runtimes = new Map<string, CheckpointRuntime>()
    let validationStatus: SingleStepResult['deterministicValidation'] = 'NOT_RUN'
    try {
      // Retain settled evidence, but never validate cancelled/failed work as completion.
      domain.assertExecutionAllowed('single-step evidence validation')
      // Handoff mandatory checkpoints are completion boundaries, not automatic pre-step barriers.
      const checkpointIds = candidate.handoff.mandatory_checkpoints.length ? candidate.handoff.mandatory_checkpoints
        : [`checkpoint-step-${sha256Canonical([domain.record.execution_domain_id, request.attemptId]).slice(0, 24)}`]
      const stepCriterionIds = ['step-evidence', ...step.successCriteria.map((_, index) => `step-criterion-${index}`)]
      const baselineCriteria = candidate.plan.successCriteria
      const criterionIds = [...stepCriterionIds, ...baselineCriteria.map(item => item.id)]
      const evaluate = (criterion: typeof step.successCriteria[number]): boolean | undefined =>
        criterion.type === 'tool_called' ? observed.some(tool => tool.name === criterion.target && tool.ok)
          : criterion.type === 'tool_not_called' ? !observed.some(tool => tool.name === criterion.target) : undefined
      const checks: (boolean | undefined)[] = [runtimeCompleted && evidenceComplete && observed.every(tool => tool.ok),
        ...step.successCriteria.map(evaluate), ...baselineCriteria.map(evaluate)]
      const assertions = [
        ...stepCriterionIds.map(id => ({ criterion_id: id, description: 'Independent single-step observation', check: 'SCHEMA_VALID' as const, evidence_type: 'STATE_ASSERTION' as const })),
        ...candidate.handoff.acceptance_criteria.map(item => ({ criterion_id: item.id, description: item.description, check: 'SCHEMA_VALID' as const, evidence_type: 'STATE_ASSERTION' as const })),
      ]
      for (const checkpointId of checkpointIds) {
        const checkpoint = new CheckpointRuntime({ execution_domain: domain, handoff: domain.handoff,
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
    const result: SingleStepResult = frozen({ ok: code === 'STEP_EXECUTED' && validationStatus === 'PASS', code,
      runtimeCompleted, stepExecuted: observed.length > 0, evidenceComplete, deterministicValidation: validationStatus,
      supervisorApproval: 'NOT_PERFORMED', checkpointApproved: false, evidence, checkpoints })
    issuedCheckpoints.set(result, { domain, checkpoints: runtimes })
    return result
  }
}
