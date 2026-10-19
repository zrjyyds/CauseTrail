import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ControlledRepairCoordinator, createRepairWorkflowAttempt } from '../src/multi-agent/controlled-repair-coordinator.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { BudgetManager, InMemoryBudgetLedgerStore, TraceCollector, createBudgetGrant } from '../src/runtime/index.js'
import { setupCodingFixture } from './coding-e2e-fixture.js'
import { REPAIR_FIXED_SOURCE, REPAIR_WRONG_SOURCES, setupRepairFixture, type RepairFixture } from './controlled-repair-fixture.js'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function allowInitialPatch(app: RepairFixture) {
  const waiting = await app.coordinator.run()
  assert.equal(waiting.state, 'WAITING_STEP_APPROVAL', waiting.code)
  assert.equal(waiting.current.pending?.stepId, 'A')
  const pending = waiting.current.pending!
  assert.equal(pending.result.deterministicValidation, 'PASS')
  const decision = await app.approve(pending.result, pending.checkpointId)
  assert.equal(decision.ok, true, decision.code)
}

async function assertReplayHasNoEffects(app: RepairFixture) {
  const before = await app.metrics()
  const state = app.coordinator.readCurrent()
  const source = await app.source()
  const traces = app.stages.map(stage => stage.domain.trace.read())
  for (let query = 0; query < 3; query++) {
    assert.deepEqual(await app.coordinator.run(), state)
    assert.deepEqual(app.coordinator.readCurrent(), state)
  }
  assert.deepEqual(await app.metrics(), before)
  assert.equal(await app.source(), source)
  assert.deepEqual(app.stages.map(stage => stage.domain.trace.read()), traces)
}

