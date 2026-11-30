import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { codingSha256, createCodingEvidenceAuthority } from '../src/multi-agent/coding-execution-evidence.js'
import { createLegacyCodingEvidenceTools as createCodingWorkspaceTools } from '../src/multi-agent/coding-workspace-tools.js'
import { createOfflineDualModelProviders } from '../src/multi-agent/dual-model-providers.js'
import { createDualModelWorkflow, type DualModelWorkflowOptions } from '../src/multi-agent/dual-model-workflow.js'
import { BudgetManager, ExecutionDomainRegistry, FileResourceScope, InMemoryBudgetLedgerStore,
  RuntimeContextFactory, TraceCollector, addBudgetUsage, budgetGrantDigest, createBudgetGrant,
  createBudgetUsage, createCheckpointDecision, createPermissionContext,
  type BudgetGrant, type ExecutionDomainAdmissionOptions } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

export const DUAL_INITIAL = 'export function add(a, b) { return 0 }\n'
export const DUAL_FIXED = 'export function add(a, b) { return a + b }\n'
export const DUAL_WRONG = 'export function add(a, b) { return a - b }\n'
type Preparation = Parameters<DualModelWorkflowOptions['prepareStage']>[0]
type Mode = Preparation['mode']
export type DualFixtureOptions = {
  patches?: readonly string[]
  maxExecutorAttempts?: number
  supervisorDecision?: 'REPLAN' | 'REQUEST_TAKEOVER' | 'STOP'
  repairDecision?: 'REPAIR' | 'STOP'
  denyMode?: Mode
  toolLimit?: number
  rootToolLimit?: number
  unknownRevision?: number
  noWriteRevision?: number
  wrongPolicyRevision?: number
  invalidPlanRevision?: number
  afterWrite?: (revision: number) => Promise<void>
  beforeReviewResponse?: () => Promise<void>
  beforeDiagnosisResponse?: () => Promise<void>
  beforeAuthorization?: (input: Parameters<DualModelWorkflowOptions['authorizeCandidate']>[0]) => Promise<void>
}

type WireBody = { input?: { role?: string; content?: string | { text?: string }[] }[];
  messages?: { role?: string; content?: string }[]; tools?: unknown[]; model?: string }
function response(value: unknown, requestId: string): Response {
  return new Response(JSON.stringify(value), { status: 200,
    headers: { 'content-type': 'application/json', 'x-request-id': requestId } })
}
function textResponse(value: unknown, requestId: string): Response {
  return response({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: JSON.stringify(value) }] }],
    usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 } }, requestId)
}
function userEnvelope(body: WireBody): Record<string, any> {
  const user = body.input?.find(item => item.role === 'user')
  const content = typeof user?.content === 'string' ? user.content : user?.content?.[0]?.text
  assert.ok(content, 'Expected actual Responses user envelope')
  return JSON.parse(content) as Record<string, any>
}

/** Only project initialization and teardown bypass tools. Every patch and test
 * in the exercise is dispatched by the product entrypoint through scoped tools. */
