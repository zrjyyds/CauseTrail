import { trustedLookup } from './trusted-authorization-fixture.js'
import assert from 'node:assert/strict'
import path from 'node:path'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { SupervisorPlanningService, type SupervisorPlanningInput } from '../src/multi-agent/supervisor-planning-service.js'
import { SupervisorHandoffBridge, type CheckpointReviewPolicy } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorSemanticReviewService, type SupervisorReviewOpinion } from '../src/multi-agent/supervisor-semantic-review-service.js'
import { SemanticReviewControlAdoptionBridge, type TrustedHumanConfirmation } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { CheckpointControlDecisionBridge } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry, RuntimeContextFactory,
  TraceCollector, FileResourceScope, ExecutionDomainRegistry, createBudgetGrant, createBudgetUsage, budgetGrantDigest,
  createEnvironmentCredentialResolver, createModelCapability, createOpenAIResponsesProvider, createProviderConfiguration,
  createPermissionContext, CheckpointRuntime } from '../src/runtime/index.js'
import { MockModelProvider } from '../src/runtime/provider/mock-model-provider.js'
import { ToolRegistry } from '../src/tool.js'
import type { AgentStep } from '../src/types.js'
import type { StaticTaskBudgetAllocation } from '../src/multi-agent/static-task-budget-allocation.js'

export const NOW = '2026-10-14T00:00:00Z'
const file = 'test/fixtures/supervisor-contract-v1/valid_identity.json'
const supervisorModel = { provider_id: 'supervisor-integration-responses', model_id: 'gpt-6.1-sol', model_version: 'offline' }
const executorModel = { provider_id: 'executor-integration-mock', model_id: 'scripted-deepseek-fixture', model_version: 'offline' }
type Options = { deterministic?: 'FAIL' | 'INCONCLUSIVE'; semantic?: SupervisorReviewOpinion['verdict'];
  policy?: CheckpointReviewPolicy['semanticReview'] | 'MISSING'; adoption?: CheckpointReviewPolicy['adoption'] | 'MISSING';
  forgedModelApproval?: boolean; initialValidatorFailure?: boolean; taskBudget?: StaticTaskBudgetAllocation }

