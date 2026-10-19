import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SingleStepRequest, SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { workflowFixture } from './controlled-workflow-coordinator-fixture.js'

type App = Awaited<ReturnType<typeof workflowFixture>>

async function snapshot(app: App, results: readonly SingleStepResult[] = []) {
  const workflow = app.coordinator.readCurrent()
  const issued = [...new Set([...results, ...workflow.steps.flatMap(step => step.result ? [step.result] : []),
    ...(workflow.finalResult ? [workflow.finalResult] : [])])]
  return structuredClone({ domainStatus: app.domain.status, record: app.domain.record,
    providerAttempts: app.provider.calls().length, simulatedSends: app.requests.length,
    tools: app.calls, ledger: await app.domain.budget.getLedgerSnapshot(),
    trace: app.domain.trace.read(), traceHealth: app.domain.trace.health(),
    approvals: [...app.approvals.entries()], decisions: [...app.records.entries()], workflow,
    checkpoints: issued.flatMap((result, index) => result.checkpoints.map(item => {
      const checkpoint = app.checkpoint(result, item.id)
      return { result: index, id: item.id, current: checkpoint ? { status: checkpoint.status,
        barrier: checkpoint.barrier, evidence: checkpoint.evidence, validations: checkpoint.validationResults,
        decision: checkpoint.decision } : undefined }
    })) })
}

async function pending(app: App, stepId: 'A' | 'B') {
  const current = await app.coordinator.run()
  assert.equal(current.status, 'reviewing_step')
  assert.equal(current.pending?.phase, 'STEP_LOCAL')
  assert.equal(current.pending?.stepId, stepId)
  assert.ok(current.pending)
  assert.equal(current.pending.result.stepExecuted, true)
  assert.equal(current.pending.result.deterministicValidation, 'PASS')
  return current.pending
}

async function finish(app: App) {
  const A = await pending(app, 'A')
  await app.approve(A.result, A.checkpointId)
  const B = await pending(app, 'B')
  await app.approve(B.result, B.checkpointId)
  const final = await app.coordinator.run()
  assert.equal(final.pending?.phase, 'TASK_FINAL')
  assert.ok(final.pending)
  await app.approve(final.pending.result, final.pending.checkpointId)
  const completed = await app.coordinator.run()
  assert.equal(completed.status, 'completed')
  assert.equal(completed.domainStatus, 'COMPLETED')
  assert.equal(completed.finalTaskApproved, true)
  return { A, B, completed }
}

function assertOriginal(actual: SingleStepResult, original: SingleStepResult) {
  assert.ok(original.evidence)
  assert.strictEqual(actual, original)
  assert.strictEqual(actual.evidence, original.evidence)
  assert.equal(actual.stepExecuted, original.stepExecuted)
  assert.equal(actual.evidence?.evidenceDigest, original.evidence.evidenceDigest)
  assert.equal(actual.code, original.code)
  assert.equal(actual.runtimeCompleted, original.runtimeCompleted)
  assert.equal(actual.evidenceComplete, original.evidenceComplete)
  assert.equal(actual.deterministicValidation, original.deterministicValidation)
}

function assertUnissued(result: SingleStepResult) {
  assert.equal(result.ok, false)
  assert.equal(result.stepExecuted, false)
  assert.equal(result.runtimeCompleted, false)
  assert.equal(result.evidence, undefined)
  assert.deepEqual(result.checkpoints, [])
}

async function pureReplay(app: App, request: SingleStepRequest, original: SingleStepResult) {
  const before = await snapshot(app, [original])
  const checkpoints = original.checkpoints.map(item => app.checkpoint(original, item.id))
  let preparations = 0
  app.onAuthorizationPreparation(() => { preparations++ })
  try {
    const replay = await app.bridge.execute(request)
    assertOriginal(replay, original)
    assert.equal(preparations, 0, 'historical replay must not prepare authorization')
    replay.checkpoints.forEach((item, index) => assert.strictEqual(app.checkpoint(replay, item.id), checkpoints[index]))
    assert.deepEqual(await snapshot(app, [original]), before)
    return replay
  } finally { app.onAuthorizationPreparation() }
}

function assertDeepFrozen(value: unknown): void {
  if (!value || typeof value !== 'object') return
  assert.equal(Object.isFrozen(value), true)
  Object.values(value).forEach(assertDeepFrozen)
}

