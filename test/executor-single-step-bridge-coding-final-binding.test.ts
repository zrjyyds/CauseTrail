import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { describe, it, type TestContext } from 'node:test'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CheckpointControlDecisionBridge, type CheckpointControlRequest,
  type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { createCodingEvidenceAuthority, type CodingEvidenceIntegration } from '../src/multi-agent/coding-execution-evidence.js'
import { ExecutorSingleStepBridge, getSingleStepCodingEvidence, type SingleStepResult,
  type WorkflowExecutionRequest } from '../src/multi-agent/executor-single-step-bridge.js'
import { SemanticReviewControlAdoptionBridge } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { SupervisorSemanticReviewService } from '../src/multi-agent/supervisor-semantic-review-service.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry,
  RuntimeContextFactory, TraceCollector, budgetGrantDigest, createBudgetGrant, createBudgetUsage,
  createCheckpointDecision, createModelCapability, createOpenAIResponsesProvider,
  createProviderConfiguration } from '../src/runtime/index.js'
import { AFTER_SOURCE, BEFORE_SOURCE, codingFinalPending, codingPending, codingSha256,
  setupCodingFixture, type CodingFixture, type CodingFixtureOptions } from './coding-e2e-fixture.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

const DRIFT_SOURCE = 'export function add(a, b) { return 937 }\n'
type Target = 'source' | 'runner'
type Pending = NonNullable<Awaited<ReturnType<typeof codingFinalPending>>['pending']>

async function metrics(app: CodingFixture) {
  return { requests: app.requests.length, providerCalls: app.provider.calls().length,
    tools: structuredClone(app.calls), attempts: structuredClone(app.attempts),
    ledger: await app.domain.budget.getLedgerSnapshot() }
}

async function fixture(t: TestContext, caseId: string, options: CodingFixtureOptions = {}) {
  const app = await setupCodingFixture(options)
  const extra: Record<string, unknown> = {}
  const original = { source: await readFile(app.sourcePath, 'utf8'), runner: await readFile(app.testPath, 'utf8'),
    metrics: await metrics(app) }
  t.after(async () => {
    try {
      const state = app.coordinator.readCurrent()
      const results = [...state.steps.flatMap(step => step.result ? [step.result] : []),
        ...(state.finalResult ? [state.finalResult] : [])]
      const source = await readFile(app.sourcePath, 'utf8')
      const runner = await readFile(app.testPath, 'utf8')
      t.diagnostic(JSON.stringify({ caseId, workspaceRoot: app.workspaceRoot, original,
        files: { source: { content: source, sha256: codingSha256(source) },
          runner: { content: runner, sha256: codingSha256(runner) } },
        metrics: await metrics(app), state, evidence: results.map(result => getSingleStepCodingEvidence(result, app.domain)),
        validation: results.map(result => result.checkpoints), controls: [...app.records.entries()],
        trace: app.domain.trace.read(), traceHealth: app.domain.trace.health(), extra }))
    } finally { await app.dispose() }
  })
  return { app, extra }
}

async function drift(app: CodingFixture, target: Target) {
  const targetPath = target === 'source' ? app.sourcePath : app.testPath
  const content = target === 'source' ? DRIFT_SOURCE : app.testSource + '// changed after final validation\n'
  await writeFile(targetPath, content)
  assert.equal(await readFile(targetPath, 'utf8'), content)
  assert.notEqual(codingSha256(content), target === 'source' ? app.policy.expectedAfterSha256 : app.policy.testFiles[0].sha256)
}

function bridge(app: CodingFixture, integration: CodingEvidenceIntegration | undefined) {
  const providers = new ProviderRegistry()
  providers.registerProvider(app.provider)
  const router = new ExplicitModelRouter(providers, { executor: {
    provider_id: 'coding-offline', model_id: 'scripted-coding-executor', model_version: 'offline' } })
  return new ExecutorSingleStepBridge(app.handoffBridge, router, undefined, integration)
}

