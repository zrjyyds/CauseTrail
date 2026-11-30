import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runOwnerWorkflow } from '../scripts/p2-3-owner-workflow.mjs'

test('Owner workflow uses independently verified signed bytes for the fixed stages', async () => {
  const calls = [], records = [], signed = 'a'.repeat(64)
  const proof = { sha256: 'b'.repeat(64) }
  const observed = await runOwnerWorkflow({
    invoke: (stage, digest) => { calls.push([stage, digest]) },
    readSignedDigest: () => { assert.equal(calls.at(-1)[0], 'sign'); return signed },
    record: event => records.push(event),
    readOutcome: required => { assert.equal(required, true); return proof },
  })
  assert.equal(observed, proof)
  assert.deepEqual(calls, [['verify-requests', undefined], ['verify-prerequisites', undefined], ['sign', undefined],
    ['install', signed], ['execute', signed], ['readback', signed]])
  assert.deepEqual(records.at(-1), { stage: 'terminal', state: 'PASS', readback: proof, automaticRetries: 0 })
})

test('preauthorized Owner workflow installs, executes and reads back without opening the signer', async () => {
  const called = [], signed = 'a'.repeat(64)
  await runOwnerWorkflow({ preauthorized: true,
    invoke: (stage, digest) => { called.push([stage, digest]) },
    readSignedDigest: () => signed, record: () => {}, readOutcome: required => { assert.equal(required, true); return {} },
  })
  assert.deepEqual(called, [['verify-requests', undefined], ['verify-prerequisites', undefined],
    ['install', signed], ['execute', signed], ['readback', signed]])
})

test('preauthorized repair runs only the fixed successor on the accepted version', async () => {
  const stages = [], signed = 'a'.repeat(64)
  await runOwnerWorkflow({ preauthorized: true, reuseVersion: true,
    invoke: (stage, digest) => { stages.push([stage, digest]) },
    readSignedDigest: () => signed, record: () => {}, readOutcome: () => ({}) })
  assert.deepEqual(stages, [['verify-requests', undefined], ['verify-prerequisites', undefined],
    ['execute', signed], ['readback', signed]])
})

test('experiment workflow reuses the accepted release, collects once and then launches the fixed Run', async () => {
  const calls = [], signed = 'a'.repeat(64)
  const options = {
    preauthorized: true, reuseVersion: true, diagnosis: true, readSignedDigest: () => signed,
    record: () => {}, readOutcome: () => ({}),
  }
  await runOwnerWorkflow({
    ...options, invoke: (stage, digest) => { calls.push([stage, digest]) },
  })
  assert.deepEqual(calls, [['verify-requests', undefined], ['verify-prerequisites', undefined],
    ['experiment-diagnosis', signed], ['execute', signed], ['readback', signed]])

  calls.length = 0
  await assert.rejects(runOwnerWorkflow({
    ...options, invoke: stage => {
      calls.push(stage)
      if (stage === 'experiment-diagnosis') throw new Error('EXPERIMENT_SEND_OUTCOME_UNKNOWN_DO_NOT_REPLAY')
    },
  }), /EXPERIMENT_SEND_OUTCOME_UNKNOWN_DO_NOT_REPLAY/)
  assert.deepEqual(calls, ['verify-requests', 'verify-prerequisites', 'experiment-diagnosis'])
})

for (const failedStage of ['verify-requests', 'sign', 'install', 'execute', 'readback']) {
  test('Owner workflow stops once at ' + failedStage, async () => {
    const calls = [], records = [], proof = { sha256: 'b'.repeat(64),
      ...(failedStage === 'execute' && { firstError: 'CODING_DOCKER_FILE_SCOPE_REJECTED' }) }
    await assert.rejects(runOwnerWorkflow({
      invoke: stage => { calls.push(stage); if (stage === failedStage) throw new Error('FIXED_STAGE_FAILED') },
      readSignedDigest: () => 'a'.repeat(64), record: event => records.push(event),
      readOutcome: required => { assert.equal(required, false); return proof },
    }), /FIXED_STAGE_FAILED/)
    assert.equal(calls.at(-1), failedStage)
    assert.equal(calls.filter(stage => stage === failedStage).length, 1)
    assert.deepEqual(records.at(-1), { stage: 'terminal', failedStage, state: 'BLOCKED', firstError: proof.firstError ?? 'FIXED_STAGE_FAILED',
      readback: proof, automaticRetries: 0 })
  })
}