/** Every scenario calls actual planning/admission/execution/review modules; only external boundaries are fixtures. */
export async function fullChain(options: Options = {}) {
  const context = options.taskBudget?.supervisorContext ?? new RuntimeContextFactory({ namespace: 'adoption-integration' }).create({ task_id: 'task-adoption',
    run_id: 'run-adoption', session_id: 'session-adoption', agent_id: 'supervisor-adoption', agent_role: 'supervisor' })
  const limits = { max_turns: 4, max_tool_calls: 4, max_input_tokens: 20000, max_output_tokens: 2000,
    max_provider_attempts: 4, max_agent_attempts: 4, max_revisions: 4 }
  const rootLimits = { max_turns: 20, max_tool_calls: 20, max_input_tokens: 100000, max_output_tokens: 10000,
    max_provider_attempts: 20, max_agent_attempts: 20, max_revisions: 20 }
  const parent = options.taskBudget?.supervisorGrant ?? createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'grant-adoption-parent',
    root_grant_id: 'grant-adoption-root', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: NOW,
    allocated_before: createBudgetUsage(), root_limits: rootLimits, limits })
  const child = options.taskBudget?.executorGrant ?? createBudgetGrant({ ...parent, grant_id: 'grant-adoption-executor', scope: 'REVISION_EXECUTION', revision_no: 1,
    parent_grant_id: parent.grant_id, parent_usage_ack_id: 'ack-adoption-parent', allocation_sequence: 1,
    allocated_before: budgetAllocationForLimits(parent) })
  const input: SupervisorPlanningInput = { objective: 'Inspect approved input with a governed memory tool',
    requiredConstraints: ['No network, no writes, do not execute step B automatically'], authorizedTools: ['read_file', 'list_files'],
    authorizedResources: [{ id: 'fixture-file', target: file }],
    acceptanceBaseline: [{ id: 'task-read', type: 'tool_called', target: 'read_file' },
      ...(options.deterministic === 'FAIL' ? [{ id: 'task-later', type: 'tool_called' as const, target: 'list_files' }] : [])],
    baselineRevision: 1, identity: { task_id: context.run.task_id, run_id: context.run.run_id,
      session_id: context.run.session_id, agent_id: context.identity.agent_id },
    callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) }, maxSteps: 2, maxStepAttempts: 1 }
  const toolsCalled = { read: 0, later: 0 }
  const tools = new ToolRegistry([
    { name: 'read_file', description: 'Offline memory result, no file content IO', inputSchema: { type: 'object' },
      schema: z.object({ path: z.string() }), resource_policy: 'read_existing_file',
      run: async () => { toolsCalled.read++; return { ok: true, output: 'MEMORY_VALUE_42' } } },
    { name: 'list_files', description: 'Later step must not run', inputSchema: { type: 'object' }, schema: z.object({}),
      run: async () => { toolsCalled.later++; return { ok: true, output: 'MUST_NOT_RUN' } } },
  ])
  const trace = options.taskBudget?.trace ?? new TraceCollector(context.run)
  const budget = await (options.taskBudget?.supervisorBudget() ?? BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: parent }))
  const providerRegistry = new ProviderRegistry()
  const supervisorCalls: { purpose: string; body: Record<string, any> }[] = []
  const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: supervisorModel.provider_id,
    type: 'openai-responses', base_url: 'https://yunbay.xyz/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: supervisorModel, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
    options: { max_retries: 0, max_output_tokens: 2000 },
  }), { credentialResolver: createEnvironmentCredentialResolver({ MINICODE_SUPERVISOR_API_KEY: 'ADOPTION_OFFLINE_SENTINEL' }),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      const message = body.input.find((item: { role: string }) => item.role === 'user')
      const request = JSON.parse(typeof message.content === 'string' ? message.content : message.content[0].text)
      supervisorCalls.push({ purpose: request.purpose, body })
      let reply: unknown
      if (request.purpose === 'INITIAL_PLAN') reply = { binding: request.binding, plan: {
        schemaVersion: '1.0', planId: 'plan-adoption', objective: request.task.objective, assumptions: [],
        constraints: request.task.requiredConstraints, successCriteria: request.task.acceptanceBaseline,
        steps: [{ id: 'A', title: 'Inspect fixture', description: 'Use the approved memory tool', dependsOn: [],
          allowedTools: ['read_file'], expectedInputs: ['fixture-file'], expectedOutputs: ['memory observation'],
          successCriteria: [{ id: 'step-read', type: options.deterministic === 'INCONCLUSIVE' ? 'custom_evaluator' : 'tool_called', target: 'read_file' }],
          maxAttempts: 1, optional: false },
        { id: 'B', title: 'Later step', description: 'Not part of this single-step execution', dependsOn: ['A'],
          allowedTools: ['list_files'], expectedInputs: [], expectedOutputs: ['later'], successCriteria: [], maxAttempts: 1, optional: false }],
        createdAt: NOW, revision: 1 }, stepResources: [{ stepId: 'A', resourceIds: ['fixture-file'] }, { stepId: 'B', resourceIds: [] }] }
      else {
        const packet = request.untrustedEvidencePacket
        const verdict = options.semantic ?? 'SUPPORTS_COMPLETION'
        const refs = packet.evidenceRefs.map((ref: { evidence_id: string }) => ref.evidence_id)
        reply = { reviewTarget: request.reviewTarget, verdict,
          criterionAssessments: packet.requiredCriterionIds.map((id: string) => ({ criterionId: id,
            assessment: verdict === 'SUPPORTS_COMPLETION' ? 'SUPPORTED' : verdict === 'CONCERNS' ? 'CONCERN' : 'INSUFFICIENT_EVIDENCE',
            evidenceRefs: refs, reason: 'Offline Responses fixture advisory assessment' })),
          evidenceRefs: refs, concerns: verdict === 'CONCERNS' ? ['Independent semantic concern fixture'] : [],
          requestedEvidence: verdict === 'INSUFFICIENT_EVIDENCE' ? ['Additional semantic evidence fixture'] : [],
          reason: 'Model opinion is never authorization', suggestedNextAction: verdict === 'SUPPORTS_COMPLETION' ? 'CONTINUE_APPROVAL_PROCESS'
            : verdict === 'CONCERNS' ? 'ESCALATE_RECOMMENDATION' : 'REQUEST_EVIDENCE',
          ...(options.forgedModelApproval ? { decision: 'APPROVE_CONTINUE', checkpointApproved: true } : {}),
        }
      }
      return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(reply) }] }], usage: { input_tokens: 30, output_tokens: 40, total_tokens: 70 } }),
      { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': `offline-${request.purpose}` } })
    } })
  const response = (step: AgentStep, index: number): AgentStep => ({ ...step,
    usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'offline-scripted' },
    provider_telemetry: { logical_request_id: `executor-logical-${index}`, stream: false,
      physical_attempts: [{ physical_attempt_id: `executor-physical-${index}`, attempt_number: 1,
        started_at: NOW, completed_at: NOW, outcome: 'SUCCEEDED', status: 200 }],
      finish_reason: 'stop', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'offline-scripted' } } })
  const executorProvider = new MockModelProvider({ provider_id: executorModel.provider_id,
    models: [{ identity: executorModel, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
    responses: [response({ type: 'tool_calls', calls: [{ id: 'memory-call-A', toolName: 'read_file', input: { path: file } }] }, 1),
      response({ type: 'assistant', content: 'Single step finished', kind: 'final' }, 2)] })
  providerRegistry.registerProvider(provider); providerRegistry.registerProvider(executorProvider)
  const router = new ExplicitModelRouter(providerRegistry, { supervisor: supervisorModel, executor: executorModel })
  const runtime = options.taskBudget ? await options.taskBudget.supervisorRuntime(router) : new AgentRuntime(context, undefined, trace, budget, router)
  const proposal = await new SupervisorPlanningService(runtime).createPlan(input)
  assert.ok(proposal.ok); assert.equal(proposal.executionAuthorized, false)
  const scope = await FileResourceScope.create({ context, policy_version: 'integration-resource-policy', resolution_base: process.cwd(),
    allowed_roots: [], allowed_files: [path.resolve(file)] })
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  const registry = options.taskBudget?.registry ?? new ExecutionDomainRegistry()
  const policy: CheckpointReviewPolicy[] = options.policy === 'MISSING' ? [] : [{ checkpointId: 'checkpoint-adoption',
    semanticReview: options.policy ?? 'REQUIRED', ...(options.adoption === 'MISSING' ? {} : { adoption: options.adoption ?? 'AUTOMATIC' }) }]
  const authorization = new SupervisorHandoffBridge({ baseline: input, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['read_file', 'list_files'], policy_version: 'integration-control' }), parentResourceScope: scope,
    parentBudgetGrant: parent, executorBudgetGrant: child, executorId: options.taskBudget?.executorId ?? 'executor-adoption', executorModelIdentity: { routing_profile: 'offline-executor' },
    mandatoryCheckpoints: ['checkpoint-adoption'], checkpointReviewPolicy: policy, baseTools: tools, registry,
    lookupApproval: trustedLookup(approvals), clock: () => new Date(NOW) })
  const candidateResult = await authorization.createCandidate(proposal, { handoffId: 'handoff-adoption', assignmentId: 'assignment-adoption' })
  assert.ok(candidateResult.ok)
  const candidate = candidateResult.candidate
  const approvalRef = 'execution-approval'
  approvals.set(approvalRef, { expiresAt: '2026-10-14T01:00:00Z', decision: { schema_version: INTEGRATION_SCHEMA_VERSION,
    review_id: approvalRef, request_id: candidate.approvalRequestId, task_id: context.run.task_id, run_id: context.run.run_id,
    revision_no: 1, review_stage: 'REVISION_REVIEW', idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, 1, 'REVISION_REVIEW'),
    decision: 'APPROVED', summary: 'Trusted control execution fixture', decided_at: NOW } })
  const admission = await authorization.admitCandidate(candidate, approvalRef)
  assert.ok(admission.ok)
  // This is set by the actual Registry injection, never a fabricated domain/result.
  const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
  const originalValidate = CheckpointRuntime.prototype.validate
  if (options.initialValidatorFailure) CheckpointRuntime.prototype.validate = function (request, validator) {
    return originalValidate.call(this, request, { identity: validator.identity, validate: async () => { throw new Error('OFFLINE_VALIDATOR_FAILURE') } })
  }
  let result
  try { result = await new ExecutorSingleStepBridge(authorization, router).execute({ domain,
    candidate: candidate, approvalRef: approvalRef, stepId: 'A', attemptId: 'attempt-A', executorId: domain.context.identity.agent_id,
    budgetGrantId: child.grant_id, budgetGrantDigest: budgetGrantDigest(child) }) }
  finally { if (options.initialValidatorFailure) CheckpointRuntime.prototype.validate = originalValidate }
  assert.equal(result.stepExecuted, true); assert.equal(result.evidenceComplete, true)
  const checkpoint = getSingleStepCheckpoint(result, domain, 'checkpoint-adoption')!
  assert.equal(checkpoint.status, 'VALIDATING'); assert.equal(checkpoint.barrier.active, true)
  const reviews = new SupervisorSemanticReviewService(runtime, authorization, undefined, () => new Date(NOW))
  const review = await reviews.reviewCheckpoint({ domain, candidate: candidate, result, approvalRef: approvalRef,
    checkpointId: 'checkpoint-adoption', supervisorIdentity: {
      task_id: context.run.task_id, run_id: context.run.run_id, session_id: context.run.session_id, agent_id: context.identity.agent_id },
    callBudget: { grantId: (await budget.getLedgerSnapshot()).grant_id, grantDigest: (await budget.getLedgerSnapshot()).grant_digest } })
  assert.equal(checkpoint.barrier.active, true); assert.equal(checkpoint.decision, undefined)
  const humans = new Map<string, TrustedHumanConfirmation>()
  let controlTime = NOW
  const adoption = new SemanticReviewControlAdoptionBridge(authorization, reviews, trustedLookup(humans), () => new Date(controlTime))
  const request = { domain, candidate: candidate, result, approvalRef: approvalRef, checkpointId: 'checkpoint-adoption', review }
  return { authorization, candidate, admission, context, runtime, budget, trace, router, approvals, approvalRef, child, supervisorCalls, executorProvider, toolsCalled, options, registry, domain, result, checkpoint, reviews, review, humans, adoption, request,
    setControlTime: (time: string) => { controlTime = time } }
}

