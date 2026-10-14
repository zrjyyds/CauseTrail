import { trustedLookup } from './trusted-authorization-fixture.js'
import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { sha256Canonical, budgetAllocationForLimits } from '../src/integration/supervisor-contract-v1/semantics.js'
import { SupervisorHandoffBridge, type CandidateHandoff, type SupervisorHandoffBridgeOptions } from '../src/multi-agent/supervisor-handoff-bridge.js'
import type { SupervisorPlanningInput, SupervisorPlanningResult } from '../src/multi-agent/supervisor-planning-service.js'
import { RuntimeContextFactory, ExecutionDomainRegistry, FileResourceScope, createPermissionContext,
  createBudgetGrant, createBudgetUsage, budgetGrantDigest, createHandoffContract } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'

const NOW = '2026-10-14T00:00:00.000Z'
const target = 'test/fixtures/supervisor-contract-v1/valid_identity.json'
type Proposal = Extract<SupervisorPlanningResult, { ok: true }>
type Approval = { decision: ReviewDecision; expiresAt: string }

async function setup(changeControl?: (options: SupervisorHandoffBridgeOptions) => SupervisorHandoffBridgeOptions) {
  const context = new RuntimeContextFactory({ namespace: 'handoff-offline' }).create({
    task_id: 'task-bridge', run_id: 'run-bridge', session_id: 'session-bridge', agent_id: 'supervisor-bridge', agent_role: 'supervisor',
  })
  const limits = { max_turns: 3, max_tool_calls: 3, max_input_tokens: 300, max_output_tokens: 300,
    max_provider_attempts: 3, max_agent_attempts: 3, max_revisions: 3 }
  const rootLimits = { max_turns: 20, max_tool_calls: 20, max_input_tokens: 2000, max_output_tokens: 2000,
    max_provider_attempts: 20, max_agent_attempts: 20, max_revisions: 20 }
  const parent = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
    grant_id: 'grant-parent', root_grant_id: 'grant-root', allocation_sequence: 0,
    task_id: context.run.task_id, run_id: context.run.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
    issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: NOW,
    allocated_before: createBudgetUsage(), limits, root_limits: rootLimits })
  const child = createBudgetGrant({ ...parent, grant_id: 'grant-executor', scope: 'REVISION_EXECUTION',
    revision_no: 1, parent_grant_id: parent.grant_id, parent_usage_ack_id: 'ack-parent',
    allocation_sequence: 1, allocated_before: budgetAllocationForLimits(parent) })
  const baseline: SupervisorPlanningInput = {
    objective: 'Read only the approved fixture', requiredConstraints: ['Do not modify files'],
    authorizedTools: ['read_file'], authorizedResources: [{ id: 'fixture', target }],
    acceptanceBaseline: [{ id: 'required-read', type: 'file_exists', target }], baselineRevision: 1,
    identity: { task_id: context.run.task_id, run_id: context.run.run_id,
      session_id: context.run.session_id, agent_id: context.identity.agent_id },
    callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) },
    maxSteps: 2, maxStepAttempts: 1,
  }
  const proposal: Proposal = {
    ok: true, plan: { schemaVersion: '1.0', planId: 'plan-bridge', objective: baseline.objective,
      assumptions: [], constraints: [...baseline.requiredConstraints], successCriteria: structuredClone(baseline.acceptanceBaseline),
      steps: [{ id: 'A', title: 'Read fixture', description: 'Read the approved fixture only',
        dependsOn: [], allowedTools: ['read_file'], expectedInputs: ['fixture'], expectedOutputs: ['read result'],
        successCriteria: structuredClone(baseline.acceptanceBaseline), maxAttempts: 1, optional: false }],
      createdAt: NOW, revision: 1 },
    binding: { identity: baseline.identity, baselineRevision: baseline.baselineRevision,
      baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints,
        acceptance: baseline.acceptanceBaseline, revision: baseline.baselineRevision }),
      authorityDigest: sha256Canonical({ tools: baseline.authorizedTools, resources: baseline.authorizedResources,
        maxSteps: baseline.maxSteps, maxStepAttempts: baseline.maxStepAttempts }),
      grantId: baseline.callBudget.grantId, grantDigest: baseline.callBudget.grantDigest },
    stepResources: [{ stepId: 'A', resourceIds: ['fixture'] }], semanticReview: 'PENDING_REVIEW', executionAuthorized: false,
    evidence: { purpose: 'INITIAL_PLAN', operationId: 'fixture-plan', traceEventIds: [], reservationIds: [], validation: 'PASSED' },
  }
  const parentScope = await FileResourceScope.create({ context, policy_version: 'fixture-only',
    resolution_base: process.cwd(), allowed_roots: [], allowed_files: [path.resolve(target)], scope_id: 'parent-resource' })
  const registry = new ExecutionDomainRegistry()
  const approvals = new Map<string, Approval>()
  const counts = { toolExecutions: 0, approvalLookups: 0 }
  const tools = new ToolRegistry([{ name: 'read_file', description: 'Offline sentinel: never execute',
    inputSchema: { type: 'object' }, schema: z.object({ path: z.string() }), resource_policy: 'read_existing_file',
    run: async () => { counts.toolExecutions++; throw new Error('TOOL_EXECUTION_FORBIDDEN_IN_ADMISSION_TEST') } }])
  const options: SupervisorHandoffBridgeOptions = { baseline, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['read_file'], policy_version: 'handoff-control' }), parentResourceScope: parentScope,
    parentBudgetGrant: parent, executorBudgetGrant: child, executorId: 'executor-bridge',
    executorModelIdentity: { routing_profile: 'ark-executor', preferred_target_id: 'deepseek-v4-1-flash-260910' },
    mandatoryCheckpoints: ['checkpoint-final'], baseTools: tools, registry,
    lookupApproval: trustedLookup(approvals, async ref => { counts.approvalLookups++; return approvals.get(ref) }), clock: () => new Date(NOW),
  }
  const bridge = new SupervisorHandoffBridge(changeControl ? changeControl(options) : options)
  function approve(candidate: CandidateHandoff, ref = 'approval-trusted', overrides: Partial<ReviewDecision> = {}) {
    const reviewStage = candidate.planRevision === 0 ? 'EXECUTION_REVIEW' : 'REVISION_REVIEW'
    const decision = { schema_version: INTEGRATION_SCHEMA_VERSION, review_id: ref,
      request_id: candidate.approvalRequestId, task_id: baseline.identity.task_id, run_id: baseline.identity.run_id,
      revision_no: candidate.planRevision, review_stage: reviewStage,
      idempotency_key: createReviewIdempotencyKey(baseline.identity.task_id, baseline.identity.run_id, candidate.planRevision, reviewStage),
      decision: 'APPROVED', summary: 'Independent offline fixture control approval', decided_at: NOW,
      ...overrides } as ReviewDecision
    approvals.set(ref, { decision, expiresAt: '2026-10-14T01:00:00.000Z' })
    return ref
  }
  const assignment = { handoffId: 'handoff-bridge', assignmentId: 'assignment-bridge' }
  return { bridge, baseline, proposal, registry, counts, approvals, approve, options, assignment }
}

