import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import type { ControlledWorkflowResult } from '../src/multi-agent/controlled-workflow-coordinator.js'
import type { SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { classifyRepairFailure, classifyVerifiedSemanticRework, type RepairFailureClassification } from '../src/multi-agent/repair-failure-classification.js'
import { SupervisorSemanticReviewService } from '../src/multi-agent/supervisor-semantic-review-service.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry,
  RuntimeContextFactory, TraceCollector, budgetGrantDigest, createBudgetGrant, createBudgetUsage,
  createModelCapability, createOpenAIResponsesProvider, createProviderConfiguration, type ExecutionDomain } from '../src/runtime/index.js'
import { AFTER_SOURCE, BEFORE_SOURCE, codingMetrics, codingPending, setupCodingFixture } from './coding-e2e-fixture.js'

function diagnosticResult(code: string, additions: Partial<SingleStepResult> = {}): SingleStepResult {
  return { ok: false, code, runtimeCompleted: false, stepExecuted: false, executionFact: 'NOT_EXECUTED',
    executionOutcome: 'NOT_STARTED', evidenceComplete: false, deterministicValidation: 'NOT_RUN',
    supervisorApproval: 'NOT_PERFORMED', checkpointApproved: false, checkpoints: [], ...additions }
}

function diagnosticWorkflow(code: string, result = diagnosticResult(code)): ControlledWorkflowResult {
  return { taskId: 'diagnostic-task', runId: 'diagnostic-run', planDigest: 'diagnostic-plan', planRevision: 1,
    status: 'failed', code, domainStatus: 'FAILED', steps: [{ stepId: 'A', attemptId: 'attempt-A', result }],
    completions: [], finalTaskApproved: false, traceEventIds: [] }
}

// Denial-only classification never needs Runtime budget or execution capability.
const diagnosticDomain = { status: 'FAILED' } as ExecutionDomain

async function failedTest(mode: 'FAIL' | 'PASS_TEXT_FAIL') {
  const app = await setupCodingFixture({ testMode: mode })
  try {
    const step = await codingPending(app, 'A')
    await app.approve(step.result, step.checkpointId)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    const result = failed.steps.find(item => item.stepId === 'B')?.result
    assert.ok(result)
    assert.equal(result.deterministicValidation, 'FAIL')
    assert.equal(result.executionFact, 'EXECUTED')
    assert.equal(result.executionOutcome, 'RETURNED')
    assert.equal(await app.source(), AFTER_SOURCE)
    assert.deepEqual(app.calls, { write: 1, test: 1, order: ['write_file', 'run_command'] })
    const before = await codingMetrics(app)
    const trace = app.domain.trace.read()
    for (let query = 0; query < 3; query++) assert.equal(classifyRepairFailure(failed, app.domain), 'CODING_TEST_FAILED')
    assert.deepEqual(await codingMetrics(app), before)
    assert.deepEqual(app.domain.trace.read(), trace)
    const copied = structuredClone(failed)
    assert.equal(classifyRepairFailure(copied, app.domain), 'EXECUTION_EXCEPTION', 'copied failed-test text carries no Checkpoint provenance')
  } finally { await app.dispose() }
}

