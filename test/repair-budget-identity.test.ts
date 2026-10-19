import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { ControlledRepairCoordinator, createRepairWorkflowAttempt } from '../src/multi-agent/controlled-repair-coordinator.js'
import { ExecutorSingleStepBridge } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import type { SupervisorPlanningInput, SupervisorPlanningResult } from '../src/multi-agent/supervisor-planning-service.js'
import { BudgetManager, ExecutionDomainRegistry, ExplicitModelRouter, InMemoryBudgetLedgerStore,
  ProviderRegistry, RuntimeContextFactory, TraceCollector, budgetGrantDigest, createAgentContext,
  createBudgetGrant, createBudgetUsage, createPermissionContext, type AgentContext } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

const now = new Date().toISOString()
async function fixture() {
  const context = new RuntimeContextFactory({ namespace: 'repair-budget-identity' }).create({
    task_id: 'identity-task', run_id: 'identity-run', session_id: 'identity-session',
    agent_id: 'identity-supervisor', agent_role: 'supervisor' })
  const limits = { max_turns: 3, max_tool_calls: 0, max_input_tokens: 100, max_output_tokens: 100,
    max_provider_attempts: 3, max_agent_attempts: 3, max_revisions: 3 }
  const rootLimits = { max_turns: 12, max_tool_calls: 0, max_input_tokens: 400, max_output_tokens: 400,
    max_provider_attempts: 12, max_agent_attempts: 12, max_revisions: 12 }
  const parent = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'identity-control',
    root_grant_id: 'identity-root', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: now, allocated_before: createBudgetUsage(), limits, root_limits: rootLimits })
  const child = createBudgetGrant({ ...parent, grant_id: 'identity-execution', scope: 'REVISION_EXECUTION',
    revision_no: 1, parent_grant_id: parent.grant_id, parent_usage_ack_id: 'identity-ack',
    allocation_sequence: 1, allocated_before: budgetAllocationForLimits(parent) })
  const controlBudget = await BudgetManager.create({ context, budget_grant: parent,
    store: new InMemoryBudgetLedgerStore(), trace: new TraceCollector(context.run) })
  const baseline: SupervisorPlanningInput = { objective: 'Two proposal-only controlled steps', requiredConstraints: ['No tools'],
    authorizedTools: [], authorizedResources: [], acceptanceBaseline: [{ id: 'final', type: 'custom_evaluator' }],
    baselineRevision: 0, identity: { task_id: context.run.task_id, run_id: context.run.run_id,
      session_id: context.run.session_id, agent_id: context.identity.agent_id },
    callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) }, maxSteps: 2, maxStepAttempts: 1 }
  const proposal: Extract<SupervisorPlanningResult, { ok: true }> = {
    ok: true, plan: { schemaVersion: '1.0', planId: 'identity-plan', objective: baseline.objective,
      assumptions: [], constraints: baseline.requiredConstraints, successCriteria: baseline.acceptanceBaseline,
      steps: ['A', 'B'].map(id => ({ id, title: id, description: 'No tools', dependsOn: id === 'A' ? [] : ['A'],
        allowedTools: ['none'], expectedInputs: [], expectedOutputs: ['proposal'], successCriteria: [],
        maxAttempts: 1, optional: false })), createdAt: now, revision: 0 },
    binding: { identity: baseline.identity, baselineRevision: 0,
      baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints,
        acceptance: baseline.acceptanceBaseline, revision: 0 }),
      authorityDigest: sha256Canonical({ tools: [], resources: [], maxSteps: 2, maxStepAttempts: 1 }),
      grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) },
    stepResources: [{ stepId: 'A', resourceIds: [] }, { stepId: 'B', resourceIds: [] }],
    semanticReview: 'PENDING_REVIEW', executionAuthorized: false,
    evidence: { purpose: 'INITIAL_PLAN', operationId: 'identity-proposal', traceEventIds: [], reservationIds: [], validation: 'PASSED' } }
  const registry = new ExecutionDomainRegistry()
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  const authorization = new SupervisorHandoffBridge({ baseline, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: [], policy_version: 'identity-control' }), parentBudgetGrant: parent, executorBudgetGrant: child,
    executorId: 'identity-executor', executorModelIdentity: { routing_profile: 'offline-only' },
    mandatoryCheckpoints: ['identity-A', 'identity-B', 'identity-final'],
    checkpointReviewPolicy: ['identity-A', 'identity-B', 'identity-final'].map(checkpointId => ({ checkpointId, semanticReview: 'NOT_REQUIRED' })),
    workflow: { stepCheckpoints: { A: 'identity-A', B: 'identity-B' }, finalCheckpointId: 'identity-final' },
    baseTools: new ToolRegistry([]), registry, lookupApproval: trustedLookup(approvals), clock: () => new Date(now) })
  const prepared = await authorization.createCandidate(proposal, { handoffId: 'identity-handoff', assignmentId: 'identity-assignment' })
  assert.ok(prepared.ok, JSON.stringify(prepared))
  const candidate = prepared.candidate, approvalRef = 'identity-approval'
  approvals.set(approvalRef, { decision: { schema_version: INTEGRATION_SCHEMA_VERSION, review_id: approvalRef,
    request_id: candidate.approvalRequestId, task_id: context.run.task_id, run_id: context.run.run_id,
    revision_no: 0, review_stage: 'EXECUTION_REVIEW', idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, 0, 'EXECUTION_REVIEW'),
    decision: 'APPROVED', summary: 'Independent construction-only fixture', decided_at: now },
  expiresAt: new Date(Date.now() + 60_000).toISOString() })
  const admitted = await authorization.admitCandidate(candidate, approvalRef)
  assert.ok(admitted.ok, JSON.stringify(admitted))
  const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
  const bridge = new ExecutorSingleStepBridge(authorization, new ExplicitModelRouter(new ProviderRegistry(), {}))
  const initial = createRepairWorkflowAttempt({ bridge, authorization, request: { domain, candidate, approvalRef,
    executorId: domain.context.identity.agent_id, budgetGrantId: child.grant_id, budgetGrantDigest: budgetGrantDigest(child),
    attempts: { A: 'identity-attempt-A', B: 'identity-attempt-B' } } })
  const advisoryCalls = { repair: 0, supervisor: 0, revision: 0 }
  const options = { maxExecutorAttempts: 2, maxSupervisorAttempts: 1, budgetLineage: [parent, child], controlBudget,
    repairSource: { decide: async () => { advisoryCalls.repair++; return { action: 'STOP' as const } } },
    supervisorSource: { diagnose: async () => { advisoryCalls.supervisor++; return { action: 'STOP' as const } } },
    prepareRevision: async () => { advisoryCalls.revision++; return undefined } }
  return { context, parent, domain, initial, options, advisoryCalls }
}

