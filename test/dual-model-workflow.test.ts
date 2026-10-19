import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readFile } from 'node:fs/promises'
import { budgetAllocationForLimits } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createDualModelWorkflow, type DualModelWorkflowOptions } from '../src/multi-agent/dual-model-workflow.js'
import { addBudgetUsage } from '../src/runtime/index.js'
import { DUAL_FIXED, DUAL_WRONG, setupDualFixture } from './dual-model-workflow-fixture.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('Unified dual-model offline composition', () => {
  it('A: actual Responses planning, DeepSeek-compatible Coding, Validator, Review and independent final approval', async t => {
    const app = await setupDualFixture()
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.equal(result.state, 'COMPLETED', result.code)
    assert.equal(result.repair.current.finalTaskApproved, true)
    assert.equal(await app.source(), DUAL_FIXED)
    assert.deepEqual(app.calls, { write: 1, test: 1, attemptedWrite: 1, attemptedTest: 1 })
    const snapshot = await app.workflow.snapshot()
    assert.equal(snapshot.stages.length, 1)
    assert.equal(snapshot.stages[0].proposal.evidence.purpose, 'INITIAL_PLAN')
    assert.equal(snapshot.stages[0].proposal.evidence.validation, 'PASSED')
    assert.equal(snapshot.stages[0].artifacts.length, 2)
    const test = snapshot.stages[0].artifacts.find(item => item.kind === 'TEST_COMMAND')
    assert.ok(test && test.kind === 'TEST_COMMAND')
    assert.equal(test.exitCode, 0)
    assert.match(JSON.stringify(test), /P0-D real pinned test passed/)
    assert.equal(snapshot.providers.roles.SUPERVISOR.physicalAttempts, 1)
    assert.equal(snapshot.providers.roles.EXECUTOR.physicalAttempts, 4)
    assert.equal(snapshot.providers.roles.REVIEW.physicalAttempts, 3)
    assert.equal(snapshot.providers.roles.DIAGNOSIS.physicalAttempts, 0)
    assert.equal(snapshot.providers.logicalRequests, 8)
    assert.equal(snapshot.providers.physicalAttempts, 8)
    assert.equal(snapshot.consumed.tool_calls, 2)
    assert.equal(snapshot.consumed.provider_attempts, 8)
    assert.ok(snapshot.controlTrace.length)
    assert.ok(snapshot.reviews.every(review => review.ok && review.opinionAdmissible))
    const packets = app.packets.filter(packet => packet.role === 'REVIEW')
    assert.equal(packets.length, 3)
    assert.ok(packets.some(packet => JSON.stringify(packet).includes('sourceDiff')))
    assert.ok(packets.some(packet => JSON.stringify(packet).includes('testLogs')))
    assert.ok(app.wire.filter(item => item.role === 'executor').every(item => item.model?.includes('deepseek')))
    assert.equal(app.records.size, 3)
  })

  it('B: a real nonzero test drives a new Attempt, real repair and fresh evidence', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG, DUAL_FIXED] })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.equal(result.state, 'COMPLETED', result.code)
    const snapshot = await app.workflow.snapshot()
    assert.equal(snapshot.stages.length, 2)
    assert.equal(app.calls.write, 2)
    assert.equal(app.calls.test, 2)
    assert.equal(snapshot.stages[0].workflow.status, 'failed')
    const failedTest = snapshot.stages[0].artifacts.find(item => item.kind === 'TEST_COMMAND')
    assert.ok(failedTest && failedTest.kind === 'TEST_COMMAND')
    assert.notEqual(failedTest.exitCode, 0)
    assert.match(JSON.stringify(failedTest), /AssertionError/)
    assert.equal(snapshot.stages[1].proposal.evidence.purpose, 'REPAIR_REPLAN')
    assert.equal(snapshot.stages[1].proposal.evidence.validation, 'PASSED')
    const attempts = snapshot.stages.flatMap(stage => Object.values(stage.attempts))
    assert.equal(new Set(attempts).size, 4)
    assert.equal(snapshot.diagnostics.length, 1)
    assert.equal(snapshot.diagnostics[0].purpose, 'REPAIR_DECISION')
    assert.equal(snapshot.diagnostics[0].packet.history.length, 1)
    assert.match(JSON.stringify(snapshot.diagnostics[0]), /AssertionError/)
    assert.equal(snapshot.consumed.tool_calls, 4)
    for (let index = 1; index < snapshot.grants.length; index++) {
      assert.equal(snapshot.grants[index].parent_grant_id, snapshot.grants[index - 1].grant_id)
      assert.deepEqual(snapshot.grants[index].root_limits, app.parent.root_limits)
      assert.deepEqual(snapshot.grants[index].allocated_before,
        addBudgetUsage(snapshot.grants[index - 1].allocated_before, budgetAllocationForLimits(snapshot.grants[index - 1])))
    }
    assert.equal(await app.source(), DUAL_FIXED)
  })

  it('C: exhausted retries trigger bounded Supervisor diagnosis and STOP', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG, 'export function add(a, b) { return a * b }\n'], maxExecutorAttempts: 2 })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.equal(result.state, 'FAILED', result.code)
    assert.equal(result.repair.executorAttempts, 2)
    assert.equal(app.workflow.stages.length, 2)
    assert.equal(app.calls.write, 2)
    assert.equal(app.calls.test, 2)
    const snapshot = await app.workflow.snapshot()
    assert.equal(snapshot.diagnostics.filter(item => item.purpose === 'SUPERVISOR_DIAGNOSIS').length, 1)
    assert.equal(snapshot.diagnostics.at(-1)!.packet.history.length, 2)
    assert.equal(result.repair.current.finalTaskApproved, false)
    assert.deepEqual(await app.workflow.run(), result)
    assert.deepEqual(await app.workflow.snapshot(), snapshot)
  })

  it('D: Supervisor replan uses actual planning protocol, fresh Handoff and independent authorization', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG, DUAL_FIXED], maxExecutorAttempts: 1, supervisorDecision: 'REPLAN' })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.equal(result.state, 'COMPLETED', result.code)
    assert.equal(app.workflow.stages[1].mode, 'SUPERVISOR_REPLAN')
    assert.equal(app.workflow.stages[1].proposal.evidence.purpose, 'REPAIR_REPLAN')
    assert.notEqual(app.workflow.stages[0].attempt.request.approvalRef, app.workflow.stages[1].attempt.request.approvalRef)
    assert.notEqual(app.workflow.stages[0].domain.context.identity.agent_id, app.workflow.stages[1].domain.context.identity.agent_id)
    assert.equal(app.providers.snapshot().roles.SUPERVISOR.physicalAttempts, 2)
    assert.equal(app.calls.write, 2)
  })

  it('E: approved scoped Supervisor takeover uses separate execution identity and Responses tools', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG, DUAL_FIXED], maxExecutorAttempts: 1, supervisorDecision: 'REQUEST_TAKEOVER' })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.equal(result.state, 'COMPLETED', result.code)
    const stages = app.workflow.stages
    assert.equal(stages[1].mode, 'SUPERVISOR_TAKEOVER')
    assert.notEqual(stages[1].domain.context.identity.agent_id, app.context.identity.agent_id)
    assert.notEqual(stages[1].domain.context.identity.agent_id, stages[0].domain.context.identity.agent_id)
    assert.notEqual(stages[1].attempt.request.approvalRef, stages[0].attempt.request.approvalRef)
    assert.equal(app.providers.snapshot().roles.TAKEOVER.physicalAttempts, 4)
    assert.ok(app.wire.filter(item => item.role === 'takeover').every(item => item.model === 'gpt-6.1-sol'))
    const snapshot = await app.workflow.snapshot()
    assert.equal(snapshot.stages[1].artifacts.length, 2)
    assert.equal(snapshot.consumed.tool_calls, 4)
    assert.equal(await app.source(), DUAL_FIXED)
  })

  it('F: denied takeover creates no takeover sends, tools or settlement', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG, DUAL_FIXED], maxExecutorAttempts: 1,
      supervisorDecision: 'REQUEST_TAKEOVER', denyMode: 'SUPERVISOR_TAKEOVER' })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.notEqual(result.state, 'COMPLETED')
    assert.equal(app.workflow.stages.length, 1)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal(app.providers.snapshot().roles.TAKEOVER.physicalAttempts, 0)
    assert.equal(app.packets.filter(item => item.role === 'SUPERVISOR_DIAGNOSIS').length, 1)
    assert.equal(result.code, 'REPAIR_REVISION_NOT_AUTHORIZED')
    assert.equal((await app.workflow.snapshot()).consumed.tool_calls, 2)
    assert.equal(await app.source(), DUAL_WRONG)
  })

  it('G: result UNKNOWN after mutation retains actual effect and never retries', async t => {
    const app = await setupDualFixture({ unknownRevision: 1 })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.equal(result.state, 'SAFE_STOP', result.code)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    assert.equal(await app.source(), DUAL_FIXED)
    assert.equal(app.workflow.stages.length, 1)
    assert.equal((await app.workflow.snapshot()).diagnostics.length, 0)
  })

  it('G: cancellation during real tool execution stops later stages and preserves history', async t => {
    const entered = deferred(); const release = deferred()
    const app = await setupDualFixture({ afterWrite: async () => { entered.resolve(); await release.promise } })
    t.after(() => app.dispose())
    const running = app.workflow.run()
    await entered.promise
    assert.equal(await app.source(), DUAL_FIXED)
    const cancelling = app.workflow.cancel()
    release.resolve()
    await cancelling
    const result = await running
    assert.equal(result.state, 'CANCELLED', result.code)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    const snapshot = await app.workflow.snapshot()
    assert.deepEqual(await app.workflow.run(), result)
    assert.deepEqual(await app.workflow.snapshot(), snapshot)
  })

  it('G: tool budget exhaustion cannot become new repair permission', async t => {
    const app = await setupDualFixture({ toolLimit: 1, patches: [DUAL_WRONG, DUAL_FIXED] })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.equal(result.state, 'SAFE_STOP', result.code)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    assert.equal(app.workflow.stages.length, 1)
    assert.equal((await app.workflow.snapshot()).diagnostics.length, 0)
  })

  it('H: concurrent and terminal replay retain Trace/Evidence without sends or budget settlement', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG, DUAL_FIXED] })
    t.after(() => app.dispose())
    const results = await Promise.all([app.workflow.run(), app.workflow.run(), app.workflow.run()])
    assert.equal(results[0].state, 'COMPLETED', results[0].code)
    assert.deepEqual(results[0], results[1])
    const before = await app.workflow.snapshot()
    for (let n = 0; n < 3; n++) assert.deepEqual(await app.workflow.run(), results[0])
    for (const stage of app.workflow.stages) {
      const historical = stage.attempt.coordinator.readCurrent()
      assert.deepEqual(await stage.attempt.coordinator.run(), historical)
    }
    assert.deepEqual(await app.workflow.snapshot(), before)
    assert.equal(app.calls.write, 2)
    assert.equal(app.calls.test, 2)
    assert.ok(before.stages.every(stage => stage.trace.length > 0 && stage.artifacts.length === 2))
  })

  for (const phase of ['Review', 'diagnosis'] as const) {
    it(`cancel during ${phase} drains the in-flight request before returning stable terminal usage`, async t => {
      const entered = deferred(); const release = deferred()
      const hook = async () => { entered.resolve(); await release.promise }
      const app = await setupDualFixture(phase === 'Review' ? { beforeReviewResponse: hook }
        : { patches: [DUAL_WRONG, DUAL_FIXED], beforeDiagnosisResponse: hook })
      t.after(() => app.dispose())
      const running = app.workflow.run()
      await entered.promise
      const physicalBefore = app.providers.snapshot().physicalAttempts
      let settled = false
      const cancelling = app.workflow.cancel().then(result => { settled = true; return result })
      await new Promise<void>(resolve => setImmediate(resolve))
      const returnedBeforeSettlement = settled
      release.resolve()
      const cancelled = await cancelling
      assert.equal(returnedBeforeSettlement, false, 'Cancellation must await actual request settlement')
      assert.equal(cancelled.state, 'CANCELLED')
      assert.equal((await running).state, 'CANCELLED')
      const snapshot = await app.workflow.snapshot()
      assert.equal(app.providers.snapshot().physicalAttempts, physicalBefore)
      assert.equal(app.calls.write, 1)
      assert.equal(app.calls.test, phase === 'Review' ? 0 : 1)
      assert.equal(app.records.size, phase === 'Review' ? 0 : 1)
      assert.equal(app.workflow.stages.length, 1)
      assert.deepEqual(await app.workflow.run(), cancelled)
      assert.deepEqual(await app.workflow.snapshot(), snapshot)
    })
  }

  it('authorization revocation after a mutation preserves the effect and stops later tools', async t => {
    const app = await setupDualFixture({ afterWrite: async (): Promise<void> => { app.approvals.clear() } })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.notEqual(result.state, 'COMPLETED')
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    assert.equal(await app.source(), DUAL_FIXED)
    assert.equal(app.providers.snapshot().roles.DIAGNOSIS.physicalAttempts, 0)
    assert.equal(app.workflow.stages.length, 1)
  })

  it('rejects an unauthorized revised model plan before new tools or grants', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG, DUAL_FIXED], invalidPlanRevision: 2 })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.notEqual(result.state, 'COMPLETED')
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal(app.preparations.length, 1)
    assert.equal(app.workflow.stages.length, 1)
    assert.equal(app.packets.filter(item => item.role === 'REPAIR_REPLAN').length, 1)
  })

  it('objective Validator failure cannot be overwritten by an optimistic model', async t => {
    const app = await setupDualFixture({ patches: [DUAL_WRONG], wrongPolicyRevision: 1, repairDecision: 'STOP' })
    t.after(() => app.dispose())
    const result = await app.workflow.run()
    assert.notEqual(result.state, 'COMPLETED')
    assert.equal(result.repair.current.finalTaskApproved, false)
    assert.equal(app.records.size, 0)
    assert.equal(app.calls.test, 0)
    assert.equal(await app.source(), DUAL_WRONG)
    assert.equal(await readFile(app.testPath, 'utf8').then(text => text.includes('assert.equal')), true)
  })

  it('LIVE_GATED rejects before reading provider, credential or control callbacks', async () => {
    let accessed = 0
    const options = { mode: 'LIVE_GATED', budgetLimits: { maxLogicalRequests: 10, maxPhysicalSends: 10,
      maxTokens: 1000, maxToolCalls: 4, maxDurationMs: 1000 },
      get providers() { accessed++; throw new Error('must not read') },
      prepareStage() { accessed++; throw new Error('must not call') } } as unknown as DualModelWorkflowOptions
    await assert.rejects(createDualModelWorkflow(options), /REAL_REVIEWER_DEPLOYMENT_NOT_ACCEPTED/)
    assert.equal(accessed, 0)
  })
})
