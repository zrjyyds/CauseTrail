import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { SupervisorHandoffBridge, type CandidateHandoff, type SupervisorHandoffBridgeOptions } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { RepairPlanningContextSchema, SupervisorPlanningService, validateRepairPlanProposal,
  type RepairPlanningContext, type SupervisorPlanBinding, type SupervisorPlanningInput } from '../src/multi-agent/supervisor-planning-service.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, ExecutionDomainRegistry, InMemoryBudgetLedgerStore,
  ProviderRegistry, RuntimeContextFactory, TraceCollector, budgetGrantDigest, createBudgetGrant, createBudgetUsage,
  createEnvironmentCredentialResolver, createModelCapability, createOpenAIResponsesProvider,
  createPermissionContext, createProviderConfiguration } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import type { TaskPlan } from '../src/multi-agent/types.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

const now = '2026-10-19T00:00:00.000Z'
const model = { provider_id: 'repair-responses', model_id: 'mock-supervisor', model_version: 'offline' }

function baseline(): SupervisorPlanningInput {
  return { objective: 'Repair only the approved source', requiredConstraints: ['No network'],
    authorizedTools: ['write_file'], authorizedResources: [{ id: 'source', target: 'source.ts' }],
    acceptanceBaseline: [{ id: 'final', type: 'custom_evaluator', expected: 'verified' }], baselineRevision: 0,
    identity: { task_id: 'repair-task', run_id: 'repair-run', session_id: 'repair-session', agent_id: 'repair-planner' },
    callBudget: { grantId: 'repair-grant', grantDigest: 'a'.repeat(64) }, maxSteps: 2, maxStepAttempts: 1 }
}

function binding(input: SupervisorPlanningInput): SupervisorPlanBinding {
  return { identity: input.identity, baselineRevision: input.baselineRevision,
    baselineDigest: sha256Canonical({ objective: input.objective, constraints: input.requiredConstraints,
      acceptance: input.acceptanceBaseline, revision: input.baselineRevision }),
    authorityDigest: sha256Canonical({ tools: input.authorizedTools, resources: input.authorizedResources,
      maxSteps: input.maxSteps, maxStepAttempts: input.maxStepAttempts }),
    grantId: input.callBudget.grantId, grantDigest: input.callBudget.grantDigest }
}

function envelope(input: SupervisorPlanningInput, revision = 1) {
  return { binding: binding(input), plan: { schemaVersion: '1.0', planId: `repair-plan-${revision}`,
    objective: input.objective, assumptions: [], constraints: input.requiredConstraints,
    successCriteria: input.acceptanceBaseline, steps: [{ id: 'repair', title: 'Repair approved code',
      description: 'Use only approved tools and resources', dependsOn: [],
      allowedTools: input.authorizedTools.length ? input.authorizedTools : ['none'],
      expectedInputs: [], expectedOutputs: ['fixed code'], successCriteria: [], maxAttempts: 1, optional: false }],
    createdAt: now, revision }, stepResources: [{ stepId: 'repair', resourceIds: input.authorizedResources.map(item => item.id) }] }
}

function lineage(input: SupervisorPlanningInput, previousPlan: TaskPlan = envelope(input, 0).plan): RepairPlanningContext {
  return { taskId: input.identity.task_id, runId: input.identity.run_id,
    previousPlanDigest: sha256Canonical(previousPlan), previousPlanRevision: previousPlan.revision,
    failedAttemptIds: ['failed-attempt-1'], failureEvidenceDigests: ['b'.repeat(64)],
    traceEventIds: ['trace-failure'], remainingBudgetDigest: 'c'.repeat(64), classification: 'CODING_TEST_FAILED' }
}

