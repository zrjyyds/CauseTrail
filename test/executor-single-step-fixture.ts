import { trustedLookup } from './trusted-authorization-fixture.js'
import type { CheckpointReviewPolicy } from '../src/multi-agent/supervisor-handoff-bridge.js'
import assert from 'node:assert/strict'
import path from 'node:path'
import { z } from 'zod'
import { ExecutorSingleStepBridge, type SingleStepRequest } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import type { SupervisorPlanningInput, SupervisorPlanningResult } from '../src/multi-agent/supervisor-planning-service.js'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { RuntimeContextFactory, FileResourceScope, ExecutionDomainRegistry, createBudgetGrant,
  createBudgetUsage, budgetGrantDigest, createPermissionContext, ProviderRegistry, ExplicitModelRouter,
  MockModelProvider, createModelCapability } from '../src/runtime/index.js'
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
  taskBudget?: StaticTaskBudgetAllocation; beforeModelResult?: () => Promise<void> }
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
  const proposal: Extract<SupervisorPlanningResult, { ok: true }> = { ok: true,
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
  const calls = { read: 0, list: 0 }
  const tools = new ToolRegistry([
    { name: 'read_file', description: 'Pure memory tool, no file content reads', inputSchema: { type: 'object' },
      schema: z.object({ path: z.string() }), resource_policy: 'read_existing_file',
      run: async () => { calls.read++; return options.toolRun ? options.toolRun() : { ok: options.mode !== 'tool-failure', output: options.mode === 'tool-failure' ? 'MEMORY_TOOL_FAILED' : options.toolOutput ?? 'MEMORY_VALUE_42' } } },
    { name: 'list_files', description: 'Pure memory tool for a later step', inputSchema: { type: 'object' }, schema: z.object({}),
      run: async () => { calls.list++; return { ok: true, output: 'LATER_STEP_MUST_NOT_RUN' } } },
  ])
  const scope = await FileResourceScope.create({ context, policy_version: 'fixture-resources', resolution_base: process.cwd(),
    allowed_roots: [], allowed_files: targets.map(target => path.resolve(target)) })
  const registry = options.taskBudget?.registry ?? new ExecutionDomainRegistry()
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  const approvalLookup = trustedLookup(approvals)
  const handoffBridge = new SupervisorHandoffBridge({ baseline, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['read_file', 'list_files'], policy_version: 'step-control' }), parentResourceScope: scope,
    parentBudgetGrant: parent, executorBudgetGrant: child, executorId: options.taskBudget?.executorId ?? 'executor-step',
    executorModelIdentity: { routing_profile: 'offline-executor' }, mandatoryCheckpoints: options.noCheckpoint ? [] : ['checkpoint-step-final'],
    checkpointReviewPolicy: options.reviewPolicy === 'OMITTED' || options.noCheckpoint ? [] : [{ checkpointId: 'checkpoint-step-final', semanticReview: options.reviewPolicy ?? 'NOT_REQUIRED' }],
    baseTools: tools, registry, lookupApproval: approvalLookup, clock: () => new Date(NOW) })
  const prepared = await handoffBridge.createCandidate(proposal, { handoffId: 'handoff-step', assignmentId: 'assignment-step' })
  assert.ok(prepared.ok)
  const candidate = prepared.candidate
  const approvalRef = 'approval-step'
  approvals.set(approvalRef, { expiresAt: '2026-10-14T01:00:00Z', decision: {
    schema_version: INTEGRATION_SCHEMA_VERSION, review_id: approvalRef, request_id: candidate.approvalRequestId,
    task_id: context.run.task_id, run_id: context.run.run_id, revision_no: 1, review_stage: 'REVISION_REVIEW',
    idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, 1, 'REVISION_REVIEW'),
    decision: 'APPROVED', summary: 'Trusted offline approval', decided_at: NOW } })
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
  return { bridge, request, provider, calls, approvals, domain, handoffBridge, candidate, router,
    registry, context, parent, child, scope, tools, approvalLookup }
}
