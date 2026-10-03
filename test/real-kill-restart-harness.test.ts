import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  buildExactTaskkillArgs,
  isPathWithin,
  matrixCounts,
  validateExactKillTarget,
} from '../scripts/run-real-kill-restart-e2e.js'

describe('real hard-kill restart harness safety', () => {
  it('builds exact-PID taskkill arguments without process-name or tree flags', () => {
    assert.deepEqual(buildExactTaskkillArgs(12345), ['/PID', '12345', '/F'])
    assert.equal(buildExactTaskkillArgs(12345).includes('/IM'), false)
    assert.equal(buildExactTaskkillArgs(12345).includes('/T'), false)
  })

  it('rejects invalid kill targets before any OS termination', () => {
    const result = validateExactKillTarget({
      targetPid: 12345,
      spawnedPid: 12345,
      controllerPid: 10,
      parentPid: 11,
      childExitCode: null,
      runId: 'run-1',
      eventRunId: 'run-1',
      nonce: 'nonce-1',
      eventNonce: 'nonce-1',
      processInstanceId: 'process-a',
      eventProcessInstanceId: 'process-a',
      fixtureRoot: 'C:\\temp\\run',
      stateRoot: 'C:\\temp\\run\\durable',
      workspaceRoot: 'C:\\temp\\run\\workspace',
      barrierReached: true,
      writerGateOwner: { process_instance_id: 'process-a' },
    })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(validateExactKillTarget({
      targetPid: 12345,
      spawnedPid: 12345,
      controllerPid: 12345,
      parentPid: 11,
      childExitCode: null,
      runId: 'run-1',
      eventRunId: 'run-1',
      nonce: 'nonce-1',
      eventNonce: 'nonce-1',
      processInstanceId: 'process-a',
      eventProcessInstanceId: 'process-a',
      fixtureRoot: 'C:\\temp\\run',
      stateRoot: 'C:\\temp\\run\\durable',
      workspaceRoot: 'C:\\temp\\run\\workspace',
      barrierReached: true,
      writerGateOwner: { process_instance_id: 'process-a' },
    }), { ok: false, reason: 'PROTECTED_PROCESS_TARGET' })
  })

  it('keeps fixture paths scoped to the experiment root', () => {
    assert.equal(isPathWithin('C:\\temp\\run', 'C:\\temp\\run\\workspace'), true)
    assert.equal(isPathWithin('C:\\temp\\run', 'C:\\temp\\runaway'), false)
  })

  it('counts matrix rows instead of inferring counts from labels', () => {
    assert.deepEqual(matrixCounts(['PASS', 'PASS', 'FAIL', 'NOT_REACHED', 'FULL', 'PARTIAL', 'DEFERRED']), {
      FULL: 1,
      PARTIAL: 1,
      DEFERRED: 1,
      PASS: 2,
      FAIL: 1,
      NOT_REACHED: 1,
    })
  })
})