async function runtimeFixture(options: { exhausted?: boolean; mutate?: (value: ReturnType<typeof envelope>) => void } = {}) {
  const context = new RuntimeContextFactory({ namespace: 'repair-planning' }).create({
    task_id: 'repair-task', run_id: 'repair-run', session_id: 'repair-session', agent_id: 'repair-planner', agent_role: 'supervisor' })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: options.exhausted ? 0 : 8, max_tool_calls: 8, max_input_tokens: 100000,
    max_output_tokens: 100000, max_provider_attempts: 8, max_agent_attempts: 8, max_revisions: 8 }
  const rootLimits = { max_turns: 100, max_tool_calls: 100, max_input_tokens: 1000000,
    max_output_tokens: 1000000, max_provider_attempts: 100, max_agent_attempts: 100, max_revisions: 100 }
  const parent = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
    grant_id: 'repair-grant', root_grant_id: 'repair-root', allocation_sequence: 0,
    task_id: context.run.task_id, run_id: context.run.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
    issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: now,
    allocated_before: createBudgetUsage(), limits, root_limits: rootLimits })
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: parent })
  const input = baseline()
  input.authorizedTools = []; input.authorizedResources = []
  input.callBudget.grantDigest = budgetGrantDigest(parent)
  const calls: Array<{ purpose: string; repairContext?: RepairPlanningContext; requiredPlanRevision?: number }> = []
  const registry = new ProviderRegistry()
  registry.registerProvider(createOpenAIResponsesProvider(createProviderConfiguration({
    provider_id: model.provider_id, type: 'openai-responses', base_url: 'https://offline.invalid/v1',
    auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false,
      tool_calling: false, vision: false, context_window: null }) }], options: { max_retries: 0, max_output_tokens: 2000 },
  }), { credentialResolver: createEnvironmentCredentialResolver({ MINICODE_SUPERVISOR_API_KEY: 'OFFLINE_SENTINEL' }),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      const user = body.input.find((item: { role: string }) => item.role === 'user')
      const contract = JSON.parse(typeof user.content === 'string' ? user.content : user.content[0].text)
      calls.push(contract)
      const value = envelope(contract.task, contract.requiredPlanRevision ?? 0)
      options.mutate?.(value)
      return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(value) }] }],
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } }), { status: 200 })
    } }))
  const router = new ExplicitModelRouter(registry, { supervisor: model })
  const runtime = new AgentRuntime(context, undefined, trace, budget, router)
  const service = new SupervisorPlanningService(runtime)
  const child = createBudgetGrant({ ...parent, grant_id: 'repair-executor-grant', scope: 'REVISION_EXECUTION',
    revision_no: 1, parent_grant_id: parent.grant_id, parent_usage_ack_id: 'repair-parent-ack',
    allocation_sequence: 1, allocated_before: budgetAllocationForLimits(parent) })
  const domains = new ExecutionDomainRegistry()
  type Approval = { decision: ReviewDecision; expiresAt: string }
  const approvals = new Map<string, Approval>()
  const control: SupervisorHandoffBridgeOptions = { baseline: input, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: [], policy_version: 'repair-control' }), parentBudgetGrant: parent, executorBudgetGrant: child,
    executorId: 'repair-executor', executorModelIdentity: { routing_profile: 'mock', preferred_target_id: 'mock-executor' },
    mandatoryCheckpoints: ['repair-final'], baseTools: new ToolRegistry([]), registry: domains,
    lookupApproval: trustedLookup(approvals), clock: () => new Date(now) }
  function approve(candidate: CandidateHandoff, ref: string) {
    const stage = candidate.planRevision === 0 ? 'EXECUTION_REVIEW' : 'REVISION_REVIEW'
    approvals.set(ref, { decision: { schema_version: INTEGRATION_SCHEMA_VERSION, review_id: ref,
      request_id: candidate.approvalRequestId, task_id: input.identity.task_id, run_id: input.identity.run_id,
      revision_no: candidate.planRevision, review_stage: stage,
      idempotency_key: createReviewIdempotencyKey(input.identity.task_id, input.identity.run_id, candidate.planRevision, stage),
      decision: 'APPROVED', summary: 'Independent test control', decided_at: now }, expiresAt: '2026-10-20T00:00:00.000Z' })
    return ref
  }
  return { input, calls, trace, budget, service, control, domains, approve }
}

