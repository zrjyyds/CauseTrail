import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits } from '../src/integration/supervisor-contract-v1/semantics.js'
import { SupervisorPlanningService, type RepairPlanningContext, type SupervisorPlanBinding,
  type SupervisorPlanningInput } from '../src/multi-agent/supervisor-planning-service.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry,
  RuntimeContextFactory, TraceCollector, budgetGrantDigest, createBudgetGrant, createBudgetUsage,
  createEnvironmentCredentialResolver, createModelCapability, createOpenAIResponsesProvider,
  createProviderConfiguration, type BudgetGrant } from '../src/runtime/index.js'

type PlanningRequest = { purpose: string; task: SupervisorPlanningInput; binding: SupervisorPlanBinding;
  repairContext?: RepairPlanningContext; requiredPlanRevision?: number }

async function setupAllocationPlanning(options: { exhausted?: boolean; outputRevision?: number } = {}) {
  const context = new RuntimeContextFactory({ namespace: 'dual-repair-planning' }).create({
    task_id: 'dual-repair-task', run_id: 'dual-repair-run', session_id: 'dual-repair-session',
    agent_id: 'dual-repair-supervisor', agent_role: 'supervisor' })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: options.exhausted ? 0 : 8, max_tool_calls: 0, max_input_tokens: 100000,
    max_output_tokens: 10000, max_provider_attempts: 8, max_agent_attempts: 0, max_revisions: 8 }
  const rootLimits = { max_turns: 32, max_tool_calls: 8, max_input_tokens: 400000,
    max_output_tokens: 40000, max_provider_attempts: 32, max_agent_attempts: 8, max_revisions: 32 }
  const root = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'dual-control-grant',
    root_grant_id: 'dual-task-root', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: new Date().toISOString(), allocated_before: createBudgetUsage(), limits, root_limits: rootLimits })
  const child = createBudgetGrant({ ...root, grant_id: 'dual-first-attempt-grant', parent_grant_id: root.grant_id,
    parent_usage_ack_id: 'dual-first-attempt-allocation', scope: 'REVISION_EXECUTION', revision_no: 1,
    allocation_sequence: 1, allocated_before: budgetAllocationForLimits(root),
    limits: { ...limits, max_turns: 8, max_tool_calls: 2, max_agent_attempts: 2 } })
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: root })
  const input: SupervisorPlanningInput = { objective: 'Repair the isolated approved source', requiredConstraints: ['No network'],
    authorizedTools: [], authorizedResources: [], acceptanceBaseline: [{ id: 'verified', type: 'custom_evaluator' }],
    baselineRevision: 2, identity: { task_id: context.run.task_id, run_id: context.run.run_id,
      session_id: context.run.session_id, agent_id: context.identity.agent_id },
    callBudget: { grantId: child.grant_id, grantDigest: budgetGrantDigest(child) }, maxSteps: 1, maxStepAttempts: 1 }
  const repairContext: RepairPlanningContext = { taskId: context.run.task_id, runId: context.run.run_id,
    previousPlanDigest: 'a'.repeat(64), previousPlanRevision: 1, failedAttemptIds: ['first-failed-attempt'],
    failureEvidenceDigests: ['b'.repeat(64)], traceEventIds: ['failed-coding-test'],
    remainingBudgetDigest: 'c'.repeat(64), classification: 'CODING_TEST_FAILED' }
  const calls: PlanningRequest[] = []
  const model = { provider_id: 'dual-supervisor-responses', model_id: 'gpt-6.1-sol', model_version: 'offline-protocol-only' }
  const registry = new ProviderRegistry()
  registry.registerProvider(createOpenAIResponsesProvider(createProviderConfiguration({
    provider_id: model.provider_id, type: 'openai-responses', base_url: 'https://offline.invalid/v1',
    auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY', models: [{ identity: model,
      capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
    options: { max_retries: 0, max_output_tokens: 2000 },
  }), { credentialResolver: createEnvironmentCredentialResolver({ MINICODE_SUPERVISOR_API_KEY: 'OFFLINE_SENTINEL' }),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: Array<{ role: string; content: string | Array<{ text: string }> }> }
      const user = body.input.find(item => item.role === 'user')!
      const request = JSON.parse(typeof user.content === 'string' ? user.content : user.content[0].text) as PlanningRequest
      calls.push(request)
      const plan = { schemaVersion: '1.0', planId: 'dual-repair-plan', objective: request.task.objective,
        assumptions: [], constraints: request.task.requiredConstraints, successCriteria: request.task.acceptanceBaseline,
        steps: [{ id: 'repair', title: 'Propose approved repair', description: 'Proposal only', dependsOn: [],
          allowedTools: ['none'], expectedInputs: [], expectedOutputs: [], successCriteria: [], maxAttempts: 1, optional: false }],
        createdAt: new Date().toISOString(), revision: options.outputRevision ?? request.requiredPlanRevision }
      return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify({ binding: request.binding, plan,
          stepResources: [{ stepId: 'repair', resourceIds: [] }] }) }] }],
      usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 } }), { status: 200 })
    } }))
  const runtime = new AgentRuntime(context, undefined, trace, budget, new ExplicitModelRouter(registry, { supervisor: model }))
  return { service: new SupervisorPlanningService(runtime), budget, trace, input, repairContext, root, child, calls }
}