describe('ControlledRepairCoordinator control limits and terminal queries', () => {
  it('shares one run promise and does not execute Step B before independent approval', async t => {
    const app = await setupRepairFixture()
    t.after(() => app.dispose())
    const first = app.coordinator.run()
    const concurrent = app.coordinator.run()
    assert.strictEqual(first, concurrent)
    const waiting = await first
    assert.equal(waiting.state, 'WAITING_STEP_APPROVAL')
    assert.deepEqual(app.calls, { write: 1, test: 0, order: ['1:write_file'] })
    assert.equal(app.requests.length, 2)
    const before = await app.metrics()
    assert.equal((await app.coordinator.run()).state, 'WAITING_STEP_APPROVAL')
    assert.deepEqual(await app.metrics(), before)
    assert.equal(waiting.history.length, 0)
    assert.equal(waiting.current.finalTaskApproved, false)
  })

  it('freezes an objective failed-test packet and stops at a zero Supervisor allowance', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0]], maxExecutorAttempts: 1, maxSupervisorAttempts: 0 })
    t.after(() => app.dispose())
    await allowInitialPatch(app)
    const failed = await app.coordinator.run()
    assert.equal(failed.state, 'FAILED', failed.code)
    assert.equal(failed.code, 'REPAIR_ATTEMPTS_EXHAUSTED')
    assert.equal(failed.history.length, 1)
    assert.equal(failed.history[0].classification, 'CODING_TEST_FAILED')
    assert.equal(failed.packet?.classification, 'CODING_TEST_FAILED')
    assert.ok(failed.packet)
    const { failureId, failureDigest, ...core } = failed.packet
    assert.equal(failureId, `failure-${failureDigest}`)
    assert.equal(sha256Canonical(core), failureDigest)
    assert.ok(Object.isFrozen(failed.packet))
    assert.ok(Object.isFrozen(failed.packet.history[0].artifacts))
    assert.equal(failed.history[0].artifacts.filter(artifact => artifact.kind === 'FILE_CHANGE').length, 1)
    const test = failed.history[0].artifacts.find(artifact => artifact.kind === 'TEST_COMMAND')
    assert.ok(test?.kind === 'TEST_COMMAND')
    assert.notEqual(test.exitCode, 0)
    assert.equal(test.executionOutcome, 'RETURNED')
    assert.equal(failed.current.finalTaskApproved, false)
    assert.deepEqual(app.calls, { write: 1, test: 1, order: ['1:write_file', '1:run_command'] })
    assert.equal(app.requests.length, 4)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal(app.preparations.length, 0)
    assert.equal((await app.metrics()).control.consumed.revisions, 0)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
    await assertReplayHasNoEffects(app)
  })

  it('honors Executor STOP without preparing another Attempt or resetting its budget', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[1]], repairDecision: 'STOP' })
    t.after(() => app.dispose())
    await allowInitialPatch(app)
    const stopped = await app.coordinator.run()
    assert.equal(stopped.state, 'FAILED')
    assert.equal(stopped.code, 'REPAIR_DECISION_STOP')
    assert.equal(stopped.executorAttempts, 1)
    assert.equal(stopped.supervisorAttempts, 0)
    assert.equal(app.repairPackets.length, 1)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal(app.preparations.length, 0)
    assert.equal(stopped.history.length, 1)
    const metrics = await app.metrics()
    assert.equal(metrics.control.consumed.revisions, 1)
    assert.equal(metrics.consumed.tool_calls, 2)
    assert.equal(metrics.reserved.tool_calls, 0)
    await assertReplayHasNoEffects(app)
  })

  it('honors Supervisor STOP after the configured Executor threshold', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0]], maxExecutorAttempts: 1,
      maxSupervisorAttempts: 1, supervisorDecision: 'STOP' })
    t.after(() => app.dispose())
    await allowInitialPatch(app)
    const stopped = await app.coordinator.run()
    assert.equal(stopped.state, 'FAILED')
    assert.equal(stopped.code, 'SUPERVISOR_DIAGNOSIS_STOP')
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 1)
    assert.equal(app.preparations.length, 0)
    assert.equal(stopped.packet?.history[0].classification, 'CODING_TEST_FAILED')
    assert.deepEqual(app.calls, { write: 1, test: 1, order: ['1:write_file', '1:run_command'] })
    assert.equal((await app.metrics()).control.consumed.revisions, 1)
    await assertReplayHasNoEffects(app)
  })

  it('preserves a successful final result and never bills or executes on terminal queries', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_FIXED_SOURCE] })
    t.after(() => app.dispose())
    for (let checkpoint = 0; checkpoint < 3; checkpoint++) {
      const waiting = await app.coordinator.run()
      assert.ok(['WAITING_STEP_APPROVAL', 'WAITING_FINAL_APPROVAL'].includes(waiting.state))
      assert.equal(waiting.current.finalTaskApproved, false)
      const pending = waiting.current.pending!
      assert.equal((await app.approve(pending.result, pending.checkpointId)).ok, true)
    }
    const completed = await app.coordinator.run()
    assert.equal(completed.state, 'COMPLETED', completed.code)
    assert.equal(completed.current.finalTaskApproved, true)
    assert.equal(completed.history.length, 1)
    assert.equal(completed.history[0].classification, undefined)
    assert.equal(completed.history[0].artifacts.length, 2)
    assert.equal(completed.executorAttempts, 1)
    assert.equal(completed.supervisorAttempts, 0)
    assert.equal((await app.metrics()).control.consumed.revisions, 0)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    await assertReplayHasNoEffects(app)
  })

  it('stops UNKNOWN after a real write before diagnosis or an additional Attempt', async t => {
    const app = await setupRepairFixture({ unknownRevision: 1 })
    t.after(() => app.dispose())
    const stopped = await app.coordinator.run()
    assert.equal(stopped.state, 'SAFE_STOP')
    assert.equal(stopped.code, 'REPAIR_STOP_UNKNOWN')
    assert.equal(stopped.history.length, 1)
    assert.equal(stopped.history[0].classification, 'UNKNOWN')
    assert.equal(stopped.history[0].workflow.steps[0].result?.stepExecuted, true)
    assert.equal(stopped.current.finalTaskApproved, false)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    assert.deepEqual(app.calls, { write: 1, test: 0, order: ['1:write_file'] })
    assert.equal(app.repairPackets.length + app.supervisorPackets.length + app.preparations.length, 0)
    assert.equal((await app.metrics()).control.consumed.revisions, 0)
    await assertReplayHasNoEffects(app)
  })

  it('rejects revoked initial authorization before any Provider or Coding tool call', async t => {
    const app = await setupRepairFixture()
    t.after(() => app.dispose())
    app.approvals.delete(app.stages[0].approvalRef)
    const stopped = await app.coordinator.run()
    assert.equal(stopped.state, 'SAFE_STOP')
    assert.equal(stopped.code, 'REPAIR_STOP_AUTHORIZATION_REVOKED')
    assert.equal(stopped.history.length, 1)
    assert.equal(stopped.current.finalTaskApproved, false)
    assert.equal(app.requests.length, 0)
    assert.deepEqual(app.calls, { write: 0, test: 0, order: [] })
    assert.equal(app.repairPackets.length + app.supervisorPackets.length + app.preparations.length, 0)
    assert.equal((await app.metrics()).consumed.tool_calls, 0)
    await assertReplayHasNoEffects(app)
  })
})

