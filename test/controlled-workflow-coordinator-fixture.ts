import assert from 'node:assert/strict'
import { z } from 'zod'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { ControlledWorkflowCoordinator } from '../src/multi-agent/controlled-workflow-coordinator.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint, type SingleStepRequest, type SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import type { SupervisorPlanningInput, SupervisorPlanningResult } from '../src/multi-agent/supervisor-planning-service.js'
import { RuntimeContextFactory, ExecutionDomainRegistry, createBudgetGrant, createBudgetUsage, budgetGrantDigest,
  createPermissionContext, ProviderRegistry, ExplicitModelRouter, MockModelProvider, createModelCapability,
  createCheckpointDecision } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import type { AgentStep } from '../src/types.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

export const NOW = '2026-10-18T00:00:00Z'
const model = { provider_id: 'workflow-offline', model_id: 'scripted-executor', model_version: 'offline' }
export type WorkflowOptions = {
  failTool?: 'A' | 'B'; validatorFail?: 'A' | 'B'; finalFail?: boolean; missingEvidence?: 'A' | 'B'
  unknownCriterion?: 'A' | 'B'; toolBudget?: number; providerBudget?: number
  dependency?: 'cycle' | 'unknown'; taskId?: string; revision?: number
  beforeResponse?: (sequence: number) => Promise<void>; beforeTool?: (stepId: 'A' | 'B') => Promise<void>
}
function response(step: AgentStep, sequence: number): AgentStep {
  const usage = { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'workflow-offline' }
  return { ...step, usage, provider_telemetry: { logical_request_id: `workflow-logical-${sequence}`, stream: false,
    physical_attempts: [{ physical_attempt_id: `workflow-physical-${sequence}`, attempt_number: 1,
      started_at: NOW, completed_at: NOW, outcome: 'SUCCEEDED', status: 200 }], finish_reason: 'stop', usage } }
}

