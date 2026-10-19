import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { getSingleStepCheckpoint, getSingleStepCodingEvidence, type SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { SemanticReviewControlAdoptionBridge } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { SupervisorSemanticReviewService } from '../src/multi-agent/supervisor-semantic-review-service.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry,
  RuntimeContextFactory, TraceCollector, budgetGrantDigest, createBudgetGrant, createBudgetUsage,
  createModelCapability, createOpenAIResponsesProvider, createProviderConfiguration } from '../src/runtime/index.js'
import { AFTER_SOURCE, codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'

const envelopeSchema = z.object({ reviewTarget: z.unknown(), untrustedEvidencePacket: z.object({
  requiredCriterionIds: z.array(z.string()), evidenceRefs: z.array(z.object({ evidence_id: z.string() }).passthrough()),
  validation: z.object({ status: z.string() }).passthrough(),
  supplementalEvidence: z.object({ codingEvidence: z.array(z.unknown()), sourceDiff: z.unknown(),
    sourceFiles: z.unknown(), testLogs: z.unknown() }).passthrough(),
}).passthrough() })
type CodingFixture = Awaited<ReturnType<typeof setupCodingFixture>>
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

async function mockReview(app: CodingFixture, result: SingleStepResult, checkpointId: string,
  options: { maxPacketBytes?: number } = {}) {
  const baseline = app.handoffBridge.getApprovedPlanningBaseline(app.candidate)
  const context = new RuntimeContextFactory({ namespace: 'coding-review-offline' }).create({ ...baseline.identity, agent_role: 'supervisor' })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: 1, max_tool_calls: 0, max_input_tokens: 30000, max_output_tokens: 4000,
    max_provider_attempts: 1, max_agent_attempts: 1, max_revisions: 0 }
  const grant = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'coding-review-grant',
    root_grant_id: 'coding-review-root', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: new Date().toISOString(), allocated_before: createBudgetUsage(), root_limits: limits, limits })
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: grant })
  const model = { provider_id: 'coding-review-offline', model_id: 'supervisor-mock', model_version: 'offline' }
  const calls: z.infer<typeof envelopeSchema>[] = []
  const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: model.provider_id,
    type: 'openai-responses', base_url: 'https://offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false,
      vision: false, context_window: null }) }], options: { max_retries: 0, max_output_tokens: 2000 },
  }), { credentialResolver: () => 'OFFLINE_TEST_SENTINEL', fetchImpl: async (_url, init) => {
    const body = z.object({ input: z.array(z.object({ role: z.string(),
      content: z.union([z.string(), z.array(z.object({ text: z.string() }))]) })), tools: z.array(z.unknown()) }).parse(JSON.parse(String(init?.body)))
    assert.equal(body.tools.length, 0)
    const user = body.input.find(item => item.role === 'user')!
    const envelope = envelopeSchema.parse(JSON.parse(typeof user.content === 'string' ? user.content : user.content[0].text))
    calls.push(envelope)
    const evidenceRefs = envelope.untrustedEvidencePacket.evidenceRefs.map(ref => ref.evidence_id)
    const opinion = { reviewTarget: envelope.reviewTarget, verdict: 'SUPPORTS_COMPLETION',
      criterionAssessments: envelope.untrustedEvidencePacket.requiredCriterionIds.map(criterionId => ({ criterionId,
        assessment: 'SUPPORTED', evidenceRefs, reason: 'Mock advisory opinion over the actual trusted coding packet' })),
      evidenceRefs, concerns: [], requestedEvidence: [], reason: 'Offline advisory support cannot replace objective validation',
      suggestedNextAction: 'CONTINUE_APPROVAL_PROCESS' }
    return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify(opinion) }] }],
      usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 } }), { status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': 'coding-review-mock-request' } })
  } })
  const providers = new ProviderRegistry(); providers.registerProvider(provider)
  const runtime = new AgentRuntime(context, undefined, trace, budget, new ExplicitModelRouter(providers, { supervisor: model }))
  const service = new SupervisorSemanticReviewService(runtime, app.handoffBridge, options.maxPacketBytes)
  const beforeLedger = await app.domain.budget.getLedgerSnapshot()
  const beforeCalls = structuredClone(app.calls)
  const checkpoint = getSingleStepCheckpoint(result, app.domain, checkpointId)
  const beforeCheckpoint = checkpoint && { status: checkpoint.status, decision: checkpoint.decision, active: checkpoint.barrier.active }
  const outcome = await service.reviewCheckpoint({ domain: app.domain, candidate: app.candidate, result,
    approvalRef: app.base.approvalRef, checkpointId, supervisorIdentity: baseline.identity,
    callBudget: { grantId: grant.grant_id, grantDigest: budgetGrantDigest(grant) } })
  assert.equal(outcome.checkpointApproved, false)
  assert.equal(outcome.controlDecisionAccepted, false)
  assert.deepEqual(app.calls, beforeCalls)
  assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), beforeLedger)
  if (checkpoint) assert.deepEqual({ status: checkpoint.status, decision: checkpoint.decision, active: checkpoint.barrier.active }, beforeCheckpoint)
  console.log('P0_B_REVIEW_METRICS=' + JSON.stringify({ workspaceRoot: app.workspaceRoot,
    mockReviewRequests: calls.length, code: outcome.code }))
  return { outcome, calls, budget, trace, service }
}