type App = Awaited<ReturnType<typeof fullChain>>
export async function blocked(app: App, action = () => app.adoption.adopt(app.request)) {
  const beforeSupervisor = await app.budget.getLedgerSnapshot()
  const beforeExecutor = await app.domain.budget.getLedgerSnapshot()
  const beforeCalls = app.supervisorCalls.length
  const outcome = await action()
  assert.equal(outcome.ok, false); assert.equal(outcome.checkpointApproved, false)
  assert.equal(app.checkpoint.barrier.active, true); assert.notEqual(app.checkpoint.status, 'APPROVED')
  assert.equal(app.checkpoint.decision, undefined)
  assert.deepEqual(app.toolsCalled, { read: 1, later: 0 }); assert.equal(app.executorProvider.calls().length, 2)
  assert.equal(app.supervisorCalls.length, beforeCalls)
  assert.deepEqual(await app.budget.getLedgerSnapshot(), beforeSupervisor)
  assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), beforeExecutor)
  assert.equal(app.domain.trace.health().incomplete, false)
  return outcome
}
export function changeArtifactReference(app: App) {
  // A control-side reference-only fixture, not a claim that a file/test artifact was produced.
  app.checkpoint.observeCurrentArtifactRefs([{ schema_version: INTEGRATION_SCHEMA_VERSION,
    artifact_id: 'changed-control-reference', task_id: app.context.run.task_id, run_id: app.context.run.run_id,
    kind: 'TEST_RESULT', relative_path: 'offline-reference-only.json', sha256: 'a'.repeat(64), size_bytes: 1,
    media_type: 'application/json', created_at: NOW, producer: 'MINICODE' }])
}
export async function confirm(app: App, overrides: Partial<TrustedHumanConfirmation> = {}) {
  const projection = new CheckpointControlDecisionBridge(app.authorization, async () => undefined).binding(app.request)
  const verified = await app.reviews.lookupVerifiedReview(app.review, app.request)
  assert.ok(verified.ok)
  const ref = 'trusted-human-fixture'
  app.humans.set(ref, { confirmationId: ref, authorityId: app.candidate.handoff.source_agent_id, role: 'supervisor',
    source: 'TRUSTED_HUMAN_CONFIRMATION', bindingDigest: sha256Canonical(projection),
    reviewId: app.review.evidence.reviewId, reviewDigest: verified.reviewDigest, confirmedAt: NOW,
    expiresAt: '2026-10-14T01:00:00Z', revoked: false, ...overrides })
  return { ...app.request, humanConfirmationRef: ref }
}
