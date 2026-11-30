import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { ControlledWorkflowCoordinator } from '../src/multi-agent/controlled-workflow-coordinator.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { createCodingEvidenceAuthority } from '../src/multi-agent/coding-execution-evidence.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint, type SingleStepRequest, type SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import type { SupervisorPlanningInput, SupervisorPlanningResult } from '../src/multi-agent/supervisor-planning-service.js'
import { RuntimeContextFactory, ExecutionDomainRegistry, createBudgetGrant, createBudgetUsage, budgetGrantDigest,
  createPermissionContext, ProviderRegistry, ExplicitModelRouter, MockModelProvider, createModelCapability,
  createCheckpointDecision } from '../src/runtime/index.js'
import { FileResourceScope } from '../src/runtime/permission/file-resource-scope.js'
import { ToolRegistry } from '../src/tool.js'
import { createLegacyCodingEvidenceTools as createCodingWorkspaceTools } from '../src/multi-agent/coding-workspace-tools.js'
import type { AgentStep } from '../src/types.js'
import { trustedLookup } from './trusted-authorization-fixture.js'
import { createOfflineCodingV2Host } from '../src/multi-agent/trusted-executor-host.js'
import { signOfflineCodingV2 } from '../src/multi-agent/coding-authorization-v2.js'

export const BEFORE_SOURCE = 'export function add(a, b) { return a - b }\n'
export const AFTER_SOURCE = 'export function add(a, b) { return a + b }\n'
export const codingSha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const model = { provider_id: 'coding-offline', model_id: 'scripted-coding-executor', model_version: 'offline' }
export type CodingFixtureOptions = {
  commandTimeoutMs?: number
  attemptIds?: Readonly<{ A: string; B: string }>
  candidateExecution?: (root: string) => NonNullable<Parameters<typeof createOfflineCodingV2Host>[0]['candidateExecution']>
  workspaceParent?: string
  registerCleanup?: (cleanup: () => Promise<void>) => void
  identity?: { taskId: string; runId: string; sessionId: string }
  preserveWorkspace?: boolean
  beforeCodingAuthorization?: (input: { proposal: Extract<SupervisorPlanningResult, { ok: true }>;
    workspaceRoot: string; sourcePath: string; testPath: string; initialSource: string; testSource: string }) => Promise<void>
  bridgeFactory?: (input: { handoffBridge: SupervisorHandoffBridge; router: ExplicitModelRouter;
    coding: ConstructorParameters<typeof ExecutorSingleStepBridge>[3]; base: Omit<SingleStepRequest, 'stepId' | 'attemptId'>;
    v2Host: Awaited<ReturnType<typeof createOfflineCodingV2Host>> | undefined }) => ExecutorSingleStepBridge
  codingV2?: { sourceFile: string; initial: string; fixed: string; runner: string }
  patch?: string; requestedPath?: string; noWrite?: boolean; testMode?: 'FAIL' | 'PASS_TEXT_FAIL' | 'LARGE_OUTPUT'
  reviewAll?: boolean; finalReview?: boolean; failFinalCriterion?: boolean; toolBudget?: number; providerBudget?: number
  afterWrite?: () => Promise<void>; unknownAfterWrite?: boolean
  beforeResponse?: (sequence: number) => Promise<void>
}

function response(step: AgentStep, sequence: number, now: string): AgentStep {
  const usage = { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'coding-offline' }
  return { ...step, usage, provider_telemetry: { logical_request_id: `coding-logical-${sequence}`, stream: false,
    physical_attempts: [{ physical_attempt_id: `coding-physical-${sequence}`, attempt_number: 1,
      started_at: now, completed_at: now, outcome: 'SUCCEEDED', status: 200 }], finish_reason: 'stop', usage } }
}

