import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { REPAIR_FIXED_SOURCE, REPAIR_WRONG_SOURCES, setupRepairFixture,
  type RepairFixture } from './controlled-repair-fixture.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function approveFirstWrite(app: RepairFixture) {
  const first = await app.coordinator.run()
  assert.equal(first.state, 'WAITING_STEP_APPROVAL')
  assert.ok(first.current.pending)
  assert.equal(first.current.pending.result.deterministicValidation, 'PASS')
  const approved = await app.approve(first.current.pending.result, first.current.pending.checkpointId)
  assert.equal(approved.ok, true, approved.code)
}

describe('A new repair revision requires current independent authorization', () => {
  it('rejects old approval revocation while preparation awaits, even after a fresh stage is constructed', async t => {
    const entered = deferred(); const release = deferred()
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE],
      beforeRevision: async () => { entered.resolve(); await release.promise } })
    t.after(() => app.dispose())
    await approveFirstWrite(app)
    const running = app.coordinator.run()
    await entered.promise
    const before = await app.metrics()
    assert.equal(app.stages.length, 1)
    assert.equal(before.calls.write, 1)
    assert.equal(before.calls.test, 1)
    assert.equal(app.repairPackets.length, 1)
    app.approvals.delete(app.stages[0].approvalRef)
    release.resolve()
    const stopped = await running
    assert.equal(stopped.state, 'SAFE_STOP', stopped.code)
    assert.equal(stopped.code, 'AUTHORIZATION_CHANGED_OR_REVOKED')
    assert.equal(stopped.current.finalTaskApproved, false)
    assert.equal(stopped.executorAttempts, 1)
    assert.equal(app.stages.length, 2)
    assert.equal(app.stages[1].domain.status, 'ADMITTED')
    assert.equal(app.stages[1].provider.calls().length, 0)
    assert.deepEqual(app.stages[1].calls, { write: 0, test: 0, attemptedWrite: 0, attemptedTest: 0 })
    const after = await app.metrics()
    assert.deepEqual(after.calls, before.calls)
    assert.equal(after.mockExecutorRequests, before.mockExecutorRequests)
    assert.deepEqual(after.consumed, before.consumed)
    assert.deepEqual(after.reserved, before.reserved)
    assert.deepEqual(after.ledgers[0], before.ledgers[0])
    assert.deepEqual(after.control, before.control)
    assert.equal(app.artifacts(1).length, 2)
    assert.equal(app.artifacts(2).length, 0)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
    for (let n = 0; n < 3; n++) assert.deepEqual(await app.coordinator.run(), stopped)
    assert.deepEqual(await app.metrics(), after)
  })

  it('rejects an expired revision grant before any new Provider send or local operation', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], expireRevision: 2 })
    t.after(() => app.dispose())
    await approveFirstWrite(app)
    const stopped = await app.coordinator.run()
    assert.equal(stopped.state, 'SAFE_STOP', stopped.code)
    assert.match(stopped.code, /BUDGET_AUTHORITY_EXPIRED/)
    assert.equal(stopped.current.finalTaskApproved, false)
    assert.equal(stopped.executorAttempts, 1)
    assert.equal(app.stages.length, 1)
    assert.equal(app.grants.length, 2)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal(app.requests.length, 4)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
    const before = await app.metrics()
    assert.equal(before.consumed.tool_calls, 2)
    assert.equal(app.artifacts(1).length, 2)
    assert.deepEqual(await app.coordinator.run(), stopped)
    assert.deepEqual(await app.metrics(), before)
  })

  it('allows legitimate awaited preparation with unchanged approval and a fresh independently authorized handoff', async t => {
    const entered = deferred(); const release = deferred()
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE],
      beforeRevision: async () => { entered.resolve(); await release.promise } })
    t.after(() => app.dispose())
    await approveFirstWrite(app)
    const running = app.coordinator.run()
    await entered.promise
    release.resolve()
    const revised = await running
    assert.equal(revised.state, 'EXECUTING', revised.code)
    assert.equal(app.stages.length, 2)
    assert.equal(app.stages[1].provider.calls().length, 0)
    assert.equal(app.approvals.has(app.stages[0].approvalRef), true)
    assert.equal(app.approvals.has(app.stages[1].approvalRef), true)
    assert.notEqual(app.stages[0].approvalRef, app.stages[1].approvalRef)
    for (let turn = 0; turn < 8; turn++) {
      const result = await app.coordinator.run()
      if (result.state === 'COMPLETED') break
      assert.ok(result.current.pending, result.code)
      const approved = await app.approve(result.current.pending.result, result.current.pending.checkpointId)
      assert.equal(approved.ok, true, approved.code)
    }
    const completed = app.coordinator.readCurrent()
    assert.equal(completed.state, 'COMPLETED', completed.code)
    assert.equal(completed.current.finalTaskApproved, true)
    assert.equal(app.calls.write, 2)
    assert.equal(app.calls.test, 2)
    assert.equal(app.requests.length, 8)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    const before = await app.metrics()
    assert.equal(before.consumed.tool_calls, 4)
    assert.deepEqual(await app.coordinator.run(), completed)
    assert.deepEqual(await app.metrics(), before)
  })
})
