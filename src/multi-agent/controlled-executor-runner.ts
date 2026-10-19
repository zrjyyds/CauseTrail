import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { ReviewDecision } from '../integration/supervisor-contract-v1/index.js'
import { ToolRegistry } from '../tool.js'
import { RuntimeContextFactory, FileResourceScope, createPermissionContext, createBudgetUsage,
  budgetGrantDigest, ProviderRegistry, ExplicitModelRouter, OpenAICompatibleProvider,
  createProviderConfiguration, createModelCapability, CheckpointRuntime, DeterministicEvidenceValidator,
  createCheckpointContract, createEvidenceRef, createValidationRequest, type ValidationResult,
  type ExecutionDomain } from '../runtime/index.js'
import { StaticTaskBudgetAllocation } from './static-task-budget-allocation.js'
import { PlanValidator } from './plan-validator.js'
import { parsePlannerOutput } from './planner-output-parser.js'
import { SupervisorHandoffBridge, type CandidateHandoff, type TrustedExecutionApprovalLookup } from './supervisor-handoff-bridge.js'
import { SupervisorPlanEnvelopeSchema, type SupervisorPlanningInput, type SupervisorPlanningResult } from './supervisor-planning-service.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint, type SingleStepResult } from './executor-single-step-bridge.js'
import { captureTrustedAuthorization, type TrustedAuthorizationLookup } from './trusted-authorization-lookup.js'
import { createLiveANodeTerminal, type LiveANodeTerminalIO } from './live-a-node-terminal.js'
import { liveADisplayDigest } from './live-a-local-consent.js'
import { ResponseGuardError, requireResponse as requireCondition, abortable, readLimitedBody,
  strictUsage, cancelWithoutWaiting } from './response-body-guard.js'

export const EXECUTOR_TRIAL_POLICY = Object.freeze({ provider: 'volcengine-ark', model: 'deepseek-v4-1-flash-260910',
  url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', stream: false, retries: 0,
  steps: 1, turns: 1, providerAttempts: 2, physicalSends: 2, toolCalls: 1,
  inputTokens: 8000, outputTokens: 512, maxTokens: 256, responseTimeoutMs: 20000, deadlineMs: 60000 })
const EXPECTED = 'MEMORY_VALUE_42'
function frozen<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(frozen); Object.freeze(value)
  }
  return value
}
export type ExecutorDisclosure = Readonly<{
  id: string; taskId: string; runId: string; domainId: string; attemptId: string; stepId: string
  candidate: CandidateHandoff; reviewRef: string; reviewDigest: string; grantId: string; grantDigest: string
  policy: typeof EXECUTOR_TRIAL_POLICY; tools: readonly string[]; target: string; deadline: string
  transport: 'OFFLINE' | 'LIVE'; cancellation: 'STOP_WITHOUT_REPLAY'; monetaryHardCap: 'NOT_ENFORCED'; digest: string
}>
export type ExecutorConsent = Readonly<{ id: string; decision: 'APPROVED'; disclosureDigest: string; expiresAt: string }>
export type ControlledExecutorDependencies = Readonly<{
  workspaceRoot: string
  reviews: TrustedExecutionApprovalLookup
  requestReview: (candidate: CandidateHandoff) => Promise<string | undefined>
  consents: TrustedAuthorizationLookup<ExecutorConsent>
  requestConsent: (disclosure: ExecutorDisclosure) => Promise<string | undefined>
  /** Only the trusted host may supply native Fetch. No default client or credentials exist. */
  transport?: Readonly<{ kind: 'OFFLINE' | 'LIVE'; fetch: typeof fetch; readCredential: () => string | undefined }>
  /** Trusted in-memory value source. The default is a constant, never a filesystem tool. */
  memorySource?: () => Promise<string>
  clock?: () => Date
}>
export type ControlledExecutorSummary = Readonly<{
  status: 'BLOCKED' | 'FAILED' | 'WAITING_FOR_CHECKPOINT'; code: string; taskId: string; runId: string
  provider: string; model: string; physicalSends: number; toolCalls: number; providerAttempts: number
  contentValidation: 'NOT_RUN' | 'PASS' | 'FAIL' | 'INCONCLUSIVE'; domainStatus?: string; checkpointStatus?: string
  executorReportedCompletion: boolean; provenanceVerified: boolean; checkpointApproved: false
  supervisorApproval: 'NOT_PERFORMED'; finalTaskApproved: false; monetaryHardCap: 'NOT_ENFORCED'
  remote: 'NOT_SENT' | 'REMOTE_COMPLETION_UNKNOWN'; budget?: Awaited<ReturnType<StaticTaskBudgetAllocation['snapshot']>>
}>
// Single-process license consumption, shared across Runner instances. No durable replay claim.
const consumedConsents = new Set<string>()
const terminalControlledRoots = new WeakSet<object>()