describe('Supervisor repair revision planning contract', () => {
  it('validates a separate frozen REPAIR_REPLAN proposal without granting execution', () => {
    const input = baseline(), context = lineage(input), raw = envelope(input)
    const result = validateRepairPlanProposal(input, raw, context)
    assert.ok(result.ok)
    assert.equal(result.evidence.purpose, 'REPAIR_REPLAN')
    assert.equal(result.evidence.validation, 'PASSED')
    assert.deepEqual(result.evidence.repairContext, context)
    assert.equal(result.executionAuthorized, false)
    assert.equal(result.semanticReview, 'PENDING_REVIEW')
    assert.ok(Object.isFrozen(result.evidence.repairContext!.failedAttemptIds))
    raw.plan.objective = 'mutated'; context.failedAttemptIds.push('mutated')
    assert.equal(result.plan.objective, input.objective)
    assert.deepEqual(result.evidence.repairContext!.failedAttemptIds, ['failed-attempt-1'])
  })

  for (const [name, mutate, code] of [
    ['task identity', (c: RepairPlanningContext) => { c.taskId = 'other' }, 'REPAIR_CONTEXT_BINDING_MISMATCH'],
    ['run identity', (c: RepairPlanningContext) => { c.runId = 'other' }, 'REPAIR_CONTEXT_BINDING_MISMATCH'],
    ['empty failure lineage', (c: RepairPlanningContext) => { c.failedAttemptIds = [] }, 'INVALID_REPAIR_CONTEXT'],
    ['duplicate failed attempts', (c: RepairPlanningContext) => { c.failedAttemptIds.push(c.failedAttemptIds[0]) }, 'REPAIR_CONTEXT_BINDING_MISMATCH'],
    ['missing objective evidence', (c: RepairPlanningContext) => { c.failureEvidenceDigests = [] }, 'INVALID_REPAIR_CONTEXT'],
    ['UNKNOWN', (c: RepairPlanningContext) => { (c as any).classification = 'UNKNOWN' }, 'INVALID_REPAIR_CONTEXT'],
    ['cancelled', (c: RepairPlanningContext) => { (c as any).classification = 'CANCELLED' }, 'INVALID_REPAIR_CONTEXT'],
  ] as const) it(`rejects repair context with ${name}`, () => {
    const input = baseline(), context = lineage(input); mutate(context)
    const result = validateRepairPlanProposal(input, envelope(input), context)
    assert.ok(!result.ok); assert.equal(result.code, code); assert.equal('executionAuthorized' in result, false)
  })

  for (const revision of [0, 2, 100]) it(`rejects revision ${revision} rather than exact previous plus one`, () => {
    const input = baseline(), result = validateRepairPlanProposal(input, envelope(input, revision), lineage(input))
    assert.ok(!result.ok); assert.equal(result.code, 'REPAIR_PLAN_REVISION_MISMATCH')
  })

  for (const [name, mutate, code] of [
    ['weakened baseline', (e: ReturnType<typeof envelope>) => { e.plan.successCriteria = [] }, 'BASELINE_BINDING_MISMATCH'],
    ['unauthorized tool', (e: ReturnType<typeof envelope>) => { e.plan.steps[0].allowedTools = ['shell'] }, 'PLAN_UNKNOWN_TOOL'],
    ['unauthorized resource', (e: ReturnType<typeof envelope>) => { e.stepResources[0].resourceIds = ['private'] }, 'RESOURCE_SCOPE_MISMATCH'],
    ['resource target', (e: ReturnType<typeof envelope>) => {
      (e.plan.steps[0].successCriteria as unknown[]) = [{ id: 'bad', type: 'file_exists', target: '../private' }]
    }, 'RESOURCE_TARGET_MISMATCH'],
  ] as const) it(`uses the existing strict validator for ${name}`, () => {
    const input = baseline(), value = envelope(input); mutate(value)
    const result = validateRepairPlanProposal(input, value, lineage(input))
    assert.ok(!result.ok); assert.equal(result.code, code); assert.equal(result.evidence.validation, 'REJECTED')
  })

  it('rejects unknown fields in the repair context and proposal envelope', () => {
    const input = baseline(), context = lineage(input)
    assert.equal(RepairPlanningContextSchema.safeParse({ ...context, executionAuthorized: true }).success, false)
    const result = validateRepairPlanProposal(input, { ...envelope(input), executionAuthorized: true }, context)
    assert.ok(!result.ok); assert.equal(result.code, 'INVALID_PLAN_ENVELOPE')
  })

  it('routes a real Runtime planning turn with explicit repair purpose, failure lineage and budget evidence', async () => {
    const app = await runtimeFixture(), context = lineage(app.input)
    const pending = app.service.createRepairPlan(app.input, context)
    context.failedAttemptIds.push('mutated-after-start')
    const result = await pending
    assert.ok(result.ok)
    assert.equal(app.calls.length, 1); assert.equal(app.calls[0].purpose, 'REPAIR_REPLAN')
    assert.equal(app.calls[0].requiredPlanRevision, 1)
    assert.deepEqual(app.calls[0].repairContext!.failedAttemptIds, ['failed-attempt-1'])
    assert.equal(result.evidence.purpose, 'REPAIR_REPLAN')
    assert.equal(result.plan.revision, 1); assert.equal(result.executionAuthorized, false)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations.length, 1); assert.equal(ledger.reservations[0].state, 'COMMITTED')
    assert.equal(ledger.consumed.tool_calls, 0)
    assert.deepEqual(result.evidence.reservationIds, [ledger.reservations[0].reservation_id])
    assert.equal(app.trace.read().filter(event => event.event_type === 'TOOL_CALLED').length, 0)
  })

  it('keeps INITIAL_PLAN unchanged and does not send when the repair budget is exhausted', async () => {
    const app = await runtimeFixture(), first = await app.service.createPlan(app.input)
    assert.ok(first.ok); assert.equal(first.evidence.purpose, 'INITIAL_PLAN')
    assert.equal(first.evidence.repairContext, undefined); assert.equal(app.calls[0].purpose, 'INITIAL_PLAN')
    const denied = await runtimeFixture({ exhausted: true })
    const result = await denied.service.createRepairPlan(denied.input, lineage(denied.input))
    assert.ok(!result.ok); assert.equal(denied.calls.length, 0)
    assert.equal((await denied.budget.getLedgerSnapshot()).consumed.tool_calls, 0)
  })

  it('rejects invalid repair context before sending a Runtime request', async () => {
    const app = await runtimeFixture(), context = lineage(app.input); context.runId = 'other-run'
    const result = await app.service.createRepairPlan(app.input, context)
    assert.ok(!result.ok); assert.equal(result.code, 'REPAIR_CONTEXT_BINDING_MISMATCH'); assert.equal(app.calls.length, 0)
  })

  it('does not downgrade a repair request with missing context to INITIAL_PLAN', async () => {
    const app = await runtimeFixture()
    const result = await app.service.createRepairPlan(app.input, undefined as unknown as RepairPlanningContext)
    assert.ok(!result.ok); assert.equal(result.code, 'INVALID_REPAIR_CONTEXT')
    assert.equal(result.evidence.purpose, 'REPAIR_REPLAN'); assert.equal(app.calls.length, 0)
  })

  it('rejects a Runtime repair revision mismatch with settled planning budget and validation trace', async () => {
    const app = await runtimeFixture({ mutate: value => { value.plan.revision = 5 } })
    const result = await app.service.createRepairPlan(app.input, lineage(app.input))
    assert.ok(!result.ok); assert.equal(result.code, 'REPAIR_PLAN_REVISION_MISMATCH')
    assert.equal(result.evidence.validation, 'REJECTED'); assert.equal(app.calls.length, 1)
    assert.equal((await app.budget.getLedgerSnapshot()).reservations[0].state, 'COMMITTED')
    assert.ok(app.trace.read().some(event => event.event_type === 'VALIDATION_COMPLETED' && event.status === 'FAILED'))
  })

  it('binds the repair Handoff to current lineage and requires fresh independent approval', async () => {
    const app = await runtimeFixture(), original = await app.service.createPlan(app.input)
    assert.ok(original.ok)
    const firstBridge = new SupervisorHandoffBridge(app.control)
    const first = await firstBridge.createCandidate(original, { assignmentId: 'repair-assignment', handoffId: 'initial-handoff' })
    assert.ok(first.ok)
    const oldApproval = app.approve(first.candidate, 'old-approval')
    assert.ok((await firstBridge.admitCandidate(first.candidate, oldApproval)).ok)
    const context = lineage(app.input, original.plan)
    const proposal = validateRepairPlanProposal(app.input, envelope(app.input), context)
    assert.ok(proposal.ok)
    const bridge = new SupervisorHandoffBridge({ ...app.control, executorId: 'repair-executor-revision', repairContext: context })
    const revised = await bridge.createCandidate(proposal, { assignmentId: 'repair-assignment', handoffId: 'repair-handoff',
      previousHandoff: first.candidate.handoff, revisionReason: 'Bounded repair with trusted failure evidence' })
    assert.ok(revised.ok, JSON.stringify(revised))
    assert.ok(revised.candidate.handoff.context_refs.includes(`repair-lineage-${sha256Canonical(context)}`))
    assert.equal(revised.candidate.handoff.previous_contract_digest, first.candidate.handoff.contract_digest)
    const denied = await bridge.admitCandidate(revised.candidate, oldApproval)
    assert.ok(!denied.ok); assert.equal(denied.code, 'APPROVAL_BINDING_MISMATCH')
    const admission = await bridge.admitCandidate(revised.candidate, app.approve(revised.candidate, 'new-approval'))
    assert.ok(admission.ok, JSON.stringify(admission))
    assert.equal(app.calls.length, 1)
    assert.equal((await app.budget.getLedgerSnapshot()).consumed.tool_calls, 0)
  })

  it('rejects repair lineage absent from the trusted Handoff control', async () => {
    const app = await runtimeFixture(), context = lineage(app.input)
    const proposal = validateRepairPlanProposal(app.input, envelope(app.input), context)
    const result = await new SupervisorHandoffBridge(app.control).createCandidate(proposal,
      { assignmentId: 'repair-assignment', handoffId: 'repair-handoff' })
    assert.ok(!result.ok); assert.equal(result.code, 'REPAIR_CONTEXT_BINDING_MISMATCH')
    assert.equal(app.calls.length, 0); assert.equal(app.domains.getByHandoffId('repair-handoff'), undefined)
  })

  it('rejects substituted proposal failure evidence and missing previous Handoff', async () => {
    const app = await runtimeFixture(), context = lineage(app.input)
    const wrong = { ...context, failureEvidenceDigests: ['d'.repeat(64)] }
    const bridge = new SupervisorHandoffBridge({ ...app.control, repairContext: context })
    const bad = await bridge.createCandidate(validateRepairPlanProposal(app.input, envelope(app.input), wrong),
      { assignmentId: 'repair-assignment', handoffId: 'bad-context' })
    assert.ok(!bad.ok); assert.equal(bad.code, 'REPAIR_CONTEXT_BINDING_MISMATCH')
    const missing = await bridge.createCandidate(validateRepairPlanProposal(app.input, envelope(app.input), context),
      { assignmentId: 'repair-assignment', handoffId: 'missing-previous' })
    assert.ok(!missing.ok); assert.equal(missing.code, 'REPAIR_HANDOFF_LINEAGE_MISMATCH')
    assert.equal(app.calls.length, 0); assert.equal((await app.budget.getLedgerSnapshot()).reservations.length, 0)
  })

  it('rejects a repair whose prior plan digest or revision does not match the admitted Handoff', async () => {
    const app = await runtimeFixture(), original = await app.service.createPlan(app.input)
    assert.ok(original.ok)
    const firstBridge = new SupervisorHandoffBridge(app.control)
    const first = await firstBridge.createCandidate(original, { assignmentId: 'lineage-assignment', handoffId: 'lineage-initial' })
    assert.ok(first.ok)
    assert.ok((await firstBridge.admitCandidate(first.candidate, app.approve(first.candidate, 'lineage-approval'))).ok)
    for (const field of ['previousPlanDigest', 'previousPlanRevision'] as const) {
      const context = lineage(app.input, original.plan)
      if (field === 'previousPlanDigest') context.previousPlanDigest = 'e'.repeat(64)
      else context.previousPlanRevision++
      const proposal = validateRepairPlanProposal(app.input, envelope(app.input, context.previousPlanRevision + 1), context)
      const bridge = new SupervisorHandoffBridge({ ...app.control, executorId: `lineage-${field}`, repairContext: context })
      const result = await bridge.createCandidate(proposal, { assignmentId: 'lineage-assignment', handoffId: `lineage-${field}`,
        previousHandoff: first.candidate.handoff, revisionReason: 'Defensive lineage verification' })
      assert.ok(!result.ok); assert.equal(result.code, 'REPAIR_HANDOFF_LINEAGE_MISMATCH')
      assert.equal(app.domains.getByHandoffId(`lineage-${field}`), undefined)
    }
    const context = lineage(app.input, original.plan)
    const disguised = await new SupervisorHandoffBridge({ ...app.control, repairContext: context }).createCandidate(original,
      { assignmentId: 'lineage-assignment', handoffId: 'disguised-initial', previousHandoff: first.candidate.handoff,
        revisionReason: 'Must remain a formal repair proposal' })
    assert.ok(!disguised.ok); assert.equal(disguised.code, 'REPAIR_CONTEXT_BINDING_MISMATCH')
    assert.equal(app.calls.length, 1); assert.equal((await app.budget.getLedgerSnapshot()).consumed.tool_calls, 0)
  })
})