describe('ControlledRepairCoordinator cancellation does not race decisions or erase facts', () => {
  it('preserves completion when cancellation arrives after the domain completion transition', async t => {
    const app = await setupRepairFixture()
    t.after(() => app.dispose())
    for (let checkpoint = 0; checkpoint < 3; checkpoint++) {
      const waiting = await app.coordinator.run()
      const pending = waiting.current.pending!
      assert.equal((await app.approve(pending.result, pending.checkpointId)).ok, true)
    }
    const domain = app.stages[0].domain
    const append = domain.appendTrace.bind(domain)
    const entered = gate(); const release = gate()
    domain.appendTrace = async input => {
      await append(input)
      if (domain.status === 'COMPLETED' && input.event_type === 'STATE_CHANGED') {
        entered.resolve()
        await release.promise
      }
    }
    const completing = app.coordinator.run()
    await entered.promise
    assert.equal(domain.status, 'COMPLETED')
    const before = await app.metrics()
    const cancelling = app.coordinator.cancel()
    release.resolve()
    const completed = await completing
    const lateCancellation = await cancelling
    assert.equal(completed.state, 'COMPLETED', completed.code)
    assert.equal(lateCancellation.state, 'COMPLETED', lateCancellation.code)
    assert.equal(lateCancellation.current.finalTaskApproved, true)
    assert.equal(lateCancellation.history.length, 1)
    assert.equal(lateCancellation.history[0].classification, undefined)
    assert.deepEqual(await app.metrics(), before)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    await assertReplayHasNoEffects(app)
  })

  it('shares cancellation and retains an in-flight real write exactly once', async t => {
    const entered = gate(); const release = gate()
    const app = await setupRepairFixture({ afterWrite: async () => { entered.resolve(); await release.promise } })
    t.after(() => app.dispose())
    const running = app.coordinator.run()
    await entered.promise
    const firstCancel = app.coordinator.cancel()
    const secondCancel = app.coordinator.cancel()
    assert.strictEqual(firstCancel, secondCancel)
    assert.equal(app.coordinator.readCurrent().state, 'CANCELLED')
    release.resolve()
    const cancelled = await firstCancel
    await running
    assert.equal(cancelled.state, 'CANCELLED')
    assert.equal(cancelled.current.finalTaskApproved, false)
    assert.equal(cancelled.history.length, 1)
    assert.equal(cancelled.history[0].classification, 'CANCELLED')
    assert.equal(cancelled.history[0].workflow.steps[0].result?.stepExecuted, true)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    assert.deepEqual(app.calls, { write: 1, test: 0, order: ['1:write_file'] })
    assert.equal(app.repairPackets.length + app.supervisorPackets.length + app.preparations.length, 0)
    assert.equal((await app.metrics()).control.consumed.revisions, 0)
    await assertReplayHasNoEffects(app)
  })

  for (const source of ['executor', 'supervisor'] as const) {
    it(`keeps CANCELLED when an awaited ${source} source later returns STOP`, async t => {
      const entered = gate(); const release = gate()
      const delay = async () => { entered.resolve(); await release.promise }
      const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0]], repairDecision: 'STOP', supervisorDecision: 'STOP',
        maxExecutorAttempts: source === 'executor' ? 3 : 1, maxSupervisorAttempts: 1,
        ...(source === 'executor' ? { beforeRepairDecision: delay } : { beforeSupervisorDecision: delay }) })
      t.after(() => app.dispose())
      await allowInitialPatch(app)
      const running = app.coordinator.run()
      await entered.promise
      const before = await app.metrics()
      const cancelling = app.coordinator.cancel()
      release.resolve()
      const cancelled = await cancelling
      await running
      assert.equal(cancelled.state, 'CANCELLED', cancelled.code)
      assert.equal(cancelled.current.finalTaskApproved, false)
      assert.equal(cancelled.history.length, 1)
      assert.equal(cancelled.history[0].classification, 'CODING_TEST_FAILED')
      assert.equal(app.preparations.length, 0)
      assert.equal(app.stages.length, 1)
      assert.deepEqual(await app.metrics(), before)
      await assertReplayHasNoEffects(app)
    })
  }

  it('keeps CANCELLED when awaited revision preparation later denies authorization', async t => {
    const entered = gate(); const release = gate()
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[1]], denyRevision: 'EXECUTOR_REPAIR',
      beforeRevision: async () => { entered.resolve(); await release.promise } })
    t.after(() => app.dispose())
    await allowInitialPatch(app)
    const running = app.coordinator.run()
    await entered.promise
    const before = await app.metrics()
    const cancelling = app.coordinator.cancel()
    release.resolve()
    const cancelled = await cancelling
    await running
    assert.equal(cancelled.state, 'CANCELLED', cancelled.code)
    assert.equal(cancelled.current.finalTaskApproved, false)
    assert.equal(cancelled.history.length, 1)
    assert.equal(app.stages.length, 1)
    assert.equal(app.preparations.length, 1)
    assert.deepEqual(await app.metrics(), before)
    await assertReplayHasNoEffects(app)
  })
})