/** Synchronous admission immediately around the physical client invocation.
 * A synchronous throw still consumed a send; it can never restore capacity.
 */
export function createExecutorSendAdmission(authorize: () => void) {
  let sends = 0
  return Object.freeze({ count: () => sends, dispatch: <T>(send: () => T): T => {
    authorize(); requireCondition(sends < EXECUTOR_TRIAL_POLICY.physicalSends, 'EXECUTOR_PHYSICAL_SEND_LIMIT')
    sends++; return send()
  } })
}

/** New Executor control root. Import/construction cannot acquire a credential or send.
 * Both injected native and offline transports use the same private dispatch path.
 * The host's Review/consent lookup is authority; model text and CLI flags are not.
 */
export function createControlledExecutorRunner(dependencies: ControlledExecutorDependencies) {
  const terminalControlled = terminalControlledRoots.has(dependencies)
  const deps = Object.freeze({ ...dependencies })
  const transport = deps.transport && Object.freeze({ ...deps.transport })
  const clock = deps.clock ?? (() => new Date())
  const id = randomUUID(), taskId = `executor-task-${id}`, runId = `executor-run-${id}`
  const controller = new AbortController()
  let domain: ExecutionDomain | undefined, owner: StaticTaskBudgetAllocation | undefined
  let executionAuthorization: ReturnType<SupervisorHandoffBridge['createExecutionAuthorizationGuard']> | undefined
  let candidate: CandidateHandoff | undefined, bridge: SupervisorHandoffBridge | undefined, approvalRef: string | undefined
  let review: ReturnType<typeof captureTrustedAuthorization<Readonly<{ decision: ReviewDecision; expiresAt: string }>>> | undefined
  let consent: ReturnType<typeof captureTrustedAuthorization<ExecutorConsent>> | undefined
  let disclosure: ExecutorDisclosure | undefined, issued: SingleStepResult | undefined
  let promise: Promise<ControlledExecutorSummary> | undefined, deadline = 0, consumed = false, sealed = false
  let physicalSends = 0, toolCalls = 0, failure: string | undefined
  let contentValidation: ControlledExecutorSummary['contentValidation'] = 'NOT_RUN', provenanceVerified = false
  let contentCheckpoint: CheckpointRuntime | undefined, sequence = 0
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined, authorityTimer: ReturnType<typeof setInterval> | undefined
  type Observation = Readonly<{ output: string; callId: string; traceId: string; reservationId: string; ledgerId: string; identity: string }>
  let observation: Observation | undefined
  let elapsedDeadline = Infinity, observedInput = 0, observedOutput = 0
  const attemptId = `executor-attempt-${id}`
  const stop = (code: string) => {
    failure ??= code
    controller.abort(new ResponseGuardError(code))
    if (domain && ['ADMITTED', 'RUNNING', 'WAITING_FOR_CHECKPOINT'].includes(domain.status)) void domain.cancel().catch(() => undefined)
  }
  const assertPrepared = () => {
    controller.signal.throwIfAborted()
    const now = clock().getTime()
    requireCondition(Number.isFinite(now) && now < deadline && performance.now() < elapsedDeadline, 'EXECUTOR_DEADLINE_EXCEEDED')
    review?.assertCurrent(); consent?.assertCurrent()
    if (review) requireCondition(Date.parse(review.value.expiresAt) > now, 'APPROVAL_EXPIRED_OR_NOT_EFFECTIVE')
    if (consent) requireCondition(Date.parse(consent.value.expiresAt) > now, 'EXECUTOR_CONSENT_EXPIRED')
    if (domain) requireCondition(!['CANCELLED', 'FAILED', 'BLOCKED', 'COMPLETED'].includes(domain.status), 'EXECUTOR_DOMAIN_TERMINATED')
  }
  const assertCurrent = () => {
    review?.prepareCurrent(); executionAuthorization?.prepareCurrent(); consent?.prepareCurrent()
    // Coordination may synchronously cancel or revoke another authority.
    assertPrepared()
  }
  const identity = () => {
    requireCondition(domain && candidate && owner, 'EXECUTOR_CONTEXT_MISSING')
    return { domain: domain.record.execution_domain_id, task: taskId, run: runId, executor: owner.executorId,
      step: 'memory', attempt: attemptId, domainAttempt: domain.record.execution_attempt_id,
      plan: candidate.planDigest, revision: candidate.planRevision, handoff: domain.handoff.contract_digest,
      handoffRevision: domain.handoff.handoff_revision, grant: owner.executorGrant.grant_id, grantDigest: budgetGrantDigest(owner.executorGrant) }
  }
  const authorize = () => {
    assertCurrent()
    requireCondition(consumed && !sealed && executionAuthorization, 'EXECUTOR_LICENSE_REQUIRED')
    executionAuthorization()
  }
  const sendAdmission = createExecutorSendAdmission(authorize)
  const verifyEvidence = async (result: SingleStepResult): Promise<ValidationResult> => {
    assertCurrent()
    requireCondition(domain && candidate && owner && issued && result === issued
      && getSingleStepCheckpoint(result, domain, 'executor-issued-checkpoint'), 'EXECUTOR_EVIDENCE_NOT_ISSUED')
    requireCondition(domain.status === 'WAITING_FOR_CHECKPOINT' && result.ok && result.runtimeCompleted
      && result.executionFact === 'EXECUTED' && result.executionOutcome === 'RETURNED' && result.stepExecuted
      && result.evidenceComplete && observation && !domain.trace.health().incomplete, 'EXECUTOR_PROVENANCE_INCOMPLETE')
    const expected = identity(), evidence = result.evidence
    requireCondition(evidence && observation.identity === sha256Canonical(expected), 'EXECUTOR_PROVENANCE_MISMATCH')
    const { evidenceDigest, ...core } = evidence
    requireCondition(evidenceDigest === sha256Canonical(core) && evidence.taskId === taskId && evidence.runId === runId
      && evidence.executorId === owner.executorId && evidence.stepId === 'memory' && evidence.attemptId === attemptId
      && evidence.domainAttemptId === expected.domainAttempt && evidence.planDigest === candidate.planDigest
      && evidence.planRevision === candidate.planRevision && evidence.handoffDigest === domain.handoff.contract_digest
      && evidence.handoffRevision === domain.handoff.handoff_revision && sha256Canonical(candidate.plan) === candidate.planDigest,
    'EXECUTOR_PROVENANCE_MISMATCH')
    requireCondition(evidence.tools.length === 1 && sha256Canonical(evidence.tools[0]) === sha256Canonical({
      callId: observation.callId, name: 'read_file', ok: true, output: observation.output,
      outputDigest: sha256Canonical(observation.output), executionFact: 'EXECUTED', executionOutcome: 'RETURNED' }), 'EXECUTOR_TOOL_OBSERVATION_MISMATCH')
    const trace = domain.trace.read()
    requireCondition(evidence.traceEventIds.includes(observation.traceId) && evidence.traceEventIds.every(ref => trace.some(event =>
      event.event_id === ref && event.task_id === taskId && event.run_id === runId
      && (!event.execution_domain_id || event.execution_domain_id === expected.domain))), 'EXECUTOR_TRACE_MISMATCH')
    requireCondition(trace.some(event => event.event_type === 'TOOL_COMPLETED' && event.tool_call_id === observation!.callId
      && event.status === 'SUCCEEDED' && event.execution_domain_id === expected.domain && event.agent_id === expected.executor
      && evidence.traceEventIds.includes(event.event_id)), 'EXECUTOR_TRACE_MISMATCH')
    const ledger = await domain.budget.getLedgerSnapshot()
    assertCurrent()
    requireCondition(ledger.task_id === taskId && ledger.run_id === runId && ledger.agent_id === owner.executorId
      && ledger.ledger_id === evidence.ledgerId && ledger.ledger_id === observation.ledgerId
      && ledger.grant_id === expected.grant && ledger.grant_digest === expected.grantDigest
      && evidence.reservationIds.includes(observation.reservationId)
      && ledger.reservations.find(r => r.reservation_id === observation!.reservationId)?.state === 'COMMITTED'
      && evidence.budgetReservations.length === evidence.reservationIds.length
      && evidence.budgetReservations.every((r, i) => r.reservation_id === evidence.reservationIds[i]
        && sha256Canonical(r) === sha256Canonical(ledger.reservations.find(v => v.reservation_id === r.reservation_id)))
      && ledger.reservations.every(r => r.state !== 'RESERVED'), 'EXECUTOR_LEDGER_MISMATCH')
    provenanceVerified = true
    const binding = { execution_domain_id: expected.domain, handoff_id: domain.handoff.handoff_id,
      handoff_revision: domain.handoff.handoff_revision, handoff_contract_digest: domain.handoff.contract_digest }
    const assertions = [{ criterion_id: 'memory-content', description: 'Exact trusted memory output', check: 'REFERENCE_IDENTITY' as const,
      evidence_type: 'STATE_ASSERTION' as const, expected_content_identity: sha256Canonical(EXPECTED) }]
    const checkpointId = `executor-content-${++sequence}`
    const checkpoint = new CheckpointRuntime({ execution_domain: domain, handoff: domain.handoff,
      control_authority_id: candidate.handoff.source_agent_id,
      contract: createCheckpointContract({ ...binding, checkpoint_id: checkpointId, checkpoint_type: 'MANDATORY',
        trigger: { code: 'MEMORY_OBSERVED' }, created_by: candidate.handoff.source_agent_id, logical_sequence: 1,
        required_evidence: [{ criterion_id: 'memory-content', evidence_type: 'STATE_ASSERTION' }],
        acceptance_criteria_ref: { checkpoint_criteria: assertions } }) })
    await checkpoint.reach(); assertCurrent()
    const ref = createEvidenceRef({ ...binding, checkpoint_id: checkpointId, evidence_id: `memory-observation-${sequence}`,
      produced_by: 'executor-control-observer', evidence_type: 'STATE_ASSERTION', content_identity: sha256Canonical(observation.output),
      assertion_supported: ['memory-content'], logical_sequence: 2 })
    await checkpoint.submitEvidence(ref); assertCurrent()
    const output = observation.output
    const validator = new DeterministicEvidenceValidator({ identity: 'executor-memory-content-validator', observe_evidence: observed => {
      assertCurrent()
      return observed.evidence_id === ref.evidence_id ? { content_identity: sha256Canonical(output) } : undefined
    } })
    const validation = await checkpoint.validate(createValidationRequest({ ...binding, checkpoint_id: checkpointId,
      validation_id: `memory-validation-${sequence}`, validator_identity: validator.identity, assertions, evidence_refs: [ref],
      context_projection: { step_id: 'memory', attempt_id: attemptId }, requested_by: candidate.handoff.source_agent_id, logical_sequence: 3 }), validator)
    assertCurrent(); contentCheckpoint = checkpoint
    requireCondition(checkpoint.status !== 'APPROVED' && result.checkpointApproved === false, 'EXECUTOR_APPROVAL_SEPARATION')
    return validation
  }
  const snapshot = async (): Promise<ControlledExecutorSummary> => {
    const budget = await owner?.snapshot()
    return frozen({ status: failure ? physicalSends ? 'FAILED' : 'BLOCKED' : 'WAITING_FOR_CHECKPOINT',
      code: failure ?? 'EXECUTOR_TECHNICAL_PASS_PENDING_REVIEW', taskId, runId,
      provider: EXECUTOR_TRIAL_POLICY.provider, model: EXECUTOR_TRIAL_POLICY.model, physicalSends, toolCalls,
      providerAttempts: budget?.executor?.consumed.provider_attempts ?? 0,
      contentValidation: failure && contentValidation === 'PASS' ? 'INCONCLUSIVE' : contentValidation,
      domainStatus: domain?.status, checkpointStatus: contentCheckpoint?.status,
      executorReportedCompletion: issued?.runtimeCompleted === true, provenanceVerified: provenanceVerified && !failure,
      checkpointApproved: false, supervisorApproval: 'NOT_PERFORMED', finalTaskApproved: false,
      monetaryHardCap: 'NOT_ENFORCED', remote: physicalSends ? 'REMOTE_COMPLETION_UNKNOWN' : 'NOT_SENT', budget })
  }
  const run = async (): Promise<ControlledExecutorSummary> => {
    try {
      requireCondition(transport && ['OFFLINE', 'LIVE'].includes(transport.kind), 'EXECUTOR_TRANSPORT_NOT_ENABLED')
      requireCondition(transport.kind !== 'LIVE' || terminalControlled, 'EXECUTOR_LIVE_TERMINAL_REQUIRED')
      const start = clock().getTime()
      requireCondition(Number.isFinite(start), 'EXECUTOR_CLOCK_INVALID')
      deadline = start + EXECUTOR_TRIAL_POLICY.deadlineMs
      elapsedDeadline = performance.now() + EXECUTOR_TRIAL_POLICY.deadlineMs
      deadlineTimer = setTimeout(() => stop('EXECUTOR_DEADLINE_EXCEEDED'), EXECUTOR_TRIAL_POLICY.deadlineMs)
      deadlineTimer.unref()
      authorityTimer = setInterval(() => { try { assertCurrent() } catch { stop('EXECUTOR_AUTHORITY_LOST') } }, 20)
      authorityTimer.unref()
      const context = new RuntimeContextFactory({ namespace: `executor-control-${id}` }).create({ task_id: taskId, run_id: runId,
        session_id: `executor-session-${id}`, agent_id: `executor-control-${id}`, agent_role: 'supervisor' })
      const zero = createBudgetUsage(), executor = createBudgetUsage({ turns: 1, provider_attempts: 2, tool_calls: 1, input_tokens: 8000, output_tokens: 512 })
      owner = StaticTaskBudgetAllocation.create({ supervisorContext: context, executorId: `executor-${id}`, authorizationId: `executor-budget-${id}`,
        issuedAt: new Date(start).toISOString(), deadline: new Date(deadline).toISOString(),
        supervisorAllocation: zero, executorAllocation: executor, taskCap: executor })
      const target = path.resolve(deps.workspaceRoot, 'test/fixtures/supervisor-contract-v1/valid_identity.json')
      const argsSchema = z.object({ path: z.literal(target) }).strict()
      const scope = await FileResourceScope.create({ context, policy_version: 'executor-memory-only', resolution_base: deps.workspaceRoot,
        allowed_roots: [], allowed_files: [target] })
      const tools = new ToolRegistry([{ name: 'read_file', description: 'Read a single in-memory value; no filesystem content is read.',
        inputSchema: { type: 'object', properties: { path: { type: 'string', const: target } }, required: ['path'], additionalProperties: false },
        // FileResourceScope delegates the canonical authorized relative path.
        // The raw response gate above it enforces the disclosed absolute target.
        schema: z.object({ path: z.string().min(1) }).strict(), resource_policy: 'read_existing_file', run: async () => {
          authorize(); requireCondition(domain && toolCalls === 0, 'EXECUTOR_TOOL_LIMIT')
          const identityDigest = sha256Canonical(identity())
          const ledger = await domain.budget.getLedgerSnapshot(); authorize()
          const event = domain.trace.read().filter(e => e.event_type === 'TOOL_CALLED' && e.tool_name === 'read_file').at(-1)
          const reservation = ledger.reservations.filter(r => r.operation.kind === 'TOOL_CALL' && r.operation.tool_name === 'read_file' && r.state === 'RESERVED').at(-1)
          requireCondition(event?.tool_call_id && reservation && event.task_id === taskId && event.run_id === runId
            && event.agent_id === owner!.executorId && event.execution_domain_id === domain.record.execution_domain_id, 'EXECUTOR_TOOL_CORRELATION_MISSING')
          toolCalls++
          const output = deps.memorySource ? await abortable(controller.signal, deps.memorySource) : EXPECTED
          authorize(); requireCondition(typeof output === 'string' && output.length <= 4096, 'EXECUTOR_MEMORY_VALUE_INVALID')
          observation = Object.freeze({ output, callId: event.tool_call_id, traceId: event.event_id,
            reservationId: reservation.reservation_id, ledgerId: ledger.ledger_id, identity: identityDigest })
          return { ok: true, output }
        } }])
      const baseline: SupervisorPlanningInput = { objective: 'Read one authorized in-memory resource and return MEMORY_VALUE_42.',
        requiredConstraints: ['No filesystem content access, writes, shell, network tools, delegation, retries or final self-approval'],
        authorizedTools: ['read_file'], authorizedResources: [{ id: 'memory-resource', target }],
        acceptanceBaseline: [{ id: 'memory-called', type: 'tool_called', target: 'read_file' }], baselineRevision: 1,
        identity: { task_id: taskId, run_id: runId, session_id: context.run.session_id, agent_id: context.identity.agent_id },
        callBudget: { grantId: owner.supervisorGrant.grant_id, grantDigest: budgetGrantDigest(owner.supervisorGrant) }, maxSteps: 1, maxStepAttempts: 1 }
      const envelope = SupervisorPlanEnvelopeSchema.parse({ binding: { identity: baseline.identity, baselineRevision: 1,
        baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints, acceptance: baseline.acceptanceBaseline, revision: 1 }),
        authorityDigest: sha256Canonical({ tools: baseline.authorizedTools, resources: baseline.authorizedResources, maxSteps: 1, maxStepAttempts: 1 }), ...baseline.callBudget },
      plan: { schemaVersion: '1.0', planId: `memory-plan-${id}`, objective: baseline.objective, assumptions: [], constraints: baseline.requiredConstraints,
        successCriteria: baseline.acceptanceBaseline, createdAt: new Date(start).toISOString(), revision: 1,
        steps: [{ id: 'memory', title: 'Read memory', description: 'Call the authorized memory tool exactly once', dependsOn: [], allowedTools: ['read_file'],
          expectedInputs: [target], expectedOutputs: [EXPECTED], successCriteria: [], maxAttempts: 1, optional: false }] },
      stepResources: [{ stepId: 'memory', resourceIds: ['memory-resource'] }] })
      const plan = parsePlannerOutput(JSON.stringify(envelope.plan)).plan
      new PlanValidator({ registeredTools: baseline.authorizedTools, maxSteps: 1 }).validateOrThrow(plan)
      const proposal: Extract<SupervisorPlanningResult, { ok: true }> = { ok: true, ...envelope, plan, semanticReview: 'PENDING_REVIEW', executionAuthorized: false,
        evidence: { purpose: 'INITIAL_PLAN', operationId: `control-plan-${id}`, traceEventIds: [], reservationIds: [], validation: 'PASSED' } }
      bridge = new SupervisorHandoffBridge({ baseline, supervisorContext: context, parentPermission: createPermissionContext({
        agent_id: context.identity.agent_id, agent_role: 'supervisor', allowed_tools: ['read_file'], policy_version: 'executor-control' }),
      parentResourceScope: scope, parentBudgetGrant: owner.supervisorGrant, executorBudgetGrant: owner.executorGrant,
      executorId: owner.executorId, executorModelIdentity: { routing_profile: 'controlled-ark', preferred_target_id: EXECUTOR_TRIAL_POLICY.model },
      mandatoryCheckpoints: ['executor-issued-checkpoint'], checkpointReviewPolicy: [{ checkpointId: 'executor-issued-checkpoint', semanticReview: 'NOT_REQUIRED', adoption: 'HUMAN_REQUIRED' }],
      baseTools: tools, registry: owner.registry, lookupApproval: deps.reviews, clock })
      // createCandidate re-runs the formal Envelope, TaskPlan parser, PlanValidator,
      // authoritative binding and resource checks. No trusted parsed plan is injected.
      const prepared = await bridge.createCandidate(proposal, { handoffId: `executor-handoff-${id}`, assignmentId: `executor-assignment-${id}` })
      requireCondition(prepared.ok, prepared.ok ? '' : prepared.code); candidate = prepared.candidate
      approvalRef = await abortable(controller.signal, () => deps.requestReview(candidate!)); assertCurrent()
      requireCondition(approvalRef, 'EXECUTOR_INDEPENDENT_REVIEW_REQUIRED')
      review = captureTrustedAuthorization(deps.reviews, approvalRef)
      const admitted = await bridge.admitCandidate(candidate, approvalRef)
      requireCondition(admitted.ok, admitted.ok ? '' : admitted.code)
      domain = owner.registry.getByHandoffId(candidate.handoff.handoff_id)
      requireCondition(domain, 'EXECUTOR_DOMAIN_MISSING')
      executionAuthorization = bridge.createExecutionAuthorizationGuard(candidate, approvalRef, domain)
      assertCurrent()
      const fields = { id: `executor-intent-${id}`, taskId, runId, domainId: domain.record.execution_domain_id,
        stepId: 'memory', attemptId, candidate, reviewRef: approvalRef, reviewDigest: sha256Canonical(review.value),
        grantId: owner.executorGrant.grant_id, grantDigest: budgetGrantDigest(owner.executorGrant), policy: EXECUTOR_TRIAL_POLICY,
        tools: ['read_file'], target, deadline: new Date(deadline).toISOString(), transport: transport.kind,
        cancellation: 'STOP_WITHOUT_REPLAY' as const, monetaryHardCap: 'NOT_ENFORCED' as const }
      disclosure = frozen({ ...fields, digest: sha256Canonical(fields) })
      const consentRef = await abortable(controller.signal, () => deps.requestConsent(disclosure!)); assertCurrent()
      requireCondition(consentRef, 'EXECUTOR_CONSENT_REQUIRED')
      consent = captureTrustedAuthorization(deps.consents, consentRef)
      const value = z.object({ id: z.string().min(1), decision: z.literal('APPROVED'), disclosureDigest: z.literal(disclosure.digest),
        expiresAt: z.string().datetime() }).strict().parse(consent.value)
      assertCurrent()
      requireCondition(Date.parse(value.expiresAt) <= deadline && !consumedConsents.has(value.id), 'EXECUTOR_CONSENT_CONSUMED_OR_INVALID')
      // Atomic process-local consume: no callbacks, await, or external mutation here.
      consumedConsents.add(value.id); consumed = true
      let callId: string | undefined
      const fetchFor: typeof fetch = async (url, init) => {
        authorize()
        requireCondition(!init?.signal?.aborted, 'EXECUTOR_FETCH_ABORTED')
        requireCondition(String(url) === EXECUTOR_TRIAL_POLICY.url && init?.method === 'POST' && init.redirect === 'error', 'EXECUTOR_ROUTE_MISMATCH')
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        requireCondition(body.model === EXECUTOR_TRIAL_POLICY.model && body.max_tokens === 256 && !body.stream, 'EXECUTOR_REQUEST_MISMATCH')
        requireCondition(physicalSends < 2, 'EXECUTOR_PHYSICAL_SEND_LIMIT')
        if (physicalSends === 1) {
          requireCondition(observation && toolCalls === 1, 'EXECUTOR_OBSERVATION_REQUIRED_BEFORE_SEND')
          const results = z.array(z.object({ role: z.string(), tool_call_id: z.string().optional(), content: z.unknown().optional() }).passthrough()).parse(body.messages).filter(m => m.role === 'tool')
          requireCondition(results.length === 1 && results[0].tool_call_id === callId && results[0].content === observation.output, 'EXECUTOR_TOOL_RESULT_BINDING')
        }
        const responseController = new AbortController()
        const abort = () => responseController.abort(controller.signal.reason ?? new ResponseGuardError('EXECUTOR_FETCH_ABORTED'))
        controller.signal.addEventListener('abort', abort, { once: true })
        init.signal?.addEventListener('abort', abort, { once: true })
        const timer = setTimeout(() => responseController.abort(new ResponseGuardError('EXECUTOR_RESPONSE_TIMEOUT')), 20000)
        let response: Response | undefined
        try {
          authorize(); responseController.signal.throwIfAborted()
          const pending = Promise.resolve(sendAdmission.dispatch(() => {
            physicalSends = sendAdmission.count()
            return transport.fetch(url, { ...init, redirect: 'error', signal: responseController.signal })
          }))
          void pending.then(late => { if (responseController.signal.aborted) cancelWithoutWaiting(() => late.body?.cancel() ?? Promise.resolve()) }, () => undefined)
          response = await abortable(responseController.signal, () => pending)
          authorize(); requireCondition(response.ok && !response.redirected && (response.status < 300 || response.status >= 400), 'EXECUTOR_HTTP_REJECTED')
          const bytes = await readLimitedBody(response, responseController.signal, authorize)
          const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
          const raw = z.object({ id: z.string().optional(), object: z.string().optional(), created: z.number().optional(), model: z.string().optional(),
            choices: z.array(z.object({ index: z.number().int().optional(), finish_reason: z.string(), logprobs: z.unknown().optional(),
              message: z.object({ role: z.literal('assistant'), content: z.string().nullable().optional(), tool_calls: z.array(z.unknown()).optional(), refusal: z.null().optional() }).strict() }).strict()).length(1),
            usage: z.record(z.string(), z.unknown()), system_fingerprint: z.string().nullable().optional(), service_tier: z.string().optional() }).strict().parse(data)
          requireCondition(raw.model === undefined || raw.model === EXECUTOR_TRIAL_POLICY.model, 'EXECUTOR_RESPONSE_MODEL_MISMATCH')
          const usage = strictUsage(raw, 'executor')
          observedInput += usage.input; observedOutput += usage.output
          requireCondition(usage.output <= EXECUTOR_TRIAL_POLICY.maxTokens
            && observedInput <= EXECUTOR_TRIAL_POLICY.inputTokens && observedOutput <= EXECUTOR_TRIAL_POLICY.outputTokens,
          'EXECUTOR_USAGE_EXCEEDED')
          const choice = raw.choices[0], message = choice.message
          if (physicalSends === 1) {
            requireCondition(choice.finish_reason === 'tool_calls' && !message.content && message.tool_calls?.length === 1, 'EXECUTOR_FIRST_RESPONSE_INVALID')
            const tool = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), type: z.literal('function'),
              function: z.object({ name: z.literal('read_file'), arguments: z.string() }).strict() }).strict().parse(message.tool_calls[0])
            const args = argsSchema.parse(JSON.parse(tool.function.arguments))
            const authorized = await domain!.resource_scope!.authorize(args.path)
            authorize(); requireCondition(authorized.allowed, 'EXECUTOR_RESOURCE_REJECTED'); callId = tool.id
          } else requireCondition(choice.finish_reason === 'stop' && !message.tool_calls?.length && message.content?.trim(), 'EXECUTOR_SECOND_RESPONSE_INVALID')
          authorize(); return new Response(bytes, { status: response.status, headers: response.headers })
        } catch (error) {
          failure ??= error instanceof ResponseGuardError ? error.code : responseController.signal.aborted ? 'EXECUTOR_RESPONSE_TIMEOUT' : 'EXECUTOR_RAW_PROTOCOL_REJECTED'
          responseController.abort()
          if (response?.body && !response.body.locked) cancelWithoutWaiting(() => response!.body!.cancel())
          throw new ResponseGuardError(failure)
        } finally {
          clearTimeout(timer); controller.signal.removeEventListener('abort', abort); init.signal?.removeEventListener('abort', abort)
        }
      }
      const model = { provider_id: EXECUTOR_TRIAL_POLICY.provider, model_id: EXECUTOR_TRIAL_POLICY.model, model_version: 'controlled-unverified' }
      const providers = new ProviderRegistry()
      providers.registerProvider(new OpenAICompatibleProvider(createProviderConfiguration({ provider_id: model.provider_id,
        type: 'openai-compatible', base_url: 'https://ark.cn-beijing.volces.com/api/v3', auth_reference: 'env:EXECUTOR_TRIAL_PRIVATE',
        models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
        options: { stream: false, max_retries: 0, max_output_tokens: 256, request_timeout_ms: 20000, chat_completions_path: '/chat/completions' } }), {
        credentialResolver: () => { authorize(); return transport.readCredential() }, fetchImpl: fetchFor, beforePhysicalAttempt: authorize }))
      const router = new ExplicitModelRouter(providers, { executor: model })
      issued = await new ExecutorSingleStepBridge(bridge, router, { maxModelRounds: 2, maxToolCalls: 1 }).execute({ domain, candidate, approvalRef,
        stepId: 'memory', attemptId, executorId: owner.executorId, budgetGrantId: owner.executorGrant.grant_id, budgetGrantDigest: budgetGrantDigest(owner.executorGrant) })
      assertCurrent(); requireCondition(issued.ok, issued.code)
      const validation = await verifyEvidence(issued); contentValidation = validation.status
      requireCondition(validation.status === 'PASS', 'EXECUTOR_CONTENT_NOT_PASS')
      const budget = await owner.snapshot(); assertCurrent()
      requireCondition(!budget.accountingExceeded.length && !budget.roleAccountingExceeded.executor.length
        && Object.values(budget.reserved).every(v => v === 0), 'EXECUTOR_ACCOUNTING_INCOMPLETE')
    } catch (error) {
      const code = error instanceof ResponseGuardError ? error.code : 'EXECUTOR_CONTROL_REJECTED'
      stop(failure ?? code)
    } finally {
      sealed = true
      if (failure) { clearTimeout(deadlineTimer); clearInterval(authorityTimer) }
    }
    return snapshot()
  }
  return Object.freeze({
    run: () => promise ??= run(),
    cancel: () => { stop('EXECUTOR_CANCELLED'); clearTimeout(deadlineTimer); clearInterval(authorityTimer) },
    disclosure: () => disclosure,
    // Exported results are never authority. Revalidation requires the original
    // issued object, private observation and still-current control records.
    evidence: () => issued,
    verifyEvidence,
    snapshot,
  })
}