describe('Repair control budget identity binding', () => {
  for (const [name, change] of [
    ['agent identity', (context: AgentContext) => ({ ...context, identity: { ...context.identity, agent_id: 'other-supervisor' } })],
    ['session identity', (context: AgentContext) => ({ ...context, run: { ...context.run, session_id: 'other-session' } })],
    ['executor role', (context: AgentContext) => ({ ...context, identity: { ...context.identity, agent_role: 'executor' as const } })],
  ] as const) it(`rejects same task/run/grant with mismatched ${name} before any repair side effect`, async () => {
    const app = await fixture()
    const wrongContext = createAgentContext(change(app.context))
    const wrongBudget = await BudgetManager.create({ context: wrongContext, budget_grant: app.parent,
      store: new InMemoryBudgetLedgerStore(), trace: new TraceCollector(wrongContext.run) })
    assert.equal(budgetGrantDigest(wrongBudget.grant), budgetGrantDigest(app.options.controlBudget.grant))
    const prior = await app.options.controlBudget.getLedgerSnapshot()
    assert.throws(() => new ControlledRepairCoordinator(app.initial, { ...app.options, controlBudget: wrongBudget }),
      /REPAIR_CONTROL_BUDGET_IDENTITY_MISMATCH/)
    assert.deepEqual(app.advisoryCalls, { repair: 0, supervisor: 0, revision: 0 })
    assert.equal(app.initial.coordinator.readCurrent().status, 'created')
    assert.equal(app.domain.status, 'ADMITTED')
    assert.deepEqual(await app.options.controlBudget.getLedgerSnapshot(), prior)
    assert.equal((await wrongBudget.getLedgerSnapshot()).reservations.length, 0)
    assert.equal(app.domain.trace.read().filter(event => event.event_type === 'MODEL_REQUESTED' || event.event_type === 'TOOL_CALLED').length, 0)
    const valid = new ControlledRepairCoordinator(app.initial, app.options)
    assert.equal(valid.readCurrent().state, 'EXECUTING')
  })

  it('accepts the original Supervisor context and grant without budget settlement or execution', async () => {
    const app = await fixture(), prior = await app.options.controlBudget.getLedgerSnapshot()
    const coordinator = new ControlledRepairCoordinator(app.initial, app.options)
    assert.equal(coordinator.readCurrent().current.status, 'created')
    assert.equal(coordinator.readCurrent().executorAttempts, 1)
    assert.deepEqual(coordinator.readCurrent(), coordinator.readCurrent())
    assert.deepEqual(await app.options.controlBudget.getLedgerSnapshot(), prior)
    assert.deepEqual(app.advisoryCalls, { repair: 0, supervisor: 0, revision: 0 })
    assert.equal(app.domain.trace.read().filter(event => event.event_type === 'MODEL_REQUESTED' || event.event_type === 'TOOL_CALLED').length, 0)
    console.log('P0_C_BUDGET_IDENTITY_METRICS=' + JSON.stringify({ scenarios: 4, realToolCalls: 0, mockProviderRequests: 0,
      realProviderRequests: 0, proxyRequests: 0, budgetSettlements: 0 }))
  })
})