describe('ControlledRepairCoordinator construction and rework provenance', () => {
  it('preserves a verified rework recommendation and its digest in the failure history and packet', async t => {
    const app = await setupRepairFixture({ requireReview: true, repairDecision: 'STOP' })
    t.after(() => app.dispose())
    const waiting = await app.coordinator.run()
    const pending = waiting.current.pending!
    const stage = app.stages[0]
    const reviewed = await app.review(pending.result, pending.checkpointId, 'CONCERNS')
    assert.equal(reviewed.outcome.ok, true, reviewed.outcome.code)
    assert.equal(reviewed.outcome.opinion?.suggestedNextAction, 'REWORK_RECOMMENDATION')
    const context = { domain: stage.domain, candidate: stage.candidate, result: pending.result,
      approvalRef: stage.approvalRef, checkpointId: pending.checkpointId }
    const stopped = await app.coordinator.requestRework(reviewed.service, reviewed.outcome, context)
    assert.equal(stopped.state, 'FAILED', stopped.code)
    assert.equal(stopped.code, 'REPAIR_DECISION_STOP')
    assert.equal(stopped.history.length, 1)
    assert.equal(stopped.history[0].classification, 'SEMANTIC_REWORK')
    assert.strictEqual(stopped.history[0].semanticReview?.result, reviewed.outcome)
    assert.equal(stopped.history[0].semanticReview?.digest, sha256Canonical(reviewed.outcome))
    assert.equal(stopped.history[0].workflow.steps[0].result?.deterministicValidation, 'PASS')
    assert.equal(stopped.history[0].semanticReview?.result.opinion?.concerns.length, 1)
    assert.ok(stopped.packet)
    assert.equal(stopped.packet.classification, 'SEMANTIC_REWORK')
    assert.strictEqual(stopped.packet.history[0].semanticReview?.result, reviewed.outcome)
    const { failureId, failureDigest, ...core } = stopped.packet
    assert.equal(failureId, `failure-${failureDigest}`)
    assert.equal(sha256Canonical(core), failureDigest)
    assert.notEqual(sha256Canonical({ ...core, history: core.history.map(({ semanticReview: _review, ...entry }) => entry) }), failureDigest)
    assert.equal(stopped.current.finalTaskApproved, false)
    assert.equal(app.repairPackets.length, 1)
    assert.equal(app.reviewPackets.length, 1)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal(app.preparations.length, 0)
    assert.equal(app.stages.length, 1)
    assert.deepEqual(app.calls, { write: 1, test: 0, order: ['1:write_file'] })
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    await assertReplayHasNoEffects(app)
  })

  it('does not accept invalid limits, missing allocation ancestors or changed root budget identity', async t => {
    const app = await setupCodingFixture()
    t.after(() => app.dispose())
    const attempt = createRepairWorkflowAttempt({ bridge: app.bridge, authorization: app.handoffBridge,
      request: { ...app.base, attempts: { A: 'coding-attempt-A', B: 'coding-attempt-B' } } })
    const controlBudget = await BudgetManager.create({ context: app.context, trace: new TraceCollector(app.context.run),
      store: new InMemoryBudgetLedgerStore(), budget_grant: app.parent })
    const options = { maxExecutorAttempts: 3, maxSupervisorAttempts: 1, budgetLineage: [app.parent, app.child], controlBudget,
      repairSource: { decide: async () => ({ action: 'STOP' as const }) },
      supervisorSource: { diagnose: async () => ({ action: 'STOP' as const }) }, prepareRevision: async () => undefined }
    for (const value of [0, 6, 1.5]) assert.throws(() => new ControlledRepairCoordinator(attempt, { ...options, maxExecutorAttempts: value }),
      /REPAIR_ATTEMPT_LIMIT_INVALID/)
    for (const value of [-1, 3, 0.5]) assert.throws(() => new ControlledRepairCoordinator(attempt, { ...options, maxSupervisorAttempts: value }),
      /REPAIR_ATTEMPT_LIMIT_INVALID/)
    assert.throws(() => new ControlledRepairCoordinator(attempt, { ...options, budgetLineage: [app.child] }), /REPAIR_BUDGET_LINEAGE_REQUIRED/)
    const changed = createBudgetGrant({ ...app.parent, grant_id: 'foreign-root-control', root_grant_id: 'foreign-root' })
    assert.throws(() => new ControlledRepairCoordinator(attempt, { ...options, budgetLineage: [changed, app.child] }),
      /REPAIR_BUDGET_ALLOCATION_REJECTED/)
    assert.equal(app.requests.length, 0)
    assert.equal(app.calls.write + app.calls.test, 0)
    assert.equal((await controlBudget.getLedgerSnapshot()).consumed.revisions, 0)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 0)
  })

  it('rejects a second Repair owner of the same admitted domain without execution', async t => {
    const app = await setupRepairFixture()
    t.after(() => app.dispose())
    assert.throws(() => new ControlledRepairCoordinator(app.stages[0].attempt, { maxExecutorAttempts: 3, maxSupervisorAttempts: 1,
      budgetLineage: [app.parent, app.stages[0].grant], controlBudget: app.controlBudget,
      repairSource: { decide: async () => ({ action: 'STOP' }) }, supervisorSource: { diagnose: async () => ({ action: 'STOP' }) },
      prepareRevision: async () => undefined }), /REPAIR_WORKFLOW_OWNER_CONFLICT/)
    assert.equal(app.requests.length, 0)
    assert.equal((await app.metrics()).consumed.tool_calls, 0)
  })

  it('rejects a foreign Checkpoint context and a supporting opinion as a rework capability', async t => {
    const app = await setupRepairFixture({ requireReview: true })
    t.after(() => app.dispose())
    const waiting = await app.coordinator.run()
    const pending = waiting.current.pending!
    const stage = app.stages[0]
    const reviewed = await app.review(pending.result, pending.checkpointId)
    assert.equal(reviewed.outcome.ok, true, reviewed.outcome.code)
    const context = { domain: stage.domain, candidate: stage.candidate, result: pending.result,
      approvalRef: stage.approvalRef, checkpointId: pending.checkpointId }
    const before = await app.metrics()
    await assert.rejects(app.coordinator.requestRework(reviewed.service, reviewed.outcome, { ...context, checkpointId: 'foreign-checkpoint' }),
      /REPAIR_REWORK_CONTEXT_MISMATCH/)
    const refused = await app.coordinator.requestRework(reviewed.service, reviewed.outcome, context)
    assert.equal(refused.state, 'SAFE_STOP')
    assert.equal(refused.code, 'REPAIR_VERIFIED_REWORK_REQUIRED')
    assert.equal(stage.domain.status, 'WAITING_FOR_CHECKPOINT')
    assert.equal(stage.attempt.coordinator.readCurrent().pending, pending)
    assert.equal(app.preparations.length, 0)
    assert.deepEqual(await app.metrics(), before)
    assert.equal(app.coordinator.readCurrent().current.finalTaskApproved, false)
  })
})
