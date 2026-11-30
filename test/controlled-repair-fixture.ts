import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { codingSha256, createCodingEvidenceAuthority, type CodingEvidenceAuthority,
  type CodingEvidencePolicy } from '../src/multi-agent/coding-execution-evidence.js'
import { createLegacyCodingEvidenceTools as createCodingWorkspaceTools } from '../src/multi-agent/coding-workspace-tools.js'
import { ControlledRepairCoordinator, createRepairWorkflowAttempt,
  type RepairWorkflowAttempt } from '../src/multi-agent/controlled-repair-coordinator.js'
import { ExecutorSingleStepBridge, getSingleStepCodingEvidence,
  type SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { SupervisorSemanticReviewService } from '../src/multi-agent/supervisor-semantic-review-service.js'
import { validateRepairPlanProposal, type SupervisorPlanningInput,
  type SupervisorPlanningResult } from '../src/multi-agent/supervisor-planning-service.js'
import { AgentRuntime, BudgetManager, ExecutionDomainRegistry, ExplicitModelRouter, FileResourceScope, InMemoryBudgetLedgerStore,
  MockModelProvider, ProviderRegistry, RuntimeContextFactory, TraceCollector, addBudgetUsage, budgetGrantDigest,
  createBudgetGrant, createBudgetUsage, createCheckpointDecision, createModelCapability, createPermissionContext,
  createOpenAIResponsesProvider, createProviderConfiguration,
  type BudgetGrant, type ExecutionDomainAdmissionOptions } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import type { AgentStep } from '../src/types.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

export const REPAIR_INITIAL_SOURCE = 'export function add(a, b) { return 0 }\n'
export const REPAIR_FIXED_SOURCE = 'export function add(a, b) { return a + b }\n'
export const REPAIR_WRONG_SOURCES = [
  'export function add(a, b) { return a - b }\n',
  'export function add(a, b) { return a * b }\n',
  'export function add(a, b) { return a / b }\n',
] as const

type RepairOptions = ConstructorParameters<typeof ControlledRepairCoordinator>[1]
type Preparation = Parameters<RepairOptions['prepareRevision']>[0]
type RepairPacket = Parameters<RepairOptions['repairSource']['decide']>[0]
type SupervisorPacket = Parameters<RepairOptions['supervisorSource']['diagnose']>[0]
type Mode = Preparation['mode']
const reviewPacketSchema = z.object({ reviewTarget: z.unknown(), untrustedEvidencePacket: z.object({
  requiredCriterionIds: z.array(z.string()), evidenceRefs: z.array(z.object({ evidence_id: z.string() }).passthrough()),
  validation: z.object({ status: z.string() }).passthrough(), supplementalEvidence: z.object({
    sourceDiff: z.unknown(), sourceFiles: z.unknown(), testLogs: z.unknown(), codingEvidence: z.array(z.unknown()),
  }).passthrough(),
}).passthrough() })
export type RepairFixtureOptions = Readonly<{
  patches?: readonly string[]
  maxExecutorAttempts?: number
  maxSupervisorAttempts?: number
  supervisorDecision?: 'REPLAN' | 'REQUEST_TAKEOVER' | 'STOP'
  repairDecision?: 'REPAIR' | 'STOP'
  denyRevision?: Mode
  noWriteRevision?: number
  wrongPolicyRevision?: number
  unknownRevision?: number
  toolBudget?: number
  controlProviderBudget?: number
  controlRevisionBudget?: number
  rootToolLimit?: number
  requireReview?: boolean
  expireRevision?: number
  afterWrite?: (revision: number) => Promise<void>
  beforeRevision?: (input: Preparation) => Promise<void>
  beforeRepairDecision?: (packet: RepairPacket) => Promise<void>
  beforeSupervisorDecision?: (packet: SupervisorPacket) => Promise<void>
  revisionPolicy?: (policy: CodingEvidencePolicy, input: Preparation) => CodingEvidencePolicy
  revisionAuthority?: (authority: CodingEvidenceAuthority, input: Preparation) => CodingEvidenceAuthority
  omitRevisionCodingContract?: boolean
}>

function response(step: AgentStep, sequence: number, now: string): AgentStep {
  const usage = { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'repair-offline' }
  return { ...step, usage, provider_telemetry: { logical_request_id: `repair-logical-${sequence}`, stream: false,
    physical_attempts: [{ physical_attempt_id: `repair-physical-${sequence}`, attempt_number: 1,
      started_at: now, completed_at: now, outcome: 'SUCCEEDED', status: 200 }], finish_reason: 'stop', usage } }
}

/** Only fixture construction creates the initial project. Every subsequent source
 * change is dispatched through the existing scoped write_file tool. */
export async function setupRepairFixture(options: RepairFixtureOptions = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'minicode-p0-c-repair-'))
  const sourcePath = path.join(workspaceRoot, 'add.mjs')
  const testPath = path.join(workspaceRoot, 'check.mjs')
  const testSource = ["import assert from 'node:assert/strict'", "import { add } from './add.mjs'",
    'assert.equal(add(2, 3), 5)', 'assert.equal(add(-4, 7), 3)', "console.log('real repaired add tests passed')", ''].join('\n')
  await writeFile(sourcePath, REPAIR_INITIAL_SOURCE)
  await writeFile(testPath, testSource)
  const guardUri = process.env.MINICODE_P0_C_TEST_GUARD ?? process.env.MINICODE_P0_B_TEST_GUARD
  assert.ok(guardUri?.startsWith('file:'), 'The reviewed strict offline guard is required for real coding tests')
  const context = new RuntimeContextFactory({ namespace: 'repair-offline' }).create({ task_id: `repair-task-${id}`,
    run_id: `repair-run-${id}`, session_id: `repair-session-${id}`, agent_id: `repair-planner-${id}`, agent_role: 'supervisor' })
  const maxExecutorAttempts = options.maxExecutorAttempts ?? 3
  const maxSupervisorAttempts = options.maxSupervisorAttempts ?? 1
  const stageLimit = maxExecutorAttempts + maxSupervisorAttempts
  const controlLimits = { max_turns: 12, max_tool_calls: 0, max_input_tokens: 1000000, max_output_tokens: 10000,
    max_provider_attempts: options.controlProviderBudget ?? 12, max_agent_attempts: 0, max_revisions: options.controlRevisionBudget ?? 12 }
  const stageLimits = { max_turns: 8, max_tool_calls: options.toolBudget ?? 2, max_input_tokens: 100000,
    max_output_tokens: 2000, max_provider_attempts: 4, max_agent_attempts: 4, max_revisions: 4 }
  const rootLimits = { max_turns: controlLimits.max_turns + stageLimit * stageLimits.max_turns,
    max_tool_calls: options.rootToolLimit ?? stageLimit * stageLimits.max_tool_calls,
    max_input_tokens: controlLimits.max_input_tokens + stageLimit * stageLimits.max_input_tokens,
    max_output_tokens: controlLimits.max_output_tokens + stageLimit * stageLimits.max_output_tokens,
    max_provider_attempts: controlLimits.max_provider_attempts + stageLimit * stageLimits.max_provider_attempts,
    max_agent_attempts: stageLimit * stageLimits.max_agent_attempts,
    max_revisions: controlLimits.max_revisions + stageLimit * stageLimits.max_revisions }
  const parent = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: `repair-control-${id}`,
    root_grant_id: `repair-root-${id}`, allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: options.expireRevision === undefined ? now : new Date(Date.parse(now) - 60000).toISOString(),
    allocated_before: createBudgetUsage(), root_limits: rootLimits, limits: controlLimits })
  const store = new InMemoryBudgetLedgerStore()
  class RepairRegistry extends ExecutionDomainRegistry {
    override admit(input: ExecutionDomainAdmissionOptions) { return super.admit({ ...input, budget_store: store }) }
  }
  const registry = new RepairRegistry()
  const controlTrace = new TraceCollector(context.run)
  const controlBudget = await BudgetManager.create({ context, budget_grant: parent, store, trace: controlTrace })
  const authority = createCodingEvidenceAuthority()
  const permissions = createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
    allowed_tools: ['write_file', 'run_command'], policy_version: 'repair-control-v1' })
  const scope = await FileResourceScope.create({ context, policy_version: 'repair-files-v1', resolution_base: workspaceRoot,
    allowed_roots: [], allowed_files: [sourcePath, testPath] })
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  const records = new Map<string, TrustedCheckpointControlRecord>()
  const approvalLookup = trustedLookup(approvals)
  const recordLookup = trustedLookup(records)
  const grants: BudgetGrant[] = [parent]
  const patches = options.patches ?? [REPAIR_FIXED_SOURCE]
  const calls = { write: 0, test: 0, order: [] as string[] }
  const requests: Parameters<MockModelProvider['request']>[0][] = []
  const repairPackets: RepairPacket[] = []
  const supervisorPackets: SupervisorPacket[] = []
  const preparations: Preparation[] = []
  const reviewPackets: z.infer<typeof reviewPacketSchema>[] = []
  const stages: RepairStage[] = []

  async function makeStage(preparation?: Preparation): Promise<RepairStage> {
    const revision = stages.length + 1
    const before = await readFile(sourcePath, 'utf8')
    const patch = patches[revision - 1] ?? patches.at(-1)!
    const grantParent = grants.at(-1)!
    const child = createBudgetGrant({ ...grantParent, grant_id: `repair-stage-${id}-${revision}`,
      parent_grant_id: grantParent.grant_id, parent_usage_ack_id: `repair-allocation-${id}-${revision}`,
      allocation_sequence: grantParent.allocation_sequence + 1, scope: 'REVISION_EXECUTION', revision_no: grantParent.revision_no + 1,
      allocated_before: addBudgetUsage(grantParent.allocated_before, budgetAllocationForLimits(grantParent)), limits: stageLimits,
      ...(options.expireRevision === revision ? { deadline: new Date(Date.parse(now) - 1000).toISOString() } : {}) })
    const checkpoints = [`repair-${revision}-A`, `repair-${revision}-B`, `repair-${revision}-final`]
    const finalCriteria = [{ id: 'repair-task-final', type: 'custom_evaluator' as const, target: 'coding:task-final' }]
    const baseline: SupervisorPlanningInput = { objective: 'Fix add and prove the pinned local tests against the changed version',
      requiredConstraints: ['Only the isolated source and pinned test command; no network or dependency installation'],
      authorizedTools: ['write_file', 'run_command'], authorizedResources: [{ id: 'repair-source', target: sourcePath },
        { id: 'repair-test', target: testPath }], acceptanceBaseline: finalCriteria, baselineRevision: revision,
      identity: { task_id: context.run.task_id, run_id: context.run.run_id, session_id: context.run.session_id,
        agent_id: context.identity.agent_id }, callBudget: { grantId: grantParent.grant_id, grantDigest: budgetGrantDigest(grantParent) },
      maxSteps: 2, maxStepAttempts: 1 }
    const plan = { schemaVersion: '1.0' as const, planId: `repair-plan-${id}`, objective: baseline.objective,
      assumptions: [], constraints: baseline.requiredConstraints, successCriteria: finalCriteria, createdAt: now, revision,
      steps: ['A', 'B'].map(stepId => ({ id: stepId, title: `Repair ${stepId}`, description: stepId === 'A' ? 'Apply the approved patch' : 'Run the pinned test',
        dependsOn: stepId === 'A' ? [] : ['A'], allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: stepId === 'A' ? [] : ['trusted completion of A'], expectedOutputs: [stepId === 'A' ? 'trusted source diff' : 'trusted test exit code'],
        successCriteria: [{ id: `repair-${stepId}`, type: 'custom_evaluator' as const,
          target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }], maxAttempts: 1, optional: false })) }
    const binding = { identity: baseline.identity, baselineRevision: baseline.baselineRevision,
      baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints,
        acceptance: baseline.acceptanceBaseline, revision: baseline.baselineRevision }),
      authorityDigest: sha256Canonical({ tools: baseline.authorizedTools, resources: baseline.authorizedResources,
        maxSteps: baseline.maxSteps, maxStepAttempts: baseline.maxStepAttempts }), grantId: grantParent.grant_id,
      grantDigest: budgetGrantDigest(grantParent) }
    const stepResources = [{ stepId: 'A', resourceIds: ['repair-source'] },
      { stepId: 'B', resourceIds: ['repair-source', 'repair-test'] }]
    const proposal: SupervisorPlanningResult = preparation
      ? validateRepairPlanProposal(baseline, { plan, binding, stepResources }, preparation.repairContext)
      : { ok: true, plan, binding, stepResources, semanticReview: 'PENDING_REVIEW', executionAuthorized: false,
        evidence: { purpose: 'INITIAL_PLAN', operationId: `repair-initial-${id}`, traceEventIds: [], reservationIds: [], validation: 'PASSED' } }
    assert.ok(proposal.ok, JSON.stringify(proposal))
    const stageCalls = { write: 0, test: 0, attemptedWrite: 0, attemptedTest: 0 }
    const codingTools = await createCodingWorkspaceTools({ workspaceRoot, writableFiles: ['add.mjs'], observedFiles: ['add.mjs', 'check.mjs'],
      authority, command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 8192,
        requiredFileSha256: [{ path: 'add.mjs', sha256: codingSha256(patch) }] }, nodeOptions: `--import=${guardUri}` })
    const tools = new ToolRegistry(codingTools.definitions.map(definition => ({ ...definition,
      run: async (input: unknown, toolContext: Parameters<typeof definition.run>[1]) => {
        if (definition.name === 'write_file') stageCalls.attemptedWrite++
        else stageCalls.attemptedTest++
        const result = await definition.run(input, toolContext)
        for (const artifact of result.codingEvidence ?? []) {
          if (artifact.kind === 'FILE_CHANGE') { calls.write++; stageCalls.write++; calls.order.push(`${revision}:write_file`) }
          if (artifact.kind === 'TEST_COMMAND') { calls.test++; stageCalls.test++; calls.order.push(`${revision}:run_command`) }
        }
        if (definition.name === 'write_file') {
          await options.afterWrite?.(revision)
          if (options.unknownRevision === revision) throw new Error('controlled result loss after local repair write')
        }
        return result
      } })))
    const mode: Mode | 'INITIAL_EXECUTOR' = preparation?.mode ?? 'INITIAL_EXECUTOR'
    const executorId = `repair-${mode === 'SUPERVISOR_TAKEOVER' ? 'takeover' : 'executor'}-${id}-${revision}`
    const handoffBridge = new SupervisorHandoffBridge({ baseline, supervisorContext: context, parentPermission: permissions,
      parentResourceScope: scope, parentBudgetGrant: grantParent, executorBudgetGrant: child, executorId,
      executorModelIdentity: { routing_profile: mode === 'SUPERVISOR_TAKEOVER' ? 'offline-restricted-supervisor-takeover' : 'offline-executor-repair' },
      mandatoryCheckpoints: checkpoints, checkpointReviewPolicy: checkpoints.map(checkpointId => ({ checkpointId,
        semanticReview: options.requireReview ? 'REQUIRED' : 'NOT_REQUIRED', adoption: 'AUTOMATIC' })),
      workflow: { stepCheckpoints: { A: checkpoints[0], B: checkpoints[1] }, finalCheckpointId: checkpoints[2] },
      baseTools: tools, registry, lookupApproval: approvalLookup, clock: () => new Date(now),
      ...(preparation ? { repairContext: preparation.repairContext } : {}) })
    const prepared = await handoffBridge.createCandidate(proposal, { handoffId: `repair-handoff-${id}-${revision}`,
      assignmentId: `repair-assignment-${id}`, ...(preparation ? { previousHandoff: stages.at(-1)!.attempt.request.candidate.handoff,
        revisionReason: mode } : {}) })
    assert.ok(prepared.ok, JSON.stringify(prepared))
    const candidate = prepared.candidate
    const approvalRef = `repair-approval-${id}-${revision}`
    approvals.set(approvalRef, { expiresAt, decision: { schema_version: INTEGRATION_SCHEMA_VERSION, review_id: approvalRef,
      request_id: candidate.approvalRequestId, task_id: context.run.task_id, run_id: context.run.run_id,
      revision_no: candidate.planRevision, review_stage: 'REVISION_REVIEW',
      idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, candidate.planRevision, 'REVISION_REVIEW'),
      decision: 'APPROVED', summary: 'Independent offline approval of this exact isolated repair revision', decided_at: now } })
    const admission = await handoffBridge.admitCandidate(candidate, approvalRef)
    assert.ok(admission.ok, JSON.stringify(admission))
    const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
    const model = { provider_id: `repair-offline-${revision}`, model_id: mode === 'SUPERVISOR_TAKEOVER' ? 'mock-supervisor-coder' : 'mock-executor-coder',
      model_version: 'offline' }
    const first: AgentStep = options.noWriteRevision === revision ? { type: 'assistant', content: 'I repaired it successfully', kind: 'final' }
      : { type: 'tool_calls', calls: [{ id: `repair-write-${revision}`, toolName: 'write_file', input: { path: 'add.mjs', content: patch } }] }
    class RepairProvider extends MockModelProvider {
      override async request(request: Parameters<MockModelProvider['request']>[0]): Promise<AgentStep> {
        requests.push(request)
        return super.request(request)
      }
    }
    const provider = new RepairProvider({ provider_id: model.provider_id,
      models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
      responses: [response(first, revision * 10 + 1, now), response({ type: 'assistant', content: 'Patch returned; independent validation remains', kind: 'final' }, revision * 10 + 2, now),
        response({ type: 'tool_calls', calls: [{ id: `repair-test-${revision}`, toolName: 'run_command',
          input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } }] }, revision * 10 + 3, now),
        response({ type: 'assistant', content: 'Test returned; independent approval remains', kind: 'final' }, revision * 10 + 4, now)] })
    const providers = new ProviderRegistry(); providers.registerProvider(provider)
    const router = new ExplicitModelRouter(providers, { executor: model })
    const pinnedPolicy = { workspaceRoot, targetPath: 'add.mjs', expectedBeforeSha256: codingSha256(before),
      expectedAfterSha256: codingSha256(options.wrongPolicyRevision === revision ? REPAIR_FIXED_SOURCE : patch),
      testCommand: { command: process.execPath, args: ['check.mjs'], cwd: '.' }, testFiles: [{ path: 'check.mjs', sha256: codingSha256(testSource) }] }
    const policy = preparation && options.revisionPolicy ? options.revisionPolicy(pinnedPolicy, preparation) : pinnedPolicy
    const bridgeAuthority = preparation && options.revisionAuthority ? options.revisionAuthority(authority, preparation) : authority
    const bridge = new ExecutorSingleStepBridge(handoffBridge, router, undefined,
      preparation && options.omitRevisionCodingContract ? undefined : { authority: bridgeAuthority, policy })
    const request = { domain, candidate, approvalRef, executorId, budgetGrantId: child.grant_id,
      budgetGrantDigest: budgetGrantDigest(child), attempts: { A: `repair-attempt-${id}-${revision}-A`, B: `repair-attempt-${id}-${revision}-B` } }
    const attempt = createRepairWorkflowAttempt({ bridge, authorization: handoffBridge, request })
    const control = new CheckpointControlDecisionBridge(handoffBridge, recordLookup, () => new Date(now))
    grants.push(child)
    const stage: RepairStage = { revision, mode, attempt, handoffBridge, bridge, domain, candidate, approvalRef, grant: child, policy, provider,
      calls: stageCalls, control, patch, before }
    stages.push(stage)
    return stage
  }

  type RepairStage = {
    revision: number; mode: Mode | 'INITIAL_EXECUTOR'; attempt: RepairWorkflowAttempt
    handoffBridge: SupervisorHandoffBridge; bridge: ExecutorSingleStepBridge
    domain: RepairWorkflowAttempt['request']['domain']; candidate: RepairWorkflowAttempt['request']['candidate']
    approvalRef: string; grant: BudgetGrant; policy: CodingEvidencePolicy
    provider: MockModelProvider; calls: { write: number; test: number; attemptedWrite: number; attemptedTest: number }
    control: CheckpointControlDecisionBridge; patch: string; before: string
  }
  const initialStage = await makeStage()
  const coordinator = new ControlledRepairCoordinator(initialStage.attempt, { maxExecutorAttempts, maxSupervisorAttempts,
    budgetLineage: [parent, initialStage.grant], controlBudget,
    repairSource: { decide: async packet => { repairPackets.push(packet); await options.beforeRepairDecision?.(packet)
      return { action: options.repairDecision ?? 'REPAIR' } } },
    supervisorSource: { diagnose: async packet => { supervisorPackets.push(packet); await options.beforeSupervisorDecision?.(packet)
      return { action: options.supervisorDecision ?? 'STOP' } } },
    prepareRevision: async input => {
      preparations.push(input)
      await options.beforeRevision?.(input)
      if (options.denyRevision === input.mode) return undefined
      return (await makeStage(input)).attempt
    } })

  async function review(result: SingleStepResult, checkpointId: string, verdict: 'SUPPORTS_COMPLETION' | 'CONCERNS' = 'SUPPORTS_COMPLETION') {
    const stage = stages.find(item => item.candidate.planDigest === result.evidence?.planDigest)
    assert.ok(stage)
    const model = { provider_id: `repair-review-${id}`, model_id: 'offline-advisory-review', model_version: 'offline' }
    const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: model.provider_id,
      type: 'openai-responses', base_url: 'https://offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
      models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false,
        vision: false, context_window: null }) }], options: { max_retries: 0, max_output_tokens: 2000 },
    }), { credentialResolver: () => 'OFFLINE_TEST_SENTINEL', fetchImpl: async (_url, init) => {
      const body = z.object({ input: z.array(z.object({ role: z.string(),
        content: z.union([z.string(), z.array(z.object({ text: z.string() }))]) })), tools: z.array(z.unknown()) }).parse(JSON.parse(String(init?.body)))
      assert.equal(body.tools.length, 0)
      const user = body.input.find(item => item.role === 'user')!
      const envelope = reviewPacketSchema.parse(JSON.parse(typeof user.content === 'string' ? user.content : user.content[0].text))
      reviewPackets.push(envelope)
      const evidenceRefs = envelope.untrustedEvidencePacket.evidenceRefs.map(ref => ref.evidence_id)
      const opinion = { reviewTarget: envelope.reviewTarget, verdict,
        criterionAssessments: envelope.untrustedEvidencePacket.requiredCriterionIds.map(criterionId => ({ criterionId,
          assessment: verdict === 'CONCERNS' ? 'CONCERN' : 'SUPPORTED', evidenceRefs,
          reason: verdict === 'CONCERNS' ? 'The reviewed diff needs bounded rework' : 'Mock advisory support over the actual repair evidence' })),
        evidenceRefs, concerns: verdict === 'CONCERNS' ? ['The reviewed source requires a new bounded attempt'] : [],
        requestedEvidence: [], reason: 'Advisory opinion cannot replace independent validation',
        suggestedNextAction: verdict === 'CONCERNS' ? 'REWORK_RECOMMENDATION' : 'CONTINUE_APPROVAL_PROCESS' }
      return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(opinion) }] }], usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 } }),
      { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': `repair-review-${reviewPackets.length}` } })
    } })
    const providers = new ProviderRegistry(); providers.registerProvider(provider)
    const runtime = new AgentRuntime(context, undefined, controlTrace, controlBudget, new ExplicitModelRouter(providers, { supervisor: model }))
    const service = new SupervisorSemanticReviewService(runtime, stage.handoffBridge, undefined, () => new Date(now))
    const outcome = await service.reviewCheckpoint({ domain: stage.domain, candidate: stage.candidate, result,
      approvalRef: stage.approvalRef, checkpointId, supervisorIdentity: stage.candidate.binding.identity,
      callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) } })
    return { service, outcome }
  }

  async function approve(result: SingleStepResult, checkpointId: string, semantic?: Awaited<ReturnType<typeof review>>) {
    const stage = stages.find(item => item.candidate.planDigest === result.evidence?.planDigest)
    assert.ok(stage, 'The current result must belong to an issued repair stage')
    const decisionRef = `repair-control-${id}-${checkpointId}`
    const input = { domain: stage.domain, candidate: stage.candidate, result, approvalRef: stage.approvalRef,
      checkpointId, decisionRef }
    const binding = stage.control.binding(input)
    if (semantic) {
      const trusted = await semantic.service.lookupVerifiedReview(semantic.outcome, input)
      assert.ok(trusted.ok, JSON.stringify(trusted))
    }
    records.set(decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      ...(semantic ? { semanticReview: { reviewId: semantic.outcome.evidence.reviewId, bindingDigest: sha256Canonical(binding),
        source: 'OFFLINE_REVIEW_FIXTURE' as const, status: 'APPROVED' as const, reviewDigest: sha256Canonical(semantic.outcome) } } : {}),
      issuedAt: now, expiresAt, decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: checkpointId,
        validation_id: binding.validationId, decision: 'APPROVE_CONTINUE', decided_by: context.identity.agent_id,
        reason_code: 'INDEPENDENT_ISOLATED_REPAIR_CONTROL', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }) })
    return stage.control.apply(input)
  }

  async function metrics() {
    const ledgers = await Promise.all(stages.map(stage => stage.domain.budget.getLedgerSnapshot()))
    const control = await controlBudget.getLedgerSnapshot()
    return { mockExecutorRequests: requests.length, mockRepairRequests: repairPackets.length, mockSupervisorRequests: supervisorPackets.length,
      mockReviewRequests: reviewPackets.length,
      calls: structuredClone(calls), stages: stages.length, ledgers, control,
      consumed: ledgers.reduce((usage, ledger) => addBudgetUsage(usage, ledger.consumed), control.consumed),
      reserved: ledgers.reduce((usage, ledger) => addBudgetUsage(usage, ledger.reserved), control.reserved) }
  }
  return { now, id, context, workspaceRoot, sourcePath, testPath, testSource, source: () => readFile(sourcePath, 'utf8'),
    authority, parent, grants, controlBudget, controlTrace, approvals, records, stages, calls, requests, repairPackets,
    supervisorPackets, preparations, reviewPackets, coordinator, approve, review, metrics,
    artifacts: (revision: number) => stages[revision - 1].attempt.coordinator.readCurrent().steps.flatMap(step =>
      step.result ? getSingleStepCodingEvidence(step.result, stages[revision - 1].domain) : []),
    dispose: async () => {
      assert.equal(path.dirname(path.resolve(workspaceRoot)), path.resolve(os.tmpdir()))
      assert.ok(path.basename(workspaceRoot).startsWith('minicode-p0-c-repair-'))
      try {
        if (process.env.P0_C_CAPTURE_DIR) {
          const captureRoot = path.resolve(process.env.P0_C_CAPTURE_DIR)
          const relative = path.relative(process.cwd(), captureRoot)
          assert.ok(path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`), 'Captured evidence must remain outside the repository')
          await mkdir(captureRoot, { recursive: true })
          const finalSource = await readFile(sourcePath, 'utf8')
          const finalTest = await readFile(testPath, 'utf8')
          await writeFile(path.join(captureRoot, `repair-${id}.json`), JSON.stringify({
            schemaVersion: 'minicode-p0-c-coding-test-evidence/v1', workspaceRoot,
            resources: { sourcePath, testPath, writableFiles: ['add.mjs'], observedFiles: ['add.mjs', 'check.mjs'],
              command: { command: process.execPath, args: ['check.mjs'], cwd: workspaceRoot } },
            initialSource: { content: REPAIR_INITIAL_SOURCE, sha256: codingSha256(REPAIR_INITIAL_SOURCE) },
            finalSource: { content: finalSource, sha256: codingSha256(finalSource) },
            testEntrypoint: { content: finalTest, sha256: codingSha256(finalTest) },
            finalResult: coordinator.readCurrent(), metrics: await metrics(), grants,
            stageEvidence: stages.map(stage => ({ revision: stage.revision, mode: stage.mode,
              identity: stage.domain.context.identity, domain: stage.domain.record, candidate: stage.candidate,
              approvalRef: stage.approvalRef, attempts: stage.attempt.request.attempts, policy: stage.policy,
              workflow: stage.attempt.coordinator.readCurrent(), calls: stage.calls,
              codingArtifacts: stage.attempt.coordinator.readCurrent().steps.flatMap(step =>
                step.result ? getSingleStepCodingEvidence(step.result, stage.domain) : []), trace: stage.domain.trace.read() })),
            repairPackets, supervisorPackets, reviewPackets, controlTrace: controlTrace.read(),
            realProviderRequests: 0, proxyRequests: 0,
          }, null, 2))
        }
        console.log('P0_C_FIXTURE_METRICS=' + JSON.stringify({ workspaceRoot, state: coordinator.readCurrent().state,
          mockExecutorRequests: requests.length, mockRepairRequests: repairPackets.length, mockSupervisorRequests: supervisorPackets.length,
          mockReviewRequests: reviewPackets.length,
          realCodingOperations: calls, stages: stages.length, realProviderRequests: 0, proxyRequests: 0 }))
      } finally { await rm(workspaceRoot, { recursive: true, force: true }) }
    } }
}

export type RepairFixture = Awaited<ReturnType<typeof setupRepairFixture>>