export async function setupDualFixture(options: DualFixtureOptions = {}) {
  const id = randomUUID()
  const now = new Date().toISOString()
  const deadline = new Date(Date.parse(now) + 300000).toISOString()
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'minicode-p0-d-dual-'))
  const sourcePath = path.join(workspaceRoot, 'add.mjs')
  const testPath = path.join(workspaceRoot, 'check.mjs')
  try {
  const testSource = ["import assert from 'node:assert/strict'", "import { add } from './add.mjs'",
    'assert.equal(add(2, 3), 5)', 'assert.equal(add(-4, 7), 3)', "console.log('P0-D real pinned test passed')", ''].join('\n')
  await writeFile(sourcePath, DUAL_INITIAL)
  await writeFile(testPath, testSource)
  const guardUri = process.env.MINICODE_P0_D_TEST_GUARD
  assert.ok(guardUri?.startsWith('file:'), 'Strict reviewed network guard required')
  const context = new RuntimeContextFactory({ namespace: 'dual-offline' }).create({ task_id: `dual-task-${id}`,
    run_id: `dual-run-${id}`, session_id: `dual-session-${id}`, agent_id: `dual-supervisor-${id}`, agent_role: 'supervisor' })
  const maxExecutorAttempts = options.maxExecutorAttempts ?? 3
  const stageCount = maxExecutorAttempts + 1
  const controlLimits = { max_turns: 40, max_tool_calls: 0, max_input_tokens: 2000000, max_output_tokens: 40000,
    max_provider_attempts: 40, max_agent_attempts: 0, max_revisions: 12 }
  const stageLimits = { max_turns: 8, max_tool_calls: options.toolLimit ?? 2, max_input_tokens: 100000,
    max_output_tokens: 4000, max_provider_attempts: 4, max_agent_attempts: 4, max_revisions: 4 }
  const rootLimits = { max_turns: controlLimits.max_turns + stageCount * stageLimits.max_turns,
    max_tool_calls: options.rootToolLimit ?? stageCount * stageLimits.max_tool_calls,
    max_input_tokens: controlLimits.max_input_tokens + stageCount * stageLimits.max_input_tokens,
    max_output_tokens: controlLimits.max_output_tokens + stageCount * stageLimits.max_output_tokens,
    max_provider_attempts: controlLimits.max_provider_attempts + stageCount * stageLimits.max_provider_attempts,
    max_agent_attempts: stageCount * stageLimits.max_agent_attempts,
    max_revisions: controlLimits.max_revisions + stageCount * stageLimits.max_revisions }
  const parent = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: `dual-control-${id}`,
    root_grant_id: `dual-root-${id}`, allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: now, deadline, allocated_before: createBudgetUsage(), root_limits: rootLimits, limits: controlLimits })
  const store = new InMemoryBudgetLedgerStore()
  class Registry extends ExecutionDomainRegistry {
    override admit(input: ExecutionDomainAdmissionOptions) { return super.admit({ ...input, budget_store: store }) }
  }
  const registry = new Registry()
  const controlTrace = new TraceCollector(context.run)
  const controlBudget = await BudgetManager.create({ context, budget_grant: parent, store, trace: controlTrace })
  const authority = createCodingEvidenceAuthority()
  const parentPermission = createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
    allowed_tools: ['write_file', 'run_command'], policy_version: 'dual-offline-control-v1' })
  const parentResourceScope = await FileResourceScope.create({ context, policy_version: 'dual-offline-files-v1',
    resolution_base: workspaceRoot, allowed_roots: [], allowed_files: [sourcePath, testPath] })
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  const records = new Map<string, TrustedCheckpointControlRecord>()
  const lookupApproval = trustedLookup(approvals)
  const lookupCheckpoint = trustedLookup(records)
  const grants: BudgetGrant[] = [parent]
  const preparations: Preparation[] = []
  const calls = { write: 0, test: 0, attemptedWrite: 0, attemptedTest: 0 }
  const packets: { role: string; envelope: Record<string, any> }[] = []
  const wire: { role: string; model?: string; tools: number }[] = []
  const queues = { executor: [] as { tool?: string; input?: unknown }[], takeover: [] as { tool?: string; input?: unknown }[] }
  let sequence = 0
  const supervisor: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as WireBody
    assert.equal(body.model, 'gpt-6.1-sol')
    assert.equal(body.tools?.length ?? 0, 0)
    const envelope = userEnvelope(body)
    packets.push({ role: String(envelope.purpose), envelope })
    wire.push({ role: String(envelope.purpose), model: body.model, tools: body.tools?.length ?? 0 })
    if (envelope.purpose === 'REPAIR_DECISION') {
      await options.beforeDiagnosisResponse?.()
      return textResponse({ action: options.repairDecision ?? 'REPAIR' }, `dual-${++sequence}`)
    }
    if (envelope.purpose === 'SUPERVISOR_DIAGNOSIS') return textResponse({ action: options.supervisorDecision ?? 'STOP' }, `dual-${++sequence}`)
    const task = envelope.task
    assert.ok(task && envelope.binding)
    const revision = task.baselineRevision as number
    const plan = { schemaVersion: '1.0', planId: `dual-plan-${id}`, objective: task.objective,
      assumptions: [], constraints: task.requiredConstraints, successCriteria: task.acceptanceBaseline, createdAt: now, revision,
      steps: ['A', 'B'].map(stepId => ({ id: stepId, title: `Coding ${stepId}`,
        description: stepId === 'A' ? 'Apply bounded source patch' : 'Execute the pinned test command',
        dependsOn: stepId === 'A' ? [] : ['A'], allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: stepId === 'A' ? [] : ['trusted completion of A'],
        expectedOutputs: [stepId === 'A' ? 'trusted diff and file identity' : 'trusted exit code and test log'],
        successCriteria: [{ id: `dual-${stepId}`, type: 'custom_evaluator',
          target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }], maxAttempts: 1, optional: false })) }
    if (revision === options.invalidPlanRevision) plan.steps[0].allowedTools = ['unapproved_shell']
    return textResponse({ plan, binding: envelope.binding,
      stepResources: [{ stepId: 'A', resourceIds: ['dual-source'] }, { stepId: 'B', resourceIds: ['dual-source', 'dual-test'] }] }, `dual-${++sequence}`)
  }
  const review: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as WireBody
    const envelope = userEnvelope(body)
    assert.equal(body.tools?.length ?? 0, 0)
    packets.push({ role: 'REVIEW', envelope })
    wire.push({ role: 'REVIEW', model: body.model, tools: 0 })
    await options.beforeReviewResponse?.()
    const packet = envelope.untrustedEvidencePacket
    const evidenceRefs = packet.evidenceRefs.map((ref: { evidence_id: string }) => ref.evidence_id)
    return textResponse({ reviewTarget: envelope.reviewTarget, verdict: 'SUPPORTS_COMPLETION',
      criterionAssessments: packet.requiredCriterionIds.map((criterionId: string) => ({ criterionId, assessment: 'SUPPORTED', evidenceRefs,
        reason: 'Offline advisory opinion over the actual source diff, pinned tests and Validator report' })),
      evidenceRefs, concerns: [], requestedEvidence: [], reason: 'Independent control retains final authority',
      suggestedNextAction: 'CONTINUE_APPROVAL_PROCESS' }, `dual-${++sequence}`)
  }
  function codingTransport(role: keyof typeof queues): typeof fetch {
    return async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as WireBody
      wire.push({ role, model: body.model, tools: body.tools?.length ?? 0 })
      const step = queues[role].shift()
      assert.ok(step, `No offline scripted ${role} response remains`)
      const callId = `dual-call-${++sequence}`
      if (role === 'executor') return response({ choices: [{ finish_reason: step.tool ? 'tool_calls' : 'stop',
        message: step.tool ? { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function',
          function: { name: step.tool, arguments: JSON.stringify(step.input) } }] }
          : { role: 'assistant', content: 'Tool returned; independent validation and approval remain' } }],
        usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 } }, callId)
      return response({ status: 'completed', output: step.tool
        ? [{ type: 'function_call', call_id: callId, name: step.tool, arguments: JSON.stringify(step.input) }]
        : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Scoped operation returned for independent validation' }] }],
        usage: { input_tokens: 10, output_tokens: 15, total_tokens: 25 } }, callId)
    }
  }
  const providers = createOfflineDualModelProviders({ transports: { SUPERVISOR: supervisor, DIAGNOSIS: supervisor,
    EXECUTOR: codingTransport('executor'), REVIEW: review, TAKEOVER: codingTransport('takeover') },
    maxOutputTokens: 1000, maxLogicalRequests: rootLimits.max_provider_attempts, maxPhysicalRequests: rootLimits.max_provider_attempts })
  const workflow = await createDualModelWorkflow({ providers, supervisorContext: context, controlBudget, controlTrace,
    budgetLimits: { maxLogicalRequests: rootLimits.max_provider_attempts, maxPhysicalSends: rootLimits.max_provider_attempts,
      maxTokens: rootLimits.max_input_tokens + rootLimits.max_output_tokens, maxToolCalls: rootLimits.max_tool_calls, maxDurationMs: 300000 },
    baseline: { objective: 'Repair add and prove it using the pinned isolated tests',
      requiredConstraints: ['Only exact isolated files and test command; no network or installations'],
      authorizedTools: ['write_file', 'run_command'], authorizedResources: [{ id: 'dual-source', target: sourcePath }, { id: 'dual-test', target: testPath }],
      acceptanceBaseline: [{ id: 'dual-final', type: 'custom_evaluator', target: 'coding:task-final' }], baselineRevision: 1,
      identity: { task_id: context.run.task_id, run_id: context.run.run_id, session_id: context.run.session_id, agent_id: context.identity.agent_id },
      callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) }, maxSteps: 2, maxStepAttempts: 1 },
    parentPermission, parentResourceScope, registry, authority, maxExecutorAttempts, maxSupervisorAttempts: 1,
    lookupApproval, lookupCheckpoint, clock: () => new Date(now),
    prepareStage: async input => {
      preparations.push(input)
      const { revision, parentGrant } = input
      const patch = options.patches?.[revision - 1] ?? options.patches?.at(-1) ?? DUAL_FIXED
      const before = await readFile(sourcePath)
      const grant = createBudgetGrant({ ...parentGrant, grant_id: `dual-stage-${id}-${revision}`, parent_grant_id: parentGrant.grant_id,
        parent_usage_ack_id: `dual-allocation-${id}-${revision}`, allocation_sequence: parentGrant.allocation_sequence + 1,
        scope: 'REVISION_EXECUTION', revision_no: parentGrant.revision_no + 1,
        allocated_before: addBudgetUsage(parentGrant.allocated_before, budgetAllocationForLimits(parentGrant)), limits: stageLimits })
      grants.push(grant)
      const coding = await createCodingWorkspaceTools({ workspaceRoot, writableFiles: ['add.mjs'], observedFiles: ['add.mjs', 'check.mjs'],
        authority, command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 8192,
          requiredFileSha256: [{ path: 'add.mjs', sha256: codingSha256(patch) }] }, nodeOptions: `--import=${guardUri}` })
      const tools = new ToolRegistry(coding.definitions.map(definition => ({ ...definition,
        run: async (toolInput: unknown, toolContext: Parameters<typeof definition.run>[1]) => {
          if (definition.name === 'write_file') calls.attemptedWrite++
          else calls.attemptedTest++
          const result = await definition.run(toolInput, toolContext)
          for (const artifact of result.codingEvidence ?? []) {
            if (artifact.kind === 'FILE_CHANGE') calls.write++
            if (artifact.kind === 'TEST_COMMAND') calls.test++
          }
          if (definition.name === 'write_file') {
            await options.afterWrite?.(revision)
            if (options.unknownRevision === revision) throw new Error('P0-D controlled result loss after actual file mutation')
          }
          return result
        } })))
      const queue = queues[input.mode === 'SUPERVISOR_TAKEOVER' ? 'takeover' : 'executor']
      queue.push(options.noWriteRevision === revision ? {} : { tool: 'write_file', input: { path: 'add.mjs', content: patch } }, {},
        { tool: 'run_command', input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } }, {})
      return { grant, tools, policy: { workspaceRoot, targetPath: 'add.mjs', expectedBeforeSha256: codingSha256(before),
        expectedAfterSha256: codingSha256(options.wrongPolicyRevision === revision ? DUAL_FIXED : patch),
        testCommand: { command: process.execPath, args: ['check.mjs'], cwd: '.' }, testFiles: [{ path: 'check.mjs', sha256: codingSha256(testSource) }] } }
    },
    authorizeCandidate: async input => {
      await options.beforeAuthorization?.(input)
      if (options.denyMode === input.mode) return undefined
      const candidate = input.candidate
      const approvalRef = `dual-approval-${id}-${input.revision}`
      approvals.set(approvalRef, { expiresAt: deadline, decision: { schema_version: INTEGRATION_SCHEMA_VERSION,
        review_id: approvalRef, request_id: candidate.approvalRequestId, task_id: context.run.task_id, run_id: context.run.run_id,
        revision_no: candidate.planRevision, review_stage: 'REVISION_REVIEW',
        idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, candidate.planRevision, 'REVISION_REVIEW'),
        decision: 'APPROVED', summary: 'OFFLINE test control approves only this isolated revision; no production authority', decided_at: now } })
      return approvalRef
    },
    authorizeCheckpoint: async input => {
      const decisionRef = `dual-checkpoint-${id}-${records.size}`
      const { binding, review: opinion } = input
      records.set(decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
        issuedAt: now, expiresAt: deadline, semanticReview: { reviewId: opinion.evidence.reviewId,
          bindingDigest: sha256Canonical(binding), source: 'OFFLINE_REVIEW_FIXTURE', status: 'APPROVED', reviewDigest: sha256Canonical(opinion) },
        decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: binding.checkpointId,
          validation_id: binding.validationId, decision: 'APPROVE_CONTINUE', decided_by: context.identity.agent_id,
          reason_code: 'INDEPENDENT_OFFLINE_DUAL_CONTROL', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }) })
      return decisionRef
    } })
  return { id, workflow, workspaceRoot, sourcePath, testPath, source: () => readFile(sourcePath, 'utf8'),
    context, providers, parent, grants, preparations, calls, packets, wire, approvals, records, controlBudget,
    dispose: async () => {
      assert.equal(path.dirname(path.resolve(workspaceRoot)), path.resolve(os.tmpdir()))
      assert.ok(path.basename(workspaceRoot).startsWith('minicode-p0-d-dual-'))
      try {
        if (process.env.P0_D_CAPTURE_DIR) {
          const captureRoot = path.resolve(process.env.P0_D_CAPTURE_DIR)
          const relative = path.relative(process.cwd(), captureRoot)
          assert.ok(path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`), 'Evidence must remain outside repository')
          await mkdir(captureRoot, { recursive: true })
          await writeFile(path.join(captureRoot, `dual-${id}.json`), JSON.stringify({ workspaceRoot,
            source: await readFile(sourcePath, 'utf8'), test: await readFile(testPath, 'utf8'), calls, packets, wire, grants,
            snapshot: await workflow.snapshot(), realProviderRequests: 0, proxyRequests: 0 }, null, 2))
        }
      } finally { await providers.dispose(); await rm(workspaceRoot, { recursive: true, force: true }) }
    } }
  } catch (error) {
    assert.equal(path.dirname(path.resolve(workspaceRoot)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(workspaceRoot).startsWith('minicode-p0-d-dual-'))
    await rm(workspaceRoot, { recursive: true, force: true })
    throw error
  }
}