export async function setupCodingFixture(options: CodingFixtureOptions = {}) {
  const now = new Date().toISOString()
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const workspaceParent = options.workspaceParent ?? os.tmpdir()
  const workspaceRoot = await mkdtemp(path.join(workspaceParent, 'minicode-p0-b-coding-'))
  const workspaceCleanupState: { host?: Awaited<ReturnType<typeof createOfflineCodingV2Host>> } = {}
  let cleanupPromise: Promise<void> | undefined
  const cleanupWorkspace = () => cleanupPromise ??= (async () => {
    workspaceCleanupState.host?.close()
    assert.equal(path.dirname(path.resolve(workspaceRoot)), path.resolve(workspaceParent))
    assert.ok(path.basename(workspaceRoot).startsWith('minicode-p0-b-coding-'))
    if (!options.preserveWorkspace) await rm(workspaceRoot, { recursive: true, force: true })
  })()
  options.registerCleanup?.(cleanupWorkspace)
  const sourceFile = options.codingV2?.sourceFile ?? 'add.mjs'
  const initialSource = options.codingV2?.initial ?? BEFORE_SOURCE
  const fixedSource = options.codingV2?.fixed ?? AFTER_SOURCE
  const sourcePath = path.join(workspaceRoot, sourceFile)
  const testPath = path.join(workspaceRoot, 'check.mjs')
  const testSource = options.codingV2?.runner ?? [
    "import assert from 'node:assert/strict'",
    "import { add } from './add.mjs'",
    "assert.equal(add(2, 3), 5)",
    options.testMode === 'PASS_TEXT_FAIL' ? "console.log('PASS is only text'); process.exitCode = 7"
      : options.testMode === 'FAIL' ? "console.error('controlled test failure'); process.exitCode = 2"
        : options.testMode === 'LARGE_OUTPUT' ? "console.log('x'.repeat(16384))" : "console.log('real add test passed')",
    '',
  ].join('\n')
  await mkdir(path.dirname(sourcePath), { recursive: true })
  await writeFile(sourcePath, initialSource)
  await writeFile(testPath, testSource)
  const context = new RuntimeContextFactory({ namespace: 'coding-offline' }).create({ task_id: options.identity?.taskId ?? 'coding-task',
    run_id: options.identity?.runId ?? 'coding-run', session_id: options.identity?.sessionId ?? 'coding-session',
    agent_id: 'coding-supervisor', agent_role: 'supervisor' })
  const limits = { max_turns: 8, max_tool_calls: options.toolBudget ?? 2, max_input_tokens: 100000,
    max_output_tokens: 2000, max_provider_attempts: options.providerBudget ?? 4, max_agent_attempts: 4, max_revisions: 4 }
  const rootLimits = { max_turns: 40, max_tool_calls: 20, max_input_tokens: 1000000, max_output_tokens: 20000,
    max_provider_attempts: 40, max_agent_attempts: 20, max_revisions: 20 }
  const parent = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'coding-parent', root_grant_id: 'coding-root',
    allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
    issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: now, allocated_before: createBudgetUsage(),
    root_limits: rootLimits, limits })
  const child = createBudgetGrant({ ...parent, grant_id: 'coding-executor', scope: 'REVISION_EXECUTION', revision_no: 1,
    parent_grant_id: parent.grant_id, parent_usage_ack_id: 'coding-parent-ack', allocation_sequence: 1,
    allocated_before: budgetAllocationForLimits(parent), limits })
  const finalCriteria = [{ id: 'coding-task-final', type: 'custom_evaluator' as const,
    target: options.failFinalCriterion ? 'coding:unsupported-final' : 'coding:task-final' }]
  const resources = [{ id: 'coding-source', target: sourcePath }, { id: 'coding-test', target: testPath }]
  const baseline: SupervisorPlanningInput = { objective: 'Fix the isolated add module and run the pinned local test',
    requiredConstraints: ['Only the isolated files and pinned command; no network or dependency installation'],
    authorizedTools: ['write_file', 'run_command'], authorizedResources: resources,
    acceptanceBaseline: finalCriteria, baselineRevision: 1,
    identity: { task_id: context.run.task_id, run_id: context.run.run_id, session_id: context.run.session_id,
      agent_id: context.identity.agent_id }, callBudget: { grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) },
    maxSteps: 2, maxStepAttempts: 1 }
  const proposal: Extract<SupervisorPlanningResult, { ok: true }> = { ok: true,
    plan: { schemaVersion: '1.0', planId: 'coding-plan', objective: baseline.objective, assumptions: [],
      constraints: baseline.requiredConstraints, successCriteria: finalCriteria, createdAt: now, revision: 1,
      steps: ['A', 'B'].map(id => ({ id, title: `Coding ${id}`, description: id === 'A' ? 'Apply the pinned source change' : 'Run the pinned test',
        dependsOn: id === 'A' ? [] : ['A'], allowedTools: [id === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: id === 'A' ? [] : ['trusted completion of A'], expectedOutputs: [id === 'A' ? 'trusted file diff' : 'trusted test result'],
        successCriteria: [{ id: `coding-${id}`, type: 'custom_evaluator', target: id === 'A' ? 'coding:file-changed' : 'coding:test-passed' }],
        maxAttempts: 1, optional: false })) },
    binding: { identity: baseline.identity, baselineRevision: baseline.baselineRevision,
      baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints,
        acceptance: baseline.acceptanceBaseline, revision: baseline.baselineRevision }),
      authorityDigest: sha256Canonical({ tools: baseline.authorizedTools, resources: baseline.authorizedResources,
        maxSteps: baseline.maxSteps, maxStepAttempts: baseline.maxStepAttempts }), grantId: parent.grant_id, grantDigest: budgetGrantDigest(parent) },
    stepResources: [{ stepId: 'A', resourceIds: ['coding-source'] }, { stepId: 'B', resourceIds: ['coding-source', 'coding-test'] }],
    semanticReview: 'PENDING_REVIEW', executionAuthorized: false,
    evidence: { purpose: 'INITIAL_PLAN', operationId: 'coding-fixture-plan', traceEventIds: [], reservationIds: [], validation: 'PASSED' } }
  await options.beforeCodingAuthorization?.({ proposal, workspaceRoot, sourcePath, testPath, initialSource, testSource })
  const guardUri = process.env.MINICODE_P0_B_TEST_GUARD
  assert.ok(guardUri?.startsWith('file:'), 'MINICODE_P0_B_TEST_GUARD must identify the reviewed strict offline guard')
  const keys = options.codingV2 ? generateKeyPairSync('ed25519') : undefined
  const command = { command: process.execPath, args: ['check.mjs'], cwd: '.' as const, timeoutMs: options.commandTimeoutMs ?? 5000, maxOutputBytes: 8192,
    requiredFileSha256: [{ path: sourceFile, sha256: codingSha256(fixedSource) }] }
  const v2Host = keys && await createOfflineCodingV2Host({ workspaceRoot, taskId: context.run.task_id, runId: context.run.run_id,
    candidateExecution: options.candidateExecution?.(workspaceRoot),
    planDigest: sha256Canonical(proposal.plan), planRevision: 1, reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: keys.publicKey,
    files: [{ path: sourceFile, access: 'WRITE', sha256: codingSha256(initialSource) },
      { path: 'check.mjs', access: 'READ', sha256: codingSha256(testSource) }],
    budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0,
      maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 }, command, nodeOptions: `--import=${guardUri}` })
  workspaceCleanupState.host = v2Host
  const v2Authorization = v2Host && keys ? { signed: signOfflineCodingV2(v2Host.request, 'offline-coding-v2-reviewer', keys.privateKey,
    'APPROVED', 'Fixed offline plan and exact files'), publicKeySpki: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() } : undefined
  if (v2Host && v2Authorization) v2Host.authorize(v2Authorization.signed)
  const authority = v2Host?.authority ?? createCodingEvidenceAuthority()
  const codingTools = v2Host ?? await createCodingWorkspaceTools({ workspaceRoot, writableFiles: [sourceFile], observedFiles: [sourceFile, 'check.mjs'],
    authority, command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 8192,
      requiredFileSha256: [{ path: sourceFile, sha256: codingSha256(fixedSource) }] }, nodeOptions: `--import=${guardUri}` })
  const calls = { write: 0, test: 0, order: [] as string[] }
  const attempts = { write: 0, test: 0 }
  const tools = new ToolRegistry(codingTools.definitions.map(definition => ({ ...definition,
    run: async (input: unknown, toolContext: Parameters<typeof definition.run>[1]) => {
      if (definition.name === 'write_file') attempts.write++
      else attempts.test++
      const result = await definition.run(input, toolContext)
      for (const artifact of result.codingEvidence ?? []) {
        if (artifact.kind === 'FILE_CHANGE') { calls.write++; calls.order.push('write_file') }
        if (artifact.kind === 'TEST_COMMAND') { calls.test++; calls.order.push('run_command') }
      }
      if (definition.name === 'write_file') {
        await options.afterWrite?.()
        if (options.unknownAfterWrite) throw new Error('controlled result loss after trusted local write')
      }
      return result
    } })))
  const scope = await FileResourceScope.create({ context, policy_version: 'coding-files-v1', resolution_base: workspaceRoot,
    allowed_roots: [], allowed_files: [sourcePath, testPath] })
  const registry = new ExecutionDomainRegistry()
  const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
  const checkpoints = ['checkpoint-A', 'checkpoint-B', 'checkpoint-final']
  const handoffBridge = new SupervisorHandoffBridge({ baseline, supervisorContext: context,
    parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: ['write_file', 'run_command'], policy_version: 'coding-control-v1' }),
    parentResourceScope: scope, parentBudgetGrant: parent, executorBudgetGrant: child, executorId: 'coding-executor',
    executorModelIdentity: { routing_profile: 'coding-offline' }, mandatoryCheckpoints: checkpoints,
    checkpointReviewPolicy: checkpoints.map(checkpointId => ({ checkpointId,
      semanticReview: options.reviewAll || (options.finalReview && checkpointId === 'checkpoint-final') ? 'REQUIRED' : 'NOT_REQUIRED',
      adoption: 'AUTOMATIC' })),
    workflow: { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-B' }, finalCheckpointId: 'checkpoint-final' },
    baseTools: tools, registry, lookupApproval: trustedLookup(approvals), clock: () => new Date(now) })
  const prepared = await handoffBridge.createCandidate(proposal, { handoffId: 'coding-handoff', assignmentId: 'coding-assignment' })
  assert.ok(prepared.ok, JSON.stringify(prepared))
  const candidate = prepared.candidate
  if (v2Host) assert.equal(candidate.planDigest, v2Host.request.scope.planDigest)
  const approvalRef = 'coding-approval'
  approvals.set(approvalRef, { expiresAt, decision: { schema_version: INTEGRATION_SCHEMA_VERSION,
    review_id: approvalRef, request_id: candidate.approvalRequestId, task_id: context.run.task_id, run_id: context.run.run_id,
    revision_no: candidate.planRevision, review_stage: 'REVISION_REVIEW',
    idempotency_key: createReviewIdempotencyKey(context.run.task_id, context.run.run_id, candidate.planRevision, 'REVISION_REVIEW'),
    decision: 'APPROVED', summary: 'Isolated local coding fixture approval', decided_at: now } })
  const admission = await handoffBridge.admitCandidate(candidate, approvalRef)
  assert.ok(admission.ok, JSON.stringify(admission))
  const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
  const requests: Parameters<MockModelProvider['request']>[0][] = []
  let sequence = 0
  let consumedCompletionId: string | undefined
  class CodingProvider extends MockModelProvider {
    override async request(request: Parameters<MockModelProvider['request']>[0]): Promise<AgentStep> {
      requests.push(request)
      const step = await super.request(request)
      sequence++
      await options.beforeResponse?.(sequence)
      if (sequence === 3) {
        const message = request.messages.find(item => item.role === 'user')!
        const body = JSON.parse(String(message.content)) as { dependencyResults: { completion: { completionId: string } }[] }
        assert.equal(body.dependencyResults.length, 1)
        consumedCompletionId = body.dependencyResults[0].completion.completionId
      }
      return step
    }
  }
  const first: AgentStep = options.noWrite ? { type: 'assistant', content: 'I changed the file successfully', kind: 'final' }
    : { type: 'tool_calls', calls: [{ id: 'coding-write-call', toolName: 'write_file',
      input: { path: options.requestedPath ?? sourceFile, content: options.patch ?? fixedSource } }] }
  const provider = new CodingProvider({ provider_id: model.provider_id,
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
    responses: [response(first, 1, now), response({ type: 'assistant', content: 'The source step finished; tests have not run', kind: 'final' }, 2, now),
      response({ type: 'tool_calls', calls: [{ id: 'coding-test-call', toolName: 'run_command',
        input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } }] }, 3, now),
      response({ type: 'assistant', content: 'The test command returned; independent approval is still required', kind: 'final' }, 4, now)] })
  const providers = new ProviderRegistry(); providers.registerProvider(provider)
  const router = new ExplicitModelRouter(providers, { executor: model })
  const policy = { workspaceRoot, targetPath: sourceFile, expectedBeforeSha256: codingSha256(initialSource),
    expectedAfterSha256: codingSha256(fixedSource), testCommand: { command: process.execPath, args: ['check.mjs'], cwd: '.' },
    testFiles: [{ path: 'check.mjs', sha256: codingSha256(testSource) }] }
  const base = { domain, candidate, approvalRef, executorId: domain.context.identity.agent_id,
    budgetGrantId: child.grant_id, budgetGrantDigest: budgetGrantDigest(child) }
  const bridge = options.bridgeFactory?.({ handoffBridge, router, coding: { authority, policy }, base, v2Host })
    ?? new ExecutorSingleStepBridge(handoffBridge, router, undefined, { authority, policy })
  const attemptIds = options.attemptIds ?? { A: 'coding-attempt-A', B: 'coding-attempt-B' }
  const coordinator = new ControlledWorkflowCoordinator(bridge, handoffBridge, { ...base, attempts: attemptIds })
  const records = new Map<string, TrustedCheckpointControlRecord>()
  const control = new CheckpointControlDecisionBridge(handoffBridge, trustedLookup(records), () => new Date(now))
  async function approve(result: SingleStepResult, checkpointId: string) {
    const decisionRef = `coding-control-${checkpointId}`
    const request = { domain, candidate, result, approvalRef, checkpointId, decisionRef }
    const binding = control.binding(request)
    records.set(decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: now, expiresAt, decision: createCheckpointDecision({ decision_id: decisionRef,
        checkpoint_id: checkpointId, validation_id: binding.validationId, decision: 'APPROVE_CONTINUE',
        decided_by: candidate.handoff.source_agent_id, reason_code: 'ISOLATED_CODING_CONTROL', logical_sequence: 3,
        causal_parent_ref: `binding-${sha256Canonical(binding)}` }) })
    const accepted = await control.apply(request)
    assert.ok(accepted.ok, JSON.stringify(accepted))
    return accepted
  }
  return { now, context, baseline, parent, child, authority, candidate, handoffBridge, bridge, domain, provider, requests, calls, attempts,
    base, coordinator, approvals, records, control, approve, policy, workspaceRoot, sourcePath, testPath, testSource, v2Host, v2Authorization,
    consumedCompletionId: () => consumedCompletionId,
    request: (stepId: 'A' | 'B', additions: Partial<SingleStepRequest> = {}): SingleStepRequest => ({ ...base,
      stepId, attemptId: attemptIds[stepId], ...additions }),
    checkpoint: (result: SingleStepResult, checkpointId: string) => getSingleStepCheckpoint(result, domain, checkpointId),
    source: async () => readFile(sourcePath, 'utf8'),
    dispose: async () => {
      assert.equal(path.dirname(path.resolve(workspaceRoot)), path.resolve(workspaceParent))
      assert.ok(path.basename(workspaceRoot).startsWith('minicode-p0-b-coding-'))
      console.log('P0_B_FIXTURE_METRICS=' + JSON.stringify({ workspaceRoot, mockProviderRequests: requests.length,
        toolBodyAttempts: attempts, codingOperations: calls, status: coordinator.readCurrent().status }))
      await cleanupWorkspace()
    } }
}

export type CodingFixture = Awaited<ReturnType<typeof setupCodingFixture>>
export async function codingMetrics(app: CodingFixture) {
  return { requests: app.requests.length, providerCalls: app.provider.calls().length, tools: { ...app.calls, order: [...app.calls.order] },
    ledger: await app.domain.budget.getLedgerSnapshot() }
}
export async function codingPending(app: CodingFixture, stepId: 'A' | 'B') {
  const result = await app.coordinator.run()
  assert.equal(result.status, 'reviewing_step', JSON.stringify(result))
  assert.equal(result.pending?.stepId, stepId)
  assert.equal(result.pending?.result.deterministicValidation, 'PASS')
  assert.ok(result.pending)
  return result.pending
}
export async function codingFinalPending(app: CodingFixture) {
  const A = await codingPending(app, 'A'); await app.approve(A.result, A.checkpointId)
  const B = await codingPending(app, 'B'); await app.approve(B.result, B.checkpointId)
  const final = await app.coordinator.run()
  assert.equal(final.status, 'reviewing', JSON.stringify(final))
  assert.equal(final.pending?.phase, 'TASK_FINAL')
  assert.ok(final.pending)
  return final
}
