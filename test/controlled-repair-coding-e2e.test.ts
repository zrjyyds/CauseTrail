import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { budgetAllocationForLimits, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import { addBudgetUsage } from '../src/runtime/budget/index.js'
import { REPAIR_FIXED_SOURCE, REPAIR_INITIAL_SOURCE, REPAIR_WRONG_SOURCES,
  setupRepairFixture, type RepairFixture } from './controlled-repair-fixture.js'

const terminal = (state: string) => ['COMPLETED', 'FAILED', 'SAFE_STOP', 'CANCELLED'].includes(state)

/** Approval is supplied by the test's independent control fixture, outside both
 * repair sources and both coding execution identities. */
async function finish(app: RepairFixture, review = false) {
  for (let turn = 0; turn < 40; turn++) {
    const result = await app.coordinator.run()
    if (terminal(result.state)) return result
    if (['WAITING_STEP_APPROVAL', 'WAITING_FINAL_APPROVAL'].includes(result.state)) {
      assert.ok(result.current.pending)
      const { result: pending, checkpointId } = result.current.pending
      assert.equal(pending.deterministicValidation, 'PASS')
      const advisory = review ? await app.review(pending, checkpointId) : undefined
      if (advisory) assert.equal(advisory.outcome.opinionAdmissible, true, advisory.outcome.code)
      const accepted = await app.approve(pending, checkpointId, advisory)
      assert.equal(accepted.ok, true, accepted.code)
    }
  }
  throw new Error('The bounded repair workflow did not terminate within its finite test allowance')
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('Bounded repair and Supervisor takeover with actual isolated coding tools', () => {
  it('A: first success uses real tools, independent checkpoints and no repair or escalation', async t => {
    const app = await setupRepairFixture()
    t.after(() => app.dispose())
    assert.equal(await app.source(), REPAIR_INITIAL_SOURCE)
    const result = await finish(app)
    assert.equal(result.state, 'COMPLETED', result.code)
    assert.equal(result.current.finalTaskApproved, true)
    assert.equal(result.executorAttempts, 1)
    assert.equal(result.supervisorAttempts, 0)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal(app.preparations.length, 0)
    assert.equal(app.stages.length, 1)
    assert.deepEqual(app.calls, { write: 1, test: 1, order: ['1:write_file', '1:run_command'] })
    assert.equal(app.requests.length, 4)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    const artifacts = app.artifacts(1)
    assert.equal(artifacts.length, 2)
    assert.equal(artifacts[0].kind, 'FILE_CHANGE')
    assert.equal(artifacts[1].kind, 'TEST_COMMAND')
    if (artifacts[0].kind !== 'FILE_CHANGE' || artifacts[1].kind !== 'TEST_COMMAND') throw new Error('Trusted coding evidence required')
    assert.equal(artifacts[0].before.sha256, codingSha256(REPAIR_INITIAL_SOURCE))
    assert.equal(artifacts[0].after?.sha256, codingSha256(REPAIR_FIXED_SOURCE))
    assert.match(artifacts[0].diff!, /\+export function add/)
    assert.equal(artifacts[1].exitCode, 0)
    assert.match(artifacts[1].stdout, /real repaired add tests passed/)
    assert.equal(artifacts[1].stdoutSha256, codingSha256(artifacts[1].stdout))
    assert.deepEqual(artifacts[1].filesBefore, artifacts[1].filesAfter)
    t.diagnostic(JSON.stringify({ scenario: 'P0_C_A_REAL_LOCAL_SUCCESS', result, artifacts, metrics: await app.metrics() }))
  })

  it('B: a real failed test drives one newly authorized repair attempt and a successful retest', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], requireReview: true })
    t.after(() => app.dispose())
    const result = await finish(app, true)
    assert.equal(result.state, 'COMPLETED', result.code)
    assert.equal(result.executorAttempts, 2)
    assert.equal(result.supervisorAttempts, 0)
    assert.equal(app.repairPackets.length, 1)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal(app.stages.length, 2)
    assert.equal(app.calls.write, 2)
    assert.equal(app.calls.test, 2)
    assert.equal(app.requests.length, 8)
    const failedArtifacts = app.artifacts(1)
    const repairedArtifacts = app.artifacts(2)
    const failedTest = failedArtifacts.find(artifact => artifact.kind === 'TEST_COMMAND')!
    const repairedTest = repairedArtifacts.find(artifact => artifact.kind === 'TEST_COMMAND')!
    assert.equal(failedTest.kind, 'TEST_COMMAND')
    assert.equal(repairedTest.kind, 'TEST_COMMAND')
    if (failedTest.kind !== 'TEST_COMMAND' || repairedTest.kind !== 'TEST_COMMAND') throw new Error('Actual test observations required')
    assert.notEqual(failedTest.exitCode, 0)
    assert.match(failedTest.stderr, /AssertionError/)
    assert.equal(repairedTest.exitCode, 0)
    assert.equal(app.stages[0].attempt.coordinator.readCurrent().steps[1].result?.deterministicValidation, 'FAIL')
    assert.equal(app.stages[0].attempt.coordinator.readCurrent().steps[1].result?.executionFact, 'EXECUTED')
    const packet = app.repairPackets[0]
    assert.equal(packet.classification, 'CODING_TEST_FAILED')
    assert.ok(packet.failedAttemptIds.includes(failedTest.binding.attemptId))
    assert.ok(packet.currentFiles.some(file => file.path.replaceAll('\\', '/').endsWith('/add.mjs')
      && file.sha256 === codingSha256(REPAIR_WRONG_SOURCES[0])))
    assert.equal(Object.isFrozen(packet), true)
    assert.equal(Object.isFrozen(packet.history), true)
    assert.equal(packet.history[0].artifacts.some(artifact => artifact.evidenceId === failedTest.evidenceId), true)
    assert.equal(app.stages[1].before, REPAIR_WRONG_SOURCES[0])
    assert.equal(app.stages[1].candidate.handoff.previous_contract_digest, app.stages[0].candidate.handoff.contract_digest)
    assert.equal(app.stages[1].candidate.planRevision, app.stages[0].candidate.planRevision + 1)
    assert.notEqual(app.stages[1].attempt.request.attempts.A, app.stages[0].attempt.request.attempts.A)
    assert.notEqual(app.stages[1].attempt.request.attempts.B, app.stages[0].attempt.request.attempts.B)
    assert.equal(app.stages[1].candidate.handoff.context_refs.some(ref => ref.includes('repair')), true)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    const finalPacket = app.reviewPackets.at(-1)!.untrustedEvidencePacket
    assert.equal(finalPacket.validation.status, 'PASS')
    const logs = z.array(z.object({ exitCode: z.number(), stdout: z.string(), stdoutSha256: z.string() }).passthrough()).parse(finalPacket.supplementalEvidence.testLogs)
    const diffs = z.array(z.object({ beforeSha256: z.string(), afterSha256: z.string(), diff: z.string() })).parse(finalPacket.supplementalEvidence.sourceDiff)
    assert.equal(logs[0].exitCode, 0)
    assert.equal(logs[0].stdoutSha256, codingSha256(logs[0].stdout))
    assert.equal(diffs[0].beforeSha256, codingSha256(REPAIR_WRONG_SOURCES[0]))
    assert.equal(diffs[0].afterSha256, codingSha256(REPAIR_FIXED_SOURCE))
    const metrics = await app.metrics()
    assert.equal(metrics.consumed.tool_calls, 4)
    assert.equal(metrics.consumed.provider_attempts, app.requests.length + app.reviewPackets.length)
    assert.ok(metrics.control.consumed.revisions >= 1)
    assert.ok(result.history.some(item => item.workflow.status === 'failed'))
    t.diagnostic(JSON.stringify({ scenario: 'P0_C_B_REAL_TEST_FAILURE_AND_REPAIR', result,
      failedArtifacts, repairedArtifacts, repairPacket: packet, reviewPacket: app.reviewPackets.at(-1), metrics }))
  })

  it('C: exhausts the fixed executor allowance and diagnoses once without another weak execution', async t => {
    const app = await setupRepairFixture({ patches: REPAIR_WRONG_SOURCES, maxExecutorAttempts: 3, supervisorDecision: 'STOP' })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'FAILED', result.code)
    assert.equal(result.current.finalTaskApproved, false)
    assert.equal(result.executorAttempts, 3)
    assert.equal(app.stages.length, 3)
    assert.equal(app.repairPackets.length, 2)
    assert.equal(app.supervisorPackets.length, 1)
    assert.equal(app.calls.write, 3)
    assert.equal(app.calls.test, 3)
    assert.equal(app.requests.length, 12)
    assert.equal(app.supervisorPackets[0].history.length, 3)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[2])
    for (let revision = 1; revision <= 3; revision++) {
      const observed = app.artifacts(revision).find(artifact => artifact.kind === 'TEST_COMMAND')!
      assert.equal(observed.kind, 'TEST_COMMAND')
      if (observed.kind === 'TEST_COMMAND') assert.notEqual(observed.exitCode, 0)
    }
    const before = await app.metrics()
    for (let n = 0; n < 3; n++) assert.deepEqual(await app.coordinator.run(), result)
    assert.deepEqual(await app.metrics(), before)
    t.diagnostic(JSON.stringify({ scenario: 'P0_C_C_EXHAUSTED', result, packet: app.supervisorPackets[0], metrics: before }))
  })

  it('D: Supervisor replanning uses the formal revised-plan contract and fresh independent authorization', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], maxExecutorAttempts: 1,
      supervisorDecision: 'REPLAN' })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'COMPLETED', result.code)
    assert.equal(result.executorAttempts, 1)
    assert.equal(result.supervisorAttempts, 1)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 1)
    assert.equal(app.preparations[0].mode, 'SUPERVISOR_REPLAN')
    assert.equal(app.stages[1].mode, 'SUPERVISOR_REPLAN')
    assert.notEqual(app.stages[1].approvalRef, app.stages[0].approvalRef)
    assert.notEqual(app.stages[1].domain.context.identity.agent_id, app.stages[0].domain.context.identity.agent_id)
    assert.equal(app.stages[1].candidate.handoff.assignment_id, app.stages[0].candidate.handoff.assignment_id)
    assert.equal(app.stages[1].candidate.handoff.handoff_revision, 1)
    assert.equal(app.preparations[0].repairContext.previousPlanDigest, app.stages[0].candidate.planDigest)
    assert.equal(app.preparations[0].repairContext.classification, 'CODING_TEST_FAILED')
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    assert.equal(app.calls.write, 2)
    assert.equal(app.calls.test, 2)
    t.diagnostic(JSON.stringify({ scenario: 'P0_C_D_REPLAN', result, revision: app.stages[1].candidate, metrics: await app.metrics() }))
  })

  it('E: approved Supervisor takeover uses a fresh restricted executor identity and independent validation', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], maxExecutorAttempts: 1,
      supervisorDecision: 'REQUEST_TAKEOVER' })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'COMPLETED', result.code)
    const takeover = app.stages[1]
    assert.equal(takeover.mode, 'SUPERVISOR_TAKEOVER')
    assert.equal(takeover.domain.context.identity.agent_role, 'executor')
    assert.notEqual(takeover.domain.context.identity.agent_id, app.context.identity.agent_id)
    assert.notEqual(takeover.domain.context.identity.agent_id, app.stages[0].domain.context.identity.agent_id)
    assert.match(takeover.domain.context.identity.model_identity.routing_profile!, /restricted-supervisor-takeover/)
    assert.deepEqual(takeover.candidate.handoff.allowed_tools, ['run_command', 'write_file'])
    assert.deepEqual(takeover.domain.resource_scope?.allowed_files, app.stages[0].domain.resource_scope?.allowed_files)
    assert.equal(takeover.domain.resource_scope?.allowed_roots.length, 0)
    assert.equal(takeover.attempt.coordinator.readCurrent().finalResult?.deterministicValidation, 'PASS')
    assert.equal(app.calls.write, 2)
    assert.equal(app.calls.test, 2)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    assert.equal((await app.metrics()).consumed.tool_calls, 4)
    t.diagnostic(JSON.stringify({ scenario: 'P0_C_E_RESTRICTED_TAKEOVER', result, identity: takeover.domain.context.identity,
      candidate: takeover.candidate, artifacts: app.artifacts(2), metrics: await app.metrics() }))
  })

  it('F: a Supervisor takeover request without a newly authorized handoff creates no execution', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], maxExecutorAttempts: 1,
      supervisorDecision: 'REQUEST_TAKEOVER', denyRevision: 'SUPERVISOR_TAKEOVER' })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.ok(['FAILED', 'SAFE_STOP'].includes(result.state), result.code)
    assert.equal(result.current.finalTaskApproved, false)
    assert.equal(app.supervisorPackets.length, 1)
    assert.equal(app.preparations[0].mode, 'SUPERVISOR_TAKEOVER')
    assert.equal(app.stages.length, 1)
    assert.equal(app.grants.length, 2)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal(app.requests.length, 4)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
  })

  it('G: UNKNOWN after a real write safely stops without retry, diagnosis or dependent testing', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], unknownRevision: 1 })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'SAFE_STOP', result.code)
    const executed = app.stages[0].attempt.coordinator.readCurrent().steps[0].result!
    assert.equal(executed.executionFact, 'EXECUTED')
    assert.equal(executed.executionOutcome, 'UNKNOWN')
    assert.equal(executed.evidenceComplete, false)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    assert.equal(app.stages.length, 1)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
    const before = await app.metrics()
    assert.deepEqual(await app.coordinator.run(), result)
    assert.deepEqual(await app.metrics(), before)
  })

  it('H: exhausted existing tool budget cannot be converted into repair authorization', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], toolBudget: 1 })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'SAFE_STOP', result.code)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    assert.equal(app.stages.length, 1)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal((await app.metrics()).consumed.tool_calls, 1)
  })

  it('H: a fixed root allocation cannot be reset to obtain another repair tool allowance', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], rootToolLimit: 2 })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.ok(['SAFE_STOP', 'FAILED'].includes(result.state), result.code)
    assert.equal(result.current.finalTaskApproved, false)
    assert.equal(app.stages.length, 1)
    assert.equal(app.grants.length, 2)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal((await app.metrics()).consumed.tool_calls, 2)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
  })

  it('H: exhausted Supervisor control revision budget stops before asking a repair source', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], controlRevisionBudget: 0 })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'SAFE_STOP', result.code)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 0)
    assert.equal(app.preparations.length, 0)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal((await app.metrics()).control.consumed.revisions, 0)
  })

  it('H: revocation between steps stops before another Provider send, tool or repair', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE] })
    t.after(() => app.dispose())
    const pending = await app.coordinator.run()
    assert.equal(pending.state, 'WAITING_STEP_APPROVAL')
    assert.ok(pending.current.pending)
    assert.equal((await app.approve(pending.current.pending.result, pending.current.pending.checkpointId)).ok, true)
    app.approvals.delete(app.stages[0].approvalRef)
    const before = await app.metrics()
    const stopped = await app.coordinator.run()
    assert.equal(stopped.state, 'SAFE_STOP', stopped.code)
    assert.equal(app.calls.test, 0)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 0)
    assert.deepEqual(await app.metrics(), before)
  })

  it('I: repeated observations while waiting for approval do not create a repair or repeat execution', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE] })
    t.after(() => app.dispose())
    const pending = await app.coordinator.run()
    assert.equal(pending.state, 'WAITING_STEP_APPROVAL')
    const before = await app.metrics()
    for (let n = 0; n < 3; n++) {
      assert.deepEqual(await app.coordinator.run(), pending)
      assert.deepEqual(app.coordinator.readCurrent(), pending)
    }
    assert.deepEqual(await app.metrics(), before)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
  })

  it('I: cancellation after a real file mutation preserves its fact and never schedules repair', async t => {
    const entered = deferred(); const release = deferred()
    const app = await setupRepairFixture({ afterWrite: async () => { entered.resolve(); await release.promise } })
    t.after(() => app.dispose())
    const running = app.coordinator.run()
    await entered.promise
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    const cancelling = app.coordinator.cancel()
    release.resolve()
    await cancelling
    const cancelled = await running
    assert.equal(cancelled.state, 'CANCELLED', cancelled.code)
    const executed = app.stages[0].attempt.coordinator.readCurrent().steps[0].result!
    assert.equal(executed.executionFact, 'EXECUTED')
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    assert.equal(app.repairPackets.length, 0)
    assert.equal(app.supervisorPackets.length, 0)
    const before = await app.metrics()
    const trace = app.stages[0].domain.trace.read()
    await app.coordinator.cancel(); await app.coordinator.run()
    assert.deepEqual(await app.metrics(), before)
    assert.deepEqual(app.stages[0].domain.trace.read(), trace)
    assert.equal(app.artifacts(1).length, 1)
  })

  it('I: a repaired completed task replays without tool execution, sends, settlement or lost history', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE] })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'COMPLETED')
    const before = await app.metrics()
    const traces = app.stages.map(stage => stage.domain.trace.read())
    const artifacts = app.stages.map(stage => app.artifacts(stage.revision))
    for (let n = 0; n < 3; n++) {
      assert.deepEqual(await app.coordinator.run(), result)
      assert.deepEqual(app.coordinator.readCurrent(), result)
      for (const stage of app.stages) {
        const historical = stage.attempt.coordinator.readCurrent()
        assert.deepEqual(await stage.attempt.coordinator.run(), historical)
      }
    }
    assert.deepEqual(await app.metrics(), before)
    assert.deepEqual(app.stages.map(stage => stage.domain.trace.read()), traces)
    assert.deepEqual(app.stages.map(stage => app.artifacts(stage.revision)), artifacts)
    assert.equal(await app.source(), REPAIR_FIXED_SOURCE)
    for (let index = 1; index < app.grants.length; index++) {
      assert.equal(app.grants[index].parent_grant_id, app.grants[index - 1].grant_id)
      assert.deepEqual(app.grants[index].allocated_before,
        addBudgetUsage(app.grants[index - 1].allocated_before, budgetAllocationForLimits(app.grants[index - 1])))
      assert.deepEqual(app.grants[index].root_limits, app.parent.root_limits)
    }
  })

  it('J: an Executor success claim without file evidence cannot be approved or trigger tests', async t => {
    const app = await setupRepairFixture({ noWriteRevision: 1, repairDecision: 'STOP', supervisorDecision: 'STOP' })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.ok(['FAILED', 'SAFE_STOP'].includes(result.state), result.code)
    assert.equal(result.current.finalTaskApproved, false)
    assert.equal(app.calls.write, 0)
    assert.equal(app.calls.test, 0)
    assert.equal(app.artifacts(1).length, 0)
    assert.equal(await app.source(), REPAIR_INITIAL_SOURCE)
  })

  it('J: supporting Mock Review cannot authorize a wrong patch rejected by independent Validator', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0]], wrongPolicyRevision: 1, requireReview: true })
    t.after(() => app.dispose())
    const stage = app.stages[0]
    const result = await stage.bridge.execute({ ...stage.attempt.request, stepId: 'A', attemptId: stage.attempt.request.attempts.A })
    assert.equal(result.deterministicValidation, 'FAIL')
    assert.equal(result.executionFact, 'EXECUTED')
    const review = await app.review(result, `repair-${stage.revision}-A`)
    assert.equal(review.outcome.code, 'DETERMINISTIC_SEMANTIC_CONFLICT')
    assert.equal(review.outcome.opinionAdmissible, false)
    assert.equal(review.outcome.checkpointApproved, false)
    const rejected = await app.approve(result, `repair-${stage.revision}-A`)
    assert.equal(rejected.ok, false)
    assert.equal(rejected.checkpointApproved, false)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    assert.equal(stage.attempt.coordinator.readCurrent().finalTaskApproved, false)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
    assert.equal(await readFile(app.testPath, 'utf8'), app.testSource)
    assert.equal(app.reviewPackets[0].untrustedEvidencePacket.validation.status, 'FAIL')
  })

  it('preserves distinct failed Evidence and immutable revision lineage rather than replacing prior attempts', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_WRONG_SOURCES[1], REPAIR_FIXED_SOURCE] })
    t.after(() => app.dispose())
    const result = await finish(app)
    assert.equal(result.state, 'COMPLETED')
    assert.equal(app.stages.length, 3)
    const ids = app.stages.flatMap(stage => Object.values(stage.attempt.request.attempts))
    assert.equal(new Set(ids).size, 6)
    const evidenceIds = app.stages.flatMap(stage => app.artifacts(stage.revision).map(artifact => artifact.evidenceId))
    assert.equal(new Set(evidenceIds).size, 6)
    assert.equal(app.repairPackets.length, 2)
    assert.equal(app.repairPackets[0].history.length, 1)
    assert.equal(app.repairPackets[1].history.length, 2)
    assert.notEqual(app.repairPackets[0].failureId, app.repairPackets[1].failureId)
    assert.ok(app.repairPackets[1].history.every(entry => entry.workflow.status === 'failed'))
    assert.equal((await app.metrics()).consumed.tool_calls, 6)
    assert.equal(Object.isFrozen(result.history), true)
    assert.ok(app.stages.every(stage => stage.domain.trace.read().length > 0))
    assert.notEqual(sha256Canonical(app.artifacts(1)), sha256Canonical(app.artifacts(2)))
  })
})
