import { trustedLookup } from './trusted-authorization-fixture.js'
import type { CheckpointReviewPolicy, SupervisorHandoffBridgeOptions } from '../src/multi-agent/supervisor-handoff-bridge.js'
import assert from 'node:assert/strict'
import path from 'node:path'
import { z } from 'zod'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint, type SingleStepRequest, type SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { SupervisorPlanningService, type SupervisorPlanningInput, type SupervisorPlanningResult } from '../src/multi-agent/supervisor-planning-service.js'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, ReviewDecisionSchema, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { RuntimeContextFactory, FileResourceScope, ExecutionDomainRegistry, createBudgetGrant,
  createBudgetUsage, budgetGrantDigest, createPermissionContext, ProviderRegistry, ExplicitModelRouter,
  MockModelProvider, createModelCapability, AgentRuntime, BudgetManager, InMemoryBudgetLedgerStore,
  TraceCollector, createOpenAIResponsesProvider, createProviderConfiguration } from '../src/runtime/index.js'
import { ToolRegistry, type ToolResult } from '../src/tool.js'
import type { AgentStep } from '../src/types.js'
import type { StaticTaskBudgetAllocation } from '../src/multi-agent/static-task-budget-allocation.js'

export const NOW = '2026-10-14T00:00:00Z'
const file = 'test/fixtures/supervisor-contract-v1/valid_identity.json'
const model = { provider_id: 'executor-offline', model_id: 'scripted-executor', model_version: 'offline' }
type Options = { mode?: 'claim' | 'illegal' | 'outside' | 'tool-failure' | 'model-failure' | 'batch' | 'step-tool';
  zeroBudget?: boolean; noCheckpoint?: boolean; unknownCriterion?: boolean; secondFile?: boolean;
  laterAcceptance?: boolean; noUsage?: boolean; revokeDuringModel?: boolean; ambiguousModelFailure?: boolean;
  toolOutput?: string; toolRun?: () => Promise<ToolResult>; reviewPolicy?: CheckpointReviewPolicy['semanticReview'] | 'OMITTED';
  taskBudget?: StaticTaskBudgetAllocation; beforeModelResult?: () => Promise<void>;
  planningMode?: 'single-step' | 'ack' }
