import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { codingSha256, createCodingEvidenceAuthority,
  type CodingEvidencePolicy } from '../src/multi-agent/coding-execution-evidence.js'
import { REPAIR_FIXED_SOURCE, REPAIR_WRONG_SOURCES, setupRepairFixture,
  type RepairFixture } from './controlled-repair-fixture.js'

async function advanceThroughFailure(app: RepairFixture) {
  const initial = await app.coordinator.run()
  assert.equal(initial.state, 'WAITING_STEP_APPROVAL')
  assert.ok(initial.current.pending)
  assert.equal(initial.current.pending.result.deterministicValidation, 'PASS')
  assert.equal((await app.approve(initial.current.pending.result, initial.current.pending.checkpointId)).ok, true)
  return app.coordinator.run()
}

const changedPolicies: readonly Readonly<{ name: string; change: (policy: CodingEvidencePolicy) => CodingEvidencePolicy }>[] = [
  { name: 'source and test path roles', change: policy => ({ ...policy, targetPath: 'check.mjs' }) },
  { name: 'workspace identity', change: policy => ({ ...policy, workspaceRoot: path.join(policy.workspaceRoot, 'unapproved') }) },
  { name: 'test executable', change: policy => ({ ...policy, testCommand: { ...policy.testCommand, command: `${process.execPath}.unapproved` } }) },
  { name: 'test arguments', change: policy => ({ ...policy, testCommand: { ...policy.testCommand, args: ['check.mjs', '--unapproved'] } }) },
  { name: 'test working directory', change: policy => ({ ...policy, testCommand: { ...policy.testCommand, cwd: '..' } }) },
  { name: 'test entrypoint content identity', change: policy => ({ ...policy, testFiles: [{ path: 'check.mjs', sha256: '0'.repeat(64) }] }) },
  { name: 'removal of pinned test entrypoints', change: policy => ({ ...policy, testFiles: [] }) },
]

