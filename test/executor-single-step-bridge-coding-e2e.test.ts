import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { AFTER_SOURCE, BEFORE_SOURCE, codingFinalPending, codingMetrics, codingPending,
  codingSha256, setupCodingFixture } from './coding-e2e-fixture.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('Controlled WorkflowCoordinator with real isolated coding tools', () => {
  it('really changes the file, runs its pinned test and requires three independent Checkpoint decisions', async t => {
    const app = await setupCodingFixture()
    t.after(() => app.dispose())
    assert.equal(await app.source(), BEFORE_SOURCE)
    const A = await codingPending(app, 'A')
    assert.equal(await app.source(), AFTER_SOURCE)
    assert.deepEqual(app.calls, { write: 1, test: 0, order: ['write_file'] })
    assert.equal(A.result.executionFact, 'EXECUTED')
    assert.equal(A.result.executionOutcome, 'RETURNED')
    assert.equal(A.result.evidence?.validationScope, 'STEP_LOCAL')
    const changes = getSingleStepCodingEvidence(A.result, app.domain)
    assert.equal(changes.length, 1)
    assert.equal(changes[0].kind, 'FILE_CHANGE')
    if (changes[0].kind !== 'FILE_CHANGE') throw new Error('file evidence required')
    assert.equal(changes[0].before.sha256, codingSha256(BEFORE_SOURCE))
    assert.equal(changes[0].after?.sha256, codingSha256(AFTER_SOURCE))
    assert.ok(changes[0].diff?.includes('-export function add(a, b) { return a - b }'))
    assert.ok(changes[0].diff?.includes('+export function add(a, b) { return a + b }'))
    assert.equal(changes[0].binding.attemptId, 'coding-attempt-A')
    assert.equal(changes[0].binding.planDigest, app.candidate.planDigest)
    const beforeApproval = await codingMetrics(app)
    assert.equal((await app.coordinator.run()).pending?.stepId, 'A')
    assert.deepEqual(await codingMetrics(app), beforeApproval)
    await app.approve(A.result, A.checkpointId)
    const B = await codingPending(app, 'B')
    assert.equal(app.calls.test, 1)
    assert.deepEqual(app.calls.order, ['write_file', 'run_command'])
    assert.equal(app.consumedCompletionId(), app.coordinator.readCurrent().completions[0].completionId)
    assert.deepEqual(B.result.evidence?.dependencyCompletionIds, [app.consumedCompletionId()])
    const tests = getSingleStepCodingEvidence(B.result, app.domain)
    assert.equal(tests.length, 1)
    assert.equal(tests[0].kind, 'TEST_COMMAND')
    if (tests[0].kind !== 'TEST_COMMAND') throw new Error('test evidence required')
    assert.equal(tests[0].command, process.execPath)
    assert.deepEqual(tests[0].args, ['check.mjs'])
    assert.equal(tests[0].cwd, app.workspaceRoot)
    assert.equal(tests[0].exitCode, 0)
    assert.match(tests[0].stdout, /real add test passed/)
    assert.equal(tests[0].stdoutSha256, codingSha256(tests[0].stdout))
    assert.equal(tests[0].stderrSha256, codingSha256(tests[0].stderr))
    assert.equal(tests[0].stdoutTruncated, false)
    assert.deepEqual(tests[0].filesBefore, tests[0].filesAfter)
    assert.ok(tests[0].filesBefore.some(file => file.path === 'add.mjs' && file.sha256 === codingSha256(AFTER_SOURCE)))
    await app.approve(B.result, B.checkpointId)
    const final = await app.coordinator.run()
    assert.equal(final.status, 'reviewing')
    assert.equal(final.finalTaskApproved, false)
    assert.equal(final.pending?.phase, 'TASK_FINAL')
    assert.equal(final.pending?.result.deterministicValidation, 'PASS')
    assert.equal(getSingleStepCodingEvidence(final.pending!.result, app.domain).length, 2)
    assert.equal(final.pending!.result.evidence?.validationScope, 'TASK_FINAL')
    const beforeFinalApproval = await codingMetrics(app)
    await app.approve(final.pending!.result, final.pending!.checkpointId)
    const done = await app.coordinator.run()
    assert.equal(done.status, 'completed')
    assert.equal(done.finalTaskApproved, true)
    assert.equal(done.completions.length, 2)
    assert.ok(done.traceEventIds.length > 0)
    assert.equal(app.requests.length, 4)
    assert.deepEqual(await codingMetrics(app), beforeFinalApproval)
    t.diagnostic(JSON.stringify({ codingE2E: 'REAL_LOCAL_IO_AND_SUBPROCESS', workspaceRoot: app.workspaceRoot,
      toolCalls: app.calls, mockRequests: app.requests.length, realNetworkRequests: 0,
      fileEvidence: changes, testEvidence: tests, completions: done.completions,
      stepValidations: [A.result.checkpoints, B.result.checkpoints], finalValidation: final.pending!.result.checkpoints,
      trace: app.domain.trace.read(), budget: (await codingMetrics(app)).ledger }))
  })

  it('rejects a model completion claim with no actual file change and never starts the test', async t => {
    const app = await setupCodingFixture({ noWrite: true })
    t.after(() => app.dispose())
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.steps[0].result?.stepExecuted, false)
    assert.equal(await app.source(), BEFORE_SOURCE)
    assert.equal(app.calls.write + app.calls.test, 0)
    assert.equal(getSingleStepCodingEvidence(failed.steps[0].result!, app.domain).length, 0)
    assert.equal(failed.completions.length, 0)
    const metrics = await codingMetrics(app)
    await app.coordinator.run()
    assert.deepEqual(await codingMetrics(app), metrics)
  })

  for (const requestedPath of ['check.mjs', '../outside.mjs']) {
    it(`denies the unapproved write target ${requestedPath} without changing files or running tests`, async t => {
      const app = await setupCodingFixture({ requestedPath })
      t.after(() => app.dispose())
      const beforeTest = await readFile(app.testPath)
      const failed = await app.coordinator.run()
      assert.equal(failed.status, 'failed')
      assert.equal(failed.finalTaskApproved, false)
      assert.equal(await app.source(), BEFORE_SOURCE)
      assert.deepEqual(await readFile(app.testPath), beforeTest)
      assert.equal(app.calls.write + app.calls.test, 0)
      assert.equal(failed.completions.length, 0)
      assert.equal(failed.steps[0].result?.evidence?.codingArtifacts?.length ?? 0, 0)
    })
  }

  it('independently rejects a real but wrong patch and preserves its file change evidence', async t => {
    const wrongPatch = 'export function add(a, b) { return a * b }\n'
    const app = await setupCodingFixture({ patch: wrongPatch })
    t.after(() => app.dispose())
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.steps[0].result?.deterministicValidation, 'FAIL')
    assert.equal(failed.steps[0].result?.stepExecuted, true)
    assert.equal(await app.source(), wrongPatch)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 0)
    const changes = getSingleStepCodingEvidence(failed.steps[0].result!, app.domain)
    assert.equal(changes.length, 1)
    assert.equal(changes[0].kind, 'FILE_CHANGE')
    if (changes[0].kind === 'FILE_CHANGE') assert.equal(changes[0].after?.sha256, codingSha256(wrongPatch))
    assert.equal(failed.completions.length, 0)
  })

  for (const testMode of ['FAIL', 'PASS_TEXT_FAIL'] as const) {
    it(`uses the actual nonzero test exit code for ${testMode} and retains executed operations`, async t => {
      const app = await setupCodingFixture({ testMode })
      t.after(() => app.dispose())
      const A = await codingPending(app, 'A')
      await app.approve(A.result, A.checkpointId)
      const failed = await app.coordinator.run()
      assert.equal(failed.status, 'failed')
      assert.equal(failed.finalTaskApproved, false)
      const result = failed.steps[1].result!
      assert.equal(result.stepExecuted, true)
      assert.equal(result.deterministicValidation, 'FAIL')
      const tests = getSingleStepCodingEvidence(result, app.domain)
      assert.equal(tests[0]?.kind, 'TEST_COMMAND')
      if (tests[0]?.kind !== 'TEST_COMMAND') throw new Error('trusted test evidence required')
      assert.equal(tests[0].exitCode, testMode === 'FAIL' ? 2 : 7)
      if (testMode === 'PASS_TEXT_FAIL') assert.match(tests[0].stdout, /PASS/)
      assert.equal(app.calls.write, 1); assert.equal(app.calls.test, 1)
      const metrics = await codingMetrics(app)
      assert.strictEqual(await app.bridge.execute(app.request('B', { dependencyCompletions: failed.completions })), result)
      assert.deepEqual(await codingMetrics(app), metrics)
    })
  }

  it('blocks a source version drift between approved write and test without spawning the test', async t => {
    const app = await setupCodingFixture()
    t.after(() => app.dispose())
    const A = await codingPending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    await writeFile(app.sourcePath, 'export function add(a, b) { return 999 }\n')
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    assert.equal(app.calls.write, 1); assert.equal(app.calls.test, 0)
    assert.equal(failed.completions.length, 1)
    assert.equal(getSingleStepCodingEvidence(failed.steps[1].result!, app.domain).length, 0)
  })

  it('refuses final task approval when its separately evaluated final criterion is unsupported', async t => {
    const app = await setupCodingFixture({ failFinalCriterion: true })
    t.after(() => app.dispose())
    const A = await codingPending(app, 'A'); await app.approve(A.result, A.checkpointId)
    const B = await codingPending(app, 'B'); await app.approve(B.result, B.checkpointId)
    const metrics = await codingMetrics(app)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    assert.equal(failed.finalResult?.deterministicValidation, 'INCONCLUSIVE')
    assert.equal(getSingleStepCodingEvidence(failed.finalResult!, app.domain).length, 2)
    assert.deepEqual(await codingMetrics(app), metrics)
  })

  it('never treats truncated unrecoverable test logs as sufficient test success evidence', async t => {
    const app = await setupCodingFixture({ testMode: 'LARGE_OUTPUT' })
    t.after(() => app.dispose())
    const A = await codingPending(app, 'A'); await app.approve(A.result, A.checkpointId)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    const tests = getSingleStepCodingEvidence(failed.steps[1].result!, app.domain)
    assert.equal(tests[0]?.kind, 'TEST_COMMAND')
    if (tests[0]?.kind !== 'TEST_COMMAND') throw new Error('test observation required')
    assert.equal(tests[0].stdoutTruncated, true)
    assert.equal(app.calls.test, 1)
  })

  it('cancels after a real file write while preserving its confirmed execution, evidence and replay', async t => {
    const entered = deferred(); const release = deferred()
    const app = await setupCodingFixture({ afterWrite: async () => { entered.resolve(); await release.promise } })
    t.after(() => app.dispose())
    const running = app.coordinator.run()
    await entered.promise
    assert.equal(await app.source(), AFTER_SOURCE)
    await app.coordinator.cancel()
    release.resolve()
    const cancelled = await running
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.finalTaskApproved, false)
    const result = cancelled.steps[0].result!
    assert.equal(result.stepExecuted, true)
    assert.equal(result.executionFact, 'EXECUTED')
    assert.equal(getSingleStepCodingEvidence(result, app.domain).length, 1)
    assert.equal(app.calls.write, 1); assert.equal(app.calls.test, 0)
    const metrics = await codingMetrics(app)
    const trace = app.domain.trace.read()
    assert.strictEqual(await app.bridge.execute(app.request('A')), result)
    await app.coordinator.cancel(); await app.coordinator.run()
    assert.deepEqual(await codingMetrics(app), metrics)
    assert.deepEqual(app.domain.trace.read(), trace)
  })

  it('preserves UNKNOWN after a lost result without retrying the write or starting its dependent command', async t => {
    const app = await setupCodingFixture({ unknownAfterWrite: true })
    t.after(() => app.dispose())
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    const result = failed.steps[0].result!
    assert.equal(result.executionFact, 'EXECUTED')
    assert.equal(result.executionOutcome, 'UNKNOWN')
    assert.equal(result.ok, false)
    assert.equal(result.evidenceComplete, false)
    assert.equal(await app.source(), AFTER_SOURCE)
    assert.equal(app.calls.write, 1); assert.equal(app.calls.test, 0)
    const metrics = await codingMetrics(app)
    assert.strictEqual(await app.bridge.execute(app.request('A')), result)
    await app.coordinator.run()
    assert.deepEqual(await codingMetrics(app), metrics)
    assert.equal(failed.completions.length, 0)
  })

  it('keeps complete workflow and SingleStep terminal queries side-effect free with immutable evidence', async t => {
    const app = await setupCodingFixture()
    t.after(() => app.dispose())
    const final = await codingFinalPending(app)
    await app.approve(final.pending!.result, final.pending!.checkpointId)
    const completed = await app.coordinator.run()
    const before = await codingMetrics(app)
    const trace = app.domain.trace.read()
    for (let n = 0; n < 3; n++) {
      assert.deepEqual(await app.coordinator.run(), completed)
      assert.deepEqual(app.coordinator.readCurrent(), completed)
      for (const step of completed.steps) assert.strictEqual(await app.bridge.execute(app.request(step.stepId as 'A' | 'B', {
        dependencyCompletions: step.stepId === 'B' ? [completed.completions[0]] : [],
      })), step.result)
    }
    const first = completed.steps[0].result!
    assert.ok(Object.isFrozen(first.evidence?.codingArtifacts))
    assert.throws(() => { Object.assign(getSingleStepCodingEvidence(first, app.domain)[0], { path: 'forged.mjs' }) }, TypeError)
    assert.deepEqual(await codingMetrics(app), before)
    assert.deepEqual(app.domain.trace.read(), trace)
    assert.equal(await app.source(), AFTER_SOURCE)
  })

  it('isolates a stale Attempt and plan revision without issuing new tools, requests or budget settlements', async t => {
    const app = await setupCodingFixture()
    t.after(() => app.dispose())
    const A = await codingPending(app, 'A')
    const before = await codingMetrics(app)
    const wrongAttempt = await app.bridge.execute(app.request('A', { attemptId: 'unissued-attempt' }))
    assert.equal(wrongAttempt.ok, false)
    assert.equal(wrongAttempt.stepExecuted, false)
    const fakeCandidate = { ...app.candidate, planRevision: app.candidate.planRevision + 1 }
    const wrongRevision = await app.bridge.execute(app.request('A', { candidate: fakeCandidate }))
    assert.equal(wrongRevision.ok, false)
    assert.notStrictEqual(wrongRevision, A.result)
    assert.deepEqual(await codingMetrics(app), before)
  })

  it('denies an authorization revoked between steps without dispatching another provider or command', async t => {
    const app = await setupCodingFixture()
    t.after(() => app.dispose())
    const A = await codingPending(app, 'A'); await app.approve(A.result, A.checkpointId)
    app.approvals.delete(app.base.approvalRef)
    const metrics = await codingMetrics(app)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    assert.equal(app.calls.test, 0)
    assert.deepEqual(await codingMetrics(app), metrics)
  })

  it('denies an exhausted tool budget before the dependent test produces any send or tool execution', async t => {
    const app = await setupCodingFixture({ toolBudget: 1 })
    t.after(() => app.dispose())
    const A = await codingPending(app, 'A'); await app.approve(A.result, A.checkpointId)
    const before = await codingMetrics(app)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    assert.equal(app.calls.test, 0)
    assert.deepEqual(await codingMetrics(app), before)
  })
})
