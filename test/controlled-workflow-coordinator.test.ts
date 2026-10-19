import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { ControlledWorkflowCoordinator } from '../src/multi-agent/controlled-workflow-coordinator.js'
import type { TrustedStepCompletion } from '../src/multi-agent/executor-single-step-bridge.js'
import { setupWorkflow, workflowFixture } from './controlled-workflow-coordinator-fixture.js'

type App = Awaited<ReturnType<typeof workflowFixture>>
async function metrics(app: App) {
  const ledger = await app.domain.budget.getLedgerSnapshot()
  return { attempts: app.provider.calls().length, physical: app.requests.length,
    tools: app.calls.A + app.calls.B, A: app.calls.A, B: app.calls.B, ledger }
}
async function pending(app: App, stepId: 'A' | 'B') {
  const current = await app.coordinator.run()
  assert.equal(current.status, 'reviewing_step', JSON.stringify(current))
  assert.equal(current.finalTaskApproved, false)
  assert.equal(current.pending?.phase, 'STEP_LOCAL')
  assert.equal(current.pending?.stepId, stepId)
  assert.equal(current.pending?.checkpointId, `checkpoint-${stepId}`)
  assert.ok(current.pending)
  assert.equal(current.pending.result.evidence?.validationScope, 'STEP_LOCAL')
  assert.equal(current.pending.result.deterministicValidation, 'PASS')
  return current.pending
}
async function finish(app: App) {
  const A = await pending(app, 'A')
  await app.approve(A.result, A.checkpointId)
  const B = await pending(app, 'B')
  await app.approve(B.result, B.checkpointId)
  const final = await app.coordinator.run()
  assert.equal(final.status, 'reviewing')
  assert.equal(final.pending?.phase, 'TASK_FINAL')
  assert.equal(final.pending?.checkpointId, 'checkpoint-final')
  assert.equal(final.finalTaskApproved, false)
  assert.ok(final.pending)
  await app.approve(final.pending.result, final.pending.checkpointId)
  const completed = await app.coordinator.run()
  assert.equal(completed.status, 'completed', JSON.stringify(completed))
  assert.equal(completed.finalTaskApproved, true)
  return { A, B, final, completed }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('Controlled two-step WorkflowCoordinator offline composition', () => {
  it('executes A, independently approves its local evidence, unlocks B, then validates and separately approves the task', async () => {
    const app = await workflowFixture()
    assert.equal(app.coordinator.readCurrent().status, 'created')
    const { A, B, final, completed } = await finish(app)
    assert.deepEqual(app.calls.order, ['A', 'B'])
    assert.equal(app.calls.A, 1); assert.equal(app.calls.B, 1)
    assert.equal(app.provider.calls().length, 4); assert.equal(app.requests.length, 4)
    assert.equal(A.result.evidence?.tools[0].name, 'mcp__workflow__produce_value')
    assert.equal(A.result.evidence?.tools.some(tool => tool.name === 'mcp__workflow__consume_value'), false)
    assert.equal(B.result.evidence?.tools[0].name, 'mcp__workflow__consume_value')
    assert.equal(completed.completions.length, 2)
    assert.deepEqual(completed.completions.map(record => record.sequence), [1, 2])
    assert.deepEqual(completed.completions.map(record => record.stepId), ['A', 'B'])
    assert.equal(app.calls.consumedRefs[0], completed.completions[0].completionId)
    assert.equal(app.dependencyRef(), completed.completions[0].completionId)
    assert.deepEqual(B.result.evidence?.dependencyCompletionIds, [completed.completions[0].completionId])
    for (const [index, record] of completed.completions.entries()) {
      const result = index === 0 ? A.result : B.result
      assert.equal(record.taskId, app.domain.context.run.task_id)
      assert.equal(record.planRevision, app.candidate.planRevision)
      assert.equal(record.planDigest, app.candidate.planDigest)
      assert.equal(record.domainAttemptId, app.domain.record.execution_attempt_id)
      assert.equal(record.approvalRef, app.base.approvalRef)
      assert.equal(record.evidenceDigest, result.evidence?.evidenceDigest)
      assert.ok(record.validationId && record.validationDigest && record.decisionId && record.evidenceRefIds.length)
      assert.equal(record.status, 'completed')
      assert.ok(Object.isFrozen(record))
    }
    assert.equal(final.finalResult?.evidence?.validationScope, 'TASK_FINAL')
    assert.equal(final.finalResult?.deterministicValidation, 'PASS')
    assert.deepEqual(final.finalResult?.evidence?.completionDigests, completed.completions.map(sha256Canonical))
    assert.deepEqual(final.finalResult?.evidence?.tools.map(tool => tool.name), ['mcp__workflow__produce_value', 'mcp__workflow__consume_value'])
    assert.equal(completed.domainStatus, 'COMPLETED')
    assert.ok(completed.traceEventIds.length > 0)
    const trace = app.domain.trace.read()
    assert.equal(trace.filter(event => completed.completions.some(record => record.completionId === event.causal_parent_ref)).length, 2)
    assert.equal(trace.filter(event => event.causal_parent_ref?.startsWith('workflow-task-final-')).length, 1)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.tool_calls, 2)
    assert.equal(ledger.consumed.provider_attempts, 4)
    assert.equal(ledger.consumed.input_tokens, 12)
    assert.equal(ledger.consumed.output_tokens, 16)
    assert.equal(ledger.reservations.filter(item => item.state === 'RESERVED').length, 0)
  })

  it('pure reads and repeated pending queries never grant approval, execute B, or settle more budget', async () => {
    const app = await workflowFixture()
    const A = await pending(app, 'A')
    const before = await metrics(app)
    for (let n = 0; n < 3; n++) {
      const current = app.coordinator.readCurrent()
      assert.equal(current.pending?.result, A.result)
      assert.equal((await app.coordinator.run()).status, 'reviewing_step')
    }
    assert.deepEqual(await metrics(app), before)
    assert.equal(app.coordinator.readCurrent().completions.length, 0)
    assert.equal(app.checkpoint(A.result, A.checkpointId)?.status === 'APPROVED', false)
  })

  for (const scenario of ['tool failure', 'Validator failure', 'missing evidence', 'inconclusive criterion'] as const) {
    it(`stops before B on A ${scenario} and retains the executed A fact`, async () => {
      const app = await workflowFixture(scenario === 'tool failure' ? { failTool: 'A' }
        : scenario === 'Validator failure' ? { validatorFail: 'A' }
          : scenario === 'missing evidence' ? { missingEvidence: 'A' } : { unknownCriterion: 'A' })
      const result = await app.coordinator.run()
      assert.equal(result.status, 'failed')
      assert.equal(result.finalTaskApproved, false)
      assert.equal(result.completions.length, 0)
      assert.equal(result.steps[0].result?.stepExecuted, true)
      assert.ok(result.steps[0].result?.evidence)
      assert.equal(app.calls.A, 1); assert.equal(app.calls.B, 0)
      assert.equal(app.provider.calls().length, 2); assert.equal(app.requests.length, 2)
      const before = await metrics(app)
      await app.coordinator.run()
      assert.deepEqual(await metrics(app), before)
    })
  }

  it('rejects an unapproved A result and refuses B without a trusted completion, with no additional sends or tools', async () => {
    const app = await workflowFixture()
    const A = await app.bridge.execute(app.request('A'))
    assert.ok(A.ok)
    const before = await metrics(app)
    await assert.rejects(app.bridge.recordWorkflowCompletion(app.request('A'), A), /WORKFLOW_CHECKPOINT_NOT_APPROVED/)
    assert.equal((await app.bridge.execute(app.request('B'))).ok, false)
    assert.deepEqual(await metrics(app), before)
    await app.approve(A, 'checkpoint-A')
    const approved = await metrics(app)
    assert.equal((await app.bridge.execute(app.request('B'))).code, 'DEPENDENCY_COMPLETION_NOT_PROVEN')
    assert.deepEqual(await metrics(app), approved)
  })

  for (const mutation of ['copy', 'revision', 'plan', 'task', 'attempt'] as const) {
    it(`rejects a ${mutation} forged completion instead of trusting its JSON fields`, async () => {
      const app = await workflowFixture()
      const A = await app.bridge.execute(app.request('A'))
      await app.approve(A, 'checkpoint-A')
      const genuine = await app.bridge.recordWorkflowCompletion(app.request('A'), A)
      const forged: TrustedStepCompletion = { ...genuine,
        ...(mutation === 'revision' ? { planRevision: genuine.planRevision + 1 } : {}),
        ...(mutation === 'plan' ? { planDigest: '0'.repeat(64) } : {}),
        ...(mutation === 'task' ? { taskId: 'other-task' } : {}),
        ...(mutation === 'attempt' ? { attemptId: 'old-attempt' } : {}) }
      const before = await metrics(app)
      const rejected = await app.bridge.execute(app.request('B', { dependencyCompletions: [forged] }))
      assert.equal(rejected.ok, false)
      assert.equal(rejected.code, 'DEPENDENCY_COMPLETION_NOT_PROVEN')
      assert.deepEqual(await metrics(app), before)
    })
  }

  it('refuses a genuine completion issued for another task and Domain', async () => {
    const app = await workflowFixture()
    const other = await workflowFixture({ taskId: 'other-workflow-task', revision: 2 })
    const A = await app.bridge.execute(app.request('A'))
    await app.approve(A, 'checkpoint-A')
    await app.bridge.recordWorkflowCompletion(app.request('A'), A)
    const foreignA = await other.bridge.execute(other.request('A'))
    await other.approve(foreignA, 'checkpoint-A')
    const foreign = await other.bridge.recordWorkflowCompletion(other.request('A'), foreignA)
    const before = await metrics(app)
    assert.equal((await app.bridge.execute(app.request('B', { dependencyCompletions: [foreign] }))).ok, false)
    assert.deepEqual(await metrics(app), before)
  })

  it('does not start any step when initial execution approval has been revoked', async () => {
    const app = await workflowFixture()
    app.approvals.clear()
    const before = await metrics(app)
    assert.equal((await app.coordinator.run()).status, 'failed')
    assert.deepEqual(await metrics(app), before)
  })

  it('stops between steps on revocation even after A has received a control approval', async () => {
    const app = await workflowFixture()
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const before = await metrics(app)
    app.approvals.clear()
    const result = await app.coordinator.run()
    assert.equal(result.status, 'failed')
    assert.equal(result.steps[0].result?.stepExecuted, true)
    assert.equal(result.finalTaskApproved, false)
    assert.deepEqual(await metrics(app), before)
  })

  it('does not let an equal-content approval replacement restore the original workflow authorization generation', async () => {
    const app = await workflowFixture()
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const before = await metrics(app)
    app.approvals.set(app.base.approvalRef, structuredClone(app.approvals.get(app.base.approvalRef)!))
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    assert.deepEqual(await metrics(app), before)
  })

  it('shares one task budget and refuses B when A has consumed the available tool budget', async () => {
    const app = await workflowFixture({ toolBudget: 1 })
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const before = await metrics(app)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.code, 'STEP_BUDGET_INSUFFICIENT')
    assert.equal(failed.completions.length, 1)
    assert.deepEqual(await metrics(app), before)
  })

  it('refuses B before dispatch when A has consumed all provider attempts', async () => {
    const app = await workflowFixture({ providerBudget: 2 })
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const before = await metrics(app)
    assert.equal((await app.coordinator.run()).code, 'STEP_BUDGET_INSUFFICIENT')
    assert.deepEqual(await metrics(app), before)
  })

  for (const failure of ['tool', 'Validator', 'evidence'] as const) {
    it(`cannot approve the task after B ${failure} failure`, async () => {
      const app = await workflowFixture(failure === 'tool' ? { failTool: 'B' }
        : failure === 'Validator' ? { validatorFail: 'B' } : { missingEvidence: 'B' })
      const A = await pending(app, 'A')
      await app.approve(A.result, A.checkpointId)
      const failed = await app.coordinator.run()
      assert.equal(failed.status, 'failed')
      assert.equal(failed.finalTaskApproved, false)
      assert.equal(failed.completions.length, 1)
      assert.equal(failed.steps[1].result?.stepExecuted, true)
      assert.equal(app.calls.B, 1)
      assert.equal(app.provider.calls().length, 4); assert.equal(app.requests.length, 4)
      const before = await metrics(app)
      await app.coordinator.run()
      assert.deepEqual(await metrics(app), before)
    })
  }

  it('checks every task-final criterion only after both steps and cannot skip a failed final criterion', async () => {
    const app = await workflowFixture({ finalFail: true })
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const B = await pending(app, 'B')
    await app.approve(B.result, B.checkpointId)
    const before = await metrics(app)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.code, 'WORKFLOW_TASK_FINAL_NOT_PASS')
    assert.equal(failed.finalResult?.deterministicValidation, 'FAIL')
    assert.equal(failed.finalResult?.evidence?.validationScope, 'TASK_FINAL')
    assert.ok(failed.finalResult?.checkpoints[0].validation?.assertion_results.some(assertion =>
      assertion.criterion_id === 'task-consumed' && assertion.status === 'FAIL'))
    assert.equal(failed.completions.length, 2)
    assert.equal(failed.finalTaskApproved, false)
    assert.deepEqual(await metrics(app), before)
  })

  it('shares concurrent/repeated coordinators and terminal queries without replaying execution or budget', async () => {
    const app = await workflowFixture()
    const duplicate = new ControlledWorkflowCoordinator(app.bridge, app.handoffBridge,
      { ...app.base, attempts: { A: 'workflow-attempt-A', B: 'workflow-attempt-B' } })
    const first = app.coordinator.run()
    const second = duplicate.run()
    assert.strictEqual(first, second)
    assert.equal((await first).status, 'reviewing_step')
    assert.equal(app.calls.A, 1); assert.equal(app.calls.B, 0)
    await finish(app)
    const before = await metrics(app)
    const trace = app.domain.trace.read()
    const completed = app.coordinator.readCurrent()
    for (let n = 0; n < 3; n++) assert.deepEqual(await duplicate.run(), completed)
    assert.deepEqual(await metrics(app), before)
    assert.deepEqual(app.domain.trace.read(), trace)
    assert.throws(() => new ControlledWorkflowCoordinator(app.bridge, app.handoffBridge,
      { ...app.base, attempts: { A: 'different-attempt', B: 'workflow-attempt-B' } }), /WORKFLOW_CONTEXT_CONFLICT/)
  })

  it('serializes a synchronous authorization-preparation reentry into the same workflow run', async () => {
    const app = await workflowFixture()
    let reentered: ReturnType<ControlledWorkflowCoordinator['run']> | undefined
    app.onAuthorizationPreparation(() => {
      app.onAuthorizationPreparation()
      reentered = app.coordinator.run()
    })
    const current = await app.coordinator.run()
    assert.ok(reentered)
    assert.strictEqual(await reentered, current)
    assert.equal(current.status, 'reviewing_step')
    assert.equal(app.calls.A, 1); assert.equal(app.calls.B, 0)
    assert.equal(app.provider.calls().length, 2); assert.equal(app.requests.length, 2)
    assert.equal(app.domain.trace.read().filter(event => event.causal_parent_ref?.startsWith('workflow-step-')).length, 1)
  })

  it('reuses one issued final validation when authorization preparation reenters final validation', async () => {
    const app = await workflowFixture()
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const B = await pending(app, 'B')
    await app.approve(B.result, B.checkpointId)
    const ARecord = app.coordinator.readCurrent().completions[0]
    const BRecord = await app.bridge.recordWorkflowCompletion(app.request('B', { dependencyCompletions: [ARecord] }), B.result)
    const receipts = [ARecord, BRecord]
    const before = await metrics(app)
    let reentered: ReturnType<typeof app.bridge.validateWorkflowFinal> | undefined
    let preparations = 0
    app.onAuthorizationPreparation(() => {
      // The second preparation is inside final construction, after its cache
      // lookup. Reentering only at the first one would not exercise publication.
      if (++preparations !== 2) return
      app.onAuthorizationPreparation()
      reentered = app.bridge.validateWorkflowFinal(app.base, receipts)
    })
    const final = await app.bridge.validateWorkflowFinal(app.base, receipts)
    assert.ok(reentered)
    assert.strictEqual(await reentered, final)
    assert.equal(final.deterministicValidation, 'PASS')
    assert.equal(app.domain.trace.read().filter(event => event.event_type === 'CHECKPOINT_REACHED'
      && event.checkpoint_id === 'checkpoint-final').length, 1)
    assert.deepEqual(await metrics(app), before)
  })

  it('retains issued attempt identity and rejects old result copies or an alternative attempt without any extra send', async () => {
    const app = await workflowFixture()
    const A = await app.bridge.execute(app.request('A'))
    const before = await metrics(app)
    assert.strictEqual(await app.bridge.execute(app.request('A')), A)
    assert.equal((await app.bridge.execute(app.request('A', { attemptId: 'stale-attempt-A' }))).ok, false)
    await assert.rejects(app.bridge.recordWorkflowCompletion(app.request('A'), structuredClone(A)), /WORKFLOW_RESULT_NOT_ISSUED/)
    await assert.rejects(app.bridge.recordWorkflowCompletion(app.request('B'), A), /WORKFLOW_RESULT_NOT_ISSUED/)
    assert.deepEqual(await metrics(app), before)
  })

  it('cancellation while the first provider response is pending prevents the tool and B', async () => {
    const entered = deferred(); const release = deferred()
    const app = await workflowFixture({ beforeResponse: async sequence => {
      if (sequence === 1) { entered.resolve(); await release.promise }
    } })
    const running = app.coordinator.run()
    await entered.promise
    await app.coordinator.cancel()
    release.resolve()
    const cancelled = await running
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.finalTaskApproved, false)
    assert.equal(app.calls.A + app.calls.B, 0)
    assert.equal(app.provider.calls().length, 1); assert.equal(app.requests.length, 1)
    const before = await metrics(app)
    await app.coordinator.cancel(); await app.coordinator.cancel(); await app.coordinator.run()
    assert.deepEqual(await metrics(app), before)
  })

  it('cancellation after the tool has started preserves its execution fact and evidence without starting B', async () => {
    const entered = deferred(); const release = deferred()
    const app = await workflowFixture({ beforeTool: async stepId => {
      if (stepId === 'A') { entered.resolve(); await release.promise }
    } })
    const running = app.coordinator.run()
    await entered.promise
    await app.coordinator.cancel()
    release.resolve()
    const result = await running
    assert.equal(result.status, 'cancelled')
    assert.equal(result.steps[0].result?.stepExecuted, true)
    assert.equal(result.steps[0].result?.evidence?.tools[0].name, 'mcp__workflow__produce_value')
    assert.equal(result.steps[0].result?.evidence?.tools[0].output, 'VALUE_42')
    assert.equal(app.calls.A, 1); assert.equal(app.calls.B, 0)
    assert.equal(app.provider.calls().length, 1); assert.equal(app.requests.length, 1)
    const before = await metrics(app)
    assert.equal((await app.coordinator.run()).status, 'cancelled')
    assert.deepEqual(await metrics(app), before)
  })

  it('cancellation at the approved A transition wins before any B dispatch and remains idempotent', async () => {
    const app = await workflowFixture()
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const before = await metrics(app)
    const advancing = app.coordinator.run()
    const cancellation = app.coordinator.cancel()
    await cancellation
    assert.equal((await advancing).status, 'cancelled')
    assert.equal((await app.coordinator.cancel()).status, 'cancelled')
    assert.equal(app.calls.B, 0)
    assert.deepEqual(await metrics(app), before)
  })

  for (const dependency of ['cycle', 'unknown'] as const) {
    it(`rejects a ${dependency} dependency at Plan admission without invoking a provider or tool`, async () => {
      const app = await setupWorkflow({ dependency })
      assert.equal(app.prepared.ok, false)
      if (!app.prepared.ok) assert.equal(app.prepared.code, dependency === 'cycle' ? 'PLAN_DEPENDENCY_CYCLE' : 'PLAN_UNKNOWN_DEPENDENCY')
      assert.deepEqual(app.calls.order, [])
      assert.equal(app.calls.A + app.calls.B, 0)
      assert.equal('provider' in app ? app.provider?.calls().length ?? 0 : 0, 0)
    })
  }
})
