import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { prepareDockerJointTTLTask } from '../src/multi-agent/trial-formal-live.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

const options = { runId: '0211f61af98447ba97a0c647c8271c71',
  runRoot: path.resolve(os.tmpdir(), 'offline-budget-proposal'), testManifestDigest: 'a'.repeat(64), runnerSha256: 'b'.repeat(64) }
const limits = { maxRunTokens: 500000, maxSupervisorRequests: 5, maxExecutorRequests: 15,
  maxOutputTokensPerRequest: 4096, maxAutomaticRetries: 0 as const, maxModelRequestDurationMs: 300000,
  maxRunDurationMs: 3600000, maxToolExecutionDurationMs: 120000, maxValidatorDurationMs: 600000, warningThreshold: 0.8 }

it('explicit TTL proposal limits bind task timeout and role ceilings without granting execution', () => {
  const original = prepareDockerJointTTLTask(options)
  const proposal = prepareDockerJointTTLTask({ ...options, limits })
  assert.deepEqual(proposal.limits, limits)
  assert.equal(proposal.task.modelTimeoutMs, 300000)
  assert.equal(proposal.roles.SUPERVISOR.maxRequests, 5)
  assert.equal(proposal.roles.EXECUTOR.maxRequests, 15)
  assert.equal(proposal.taskDigest, sha256Canonical(proposal.task))
  assert.notEqual(proposal.taskDigest, original.taskDigest)
  assert.equal(original.limits.maxRunTokens, 40192)
  assert.equal(original.task.modelTimeoutMs, 150000)
  assert.equal(proposal.status, 'TASK_PROPOSAL_NOT_AUTHORIZED')
  assert.equal(proposal.roles.EXECUTOR.paidCallsAuthorized, false)
  assert.equal(proposal.signature, null)
})

it('explicit TTL budgets still refuse retry two, unknown fields and unsupported output ceilings', () => {
  for (const rejected of [{ ...limits, maxAutomaticRetries: 2 }, { ...limits, unsignedExtraBudget: 1 },
    { ...limits, maxRunTokens: 0 }, { ...limits, maxOutputTokensPerRequest: 8192 }]) {
    assert.throws(() => prepareDockerJointTTLTask({ ...options, limits: rejected as never }))
  }
})