function issueControl(app: CodingFixture, pending: Pending,
  control = app.control, decisionRef = 'coding-final-binding-control'): CheckpointControlRequest {
  const request = { ...app.base, result: pending.result, checkpointId: pending.checkpointId, decisionRef }
  const binding = control.binding(request)
  app.records.set(decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
    issuedAt: app.now, expiresAt: new Date(Date.parse(app.now) + 3600000).toISOString(),
    decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
      validation_id: binding.validationId, decision: 'APPROVE_CONTINUE',
      decided_by: app.candidate.handoff.source_agent_id, reason_code: 'CODING_FINAL_BINDING_REGRESSION',
      logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }) })
  return request
}

function assertHistoricalEvidence(app: CodingFixture, pending: Pending, originalDigest: string) {
  assert.equal(sha256Canonical(pending.result), originalDigest, 'stale bytes must not rewrite the historical result')
  assert.equal(pending.result.deterministicValidation, 'PASS')
  assert.equal(pending.result.evidence?.validationScope, 'TASK_FINAL')
  const artifacts = getSingleStepCodingEvidence(pending.result, app.domain)
  assert.equal(artifacts.length, 2)
  const change = artifacts.find(artifact => artifact.kind === 'FILE_CHANGE')
  const command = artifacts.find(artifact => artifact.kind === 'TEST_COMMAND')
  assert.ok(change?.kind === 'FILE_CHANGE' && command?.kind === 'TEST_COMMAND')
  assert.ok(change.after)
  assert.equal(change.before.content, BEFORE_SOURCE)
  assert.equal(change.after.content, AFTER_SOURCE)
  assert.equal(change.after.sha256, codingSha256(AFTER_SOURCE))
  assert.equal(command.exitCode, 0)
  assert.ok(command.filesAfter.some(file => file.path === 'check.mjs' && file.sha256 === codingSha256(app.testSource)))
  assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
}

async function assertNoReplay(app: CodingFixture, before: Awaited<ReturnType<typeof metrics>>) {
  assert.deepEqual(await metrics(app), before, 'refusal and readback must not send, execute or settle again')
  assert.deepEqual(app.calls, { write: 1, test: 1, order: ['write_file', 'run_command'] })
  assert.deepEqual(app.attempts, { write: 1, test: 1 })
  assert.equal(app.requests.length, 4)
}

const reviewEnvelope = z.object({ reviewTarget: z.unknown(), untrustedEvidencePacket: z.object({
  requiredCriterionIds: z.array(z.string()), evidenceRefs: z.array(z.object({ evidence_id: z.string() }).passthrough()),
  validation: z.object({ status: z.string() }).passthrough(),
}).passthrough() })

async function supportingReview(app: CodingFixture, pending: Pending) {
  const baseline = app.handoffBridge.getApprovedPlanningBaseline(app.candidate)
  const context = new RuntimeContextFactory({ namespace: 'coding-final-binding-review' }).create({ ...baseline.identity, agent_role: 'supervisor' })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: 1, max_tool_calls: 0, max_input_tokens: 30000, max_output_tokens: 4000,
    max_provider_attempts: 1, max_agent_attempts: 1, max_revisions: 0 }
  const grant = createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'coding-final-review-grant',
    root_grant_id: 'coding-final-review-root', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: app.now, allocated_before: createBudgetUsage(), root_limits: limits, limits })
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: grant })
  const model = { provider_id: 'coding-final-review', model_id: 'offline-support', model_version: 'test' }
  const calls: z.infer<typeof reviewEnvelope>[] = []
  const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: model.provider_id,
    type: 'openai-responses', base_url: 'https://offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false,
      vision: false, context_window: null }) }], options: { max_retries: 0, max_output_tokens: 2000 },
  }), { credentialResolver: () => 'OFFLINE_TEST_SENTINEL', fetchImpl: async (_url, init) => {
    const body = z.object({ tools: z.array(z.unknown()), input: z.array(z.object({ role: z.string(),
      content: z.union([z.string(), z.array(z.object({ text: z.string() }))]) })) }).parse(JSON.parse(String(init?.body)))
    assert.deepEqual(body.tools, [])
    const user = body.input.find(message => message.role === 'user')!
    const packet = reviewEnvelope.parse(JSON.parse(typeof user.content === 'string' ? user.content : user.content[0].text))
    calls.push(packet)
    const refs = packet.untrustedEvidencePacket.evidenceRefs.map(ref => ref.evidence_id)
    const opinion = { reviewTarget: packet.reviewTarget, verdict: 'SUPPORTS_COMPLETION',
      criterionAssessments: packet.untrustedEvidencePacket.requiredCriterionIds.map(criterionId => ({ criterionId,
        assessment: 'SUPPORTED', evidenceRefs: refs, reason: 'Offline support over the original captured evidence' })),
      evidenceRefs: refs, concerns: [], requestedEvidence: [], reason: 'Advisory support is not current-file authorization',
      suggestedNextAction: 'CONTINUE_APPROVAL_PROCESS' }
    return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify(opinion) }] }], usage: { input_tokens: 20, output_tokens: 30, total_tokens: 50 } }),
    { status: 200, headers: { 'content-type': 'application/json' } })
  } })
  const providers = new ProviderRegistry()
  providers.registerProvider(provider)
  const runtime = new AgentRuntime(context, undefined, trace, budget, new ExplicitModelRouter(providers, { supervisor: model }))
  const service = new SupervisorSemanticReviewService(runtime, app.handoffBridge)
  const outcome = await service.reviewCheckpoint({ ...app.base, result: pending.result, checkpointId: pending.checkpointId,
    supervisorIdentity: baseline.identity, callBudget: { grantId: grant.grant_id, grantDigest: budgetGrantDigest(grant) } })
  assert.equal(outcome.ok, true, outcome.code)
  assert.equal(outcome.opinion?.verdict, 'SUPPORTS_COMPLETION')
  assert.equal(outcome.controlDecisionAccepted, false)
  assert.equal(outcome.checkpointApproved, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].untrustedEvidencePacket.validation.status, 'PASS')
  return { service, outcome, calls, budget, trace }
}