/** Trusted host assembly: actual TTY handling is reused from LIVE-A, but its
 * consent records and approval phrase are exclusively for this Executor run.
 * Independent ReviewDecision is still supplied by a separate control authority.
 * No native transport, credential source or executable CLI is installed here.
 */
export function createControlledExecutorTerminalRunner(dependencies: Omit<ControlledExecutorDependencies, 'consents' | 'requestConsent'> & {
  terminalIO: LiveANodeTerminalIO
}) {
  const clock = dependencies.clock ?? (() => new Date())
  let record: ExecutorConsent | undefined, generation = 0, attempted = false
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  const signal = new AbortController()
  const revoke = () => { generation++; record = undefined; clearTimeout(expiryTimer); signal.abort(); runner.cancel(); port.close() }
  const port = createLiveANodeTerminal(dependencies.terminalIO, revoke)
  const lookup: TrustedAuthorizationLookup<ExecutorConsent> = Object.assign(async (ref: string) => record?.id === ref ? record : undefined,
    { readCurrent: (ref: string) => record?.id === ref ? { generation: String(generation), value: record } : undefined })
  const control: ControlledExecutorDependencies = { ...dependencies, consents: lookup, requestConsent: async disclosure => {
    if (attempted) return undefined
    attempted = true
    const expiry = Date.parse(disclosure.deadline)
    expiryTimer = setTimeout(revoke, Math.max(0, expiry - clock().getTime()))
    expiryTimer.unref()
    try {
      requireCondition(await port.open(signal.signal) === 'INTERACTIVE', 'EXECUTOR_INTERACTIVE_APPROVAL_REQUIRED')
      const phrase = `APPROVE EXECUTOR ${disclosure.id} ${randomUUID()}`
      const view = JSON.stringify(disclosure, null, 2).replace(/[^\x20-\x7e\n]/g,
        character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
      const text = `Executor disclosure (JSON escaped view; no truncation)\n${view}\nConfirm once: ${phrase}\n`
      const displayed = await port.present(text, signal.signal)
      requireCondition(displayed.kind === 'DISPLAYED' && displayed.digest === liveADisplayDigest(text)
        && displayed.utf8Bytes === Buffer.byteLength(text), 'EXECUTOR_DISCLOSURE_NOT_DISPLAYED')
      const answer = await port.read(signal.signal)
      requireCondition(answer.kind === 'LINE' && answer.line === phrase && clock().getTime() < expiry, 'EXECUTOR_APPROVAL_NOT_CONFIRMED')
      signal.signal.throwIfAborted()
      record = Object.freeze({ id: `executor-license-${randomUUID()}`, decision: 'APPROVED', disclosureDigest: disclosure.digest, expiresAt: disclosure.deadline })
      generation++
      return record.id
    } finally {
      // Keep cancellation active until the execution promise settles.
      if (!record) { clearTimeout(expiryTimer); port.close() }
    }
  } }
  terminalControlledRoots.add(control)
  const runner = createControlledExecutorRunner(control)
  let execution: ReturnType<typeof runner.run> | undefined
  const run = () => execution ??= runner.run().finally(() => {
    clearTimeout(expiryTimer)
    port.close()
  })
  return Object.freeze({ run, cancel: revoke, snapshot: runner.snapshot,
    disclosure: runner.disclosure, evidence: runner.evidence, verifyEvidence: runner.verifyEvidence })
}