describe('Supervisor semantic review receives trusted real coding artifacts offline', () => {
  it('passes actual diff, file contents, command exit and complete hashed logs with the independent Validator result', async t => {
    const app = await setupCodingFixture({ finalReview: true })
    t.after(() => app.dispose())
    const final = await codingFinalPending(app)
    assert.ok(final.pending)
    const original = getSingleStepCodingEvidence(final.pending.result, app.domain)
    const reviewed = await mockReview(app, final.pending.result, final.pending.checkpointId)
    assert.equal(reviewed.outcome.ok, true, reviewed.outcome.code)
    assert.equal(reviewed.calls.length, 1)
    const packet = reviewed.calls[0].untrustedEvidencePacket
    assert.equal(packet.validation.status, 'PASS')
    assert.deepEqual(packet.supplementalEvidence.codingEvidence, original)
    assert.equal(sha256Canonical(packet), reviewed.outcome.evidence.packetDigest)
    const diffs = z.array(z.object({ evidenceId: z.string(), path: z.string(), beforeSha256: z.string(),
      afterSha256: z.string(), diff: z.string(), executionOutcome: z.literal('RETURNED') })).parse(packet.supplementalEvidence.sourceDiff)
    assert.equal(diffs.length, 1)
    assert.notEqual(diffs[0].beforeSha256, diffs[0].afterSha256)
    assert.equal(diffs[0].afterSha256, sha256(AFTER_SOURCE))
    assert.ok(diffs[0].diff.includes('+'))
    const files = z.array(z.object({ before: z.object({ content: z.string(), sha256: z.string() }),
      after: z.object({ content: z.string(), sha256: z.string() }) })).parse(packet.supplementalEvidence.sourceFiles)
    assert.equal(files[0].after.content, AFTER_SOURCE)
    assert.equal(sha256(files[0].before.content), files[0].before.sha256)
    assert.equal(sha256(files[0].after.content), files[0].after.sha256)
    const logs = z.array(z.object({ command: z.string(), args: z.array(z.string()), cwd: z.string(), exitCode: z.literal(0),
      stdout: z.string(), stderr: z.string(), stdoutSha256: z.string(), stderrSha256: z.string(),
      stdoutTruncated: z.literal(false), stderrTruncated: z.literal(false),
      filesBefore: z.array(z.object({ path: z.string(), sha256: z.string() })),
      filesAfter: z.array(z.object({ path: z.string(), sha256: z.string() })),
      startedAt: z.string(), endedAt: z.string(), timedOut: z.literal(false), executionOutcome: z.literal('RETURNED') })).parse(packet.supplementalEvidence.testLogs)
    assert.equal(logs.length, 1)
    assert.equal(logs[0].command, process.execPath)
    assert.deepEqual(logs[0].args, ['check.mjs'])
    assert.equal(logs[0].cwd, app.workspaceRoot)
    assert.ok(logs[0].stdout.includes('real add test passed'))
    assert.equal(sha256(logs[0].stdout), logs[0].stdoutSha256)
    assert.equal(sha256(logs[0].stderr), logs[0].stderrSha256)
    assert.ok(logs[0].filesBefore.some(file => file.sha256 === diffs[0].afterSha256))
    assert.deepEqual(logs[0].filesAfter, logs[0].filesBefore)
    assert.ok(Date.parse(logs[0].endedAt) >= Date.parse(logs[0].startedAt))
    assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
    assert.equal((await reviewed.budget.getLedgerSnapshot()).consumed.tool_calls, 0)
    const beforeApprovalCalls = structuredClone(app.calls)
    const adoption = new SemanticReviewControlAdoptionBridge(app.handoffBridge, reviewed.service, undefined, () => new Date(app.now))
    const adopted = await adoption.adopt({ domain: app.domain, candidate: app.candidate, result: final.pending.result,
      approvalRef: app.base.approvalRef, checkpointId: final.pending.checkpointId, review: reviewed.outcome })
    assert.equal(adopted.ok, true, adopted.code)
    assert.equal(adopted.checkpointApproved, true)
    const completed = await app.coordinator.run()
    assert.equal(completed.status, 'completed', completed.code)
    assert.equal(completed.finalTaskApproved, true)
    assert.deepEqual(app.calls, beforeApprovalCalls)
    t.diagnostic(JSON.stringify({ codingReviewE2E: 'REAL_LOCAL_TOOLS_MOCK_REVIEW_INDEPENDENT_CONTROL',
      packet: reviewed.calls[0], review: reviewed.outcome, controlAdoption: adopted, completed,
      trace: app.domain.trace.read(), reviewTrace: reviewed.trace.read(),
      reviewBudget: await reviewed.budget.getLedgerSnapshot() }))
  })

  it('does not elevate a real wrong patch and failed Validator through a supporting Mock Review', async t => {
    const app = await setupCodingFixture({ reviewAll: true, patch: AFTER_SOURCE.replace('return a + b', 'return a - b') })
    t.after(() => app.dispose())
    const result = await app.bridge.execute(app.request('A'))
    assert.equal(result.deterministicValidation, 'FAIL')
    const checkpointId = 'checkpoint-A'
    const reviewed = await mockReview(app, result, checkpointId)
    assert.equal(reviewed.calls.length, 1)
    assert.equal(reviewed.calls[0].untrustedEvidencePacket.validation.status, 'FAIL')
    assert.equal(reviewed.outcome.code, 'DETERMINISTIC_SEMANTIC_CONFLICT')
    assert.equal(reviewed.outcome.opinionAdmissible, false)
    const adoption = new SemanticReviewControlAdoptionBridge(app.handoffBridge, reviewed.service, undefined, () => new Date(app.now))
    const rejected = await adoption.adopt({ domain: app.domain, candidate: app.candidate, result,
      approvalRef: app.base.approvalRef, checkpointId, review: reviewed.outcome })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.code, 'DETERMINISTIC_NOT_PASS')
    assert.equal(rejected.checkpointApproved, false)
    assert.equal(app.calls.test, 0)
  })

  it('refuses a JSON copy of the result before sending any Mock Review request', async t => {
    const app = await setupCodingFixture({ finalReview: true })
    t.after(() => app.dispose())
    const final = await codingFinalPending(app)
    assert.ok(final.pending)
    const copied = structuredClone(final.pending.result)
    assert.equal(getSingleStepCodingEvidence(copied, app.domain).length, 0)
    const reviewed = await mockReview(app, copied, final.pending.checkpointId)
    assert.equal(reviewed.outcome.ok, false)
    assert.equal(reviewed.calls.length, 0)
    assert.equal((await reviewed.budget.getLedgerSnapshot()).reservations.length, 0)
  })

  it('rejects an oversized trusted packet before review dispatch rather than truncating indispensable evidence', async t => {
    const app = await setupCodingFixture({ finalReview: true })
    t.after(() => app.dispose())
    const final = await codingFinalPending(app)
    assert.ok(final.pending)
    const reviewed = await mockReview(app, final.pending.result, final.pending.checkpointId, { maxPacketBytes: 1024 })
    assert.equal(reviewed.outcome.code, 'REVIEW_PACKET_TOO_LARGE')
    assert.equal(reviewed.calls.length, 0)
    assert.equal((await reviewed.budget.getLedgerSnapshot()).reservations.length, 0)
    assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
  })
})