describe('Coding final approval binds current files and the original trusted integration', () => {
  for (const target of ['source', 'runner'] as const) {
    it(`refuses the original final PASS after the same ${target} path changes bytes`, async t => {
      const { app, extra } = await fixture(t, `original-final-drift-${target}`)
      const final = await codingFinalPending(app)
      const pending = final.pending!
      const originalDigest = sha256Canonical(pending.result)
      const before = await metrics(app)
      const request = issueControl(app, pending)
      await drift(app, target)
      const refused = await app.control.apply(request)
      const current = await app.coordinator.run()
      extra.refused = refused
      extra.current = current
      assert.equal(refused.ok, false)
      assert.equal(refused.code, 'CODING_ARTIFACT_VERSION_STALE')
      assert.equal(refused.checkpointApproved, false)
      assert.equal(current.finalTaskApproved, false, 'old final validation must not approve changed on-disk files')
      assert.notEqual(current.status, 'completed')
      assert.equal(app.checkpoint(pending.result, pending.checkpointId)?.barrier.active, true)
      assertHistoricalEvidence(app, pending, originalDigest)
      await assertNoReplay(app, before)
    })
  }

  it('refuses the original cached final PASS through a same-authority bridge with changed policy', async t => {
    const { app, extra } = await fixture(t, 'original-final-policy-cache')
    const final = await codingFinalPending(app)
    const before = await metrics(app)
    const changed = bridge(app, { authority: app.authority,
      policy: { ...app.policy, expectedAfterSha256: codingSha256(DRIFT_SOURCE) } })
    const result = await changed.validateWorkflowFinal(app.base, final.completions)
    extra.result = result
    assert.equal(result.ok, false, 'a prior PASS cannot satisfy another expectedAfterSha256')
    assert.equal(result.code, 'WORKFLOW_CODING_CONTEXT_CONFLICT')
    assert.notStrictEqual(result, final.pending!.result)
    assert.strictEqual(await app.bridge.validateWorkflowFinal(app.base, final.completions), final.pending!.result)
    await assertNoReplay(app, before)
  })

  it('refuses the original cached final PASS through a bridge with both foreign authority and policy', async t => {
    const { app, extra } = await fixture(t, 'original-final-authority-cache')
    const final = await codingFinalPending(app)
    const before = await metrics(app)
    const changed = bridge(app, { authority: createCodingEvidenceAuthority(),
      policy: { ...app.policy, expectedBeforeSha256: '0'.repeat(64) } })
    const result = await changed.validateWorkflowFinal(app.base, final.completions)
    extra.result = result
    assert.equal(result.ok, false, 'another authority must not inherit the original final PASS')
    assert.equal(result.code, 'WORKFLOW_CODING_CONTEXT_CONFLICT')
    assert.notStrictEqual(result, final.pending!.result)
    assert.strictEqual(await app.bridge.validateWorkflowFinal(app.base, final.completions), final.pending!.result)
    await assertNoReplay(app, before)
  })

  it('approves and completes an unchanged source and runner without extra execution or settlement', async t => {
    const { app, extra } = await fixture(t, 'unchanged-final-success')
    const final = await codingFinalPending(app)
    const pending = final.pending!
    const before = await metrics(app)
    assert.equal(pending.result.evidence?.validationScope, 'TASK_FINAL')
    assert.equal(final.completions.length, 2)
    assert.equal(final.finalTaskApproved, false)
    const accepted = await app.control.apply(issueControl(app, pending))
    assert.equal(accepted.ok, true, accepted.code)
    const completed = await app.coordinator.run()
    extra.completed = completed
    assert.equal(completed.status, 'completed', completed.code)
    assert.equal(completed.finalTaskApproved, true)
    assert.equal(await app.source(), AFTER_SOURCE)
    assert.equal(await readFile(app.testPath, 'utf8'), app.testSource)
    await assertNoReplay(app, before)
  })

  for (const variant of ['authority', 'missing-integration'] as const) {
    it(`refuses a cached final PASS when the public bridge has ${variant}`, async t => {
      const { app, extra } = await fixture(t, `cached-${variant}`)
      const final = await codingFinalPending(app)
      const before = await metrics(app)
      const changed = bridge(app, variant === 'authority'
        ? { authority: createCodingEvidenceAuthority(), policy: structuredClone(app.policy) } : undefined)
      const result = await changed.validateWorkflowFinal(app.base, final.completions)
      extra.result = result
      assert.equal(result.ok, false)
      assert.equal(result.code, 'WORKFLOW_CODING_CONTEXT_CONFLICT')
      assert.notStrictEqual(result, final.pending!.result)
      assert.strictEqual(await app.bridge.validateWorkflowFinal(app.base, final.completions), final.pending!.result)
      await assertNoReplay(app, before)
    })
  }

  it('shares canonical-equivalent coding context across bridges before and after successful completion', async t => {
    const { app, extra } = await fixture(t, 'same-context-cross-bridge-terminal')
    const final = await codingFinalPending(app)
    const other = bridge(app, { authority: app.authority, policy: structuredClone(app.policy) })
    const before = await metrics(app)
    assert.strictEqual(await other.validateWorkflowFinal(app.base, final.completions), final.pending!.result)
    await app.approve(final.pending!.result, final.pending!.checkpointId)
    const completed = await app.coordinator.run()
    assert.equal(completed.finalTaskApproved, true)
    const trace = app.domain.trace.read()
    for (let query = 0; query < 3; query++) {
      assert.strictEqual(await other.validateWorkflowFinal(app.base, completed.completions), final.pending!.result)
      assert.strictEqual(await app.bridge.validateWorkflowFinal(app.base, completed.completions), final.pending!.result)
      assert.deepEqual(await app.coordinator.run(), completed)
    }
    extra.completed = completed
    await assertNoReplay(app, before)
    assert.deepEqual(app.domain.trace.read(), trace)
  })

  it('rejects changed and missing final request identities without returning or poisoning the cached PASS', async t => {
    const { app, extra } = await fixture(t, 'final-request-identity')
    const final = await codingFinalPending(app)
    const before = await metrics(app)
    const trace = app.domain.trace.read()
    const changes: { name: string; request: WorkflowExecutionRequest }[] = [
      { name: 'executor', request: { ...app.base, executorId: 'other-executor' } },
      { name: 'grant', request: { ...app.base, budgetGrantId: 'other-grant' } },
      { name: 'grant-digest', request: { ...app.base, budgetGrantDigest: '0'.repeat(64) } },
      { name: 'approval', request: { ...app.base, approvalRef: 'other-approval' } },
      { name: 'candidate-copy', request: { ...app.base, candidate: structuredClone(app.candidate) } },
    ]
    for (const key of ['executorId', 'budgetGrantId', 'budgetGrantDigest', 'approvalRef', 'candidate', 'domain'] as const) {
      const request: { -readonly [K in keyof WorkflowExecutionRequest]?: WorkflowExecutionRequest[K] } = { ...app.base }
      delete request[key]
      changes.push({ name: `missing-${key}`, request: request as WorkflowExecutionRequest })
    }
    const outcomes = []
    for (const change of changes) {
      const result = await app.bridge.validateWorkflowFinal(change.request, final.completions)
      outcomes.push({ name: change.name, result })
      assert.equal(result.ok, false, change.name)
      assert.notStrictEqual(result, final.pending!.result, change.name)
      assert.equal(result.deterministicValidation, 'NOT_RUN', change.name)
      assert.strictEqual(await app.bridge.validateWorkflowFinal(app.base, final.completions), final.pending!.result)
    }
    extra.outcomes = outcomes
    await assertNoReplay(app, before)
    assert.deepEqual(app.domain.trace.read(), trace)
  })

  it('rejects foreign coding configurations before the first final result and leaves the original final slot usable', async t => {
    const { app, extra } = await fixture(t, 'first-final-context')
    const A = await codingPending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const B = await codingPending(app, 'B')
    await app.approve(B.result, B.checkpointId)
    const first = app.coordinator.readCurrent().completions[0]
    const second = await app.bridge.recordWorkflowCompletion(app.request('B', { dependencyCompletions: [first] }), B.result)
    const completions = [first, second]
    const before = await metrics(app)
    const variants: (CodingEvidenceIntegration | undefined)[] = [undefined,
      { authority: createCodingEvidenceAuthority(), policy: structuredClone(app.policy) },
      { authority: app.authority, policy: { ...app.policy, testFiles: [] } }]
    const outcomes = []
    for (const integration of variants) {
      const result = await bridge(app, integration).validateWorkflowFinal(app.base, completions)
      outcomes.push(result)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'WORKFLOW_CODING_CONTEXT_CONFLICT')
    }
    const final = await app.coordinator.run()
    extra.outcomes = outcomes
    extra.final = final
    assert.equal(final.pending?.phase, 'TASK_FINAL')
    assert.ok(final.pending)
    assert.equal(final.pending.result.deterministicValidation, 'PASS')
    assert.equal(final.finalTaskApproved, false)
    await assertNoReplay(app, before)
  })

  for (const target of ['source', 'runner'] as const) {
    it(`refuses ${target} drift during the final trusted decision lookup`, async t => {
      const { app, extra } = await fixture(t, `decision-lookup-${target}`)
      const final = await codingFinalPending(app)
      const pending = final.pending!
      const before = await metrics(app)
      const originalDigest = sha256Canonical(pending.result)
      let queries = 0
      const lookup = trustedLookup<TrustedCheckpointControlRecord>(app.records, async ref => {
        queries++
        if (queries === 2) await drift(app, target)
        return app.records.get(ref)
      })
      const control = new CheckpointControlDecisionBridge(app.handoffBridge, lookup, () => new Date(app.now))
      const refused = await control.apply(issueControl(app, pending, control))
      extra.refused = refused
      extra.queries = queries
      assert.equal(queries, 2, 'the normal final decision requery must exercise the commit gate')
      assert.equal(refused.ok, false)
      assert.equal(refused.code, 'CODING_ARTIFACT_VERSION_STALE')
      assert.equal(app.checkpoint(pending.result, pending.checkpointId)?.barrier.active, true)
      assertHistoricalEvidence(app, pending, originalDigest)
      await assertNoReplay(app, before)
    })

    it(`checks ${target} identity inside Checkpoint.applyDecision after its caller has already checked freshness`, async t => {
      const { app, extra } = await fixture(t, `checkpoint-commit-${target}`)
      const final = await codingFinalPending(app)
      const pending = final.pending!
      const request = issueControl(app, pending)
      const checkpoint = app.checkpoint(pending.result, pending.checkpointId)!
      const original = checkpoint.applyDecision.bind(checkpoint)
      const originalDigest = sha256Canonical(pending.result)
      const before = await metrics(app)
      let entered = 0
      checkpoint.applyDecision = async (...args: Parameters<typeof checkpoint.applyDecision>) => {
        entered++
        await drift(app, target)
        return original(...args)
      }
      const refused = await app.control.apply(request)
      extra.refused = refused
      assert.equal(entered, 1)
      assert.equal(refused.ok, false)
      assert.equal(refused.code, 'CODING_ARTIFACT_VERSION_STALE')
      assert.notEqual(checkpoint.status, 'APPROVED')
      assert.equal(checkpoint.barrier.active, true)
      assertHistoricalEvidence(app, pending, originalDigest)
      await assertNoReplay(app, before)
    })

    it(`does not complete when ${target} changes after final Checkpoint approval`, async t => {
      const { app, extra } = await fixture(t, `after-final-approval-${target}`)
      const final = await codingFinalPending(app)
      const pending = final.pending!
      const originalDigest = sha256Canonical(pending.result)
      await app.approve(pending.result, pending.checkpointId)
      assert.equal(app.checkpoint(pending.result, pending.checkpointId)?.status, 'APPROVED')
      const before = await metrics(app)
      await drift(app, target)
      const refused = await app.coordinator.run()
      extra.refused = refused
      assert.equal(refused.finalTaskApproved, false)
      assert.notEqual(refused.status, 'completed')
      assert.notEqual(app.domain.status, 'COMPLETED')
      assertHistoricalEvidence(app, pending, originalDigest)
      await assertNoReplay(app, before)
      await app.coordinator.run()
      await assertNoReplay(app, before)
    })

    it(`checks ${target} identity inside Domain.complete after the Coordinator has already checked freshness`, async t => {
      const { app, extra } = await fixture(t, `domain-commit-${target}`)
      const final = await codingFinalPending(app)
      const pending = final.pending!
      const originalDigest = sha256Canonical(pending.result)
      await app.approve(pending.result, pending.checkpointId)
      const original = app.domain.complete.bind(app.domain)
      const before = await metrics(app)
      let entered = 0
      app.domain.complete = async (...args: Parameters<typeof app.domain.complete>) => {
        entered++
        await drift(app, target)
        return original(...args)
      }
      const refused = await app.coordinator.run()
      extra.refused = refused
      assert.equal(entered, 1)
      assert.equal(refused.finalTaskApproved, false)
      assert.notEqual(refused.status, 'completed')
      assert.notEqual(app.domain.status, 'COMPLETED')
      assertHistoricalEvidence(app, pending, originalDigest)
      await assertNoReplay(app, before)
    })

    it(`does not let a supporting Mock Review approve stale ${target} bytes or replay tools`, async t => {
      const { app, extra } = await fixture(t, `supporting-review-stale-${target}`, { finalReview: true })
      const final = await codingFinalPending(app)
      const pending = final.pending!
      const originalDigest = sha256Canonical(pending.result)
      const before = await metrics(app)
      const reviewed = await supportingReview(app, pending)
      const reviewLedger = await reviewed.budget.getLedgerSnapshot()
      extra.review = { outcome: reviewed.outcome, calls: reviewed.calls, ledger: reviewLedger, trace: reviewed.trace.read() }
      await assertNoReplay(app, before)
      await drift(app, target)
      const adoption = new SemanticReviewControlAdoptionBridge(app.handoffBridge, reviewed.service, undefined, () => new Date(app.now))
      const refused = await adoption.adopt({ ...app.base, result: pending.result, checkpointId: pending.checkpointId,
        review: reviewed.outcome })
      extra.refused = refused
      assert.equal(refused.ok, false)
      assert.equal(refused.controlDecisionAccepted, false)
      assert.equal(refused.checkpointApproved, false)
      assert.equal(app.checkpoint(pending.result, pending.checkpointId)?.barrier.active, true)
      assert.equal(reviewed.calls.length, 1, 'stale refusal must not ask the Mock Review again')
      assert.deepEqual(await reviewed.budget.getLedgerSnapshot(), reviewLedger)
      assertHistoricalEvidence(app, pending, originalDigest)
      await assertNoReplay(app, before)
    })
  }
})