describe('Repair failure classification uses trusted facts without granting execution', () => {
  it('classifies a real nonzero test and preserves exact execution and budget history', async () => failedTest('FAIL'))
  it('does not interpret PASS stdout as success when the real test exits nonzero', async () => failedTest('PASS_TEXT_FAIL'))

  it('classifies a wrong real patch only after an issued independent Validator fails', async t => {
    const patch = AFTER_SOURCE.replace('a + b', 'a * b')
    const app = await setupCodingFixture({ patch })
    t.after(() => app.dispose())
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.steps[0].result?.deterministicValidation, 'FAIL')
    assert.equal(await app.source(), patch)
    const before = await codingMetrics(app)
    assert.equal(classifyRepairFailure(failed, app.domain), 'VALIDATOR_FAILED')
    assert.equal(classifyRepairFailure(structuredClone(failed), app.domain), 'EVIDENCE_MISSING')
    assert.equal(classifyRepairFailure({ ...failed, planRevision: failed.planRevision + 1 }, app.domain), 'EVIDENCE_MISSING')
    assert.equal(classifyRepairFailure({ ...failed, steps: failed.steps.map(step => ({ ...step, attemptId: 'foreign-attempt' })) }, app.domain),
      'EVIDENCE_MISSING')
    assert.deepEqual(await codingMetrics(app), before)
    assert.equal(app.calls.test, 0)
  })

  it('classifies a completion claim without an actual file write as missing evidence', async t => {
    const app = await setupCodingFixture({ noWrite: true })
    t.after(() => app.dispose())
    const failed = await app.coordinator.run()
    assert.equal(classifyRepairFailure(failed, app.domain), 'EVIDENCE_MISSING')
    assert.equal(await app.source(), BEFORE_SOURCE)
    assert.deepEqual(app.calls, { write: 0, test: 0, order: [] })
  })

  it('gives an actual lost write result UNKNOWN priority and never repeats the write', async t => {
    const app = await setupCodingFixture({ unknownAfterWrite: true })
    t.after(() => app.dispose())
    const failed = await app.coordinator.run()
    assert.equal(classifyRepairFailure(failed, app.domain), 'UNKNOWN')
    const before = await codingMetrics(app)
    assert.equal(await app.source(), AFTER_SOURCE)
    assert.equal(classifyRepairFailure({ ...failed, status: 'cancelled', code: 'WORKFLOW_CANCELLED' }, app.domain), 'UNKNOWN')
    await app.coordinator.run()
    assert.deepEqual(await codingMetrics(app), before)
    assert.deepEqual(app.calls, { write: 1, test: 0, order: ['write_file'] })
  })

  const restrictions: [string, RepairFailureClassification][] = [
    ['PermissionDenied', 'PERMISSION_DENIED'], ['STEP_TOOL_NOT_AUTHORIZED', 'PERMISSION_DENIED'],
    ['STEP_RESOURCE_OUTSIDE_SCOPE', 'PERMISSION_DENIED'], ['APPROVAL_UNAVAILABLE_OR_REVOKED', 'AUTHORIZATION_REVOKED'],
    ['APPROVAL_EXPIRED_OR_NOT_EFFECTIVE', 'AUTHORIZATION_REVOKED'], ['AUTHORIZATION_UNAVAILABLE_OR_REVOKED', 'AUTHORIZATION_REVOKED'],
    ['BudgetExceeded', 'BUDGET_EXHAUSTED'], ['BudgetReconciliationRequired', 'BUDGET_EXHAUSTED'],
    ['STEP_BUDGET_INSUFFICIENT', 'BUDGET_EXHAUSTED'], ['BUDGET_AUTHORITY_EXPIRED', 'BUDGET_EXHAUSTED'],
  ]
  for (const [code, expected] of restrictions) it(`stops automatic repair on ${code}`, () => {
    assert.equal(classifyRepairFailure(diagnosticWorkflow(code), diagnosticDomain), expected)
  })

  it('gives UNKNOWN in any observed historical tool precedence over permissions or cancellation', () => {
    const result = diagnosticResult('PermissionDenied', { executionFact: 'UNKNOWN', executionOutcome: 'UNKNOWN' })
    const workflow = { ...diagnosticWorkflow('WORKFLOW_CANCELLED', result), status: 'cancelled' as const }
    assert.equal(classifyRepairFailure(workflow, diagnosticDomain), 'UNKNOWN')
  })

  it('cancellation precedes ordinary failures and never implies a retry', () => {
    const workflow = { ...diagnosticWorkflow('STEP_RUNTIME_FAILED'), status: 'cancelled' as const }
    assert.equal(classifyRepairFailure(workflow, diagnosticDomain), 'CANCELLED')
  })

  it('does not make unissued Validator FAIL or arbitrary model REWORK text repairable', () => {
    const result = diagnosticResult('STEP_EXECUTED', { deterministicValidation: 'FAIL', evidenceComplete: true,
      runtimeCompleted: true, stepExecuted: true, executionFact: 'EXECUTED', executionOutcome: 'RETURNED' })
    assert.equal(classifyRepairFailure(diagnosticWorkflow('REWORK_RECOMMENDATION', result), diagnosticDomain), 'EVIDENCE_MISSING')
    assert.equal(classifyRepairFailure(diagnosticWorkflow('STEP_RUNTIME_FAILED'), diagnosticDomain), 'EXECUTION_EXCEPTION')
  })

  it('does not classify a completed Workflow as a repairable failure', () => {
    const workflow = { ...diagnosticWorkflow('WORKFLOW_COMPLETED'), status: 'completed' as const, finalTaskApproved: true }
    assert.equal(classifyRepairFailure(workflow, diagnosticDomain), 'EXECUTION_EXCEPTION')
  })
})

const reviewEnvelope = z.object({ reviewTarget: z.unknown(), untrustedEvidencePacket: z.object({
  requiredCriterionIds: z.array(z.string()), evidenceRefs: z.array(z.object({ evidence_id: z.string() }).passthrough()),
}).passthrough() })