describe('Dual-model repair planning preserves the original control ledger across allocation revisions', () => {
  it('binds a validated repair proposal to the current execution allocation while charging the original control grant', async () => {
    const app = await setupAllocationPlanning()
    const before = await app.budget.getLedgerSnapshot()
    const result = await app.service.createRepairPlan(app.input, app.repairContext, { budgetLineage: [app.root, app.child] })
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.plan.revision, 2)
    assert.equal(result.binding.grantId, app.child.grant_id)
    assert.equal(result.binding.grantDigest, budgetGrantDigest(app.child))
    assert.equal(result.executionAuthorized, false)
    assert.equal(result.evidence.purpose, 'REPAIR_REPLAN')
    assert.deepEqual(result.evidence.repairContext, app.repairContext)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.ledger_id, before.ledger_id)
    assert.equal(ledger.grant_id, app.root.grant_id)
    assert.equal(ledger.grant_digest, budgetGrantDigest(app.root))
    assert.equal(ledger.reservations.length, 1)
    assert.equal(ledger.reservations[0].state, 'COMMITTED')
    assert.equal(ledger.consumed.turns, 1)
    assert.equal(ledger.consumed.provider_attempts, 1)
    assert.equal(ledger.consumed.input_tokens, 7)
    assert.equal(ledger.consumed.output_tokens, 5)
    assert.equal(ledger.consumed.tool_calls, 0)
    assert.equal(result.evidence.ledgerId, ledger.ledger_id)
    assert.deepEqual(result.evidence.reservationIds, [ledger.reservations[0].reservation_id])
    assert.equal(app.calls.length, 1)
    assert.equal(app.calls[0].purpose, 'REPAIR_REPLAN')
    assert.equal(app.calls[0].requiredPlanRevision, 2)
    assert.equal(app.trace.read().filter(event => event.event_type === 'TOOL_CALLED').length, 0)
  })

  const invalidLineages: Array<[string, (root: BudgetGrant, child: BudgetGrant) => BudgetGrant[]]> = [
    ['empty lineage', () => []],
    ['missing root', (_root, child) => [child]],
    ['forged root budget', (root, child) => [{ ...root, limits: { ...root.limits, max_turns: 9 } }, child]],
    ['wrong child parent', (root, child) => [root, { ...child, parent_grant_id: 'foreign-parent' }]],
    ['wrong child root', (root, child) => [root, { ...child, root_grant_id: 'foreign-root' }]],
    ['inflated root limits', (root, child) => [root, { ...child, root_limits: { ...child.root_limits, max_turns: 1000 } }]],
    ['wrong task', (root, child) => [root, { ...child, task_id: 'foreign-task' }]],
    ['wrong run', (root, child) => [root, { ...child, run_id: 'foreign-run' }]],
    ['skipped revision', (root, child) => [root, { ...child, revision_no: 5 }]],
    ['skipped allocation sequence', (root, child) => [root, { ...child, allocation_sequence: 5 }]],
    ['reset allocation usage', (root, child) => [root, { ...child, allocated_before: createBudgetUsage() }]],
    ['duplicate grant replay', (root, child) => [root, child, child]],
  ]
  for (const [name, mutate] of invalidLineages) it(`rejects ${name} before any Provider send or budget settlement`, async () => {
    const app = await setupAllocationPlanning(), before = await app.budget.getLedgerSnapshot()
    const result = await app.service.createRepairPlan(app.input, app.repairContext,
      { budgetLineage: mutate(app.root, app.child) })
    assert.ok(!result.ok)
    assert.equal(result.code, 'REPAIR_ALLOCATION_LINEAGE_INVALID')
    assert.equal(result.stage, 'INPUT')
    assert.equal(app.calls.length, 0)
    assert.deepEqual(await app.budget.getLedgerSnapshot(), before)
    assert.deepEqual(result.evidence.reservationIds, [])
  })

  it('rejects a stale or forged final allocation binding without spending the control budget', async () => {
    const app = await setupAllocationPlanning(), before = await app.budget.getLedgerSnapshot()
    for (const callBudget of [
      { grantId: app.root.grant_id, grantDigest: budgetGrantDigest(app.root) },
      { grantId: app.child.grant_id, grantDigest: 'd'.repeat(64) },
    ]) {
      const result = await app.service.createRepairPlan({ ...app.input, callBudget }, app.repairContext,
        { budgetLineage: [app.root, app.child] })
      assert.ok(!result.ok)
      assert.equal(result.code, 'REPAIR_ALLOCATION_BINDING_MISMATCH')
    }
    assert.equal(app.calls.length, 0)
    assert.deepEqual(await app.budget.getLedgerSnapshot(), before)
  })

  it('retains the existing strict control-grant binding when no lineage extension is supplied', async () => {
    const app = await setupAllocationPlanning(), before = await app.budget.getLedgerSnapshot()
    const result = await app.service.createRepairPlan(app.input, app.repairContext)
    assert.ok(!result.ok)
    assert.equal(result.code, 'BUDGET_GRANT_MISMATCH')
    assert.equal(app.calls.length, 0)
    assert.deepEqual(await app.budget.getLedgerSnapshot(), before)
  })

  it('cannot replenish an exhausted original control budget using a valid unspent child allocation', async () => {
    const app = await setupAllocationPlanning({ exhausted: true })
    const result = await app.service.createRepairPlan(app.input, app.repairContext, { budgetLineage: [app.root, app.child] })
    assert.ok(!result.ok)
    assert.equal(result.stage, 'RUNTIME')
    assert.equal(app.calls.length, 0)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.grant_id, app.root.grant_id)
    assert.equal(ledger.consumed.turns, 0)
    assert.equal(ledger.consumed.provider_attempts, 0)
  })

  it('still applies independent plan revision validation after a real mocked Responses request is settled', async () => {
    const app = await setupAllocationPlanning({ outputRevision: 99 })
    const result = await app.service.createRepairPlan(app.input, app.repairContext, { budgetLineage: [app.root, app.child] })
    assert.ok(!result.ok)
    assert.equal(result.code, 'REPAIR_PLAN_REVISION_MISMATCH')
    assert.equal(result.evidence.validation, 'REJECTED')
    assert.equal(app.calls.length, 1)
    assert.equal((await app.budget.getLedgerSnapshot()).reservations[0].state, 'COMMITTED')
    assert.ok(app.trace.read().some(event => event.event_type === 'VALIDATION_COMPLETED' && event.status === 'FAILED'))
  })
})