describe('ExecutorSingleStepBridge workflow exact-attempt replay', () => {
  // These first two cases formalize P0_A_WORKFLOW_TERMINAL_ATTEMPT_REPLAY_01.
  it('preserves the issued A result and evidence after the workflow Domain is COMPLETED', async () => {
    const app = await workflowFixture()
    const { A } = await finish(app)
    assert.equal(A.result.code, 'STEP_EXECUTED')
    await pureReplay(app, app.request('A'), A.result)
  })

  it('preserves the issued failed A result and evidence after the workflow Domain is FAILED', async () => {
    const app = await workflowFixture({ failTool: 'A' })
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.domainStatus, 'FAILED')
    const original = failed.steps[0].result
    assert.ok(original)
    assert.equal(original.code, 'STEP_TOOL_FAILED')
    assert.equal(original.stepExecuted, true)
    assert.equal(original.evidence?.tools[0].ok, false)
    assert.equal(failed.finalTaskApproved, false)
    await pureReplay(app, app.request('A'), original)
  })

  for (const terminal of ['CANCELLED', 'BLOCKED'] as const) {
    it(`preserves settled unapproved A evidence after the workflow Domain is ${terminal}`, async () => {
      const app = await workflowFixture()
      const A = await pending(app, 'A')
      const checkpoint = app.checkpoint(A.result, A.checkpointId)!
      assert.equal(checkpoint.barrier.active, true)
      // The issued attempt has settled; this does not exercise an in-flight cancellation race.
      if (terminal === 'CANCELLED') await app.coordinator.cancel()
      else await app.domain.block()
      assert.equal(app.domain.status, terminal)
      await pureReplay(app, app.request('A'), A.result)
      assert.equal(checkpoint.barrier.active, true)
      assert.equal(checkpoint.decision, undefined)
      assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
      assert.equal(app.calls.B, 0)
    })
  }

  it('does not invent an issued attempt when cancellation happened before execution', async () => {
    const app = await workflowFixture()
    const cancelled = await app.coordinator.cancel()
    assert.equal(cancelled.domainStatus, 'CANCELLED')
    assert.equal(cancelled.steps[0].result, undefined)
    const before = await snapshot(app)
    for (let query = 0; query < 3; query++) assertUnissued(await app.bridge.execute(app.request('A')))
    assert.deepEqual(await snapshot(app), before)
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.A + app.calls.B, 0)
  })

  it('does not cache an execution result for a workflow denied initial admission', async () => {
    const app = await workflowFixture()
    app.approvals.clear()
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.domainStatus, 'FAILED')
    assert.ok(failed.steps.every(step => step.result === undefined))
    const before = await snapshot(app)
    assertUnissued(await app.bridge.execute(app.request('A')))
    assertUnissued(await app.bridge.execute(app.request('B')))
    assert.deepEqual(await snapshot(app), before)
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.A + app.calls.B, 0)
  })

  it('reads an issued unapproved attempt without approving its checkpoint or unlocking B', async () => {
    const app = await workflowFixture()
    const A = await pending(app, 'A')
    const before = await snapshot(app, [A.result])
    await pureReplay(app, app.request('A'), A.result)
    assertUnissued(await app.bridge.execute(app.request('B')))
    assert.deepEqual(await snapshot(app, [A.result]), before)
    assert.equal(app.checkpoint(A.result, A.checkpointId)?.barrier.active, true)
    assert.equal(app.coordinator.readCurrent().completions.length, 0)
    assert.equal(app.records.size, 0)
    assert.equal(app.calls.B, 0)
  })

  it('retains both local step results when task-final validation fails', async () => {
    const app = await workflowFixture({ finalFail: true })
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const B = await pending(app, 'B')
    await app.approve(B.result, B.checkpointId)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.domainStatus, 'FAILED')
    assert.equal(failed.code, 'WORKFLOW_TASK_FINAL_NOT_PASS')
    assert.equal(failed.finalResult?.deterministicValidation, 'FAIL')
    assert.equal(failed.finalResult?.evidence?.validationScope, 'TASK_FINAL')
    assert.equal(failed.finalTaskApproved, false)
    assert.equal(failed.completions.length, 2)
    await pureReplay(app, app.request('A'), A.result)
    await pureReplay(app, app.request('B', { dependencyCompletions: [failed.completions[0]] }), B.result)
    assert.strictEqual(app.coordinator.readCurrent().finalResult, failed.finalResult)
  })

  it('shares the original results across consecutive and concurrent terminal queries', async () => {
    const app = await workflowFixture()
    const { A, B, completed } = await finish(app)
    const requestB = app.request('B', { dependencyCompletions: [completed.completions[0]] })
    const before = await snapshot(app)
    let preparations = 0
    app.onAuthorizationPreparation(() => { preparations++ })
    try {
      for (let query = 0; query < 3; query++) {
        assertOriginal(await app.bridge.execute(app.request('A')), A.result)
        assertOriginal(await app.bridge.execute(requestB), B.result)
      }
      const results = await Promise.all(Array.from({ length: 6 }, () =>
        [app.bridge.execute(app.request('A')), app.bridge.execute(requestB)]).flat())
      results.forEach((result, index) => assertOriginal(result, index % 2 === 0 ? A.result : B.result))
      assert.equal(preparations, 0)
      assert.deepEqual(await snapshot(app), before)
    } finally { app.onAuthorizationPreparation() }
  })

  for (const identity of ['task', 'revision'] as const) {
    it(`does not expose an issued result through another ${identity} and Domain`, async () => {
      const app = await workflowFixture()
      const { A } = await finish(app)
      const other = await workflowFixture(identity === 'task' ? { taskId: 'other-workflow-task' } : { revision: 2 })
      const before = await snapshot(app)
      const foreignBefore = await snapshot(other)
      assertUnissued(await app.bridge.execute(app.request('A', { candidate: other.candidate, domain: other.domain })))
      assert.deepEqual(await snapshot(app), before)
      assert.deepEqual(await snapshot(other), foreignBefore)
      await pureReplay(app, app.request('A'), A.result)
    })
  }

  const changedRequests: readonly [string, (app: App) => Partial<SingleStepRequest>][] = [
    ['step', () => ({ stepId: 'B' })],
    ['attempt', () => ({ attemptId: 'different-workflow-attempt-A' })],
    ['executor', () => ({ executorId: 'different-workflow-executor' })],
    ['grant identity', () => ({ budgetGrantId: 'different-workflow-grant' })],
    ['grant digest', () => ({ budgetGrantDigest: '0'.repeat(64) })],
    ['approval reference', () => ({ approvalRef: 'different-workflow-approval' })],
    ['candidate object', app => ({ candidate: structuredClone(app.candidate) })],
  ]
  for (const [identity, change] of changedRequests) {
    it(`rejects a changed ${identity} instead of returning another attempt's history`, async () => {
      const app = await workflowFixture()
      const { A } = await finish(app)
      const before = await snapshot(app)
      assertUnissued(await app.bridge.execute(app.request('A', change(app))))
      assert.deepEqual(await snapshot(app), before)
      await pureReplay(app, app.request('A'), A.result)
    })
  }

  it('requires original dependency completion provenance even when a copied record has the same digest', async () => {
    const app = await workflowFixture()
    const { B, completed } = await finish(app)
    const completion = completed.completions[0]
    const before = await snapshot(app)
    assertUnissued(await app.bridge.execute(app.request('B', { dependencyCompletions: [structuredClone(completion)] })))
    assert.deepEqual(await snapshot(app), before)
    await pureReplay(app, app.request('B', { dependencyCompletions: [completion] }), B.result)
  })

  it('keeps the returned result deeply frozen and isolated from mutated JSON copies', async () => {
    const app = await workflowFixture()
    const { A } = await finish(app)
    const original = A.result
    assert.ok(original.evidence)
    assertDeepFrozen(original)
    assert.equal(Reflect.set(original, 'stepExecuted', false), false)
    assert.equal(Reflect.set(original.evidence, 'evidenceDigest', '0'.repeat(64)), false)
    assert.equal(Reflect.set(original.evidence.tools[0], 'output', 'MUTATED'), false)
    assert.equal(Reflect.set(original.evidence.requests[0].physical_attempts, 'length', 0), false)
    assert.equal(Reflect.set(original.checkpoints, 'length', 0), false)
    const copy = structuredClone(original)
    assert.ok(copy.evidence)
    assert.equal(Reflect.set(copy.evidence.tools[0], 'output', 'MUTATED_COPY'), true)
    assert.equal(app.checkpoint(copy, A.checkpointId), undefined)
    assert.equal(original.evidence.tools[0].output, 'VALUE_42')
    await pureReplay(app, app.request('A'), original)
  })

  for (const change of ['generation replacement', 'revocation'] as const) {
    it(`rejects result readback and new execution after approval ${change} while retaining Coordinator history`, async () => {
      const app = await workflowFixture()
      const A = await pending(app, 'A')
      await app.approve(A.result, A.checkpointId)
      const completion = await app.bridge.recordWorkflowCompletion(app.request('A'), A.result)
      if (change === 'generation replacement') {
        app.approvals.set(app.base.approvalRef, structuredClone(app.approvals.get(app.base.approvalRef)!))
      } else app.approvals.delete(app.base.approvalRef)
      const before = await snapshot(app)
      let preparations = 0
      app.onAuthorizationPreparation(() => { preparations++ })
      try {
        assertUnissued(await app.bridge.execute(app.request('A')))
        assert.equal(preparations, 0, 'a failed historical read must not prepare a new authorization')
        assert.strictEqual(app.coordinator.readCurrent().steps[0].result, A.result)
        assert.strictEqual(app.coordinator.readCurrent().steps[0].result?.evidence, A.result.evidence)
        assert.deepEqual(await snapshot(app), before)
      } finally { app.onAuthorizationPreparation() }
      assertUnissued(await app.bridge.execute(app.request('A', { attemptId: 'replacement-workflow-attempt-A' })))
      assertUnissued(await app.bridge.execute(app.request('B', { dependencyCompletions: [completion] })))
      assert.deepEqual(await snapshot(app), before)
      assert.equal(app.calls.B, 0)
      assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
    })
  }
})