describe('Repair semantic rework recommendations require owner-held Review provenance', () => {
  it('accepts only the current issued CONCERNS recommendation without executing or approving anything', async t => {
    const app = await setupCodingFixture({ reviewAll: true })
    t.after(() => app.dispose())
    const pending = await codingPending(app, 'A')
    const baseline = app.handoffBridge.getApprovedPlanningBaseline(app.candidate)
    const context = new RuntimeContextFactory({ namespace: 'repair-review-offline' }).create({ ...baseline.identity, agent_role: 'supervisor' })
    const trace = new TraceCollector(context.run)
    const limits = { max_turns: 1, max_tool_calls: 0, max_input_tokens: 30000, max_output_tokens: 4000,
      max_provider_attempts: 1, max_agent_attempts: 1, max_revisions: 0 }
    const grant = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'repair-review-grant',
      root_grant_id: 'repair-review-root', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
      scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
      issued_at: app.now, allocated_before: createBudgetUsage(), root_limits: limits, limits })
    const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: grant })
    const model = { provider_id: 'repair-review-offline', model_id: 'concern-mock', model_version: 'offline' }
    let sends = 0
    const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: model.provider_id,
      type: 'openai-responses', base_url: 'https://offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
      models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false,
        vision: false, context_window: null }) }], options: { max_retries: 0, max_output_tokens: 2000 },
    }), { credentialResolver: () => 'OFFLINE_TEST_SENTINEL', fetchImpl: async (_url, init) => {
      sends++
      const body = z.object({ input: z.array(z.object({ role: z.string(),
        content: z.union([z.string(), z.array(z.object({ text: z.string() }))]) })), tools: z.array(z.unknown()) }).parse(JSON.parse(String(init?.body)))
      assert.deepEqual(body.tools, [])
      const user = body.input.find(message => message.role === 'user')!
      const packet = reviewEnvelope.parse(JSON.parse(typeof user.content === 'string' ? user.content : user.content[0].text))
      const refs = packet.untrustedEvidencePacket.evidenceRefs.map(ref => ref.evidence_id)
      const opinion = { reviewTarget: packet.reviewTarget, verdict: 'CONCERNS',
        criterionAssessments: packet.untrustedEvidencePacket.requiredCriterionIds.map(criterionId => ({ criterionId,
          assessment: 'CONCERN', evidenceRefs: refs, reason: 'Offline diagnostic concern requiring a new independently approved repair' })),
        evidenceRefs: refs, concerns: ['Review recommendation does not grant execution'], requestedEvidence: [],
        reason: 'Request bounded rework under unchanged independent control', suggestedNextAction: 'REWORK_RECOMMENDATION' }
      return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify(opinion) }] }], usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
    } })
    const providers = new ProviderRegistry(); providers.registerProvider(provider)
    const runtime = new AgentRuntime(context, undefined, trace, budget, new ExplicitModelRouter(providers, { supervisor: model }))
    const service = new SupervisorSemanticReviewService(runtime, app.handoffBridge)
    const reviewContext = { ...app.base, result: pending.result, checkpointId: pending.checkpointId }
    const review = await service.reviewCheckpoint({ ...reviewContext, supervisorIdentity: baseline.identity,
      callBudget: { grantId: grant.grant_id, grantDigest: budgetGrantDigest(grant) } })
    assert.equal(review.ok, true, review.code)
    const before = await codingMetrics(app)
    const reviewLedger = await budget.getLedgerSnapshot()
    assert.equal(await classifyVerifiedSemanticRework(service, review, reviewContext), 'SEMANTIC_REWORK')
    let untrustedLookups = 0
    const forgedService = { lookupVerifiedReview: async () => {
      untrustedLookups++
      return { ok: true, result: review, reviewDigest: sha256Canonical(review), source: 'SUPERVISOR_RUNTIME' }
    }, assertVerifiedReviewCurrent: () => undefined } as unknown as SupervisorSemanticReviewService
    assert.equal(await classifyVerifiedSemanticRework(forgedService, review, reviewContext), undefined)
    assert.equal(untrustedLookups, 0)
    assert.equal(await classifyVerifiedSemanticRework(service, structuredClone(review), reviewContext), undefined)
    assert.equal(await classifyVerifiedSemanticRework(service, review, { ...reviewContext, checkpointId: 'foreign-checkpoint' }), undefined)
    assert.equal(service.revokeReview(review), true)
    assert.equal(await classifyVerifiedSemanticRework(service, review, reviewContext), undefined)
    assert.equal(sends, 1)
    assert.equal(app.checkpoint(pending.result, pending.checkpointId)?.status, 'VALIDATING')
    assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
    assert.deepEqual(await codingMetrics(app), before)
    assert.deepEqual(await budget.getLedgerSnapshot(), reviewLedger)
  })
})