function response(step: AgentStep, n: number): AgentStep {
  return { ...step, usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'offline-scripted' },
    provider_telemetry: { logical_request_id: `logical-offline-${n}`, stream: false,
      physical_attempts: [{ physical_attempt_id: `physical-offline-${n}`, attempt_number: 1,
        started_at: NOW, completed_at: NOW, outcome: 'SUCCEEDED', status: 200, request_id: `request-offline-${n}` }],
      finish_reason: 'stop', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'offline-scripted' } } }
}
export async function setup(options: Options = {}) {
  const context = options.taskBudget?.supervisorContext ?? new RuntimeContextFactory({ namespace: 'executor-step-offline' }).create({
    task_id: 'task-step', run_id: 'run-step', session_id: 'session-step', agent_id: 'supervisor-step', agent_role: 'supervisor' })
  const limits = { max_turns: 4, max_tool_calls: 4, max_input_tokens: 20000, max_output_tokens: 2000,
    max_provider_attempts: 4, max_agent_attempts: 4, max_revisions: 4 }
  const rootLimits = { ...limits, max_turns: 20, max_tool_calls: 20, max_input_tokens: 100000, max_output_tokens: 10000,
    max_provider_attempts: 20, max_agent_attempts: 20, max_revisions: 20 }
  const parent = options.taskBudget?.supervisorGrant ?? createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'grant-step-parent',
    root_grant_id: 'grant-step-root', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: NOW, allocated_before: createBudgetUsage(), root_limits: rootLimits, limits })
  const child = options.taskBudget?.executorGrant ?? createBudgetGrant({ ...parent, grant_id: 'grant-step-executor', scope: 'REVISION_EXECUTION', revision_no: 1,
    parent_grant_id: parent.grant_id, parent_usage_ack_id: 'ack-step-parent', allocation_sequence: 1,
    allocated_before: budgetAllocationForLimits(parent), limits: { ...limits, max_turns: options.zeroBudget ? 0 : 4 } })
  const targets = [file, ...(options.secondFile ? ['test/fixtures/supervisor-contract-v1/valid_budget_grant.json'] : [])]
  const baseline: SupervisorPlanningInput = { objective: 'Inspect approved data using the authorized memory tool',
    requiredConstraints: ['No writes or network'], authorizedTools: ['read_file', 'list_files'],
    authorizedResources: targets.map((target, i) => ({ id: `resource-${i}`, target })),
    acceptanceBaseline: [{ id: 'task-read', type: 'tool_called', target: 'read_file' },
      ...(options.laterAcceptance ? [{ id: 'task-later', type: 'tool_called' as const, target: 'list_files' }] : [])], baselineRevision: 1,
    identity: { task_id: context.run.task_id, run_id: context.run.run_id, session_id: context.run.session_id, agent_id: context.identity.agent_id },
    callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) }, maxSteps: 2, maxStepAttempts: 1 }
  let proposal: Extract<SupervisorPlanningResult, { ok: true }> = { ok: true,
    plan: { schemaVersion: '1.0', planId: 'plan-step', objective: baseline.objective, assumptions: [],
      constraints: baseline.requiredConstraints, successCriteria: baseline.acceptanceBaseline,
      steps: [{ id: 'A', title: 'Read memory result', description: 'Run the authorized read tool once', dependsOn: [],
        allowedTools: ['read_file'], expectedInputs: ['approved data'], expectedOutputs: ['bounded tool result'],
        successCriteria: [{ id: 'step-read', type: options.unknownCriterion ? 'custom_evaluator' : 'tool_called', target: 'read_file' }],
        maxAttempts: 1, optional: false },
      { id: 'B', title: 'Later step', description: 'Must not execute automatically', dependsOn: ['A'],
        allowedTools: ['list_files'], expectedInputs: [], expectedOutputs: ['later output'],
        successCriteria: [{ id: 'step-list', type: 'tool_called', target: 'list_files' }], maxAttempts: 1, optional: false }],
      createdAt: NOW, revision: 1 },
    binding: { identity: baseline.identity, baselineRevision: 1,
      baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints,
        acceptance: baseline.acceptanceBaseline, revision: baseline.baselineRevision }),
      authorityDigest: sha256Canonical({ tools: baseline.authorizedTools, resources: baseline.authorizedResources,
        maxSteps: baseline.maxSteps, maxStepAttempts: baseline.maxStepAttempts }), grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) },
    stepResources: [{ stepId: 'A', resourceIds: ['resource-0'] }, { stepId: 'B', resourceIds: options.secondFile ? ['resource-1'] : [] }],
    semanticReview: 'PENDING_REVIEW', executionAuthorized: false,
    evidence: { purpose: 'INITIAL_PLAN', operationId: 'fixture-step-plan', traceEventIds: [], reservationIds: [], validation: 'PASSED' } }
  let planningCalls = 0
  let planningTrace: TraceCollector | undefined
  if (options.planningMode) {
    baseline.objective = 'Read the approved memory resource once and return MEMORY_VALUE_42'
    baseline.maxSteps = 1
    baseline.authorizedTools = ['read_file']
    proposal.plan.steps = [proposal.plan.steps[0]]
    proposal.plan.steps[0].expectedOutputs = ['MEMORY_VALUE_42']
    proposal = { ...proposal, stepResources: [proposal.stepResources[0]] }
    if (options.planningMode === 'ack') {
      baseline.objective = 'Propose one text-only acknowledgement step; do not execute it'
      baseline.requiredConstraints = ['No tools, file access, delegation, execution or additional requests']
      baseline.authorizedTools = []
      baseline.authorizedResources = []
      baseline.acceptanceBaseline = [{ id: 'ack', type: 'text_contains', expected: 'ACK' }]
      proposal.plan.steps = [{ id: 'A', title: 'Acknowledge', description: 'ACK', dependsOn: [],
        allowedTools: ['none'], expectedInputs: [], expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }]
      proposal = { ...proposal, stepResources: [{ stepId: 'A', resourceIds: [] }] }
    }
    proposal.plan.objective = baseline.objective
    proposal.plan.constraints = baseline.requiredConstraints
    proposal.plan.successCriteria = baseline.acceptanceBaseline
    const supervisorModel = { provider_id: 'supervisor-memory', model_id: 'offline-responses', model_version: 'offline' }
    const providers = new ProviderRegistry()
    providers.registerProvider(createOpenAIResponsesProvider(createProviderConfiguration({
      provider_id: supervisorModel.provider_id, type: 'openai-responses', base_url: 'https://offline.invalid/v1',
      auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY', models: [{ identity: supervisorModel,
        capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
      options: { max_retries: 0, max_output_tokens: 2048 },
    }), { credentialResolver: () => 'SIMULATED_ONLY', fetchImpl: async (_url, init) => {
      planningCalls++
      const body: unknown = JSON.parse(String(init?.body))
      const request = z.object({ input: z.array(z.object({ role: z.string(), content: z.string() })) }).parse(body)
      const user = request.input.find(message => message.role === 'user')!
      const contract = z.object({ binding: z.unknown() }).parse(JSON.parse(user.content))
      return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify({ binding: contract.binding, plan: proposal.plan, stepResources: proposal.stepResources }) }] }],
        usage: { input_tokens: 30, output_tokens: 40, total_tokens: 70 } }), { status: 200, headers: { 'content-type': 'application/json' } })
    } }))
    planningTrace = new TraceCollector(context.run)
    const budget = options.taskBudget ? undefined
      : await BudgetManager.create({ context, trace: planningTrace, store: new InMemoryBudgetLedgerStore(), budget_grant: parent })
    const planningRouter = new ExplicitModelRouter(providers, { supervisor: supervisorModel })
    const runtime = options.taskBudget ? await options.taskBudget.supervisorRuntime(planningRouter)
      : new AgentRuntime(context, undefined, planningTrace, budget, planningRouter)
    planningTrace = runtime.trace
    const validated = await new SupervisorPlanningService(runtime).createPlan(baseline)
    assert.ok(validated.ok, JSON.stringify(validated))
    proposal = validated
  }
  const calls = { read: 0, list: 0 }
  // Private control observation: captured inside the real authorized tool body,
  // never reconstructed from caller-owned exported evidence.
  type Observation = Readonly<{ output: string; ok: boolean; callId: string; traceId: string;
    reservationId: string; ledgerId: string; contextDigest: string }>
  const observations: Observation[] = []
  const executionIdentity = () => ({ domainId: domain.record.execution_domain_id, taskId: domain.context.run.task_id,
    runId: domain.context.run.run_id, executorId: domain.context.identity.agent_id,
    domainAttemptId: domain.record.execution_attempt_id, stepId: request.stepId, attemptId: request.attemptId,
    planDigest: candidate.planDigest, planRevision: candidate.planRevision, handoffDigest: domain.handoff.contract_digest,
    handoffRevision: domain.handoff.handoff_revision, grantId: child.grant_id, grantDigest: budgetGrantDigest(child) })
  const tools = new ToolRegistry([
    { name: 'read_file', description: 'Pure memory tool, no file content reads', inputSchema: { type: 'object' },
      schema: z.object({ path: z.string() }), resource_policy: 'read_existing_file',
      run: async () => {
        calls.read++
        const identity = executionIdentity()
        const ledger = await domain.budget.getLedgerSnapshot()
        const started = domain.trace.read().filter(event => event.event_type === 'TOOL_CALLED' && event.tool_name === 'read_file').at(-1)
        const reservation = ledger.reservations.filter(item => item.operation.kind === 'TOOL_CALL'
          && item.operation.tool_name === 'read_file' && item.state === 'RESERVED').at(-1)
        const result = options.toolRun ? await options.toolRun() : { ok: options.mode !== 'tool-failure',
          output: options.mode === 'tool-failure' ? 'MEMORY_TOOL_FAILED' : options.toolOutput ?? 'MEMORY_VALUE_42' }
        // Missing formal correlation leaves no usable observation, even if the tool returned.
        if (started?.tool_call_id && reservation) {
          assert.equal(started.task_id, identity.taskId)
          assert.equal(started.run_id, identity.runId)
          assert.equal(started.agent_id, identity.executorId)
          assert.equal(started.execution_domain_id, identity.domainId)
          observations.push(Object.freeze({ output: result.output, ok: result.ok, callId: started.tool_call_id,
            traceId: started.event_id, reservationId: reservation.reservation_id, ledgerId: ledger.ledger_id,
            contextDigest: sha256Canonical(identity) }))
        }
        // Copy primitives before returning; a mutable ToolResult alias cannot rewrite the observation.
        return { ...result }
      } },
    { name: 'list_files', description: 'Pure memory tool for a later step', inputSchema: { type: 'object' }, schema: z.object({}),
      run: async () => { calls.list++; return { ok: true, output: 'LATER_STEP_MUST_NOT_RUN' } } },
  ])
  const scope = await FileResourceScope.create({ context, policy_version: 'fixture-resources', resolution_base: process.cwd(),
    allowed_roots: [], allowed_files: targets.map(target => path.resolve(target)) })
  const registry = options.taskBudget?.registry ?? new ExecutionDomainRegistry()
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  const approvalLookup = trustedLookup(approvals)
  const handoffOptions: SupervisorHandoffBridgeOptions = { baseline, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['read_file', 'list_files'], policy_version: 'step-control' }), parentResourceScope: scope,
    parentBudgetGrant: parent, executorBudgetGrant: child, executorId: options.taskBudget?.executorId ?? 'executor-step',
    executorModelIdentity: { routing_profile: 'offline-executor' }, mandatoryCheckpoints: options.noCheckpoint ? [] : ['checkpoint-step-final'],
    checkpointReviewPolicy: options.reviewPolicy === 'OMITTED' || options.noCheckpoint ? [] : [{ checkpointId: 'checkpoint-step-final', semanticReview: options.reviewPolicy ?? 'NOT_REQUIRED' }],
    baseTools: tools, registry, lookupApproval: approvalLookup, clock: () => new Date(NOW) }
  const handoffBridge = new SupervisorHandoffBridge(handoffOptions)
  const prepared = await handoffBridge.createCandidate(proposal, { handoffId: 'handoff-step', assignmentId: 'assignment-step' })
  assert.ok(prepared.ok)
  const candidate = prepared.candidate
  const approvalRef = 'approval-step'
  const decision: ReviewDecision = {
    schema_version: INTEGRATION_SCHEMA_VERSION, review_id: approvalRef, request_id: candidate.approvalRequestId,
    task_id: context.run.task_id, run_id: context.run.run_id, revision_no: 1, review_stage: 'REVISION_REVIEW',
    idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, 1, 'REVISION_REVIEW'),
    decision: 'APPROVED', summary: 'Trusted offline approval', decided_at: NOW }
  ReviewDecisionSchema.parse(decision)
  approvals.set(approvalRef, { expiresAt: '2026-10-14T01:00:00Z', decision })
  assert.ok((await handoffBridge.admitCandidate(candidate, approvalRef)).ok)
  const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
  let first: AgentStep = { type: 'tool_calls', calls: [{ id: 'call-offline-1', toolName: 'read_file', input: { path: file } }] }
  if (options.mode === 'claim') first = { type: 'assistant', content: 'All work completed!', kind: 'final' }
  if (options.mode === 'illegal') first = { type: 'tool_calls', calls: [{ id: 'illegal-call', toolName: 'run_command', input: {} }] }
  if (options.mode === 'step-tool') first = { type: 'tool_calls', calls: [{ id: 'later-tool', toolName: 'list_files', input: {} }] }
  if (options.mode === 'outside') first = { type: 'tool_calls', calls: [{ id: 'outside-call', toolName: 'read_file', input: { path: options.secondFile ? targets[1] : 'package.json' } }] }
  if (options.mode === 'batch') first = { type: 'tool_calls', calls: [
    { id: 'batch-1', toolName: 'read_file', input: { path: file } }, { id: 'batch-2', toolName: 'read_file', input: { path: file } }] }
  class ExecutionFixtureProvider extends MockModelProvider {
    override async request(request: Parameters<MockModelProvider['request']>[0]): Promise<AgentStep> {
      const step = await super.request(request)
      if (options.beforeModelResult) await options.beforeModelResult()
      if (options.revokeDuringModel) approvals.clear()
      if (options.ambiguousModelFailure) throw new Error('OFFLINE_UNKNOWN_PROVIDER_OUTCOME')
      if (options.noUsage) { delete step.usage; delete step.provider_telemetry }
      return step
    }
  }
  const provider = new ExecutionFixtureProvider({ provider_id: model.provider_id,
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
    responses: [response(first, 1), response({ type: 'assistant', content: 'Finished only step A', kind: 'final' }, 2)],
    ...(options.mode === 'model-failure' ? { dispatch_failure: 'OFFLINE_DEFINITIVE_FAILURE' } : {}) })
  const providerRegistry = new ProviderRegistry(); providerRegistry.registerProvider(provider)
  const router = new ExplicitModelRouter(providerRegistry, { executor: model })
  const bridge = new ExecutorSingleStepBridge(handoffBridge, router)
  const request: SingleStepRequest = { domain, candidate, approvalRef, stepId: 'A', attemptId: 'attempt-step-A',
    executorId: domain.context.identity.agent_id, budgetGrantId: child.grant_id, budgetGrantDigest: budgetGrantDigest(child) }
  Object.freeze(request)
  const identityDigest = sha256Canonical(executionIdentity())
  const trustedMemoryObservation = async (result: SingleStepResult) => {
    assert.equal(sha256Canonical(executionIdentity()), identityDigest, 'Execution context changed')
    assert.ok(getSingleStepCheckpoint(result, domain, candidate.handoff.mandatory_checkpoints[0]), 'Result not issued for this Domain')
    assert.equal(result.runtimeCompleted, true, 'Execution incomplete')
    assert.equal(result.executionFact, 'EXECUTED', 'Original body execution not confirmed')
    assert.equal(result.executionOutcome, 'RETURNED', 'Tool outcome is uncertain')
    assert.equal(result.evidenceComplete, true, 'Evidence incomplete')
    assert.equal(domain.status, 'WAITING_FOR_CHECKPOINT', 'Execution not eligible for content review')
    assert.equal(domain.trace.health().incomplete, false)
    const evidence = result.evidence
    assert.ok(evidence)
    const expected = executionIdentity()
    for (const field of ['taskId', 'runId', 'executorId', 'domainAttemptId', 'stepId', 'attemptId',
      'planDigest', 'planRevision', 'handoffDigest', 'handoffRevision'] as const) assert.equal(evidence[field], expected[field])
    assert.equal(sha256Canonical(candidate.plan), candidate.planDigest)
    assert.equal(observations.length, 1, 'Exactly one trusted observation required')
    const observation = observations[0]
    assert.equal(observation.contextDigest, identityDigest)
    assert.equal(observation.ok, true, 'Tool did not succeed')
    assert.equal(evidence.tools.length, observations.length)
    assert.deepEqual(evidence.tools[0], { callId: observation.callId, name: 'read_file', ok: observation.ok,
      output: observation.output, outputDigest: sha256Canonical(observation.output),
      executionFact: 'EXECUTED', executionOutcome: 'RETURNED' })
    const trace = domain.trace.read()
    assert.ok(evidence.traceEventIds.includes(observation.traceId))
    // Budget events carry run identity but may omit Domain metadata.
    assert.equal(evidence.traceEventIds.every(id => trace.some(event => event.event_id === id
      && event.task_id === expected.taskId && event.run_id === expected.runId
      && (!event.execution_domain_id || event.execution_domain_id === expected.domainId))), true, 'Trace ownership mismatch')
    assert.ok(trace.some(event => event.event_type === 'TOOL_COMPLETED' && event.tool_call_id === observation.callId
      && event.status === 'SUCCEEDED' && event.task_id === expected.taskId && event.agent_id === expected.executorId
      && evidence.traceEventIds.includes(event.event_id) && event.execution_domain_id === expected.domainId))
    const ledger = await domain.budget.getLedgerSnapshot()
    assert.equal(evidence.ledgerId, ledger.ledger_id)
    assert.equal(observation.ledgerId, ledger.ledger_id)
    assert.equal(ledger.task_id, expected.taskId)
    assert.equal(ledger.run_id, expected.runId)
    assert.equal(ledger.agent_id, expected.executorId)
    assert.equal(ledger.grant_id, expected.grantId)
    assert.equal(ledger.grant_digest, expected.grantDigest)
    assert.ok(evidence.reservationIds.includes(observation.reservationId))
    assert.deepEqual(evidence.budgetReservations.map(item => item.reservation_id), evidence.reservationIds)
    for (const item of evidence.budgetReservations) {
      assert.deepEqual(item, ledger.reservations.find(record => record.reservation_id === item.reservation_id))
      assert.notEqual(item.state, 'RESERVED')
    }
    assert.equal(ledger.reservations.find(item => item.reservation_id === observation.reservationId)?.state, 'COMMITTED')
    return observation
  }
  return { bridge, request, provider, calls, approvals, domain, handoffBridge, candidate, router,
    registry, context, parent, child, scope, tools, approvalLookup, proposal, baseline, planningCalls, planningTrace, handoffOptions,
    trustedMemoryObservation }
}