export async function setupWorkflow(options: WorkflowOptions = {}) {
  const context = new RuntimeContextFactory({ namespace: 'workflow-offline' }).create({ task_id: options.taskId ?? 'workflow-task',
    run_id: 'workflow-run', session_id: 'workflow-session', agent_id: 'workflow-supervisor', agent_role: 'supervisor' })
  const limits = { max_turns: 8, max_tool_calls: options.toolBudget ?? 2, max_input_tokens: 10000,
    max_output_tokens: 1000, max_provider_attempts: options.providerBudget ?? 4, max_agent_attempts: 4, max_revisions: 4 }
  const rootLimits = { max_turns: 40, max_tool_calls: 20, max_input_tokens: 100000, max_output_tokens: 10000,
    max_provider_attempts: 40, max_agent_attempts: 20, max_revisions: 20 }
  const parent = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'workflow-parent', root_grant_id: 'workflow-root',
    allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
    issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: NOW, allocated_before: createBudgetUsage(),
    root_limits: rootLimits, limits })
  const child = createBudgetGrant({ ...parent, grant_id: 'workflow-executor', scope: 'REVISION_EXECUTION', revision_no: 1,
    parent_grant_id: parent.grant_id, parent_usage_ack_id: 'workflow-parent-ack', allocation_sequence: 1,
    allocated_before: budgetAllocationForLimits(parent), limits })
  const finalCriteria = [{ id: 'task-consumed', type: 'tool_called' as const,
    target: options.finalFail ? 'never_called' : 'mcp__workflow__consume_value' }]
  const baseline: SupervisorPlanningInput = { objective: 'Produce an in-memory value, then consume its trusted completion reference',
    requiredConstraints: ['No filesystem writes or network'], authorizedTools: ['mcp__workflow__produce_value', 'mcp__workflow__consume_value'],
    authorizedResources: [], acceptanceBaseline: finalCriteria, baselineRevision: options.revision ?? 1,
    identity: { task_id: context.run.task_id, run_id: context.run.run_id, session_id: context.run.session_id,
      agent_id: context.identity.agent_id }, callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) },
    maxSteps: 2, maxStepAttempts: 1 }
  const proposal: Extract<SupervisorPlanningResult, { ok: true }> = { ok: true,
    plan: { schemaVersion: '1.0', planId: 'workflow-plan', objective: baseline.objective, assumptions: [],
      constraints: baseline.requiredConstraints, successCriteria: finalCriteria, createdAt: NOW, revision: options.revision ?? 1,
      steps: ['A', 'B'].map(id => ({ id, title: `Step ${id}`, description: `Execute only step ${id}`,
        dependsOn: id === 'A' ? options.dependency === 'cycle' ? ['B'] : [] : [options.dependency === 'unknown' ? 'missing' : 'A'],
        allowedTools: [id === 'A' ? 'mcp__workflow__produce_value' : 'mcp__workflow__consume_value'], expectedInputs: id === 'A' ? [] : ['trusted completion of A'],
        expectedOutputs: [id === 'A' ? 'VALUE_42' : 'CONSUMED_VALUE_42'], successCriteria: [{ id: `step-${id}`, type:
          options.unknownCriterion === id ? 'custom_evaluator' : 'tool_called',
        target: options.validatorFail === id ? 'never_called' : id === 'A' ? 'mcp__workflow__produce_value' : 'mcp__workflow__consume_value' }],
        maxAttempts: 1, optional: false })) },
    binding: { identity: baseline.identity, baselineRevision: baseline.baselineRevision,
      baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints,
        acceptance: baseline.acceptanceBaseline, revision: baseline.baselineRevision }),
      authorityDigest: sha256Canonical({ tools: baseline.authorizedTools, resources: baseline.authorizedResources,
        maxSteps: baseline.maxSteps, maxStepAttempts: baseline.maxStepAttempts }), grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) },
    stepResources: [{ stepId: 'A', resourceIds: [] }, { stepId: 'B', resourceIds: [] }], semanticReview: 'PENDING_REVIEW',
    executionAuthorized: false, evidence: { purpose: 'INITIAL_PLAN', operationId: 'workflow-plan-fixture',
      traceEventIds: [], reservationIds: [], validation: 'PASSED' } }
  const calls = { A: 0, B: 0, order: [] as string[], consumedRefs: [] as string[] }
  const tools = new ToolRegistry([
    { name: 'mcp__workflow__produce_value', description: 'Produce a value only in memory', inputSchema: { type: 'object' }, schema: z.object({}),
      run: async () => { calls.A++; calls.order.push('A'); await options.beforeTool?.('A')
        return { ok: options.failTool !== 'A', output: options.failTool === 'A' ? 'PRODUCE_FAILED' : 'VALUE_42' } } },
    { name: 'mcp__workflow__consume_value', description: 'Consume the trusted predecessor reference in memory', inputSchema: { type: 'object' },
      schema: z.object({ completionRef: z.string().min(1) }), run: async input => {
        const parsed = z.object({ completionRef: z.string().min(1) }).parse(input)
        calls.B++; calls.order.push('B'); calls.consumedRefs.push(parsed.completionRef); await options.beforeTool?.('B')
        return { ok: options.failTool !== 'B', output: options.failTool === 'B' ? 'CONSUME_FAILED' : 'CONSUMED_VALUE_42' } } },
  ])
  const registry = new ExecutionDomainRegistry()
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  let authorizationPreparation: (() => void) | undefined
  const approvalLookup = Object.assign(trustedLookup(approvals), { prepareCurrent: () => authorizationPreparation?.() })
  const checkpoints = ['checkpoint-A', 'checkpoint-B', 'checkpoint-final']
  const handoffBridge = new SupervisorHandoffBridge({ baseline, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['mcp__workflow__produce_value', 'mcp__workflow__consume_value'], policy_version: 'workflow-control' }),
    parentBudgetGrant: parent, executorBudgetGrant: child, executorId: 'workflow-executor', executorModelIdentity: { routing_profile: 'offline' },
    mandatoryCheckpoints: checkpoints, checkpointReviewPolicy: checkpoints.map(checkpointId => ({ checkpointId, semanticReview: 'NOT_REQUIRED' })),
    workflow: { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-B' }, finalCheckpointId: 'checkpoint-final' },
    baseTools: tools, registry, lookupApproval: approvalLookup, clock: () => new Date(NOW) })
  const prepared = await handoffBridge.createCandidate(proposal, { handoffId: 'workflow-handoff', assignmentId: 'workflow-assignment' })
  if (!prepared.ok) return { prepared, calls, proposal, handoffBridge }
  const candidate = prepared.candidate
  const approvalRef = 'workflow-approval'
  const reviewStage = candidate.planRevision === 0 ? 'EXECUTION_REVIEW' : 'REVISION_REVIEW'
  approvals.set(approvalRef, { expiresAt: '2026-10-18T01:00:00Z', decision: { schema_version: INTEGRATION_SCHEMA_VERSION,
    review_id: approvalRef, request_id: candidate.approvalRequestId, task_id: context.run.task_id, run_id: context.run.run_id,
    revision_no: candidate.planRevision, review_stage: reviewStage,
    idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, candidate.planRevision, reviewStage),
    decision: 'APPROVED', summary: 'Isolated offline workflow approval', decided_at: NOW } })
  const admission = await handoffBridge.admitCandidate(candidate, approvalRef)
  assert.ok(admission.ok, JSON.stringify(admission))
  const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
  let sequence = 0
  const requests: Parameters<MockModelProvider['request']>[0][] = []
  let dependencyRef = 'NO_TRUSTED_COMPLETION'
  class WorkflowProvider extends MockModelProvider {
    override async request(request: Parameters<MockModelProvider['request']>[0]): Promise<AgentStep> {
      requests.push(request)
      const step = await super.request(request)
      sequence++
      await options.beforeResponse?.(sequence)
      if (sequence === 3 && step.type === 'tool_calls') {
        const content = request.messages.find(message => message.role === 'user')?.content
        const dependencies = z.object({ dependencyResults: z.array(z.object({ completion: z.object({ completionId: z.string() }),
          evidence: z.object({ tools: z.array(z.object({ output: z.string() })) }) })) }).parse(JSON.parse(String(content)))
        assert.equal(dependencies.dependencyResults.length, 1)
        assert.equal(dependencies.dependencyResults[0].evidence.tools[0].output, 'VALUE_42')
        dependencyRef = dependencies.dependencyResults[0].completion.completionId
        step.calls[0].input = { completionRef: dependencyRef }
      }
      if (options.missingEvidence === (sequence <= 2 ? 'A' : 'B')) { delete step.usage; delete step.provider_telemetry }
      return step
    }
  }
  const provider = new WorkflowProvider({ provider_id: model.provider_id,
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
    responses: [response({ type: 'tool_calls', calls: [{ id: 'workflow-tool-A', toolName: 'mcp__workflow__produce_value', input: {} }] }, 1),
      response({ type: 'assistant', content: 'Step A returned a value; task final criteria are not yet satisfied', kind: 'final' }, 2),
      response({ type: 'tool_calls', calls: [{ id: 'workflow-tool-B', toolName: 'mcp__workflow__consume_value', input: { completionRef: 'placeholder' } }] }, 3),
      response({ type: 'assistant', content: 'Step B finished', kind: 'final' }, 4)] })
  const providers = new ProviderRegistry(); providers.registerProvider(provider)
  const router = new ExplicitModelRouter(providers, { executor: model })
  const bridge = new ExecutorSingleStepBridge(handoffBridge, router)
  const base = { domain, candidate, approvalRef, executorId: domain.context.identity.agent_id,
    budgetGrantId: child.grant_id, budgetGrantDigest: budgetGrantDigest(child) }
  const coordinator = new ControlledWorkflowCoordinator(bridge, handoffBridge, { ...base, attempts: { A: 'workflow-attempt-A', B: 'workflow-attempt-B' } })
  const records = new Map<string, TrustedCheckpointControlRecord>()
  const control = new CheckpointControlDecisionBridge(handoffBridge, trustedLookup(records), () => new Date(NOW))
  async function approve(result: SingleStepResult, checkpointId: string) {
    const decisionRef = `workflow-control-${checkpointId}`
    const request = { domain, candidate, result, approvalRef, checkpointId, decisionRef }
    const binding = control.binding(request)
    records.set(decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: NOW, expiresAt: '2026-10-18T01:00:00Z', decision: createCheckpointDecision({ decision_id: decisionRef,
        checkpoint_id: checkpointId, validation_id: binding.validationId, decision: 'APPROVE_CONTINUE',
        decided_by: candidate.handoff.source_agent_id, reason_code: 'ISOLATED_OFFLINE_REVIEW', logical_sequence: 3,
        causal_parent_ref: `binding-${sha256Canonical(binding)}` }) })
    const accepted = await control.apply(request)
    assert.ok(accepted.ok, JSON.stringify(accepted))
    return accepted
  }
  return { prepared, calls, proposal, handoffBridge, candidate, approvals, domain, provider, requests, bridge, base, coordinator,
    records, control, approve, dependencyRef: () => dependencyRef,
    onAuthorizationPreparation: (hook?: () => void) => { authorizationPreparation = hook },
    request: (stepId: 'A' | 'B', additions: Partial<SingleStepRequest> = {}): SingleStepRequest => ({ ...base,
      stepId, attemptId: `workflow-attempt-${stepId}`, ...additions }),
    checkpoint: (result: SingleStepResult, id: string) => getSingleStepCheckpoint(result, domain, id) }
}

export async function workflowFixture(options: WorkflowOptions = {}) {
  const app = await setupWorkflow(options)
  assert.ok('coordinator' in app && app.coordinator, JSON.stringify(app.prepared))
  return app
}