describe('Repair revisions retain the trusted coding contract', () => {
  for (const changed of changedPolicies) {
    it(`rejects changes to ${changed.name} before a new Provider send or coding operation`, async t => {
      const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE],
        revisionPolicy: policy => changed.change(policy) })
      t.after(() => app.dispose())
      const stopped = await advanceThroughFailure(app)
      assert.equal(stopped.state, 'SAFE_STOP', stopped.code)
      assert.equal(stopped.code, 'REPAIR_CODING_CONTRACT_MISMATCH')
      assert.equal(stopped.current.finalTaskApproved, false)
      assert.equal(stopped.executorAttempts, 1)
      assert.equal(app.stages.length, 2)
      assert.equal(app.stages[1].domain.status, 'ADMITTED')
      assert.equal(app.stages[1].provider.calls().length, 0)
      assert.deepEqual(app.stages[1].calls, { write: 0, test: 0, attemptedWrite: 0, attemptedTest: 0 })
      assert.equal(app.requests.length, 4)
      assert.equal(app.calls.write, 1)
      assert.equal(app.calls.test, 1)
      assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
      const artifacts = app.artifacts(1)
      assert.equal(artifacts.length, 2)
      assert.equal(artifacts[1].kind, 'TEST_COMMAND')
      if (artifacts[1].kind === 'TEST_COMMAND') assert.notEqual(artifacts[1].exitCode, 0)
      assert.equal(app.artifacts(2).length, 0)
      const before = await app.metrics()
      assert.equal(before.ledgers[1].consumed.tool_calls, 0)
      assert.equal(before.ledgers[1].consumed.provider_attempts, 0)
      for (let n = 0; n < 3; n++) assert.deepEqual(await app.coordinator.run(), stopped)
      assert.deepEqual(await app.metrics(), before)
    })
  }

  it('rejects a fresh Evidence Authority despite the same trusted policy and Task identity', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE],
      revisionAuthority: () => createCodingEvidenceAuthority() })
    t.after(() => app.dispose())
    const stopped = await advanceThroughFailure(app)
    assert.equal(stopped.state, 'SAFE_STOP', stopped.code)
    assert.equal(stopped.code, 'REPAIR_CODING_CONTRACT_MISMATCH')
    const previous = app.stages[0].bridge.getTrustedCodingContract()!
    const next = app.stages[1].bridge.getTrustedCodingContract()!
    assert.notStrictEqual(previous.authorityIdentity, next.authorityIdentity)
    assert.equal(typeof previous.authorityIdentity, 'object')
    assert.equal(Object.hasOwn(previous.authorityIdentity, 'issue'), false)
    assert.equal(app.stages[1].provider.calls().length, 0)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal((await app.metrics()).consumed.tool_calls, 2)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
    assert.equal(stopped.history[0].artifacts.length, 2)
  })

  it('rejects a revision missing the original trusted coding contract without executing it', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE], omitRevisionCodingContract: true })
    t.after(() => app.dispose())
    const stopped = await advanceThroughFailure(app)
    assert.equal(stopped.state, 'SAFE_STOP', stopped.code)
    assert.equal(stopped.code, 'REPAIR_CODING_CONTRACT_MISMATCH')
    assert.equal(app.stages[1].bridge.getTrustedCodingContract(), undefined)
    assert.equal(app.stages[1].provider.calls().length, 0)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
  })

  it('rejects a stale repair before SHA even when the fixed command and Authority match', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE],
      revisionPolicy: policy => ({ ...policy, expectedBeforeSha256: '0'.repeat(64) }) })
    t.after(() => app.dispose())
    const stopped = await advanceThroughFailure(app)
    assert.equal(stopped.state, 'SAFE_STOP', stopped.code)
    assert.equal(stopped.code, 'REPAIR_CURRENT_SOURCE_MISMATCH')
    assert.equal(app.stages[1].provider.calls().length, 0)
    assert.equal(app.calls.write, 1)
    assert.equal(app.calls.test, 1)
    assert.equal(await app.source(), REPAIR_WRONG_SOURCES[0])
    assert.ok(stopped.packet?.currentFiles.some(file => file.sha256 === codingSha256(REPAIR_WRONG_SOURCES[0])))
  })

  it('permits a new before/after version only with the same frozen coding and trust contract', async t => {
    const app = await setupRepairFixture({ patches: [REPAIR_WRONG_SOURCES[0], REPAIR_FIXED_SOURCE] })
    t.after(() => app.dispose())
    const revised = await advanceThroughFailure(app)
    assert.equal(revised.state, 'EXECUTING', revised.code)
    const previous = app.stages[0].bridge.getTrustedCodingContract()!
    const next = app.stages[1].bridge.getTrustedCodingContract()!
    assert.strictEqual(previous.authorityIdentity, next.authorityIdentity)
    assert.equal(Object.isFrozen(previous), true)
    assert.equal(Object.isFrozen(next.policy), true)
    assert.equal(Object.isFrozen(next.policy.testCommand), true)
    assert.equal(Object.isFrozen(next.policy.testFiles), true)
    assert.notEqual(previous.policy.expectedBeforeSha256, next.policy.expectedBeforeSha256)
    assert.notEqual(previous.policy.expectedAfterSha256, next.policy.expectedAfterSha256)
    assert.equal(next.policy.expectedBeforeSha256, codingSha256(REPAIR_WRONG_SOURCES[0]))
    assert.equal(next.policy.expectedAfterSha256, codingSha256(REPAIR_FIXED_SOURCE))
    assert.equal(app.stages[1].provider.calls().length, 0)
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
    assert.equal(app.artifacts(2).length, 2)
    const before = await app.metrics()
    for (let n = 0; n < 3; n++) assert.deepEqual(await app.coordinator.run(), completed)
    assert.deepEqual(await app.metrics(), before)
  })
})