describe('Supervisor plan to Executor Handoff offline authorization bridge', () => {
  it('separates valid plan, bound candidate, independent approval, admission and execution', async () => {
    const app = await setup()
    const prepared = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(prepared.ok)
    const candidate = prepared.candidate
    assert.equal(candidate.semanticReview, 'PENDING_REVIEW')
    assert.equal(candidate.executionAuthorized, false)
    assert.equal(app.registry.getByHandoffId(candidate.handoff.handoff_id), undefined)
    assert.equal(candidate.handoff.objective, app.baseline.objective)
    assert.deepEqual(candidate.handoff.constraints, app.baseline.requiredConstraints)
    assert.deepEqual(candidate.handoff.acceptance_criteria.map(item => JSON.parse(item.description)), app.baseline.acceptanceBaseline)
    assert.equal(candidate.handoff.handoff_revision, 0)
    assert.equal(candidate.planRevision, 1)
    assert.equal(candidate.handoff.inputs.find(input => input.name === 'task-plan')?.ref, `plan-${candidate.planDigest}`)
    assert.deepEqual(candidate.handoff.mandatory_checkpoints, ['checkpoint-final'])
    assert.ok(Object.isFrozen(candidate.plan.steps[0].allowedTools))
    const unapproved = await app.bridge.admitCandidate(candidate)
    assert.ok(!unapproved.ok)
    assert.equal(unapproved.code, 'INDEPENDENT_APPROVAL_REQUIRED')
    assert.equal(app.registry.getByHandoffId(candidate.handoff.handoff_id), undefined)
    const admitted = await app.bridge.admitCandidate(candidate, app.approve(candidate))
    assert.ok(admitted.ok)
    assert.equal(admitted.kind, 'ADMITTED')
    assert.equal(admitted.record.status, 'ADMITTED')
    assert.equal(admitted.record.executor_id, 'executor-bridge')
    assert.equal(admitted.record.task_id, app.baseline.identity.task_id)
    assert.equal(admitted.record.contract_digest, candidate.handoff.contract_digest)
    assert.equal(admitted.executorStarted, false)
    assert.equal(admitted.semanticReview, 'APPROVED_BY_CONTROL')
    assert.equal(candidate.semanticReview, 'PENDING_REVIEW')
    const domain = app.registry.getByHandoffId(candidate.handoff.handoff_id)!
    assert.equal(domain.context.identity.agent_role, 'executor')
    assert.deepEqual(domain.permission.allowed_tools, ['read_file'])
    assert.deepEqual(domain.resource_scope?.allowed_roots, [])
    assert.deepEqual(domain.resource_scope?.allowed_files, [path.resolve(target)])
    assert.equal(domain.budget.grant.grant_id, app.options.executorBudgetGrant.grant_id)
    assert.deepEqual((await domain.budget.getLedgerSnapshot()).consumed, createBudgetUsage())
    assert.equal((await domain.budget.getLedgerSnapshot()).reservations.length, 0)
    assert.ok(!domain.trace.read().some(event => ['MODEL_REQUESTED', 'TOOL_CALLED'].includes(event.event_type)))
    assert.equal(app.counts.toolExecutions, 0)
  })

  const invalidPlans: [string, (proposal: Proposal) => void][] = [
    ['dependency cycle', p => { p.plan.steps[0].dependsOn = ['A'] }],
    ['too many steps', p => { p.plan.steps.push({ ...p.plan.steps[0], id: 'B' }, { ...p.plan.steps[0], id: 'C' }) }],
    ['unauthorized tool', p => { p.plan.steps[0].allowedTools = ['run_command'] }],
    ['expanded resources', p => { p.stepResources[0].resourceIds = ['outside'] }],
    ['extra budget', p => { (p.plan as any).budget = { max_turns: 999 } }],
    ['changed budget binding', p => { p.binding.grantId = 'extra-budget' }],
    ['missing acceptance', p => { p.plan.successCriteria = [] }],
    ['changed objective', p => { p.plan.objective = 'other task' }],
    ['deleted constraint', p => { p.plan.constraints = [] }],
    ['tampered identity', p => { p.binding.identity = { ...p.binding.identity, task_id: 'wrong-task' } }],
    ['resource path escalation', p => { p.plan.steps[0].successCriteria[0].target = '../outside' }],
    ['excess attempts', p => { p.plan.steps[0].maxAttempts = 2 }],
    ['model approval claim', p => { (p.plan as any).executionApproved = true }],
  ]
  for (const [name, mutate] of invalidPlans) {
    it(`rejects ${name} before issuing a Handoff or querying approval`, async () => {
      const app = await setup()
      mutate(app.proposal)
      const result = await app.bridge.createCandidate(app.proposal, app.assignment)
      assert.ok(!result.ok)
      assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
      assert.equal(app.counts.approvalLookups, 0)
      assert.equal(app.counts.toolExecutions, 0)
    })
  }
  it('does not trust an unsuccessful planning result', async () => {
    const app = await setup()
    const result = await app.bridge.createCandidate({ ok: false, stage: 'VALIDATION', code: 'PLAN_UNKNOWN_TOOL', evidence: app.proposal.evidence }, app.assignment)
    assert.ok(!result.ok)
    assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
  })
  for (const [name, changeControl] of [
    ['Executor is Supervisor', (o: SupervisorHandoffBridgeOptions) => ({ ...o, executorId: o.supervisorContext.identity.agent_id })],
    ['parent role permission lacks tool', (o: SupervisorHandoffBridgeOptions) => ({ ...o, parentPermission: createPermissionContext({ ...o.parentPermission, allowed_tools: [] }) })],
    ['parent explicitly denies tool', (o: SupervisorHandoffBridgeOptions) => ({ ...o, parentPermission: createPermissionContext({ ...o.parentPermission, denied_tools: ['read_file'] }) })],
    ['missing parent scope', (o: SupervisorHandoffBridgeOptions) => ({ ...o, parentResourceScope: undefined })],
    ['invalid budget lineage', (o: SupervisorHandoffBridgeOptions) => ({ ...o, executorBudgetGrant: createBudgetGrant({ ...o.executorBudgetGrant, parent_grant_id: 'other-grant' }) })],
  ] as const) {
    it(`rejects ${name} before admission`, async () => {
      const app = await setup(changeControl)
      assert.ok(!(await app.bridge.createCandidate(app.proposal, app.assignment)).ok)
      assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
      assert.equal(app.counts.toolExecutions, 0)
    })
  }
  for (const [name, mutate] of [
    ['wrong plan revision', (a: Approval) => { a.decision.revision_no++ }],
    ['wrong request digest binding', (a: Approval) => { a.decision.request_id = 'approval-other' }],
    ['wrong task', (a: Approval) => { a.decision.task_id = 'task-other' }],
    ['wrong run', (a: Approval) => { a.decision.run_id = 'run-other' }],
    ['rejected semantic review', (a: Approval) => { a.decision.decision = 'REJECTED' }],
    ['expired approval', (a: Approval) => { a.expiresAt = NOW }],
    ['future approval', (a: Approval) => { a.decision.decided_at = '2026-10-15T00:00:00Z' }],
  ] as const) {
    it(`rejects ${name} with no execution domain or side effects`, async () => {
      const app = await setup()
      const prepared = await app.bridge.createCandidate(app.proposal, app.assignment)
      assert.ok(prepared.ok)
      const ref = app.approve(prepared.candidate)
      mutate(app.approvals.get(ref)!)
      const decision = app.approvals.get(ref)!.decision
      decision.idempotency_key = createReviewIdempotencyKey(decision.task_id, decision.run_id, decision.revision_no, decision.review_stage)
      const result = await app.bridge.admitCandidate(prepared.candidate, ref)
      assert.ok(!result.ok)
      assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
      assert.equal(app.counts.toolExecutions, 0)
    })
  }
  it('rejects absent or revoked approval', async () => {
    const app = await setup()
    const prepared = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(prepared.ok)
    const ref = app.approve(prepared.candidate)
    app.approvals.delete(ref)
    assert.ok(!(await app.bridge.admitCandidate(prepared.candidate, ref)).ok)
    assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
  })
  it('rejects tampered Handoff digest and forged Executor identity', async () => {
    const app = await setup()
    const prepared = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(prepared.ok)
    const ref = app.approve(prepared.candidate)
    const altered = { ...prepared.candidate, handoff: { ...prepared.candidate.handoff, target_agent_id: 'other-executor' } }
    const invalidDigest = await app.bridge.admitCandidate(altered, ref)
    assert.ok(!invalidDigest.ok)
    assert.equal(invalidDigest.code, 'HANDOFF_DIGEST_MISMATCH')
    const { contract_digest: _oldDigest, ...alteredCore } = altered.handoff
    const recomputed = { ...altered, handoff: createHandoffContract(alteredCore) }
    const forged = await app.bridge.admitCandidate(recomputed, ref)
    assert.ok(!forged.ok)
    assert.equal(forged.code, 'CANDIDATE_NOT_ISSUED_BY_CONTROL')
    assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
  })
  it('rejects old approval on a new plan revision or changed Handoff', async () => {
    const app = await setup()
    const first = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(first.ok)
    const ref = app.approve(first.candidate)
    app.proposal.plan.revision++
    const second = await app.bridge.createCandidate(app.proposal, { ...app.assignment, handoffId: 'handoff-new' })
    assert.ok(second.ok)
    assert.notEqual(first.candidate.approvalRequestId, second.candidate.approvalRequestId)
    assert.ok(!(await app.bridge.admitCandidate(second.candidate, ref)).ok)
    assert.equal(app.registry.getByHandoffId('handoff-new'), undefined)
  })
  it('preserves exact duplicate admission and rejects same-revision assignment conflicts', async () => {
    const app = await setup()
    const first = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(first.ok)
    const ref = app.approve(first.candidate)
    const admitted = await app.bridge.admitCandidate(first.candidate, ref)
    assert.ok(admitted.ok)
    const duplicate = await app.bridge.admitCandidate(first.candidate, ref)
    assert.ok(duplicate.ok)
    assert.equal(duplicate.kind, 'DUPLICATE')
    assert.equal(duplicate.record.execution_attempt_id, admitted.record.execution_attempt_id)
    const conflicting = await app.bridge.createCandidate(app.proposal, { ...app.assignment, handoffId: 'handoff-conflict' })
    assert.ok(conflicting.ok)
    const conflict = await app.bridge.admitCandidate(conflicting.candidate, app.approve(conflicting.candidate, 'approval-conflict'))
    assert.ok(!conflict.ok)
    assert.equal(conflict.code, 'HANDOFF_CONFLICT')
    assert.equal(app.registry.getByHandoffId('handoff-conflict'), undefined)
    assert.equal(app.counts.toolExecutions, 0)
  })
  it('links Handoff revision independently from plan revision, requiring fresh approval', async () => {
    const app = await setup()
    const first = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(first.ok)
    assert.ok((await app.bridge.admitCandidate(first.candidate, app.approve(first.candidate))).ok)
    app.proposal.plan.revision = 2
    const revised = await app.bridge.createCandidate(app.proposal, { ...app.assignment, handoffId: 'handoff-revised',
      previousHandoff: first.candidate.handoff, revisionReason: 'Approved control replan' })
    assert.ok(revised.ok)
    assert.equal(revised.candidate.handoff.handoff_revision, 1)
    assert.equal(revised.candidate.planRevision, 2)
    assert.equal(revised.candidate.handoff.previous_contract_digest, first.candidate.handoff.contract_digest)
    assert.ok(!(await app.bridge.admitCandidate(revised.candidate, 'approval-trusted')).ok)
    assert.equal(app.registry.getByHandoffId('handoff-revised'), undefined)
  })
  it('requires a fresh digest-bound approval even when the plan revision is unchanged', async () => {
    const app = await setup()
    const first = await app.bridge.createCandidate(app.proposal, app.assignment)
    const second = await app.bridge.createCandidate(app.proposal, { ...app.assignment, handoffId: 'handoff-different' })
    assert.ok(first.ok && second.ok)
    assert.equal(first.candidate.planRevision, second.candidate.planRevision)
    const result = await app.bridge.admitCandidate(second.candidate, app.approve(first.candidate))
    assert.ok(!result.ok)
    assert.equal(result.code, 'APPROVAL_BINDING_MISMATCH')
    assert.equal(app.registry.getByHandoffId('handoff-different'), undefined)
  })
  it('rejects a trusted resource target that exceeds the actual parent FileResourceScope', async () => {
    const app = await setup()
    const otherScope = await FileResourceScope.create({ context: app.options.supervisorContext,
      policy_version: 'other-file-only', resolution_base: process.cwd(), allowed_roots: [],
      allowed_files: [path.resolve('test/fixtures/supervisor-contract-v1/valid_budget_grant.json')] })
    const bridge = new SupervisorHandoffBridge({ ...app.options, parentResourceScope: otherScope })
    const result = await bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(!result.ok)
    assert.equal(result.code, 'FILE_SCOPE_EXCEEDED')
    assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
    assert.equal(app.counts.toolExecutions, 0)
  })
  it('retains an empty explicit resource scope for a no-tool plan', async () => {
    const app = await setup()
    app.proposal.plan.steps[0].allowedTools = ['none']
    app.proposal.plan.steps[0].successCriteria = [{ id: 'proposal-only', type: 'custom_evaluator' }]
    app.proposal.stepResources[0].resourceIds = []
    const prepared = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(prepared.ok)
    assert.deepEqual(prepared.candidate.handoff.allowed_tools, [])
    assert.ok((await app.bridge.admitCandidate(prepared.candidate, app.approve(prepared.candidate))).ok)
    const domain = app.registry.getByHandoffId(app.assignment.handoffId)!
    assert.deepEqual(domain.resource_scope?.allowed_roots, [])
    assert.deepEqual(domain.resource_scope?.allowed_files, [])
    assert.equal(app.counts.toolExecutions, 0)
  })
  it('rejects a revised candidate whose previous Handoff is not current', async () => {
    const app = await setup()
    const first = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(first.ok)
    app.proposal.plan.revision++
    const revised = await app.bridge.createCandidate(app.proposal, { ...app.assignment, handoffId: 'handoff-revised',
      previousHandoff: first.candidate.handoff, revisionReason: 'Not yet admitted' })
    assert.ok(!revised.ok)
    assert.equal(revised.code, 'PREVIOUS_HANDOFF_NOT_CURRENT')
    assert.equal(app.registry.getByHandoffId('handoff-revised'), undefined)
  })
  it('rejects conflicting reuse of the same Handoff ID with different content', async () => {
    const app = await setup()
    const first = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(first.ok)
    assert.ok((await app.bridge.admitCandidate(first.candidate, app.approve(first.candidate))).ok)
    app.proposal.plan.revision++
    const conflicting = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(conflicting.ok)
    const result = await app.bridge.admitCandidate(conflicting.candidate, app.approve(conflicting.candidate, 'approval-conflicting'))
    assert.ok(!result.ok)
    assert.equal(result.code, 'HANDOFF_CONFLICT')
    assert.equal(app.registry.getByHandoffId(app.assignment.handoffId)?.handoff.contract_digest, first.candidate.handoff.contract_digest)
  })
  it('coalesces concurrent duplicate admission without new tools, models or attempts', async () => {
    const app = await setup()
    const prepared = await app.bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(prepared.ok)
    const ref = app.approve(prepared.candidate)
    const results = await Promise.all([app.bridge.admitCandidate(prepared.candidate, ref), app.bridge.admitCandidate(prepared.candidate, ref)])
    assert.ok(results[0].ok && results[1].ok)
    assert.deepEqual(results.map(result => {
      assert.ok(result.ok)
      return result.kind
    }).sort(), ['ADMITTED', 'DUPLICATE'])
    assert.equal(results[0].record.execution_attempt_id, results[1].record.execution_attempt_id)
    assert.equal(app.counts.toolExecutions, 0)
  })
  it('rechecks budget deadlines after the trusted approval lookup', async () => {
    const app = await setup()
    let clock = new Date(NOW)
    const parent = createBudgetGrant({ ...app.options.parentBudgetGrant, deadline: '2026-10-14T01:00:00.000Z' })
    const child = createBudgetGrant({ ...app.options.executorBudgetGrant, deadline: parent.deadline })
    const baseline = { ...app.baseline, callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) } }
    const bridge = new SupervisorHandoffBridge({ ...app.options, baseline, parentBudgetGrant: parent,
      executorBudgetGrant: child, clock: () => clock,
      lookupApproval: trustedLookup(app.approvals, async ref => { clock = new Date('2026-10-14T01:00:00.000Z'); return app.approvals.get(ref) }) })
    app.proposal.binding.grantDigest = budgetGrantDigest(parent)
    const prepared = await bridge.createCandidate(app.proposal, app.assignment)
    assert.ok(prepared.ok)
    const ref = app.approve(prepared.candidate)
    app.approvals.get(ref)!.expiresAt = '2026-10-14T02:00:00.000Z'
    const result = await bridge.admitCandidate(prepared.candidate, ref)
    assert.ok(!result.ok)
    assert.equal(result.code, 'BUDGET_AUTHORITY_EXPIRED')
    assert.equal(app.registry.getByHandoffId(app.assignment.handoffId), undefined)
  })
})
