import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ExecutorSingleStepBridge } from '../src/multi-agent/executor-single-step-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createBudgetUsage, CheckpointRuntime, createCheckpointContract } from '../src/runtime/index.js'

import { setup, NOW } from './executor-single-step-fixture.js'

describe('Admitted Handoff Executor single-step offline bridge', () => {
  it('executes one selected step through domain Runtime, actual scoped memory tool, evidence and Checkpoint', async () => {
    const app = await setup()
    const result = await app.bridge.execute(app.request)
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.code, 'STEP_EXECUTED')
    assert.equal(result.stepExecuted, true)
    assert.equal(result.evidenceComplete, true)
    assert.equal(result.deterministicValidation, 'PASS')
    assert.equal(result.supervisorApproval, 'NOT_PERFORMED')
    assert.equal(result.checkpointApproved, false)
    assert.equal(app.calls.read, 1)
    assert.equal(app.calls.list, 0)
    assert.equal(app.provider.calls().length, 2)
    assert.deepEqual(app.provider.calls()[0].tool_names, ['read_file'])
    assert.equal(app.provider.calls()[0].invocation_identity.agent_id, app.request.executorId)
    assert.equal(result.evidence?.tools[0].output, 'MEMORY_VALUE_42')
    assert.equal(result.evidence?.tools[0].callId, 'call-offline-1')
    assert.equal(result.evidence?.tools[0].outputDigest, sha256Canonical('MEMORY_VALUE_42'))
    assert.equal(result.evidence?.requests.length, 2)
    assert.equal(result.evidence?.reservationIds.length, 3)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations.filter(item => item.state === 'COMMITTED').length, 3)
    assert.equal(ledger.consumed.input_tokens, 6)
    assert.equal(ledger.consumed.output_tokens, 8)
    assert.equal(ledger.consumed.tool_calls, 1)
    assert.deepEqual(ledger.reserved, createBudgetUsage())
    assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT')
    assert.equal(app.domain.hasActiveCheckpoints, true)
    assert.equal(result.checkpoints[0].validation?.status, 'PASS')
    assert.notEqual(result.checkpoints[0].status, 'APPROVED')
    assert.throws(() => app.domain.assertExecutionAllowed(), /Checkpoint/)
    await assert.rejects(app.domain.complete())
  })
  for (const [name, mutate] of [
    ['missing approval', (a: Awaited<ReturnType<typeof setup>>) => { a.request = { ...a.request, approvalRef: '' } }],
    ['revoked approval', (a: Awaited<ReturnType<typeof setup>>) => { a.approvals.clear() }],
    ['expired approval', (a: Awaited<ReturnType<typeof setup>>) => { a.approvals.get(a.request.approvalRef)!.expiresAt = NOW }],
    ['wrong Executor', (a: Awaited<ReturnType<typeof setup>>) => { a.request = { ...a.request, executorId: 'wrong-executor' } }],
    ['wrong budget', (a: Awaited<ReturnType<typeof setup>>) => { a.request = { ...a.request, budgetGrantDigest: '0'.repeat(64) } }],
    ['unknown step', (a: Awaited<ReturnType<typeof setup>>) => { a.request = { ...a.request, stepId: 'not-approved' } }],
    ['dependent step', (a: Awaited<ReturnType<typeof setup>>) => { a.request = { ...a.request, stepId: 'B' } }],
    ['forged pending proposal', (a: Awaited<ReturnType<typeof setup>>) => { a.request = { ...a.request, candidate: { ...a.candidate } } }],
    ['changed Plan', (a: Awaited<ReturnType<typeof setup>>) => { a.request = { ...a.request, candidate: { ...a.candidate, planDigest: '0'.repeat(64) } } }],
  ] as const) {
    it(`rejects ${name} without model or tool execution`, async () => {
      const app = await setup(); mutate(app)
      const result = await app.bridge.execute(app.request)
      assert.equal(result.ok, false)
      assert.equal(app.provider.calls().length, 0)
      assert.equal(app.calls.read + app.calls.list, 0)
      assert.equal(app.domain.status, 'ADMITTED')
    })
  }
  it('rejects an invalid admission state before dispatch', async () => {
    const app = await setup(); await app.domain.block()
    assert.equal((await app.bridge.execute(app.request)).ok, false)
    assert.equal(app.provider.calls().length, 0)
  })
  for (const mode of ['illegal', 'step-tool', 'outside', 'batch'] as const) {
    it(`rejects ${mode} calls with zero tool side effects and settled model usage`, async () => {
      const app = await setup({ mode, secondFile: mode === 'outside' })
      const result = await app.bridge.execute(app.request)
      assert.equal(result.ok, false)
      assert.equal(app.calls.read + app.calls.list, 0)
      assert.equal(app.provider.calls().length, 1)
      const ledger = await app.domain.budget.getLedgerSnapshot()
      assert.equal(ledger.consumed.input_tokens, 3)
      assert.equal(ledger.consumed.output_tokens, 4)
      assert.deepEqual(ledger.reserved, createBudgetUsage())
      assert.equal(result.stepExecuted, false)
    })
  }
  it('does not dispatch a model when the execution budget is insufficient', async () => {
    const app = await setup({ zeroBudget: true })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.code, 'STEP_BUDGET_INSUFFICIENT')
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read, 0)
  })
  it('rejects a natural language completion claim as insufficient evidence', async () => {
    const app = await setup({ mode: 'claim' })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(result.runtimeCompleted, true)
    assert.equal(result.stepExecuted, false)
    assert.equal(result.evidenceComplete, false)
    assert.equal(result.deterministicValidation, 'FAIL')
    assert.equal(app.calls.read, 0)
  })
  it('honors an already reached Checkpoint before any execution', async () => {
    const app = await setup()
    const checkpoint = new CheckpointRuntime({ execution_domain: app.domain,
      contract: createCheckpointContract({ checkpoint_id: 'checkpoint-before-step', checkpoint_type: 'MANDATORY',
        execution_domain_id: app.domain.record.execution_domain_id, handoff_id: app.domain.handoff.handoff_id,
        handoff_revision: app.domain.handoff.handoff_revision, trigger: { code: 'PRE_STEP_REVIEW' },
        acceptance_criteria_ref: { checkpoint_criteria: [{ criterion_id: 'pre-step', description: 'Pending control review' }] },
        created_by: 'supervisor-step', logical_sequence: 1 }) })
    await checkpoint.reach()
    assert.equal((await app.bridge.execute(app.request)).ok, false)
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read, 0)
  })
  it('returns the exact cached result across duplicate/concurrent requests and bridge instances', async () => {
    const app = await setup()
    const other = new ExecutorSingleStepBridge(app.handoffBridge, app.router)
    const results = await Promise.all([app.bridge.execute(app.request), other.execute(app.request)])
    assert.ok(results[0].ok && results[1].ok)
    assert.strictEqual(results[0], results[1])
    assert.strictEqual(await app.bridge.execute(app.request), results[0])
    assert.equal(app.calls.read, 1)
    assert.equal(app.provider.calls().length, 2)
    const conflict = await app.bridge.execute({ ...app.request, attemptId: 'different-attempt' })
    assert.equal(conflict.code, 'DOMAIN_STEP_ATTEMPT_CONFLICT')
    const next = await app.bridge.execute({ ...app.request, stepId: 'B', attemptId: 'attempt-B' })
    assert.equal(next.ok, false)
    assert.equal(app.calls.list, 0)
  })
  it('rechecks revocation even for a duplicate request', async () => {
    const app = await setup()
    assert.ok((await app.bridge.execute(app.request)).ok)
    app.approvals.clear()
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(app.calls.read, 1)
  })
  it('keeps a failed tool attempt and its budget facts without blind replay', async () => {
    const app = await setup({ mode: 'tool-failure' })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(result.stepExecuted, true)
    assert.equal(result.evidence?.tools[0].ok, false)
    assert.equal(result.deterministicValidation, 'FAIL')
    assert.strictEqual(await app.bridge.execute(app.request), result)
    assert.equal(app.calls.read, 1)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
  })
  it('releases definitive model failure reservation and does not retry it', async () => {
    const app = await setup({ mode: 'model-failure' })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(app.calls.read, 0)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations[0].state, 'RELEASED')
    assert.equal(ledger.consumed.provider_attempts, 0)
    assert.strictEqual(await app.bridge.execute(app.request), result)
    assert.equal(app.provider.calls().length, 1)
  })
  it('leaves unsupported criterion semantics INCONCLUSIVE instead of asserting PASS', async () => {
    const app = await setup({ unknownCriterion: true })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.stepExecuted, true)
    assert.equal(result.deterministicValidation, 'INCONCLUSIVE')
    assert.equal(result.ok, false)
    assert.equal(result.checkpointApproved, false)
  })
  it('bounds one plan step to one model round when configured, without executing later steps', async () => {
    const app = await setup({ noCheckpoint: true })
    const bridge = new ExecutorSingleStepBridge(app.handoffBridge, app.router, { maxModelRounds: 1, maxToolCalls: 1 })
    const result = await bridge.execute(app.request)
    assert.equal(result.stepExecuted, true)
    assert.equal(app.provider.calls().length, 1)
    assert.equal(app.calls.read, 1)
    assert.equal(app.calls.list, 0)
    assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT')
  })
  it('does not downgrade full Handoff acceptance to successful single-step evidence', async () => {
    const app = await setup({ laterAcceptance: true })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.stepExecuted, true)
    assert.equal(result.evidenceComplete, true)
    assert.equal(result.deterministicValidation, 'FAIL')
    assert.equal(result.ok, false)
    assert.equal(app.calls.list, 0)
    assert.ok(result.checkpoints[0].validation?.assertion_results.some(item => item.criterion_id === 'task-later' && item.status === 'FAIL'))
  })
  it('rechecks approval immediately before the tool body after a model response', async () => {
    const app = await setup({ revokeDuringModel: true })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(app.provider.calls().length, 1)
    assert.equal(app.calls.read, 0)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.input_tokens, 3)
  })
  it('keeps missing model usage estimated and marks mock request telemetry unavailable', async () => {
    const app = await setup({ noUsage: true })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.stepExecuted, true)
    assert.deepEqual(result.evidence?.requests, [])
    assert.equal(result.evidenceComplete, false)
    assert.equal(result.ok, false)
    assert.equal(result.evidence?.budgetReservations.filter(item => item.operation.kind === 'MODEL_REQUEST').every(item => item.accounting_quality === 'ESTIMATED'), true)
  })
  it('conservatively settles ambiguous model failure and never blindly retries', async () => {
    const app = await setup({ ambiguousModelFailure: true })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(app.calls.read, 0)
    const reservation = (await app.domain.budget.getLedgerSnapshot()).reservations[0]
    assert.equal(reservation.state, 'COMMITTED')
    assert.equal(reservation.accounting_quality, 'ESTIMATED')
    assert.strictEqual(await app.bridge.execute(app.request), result)
    assert.equal(app.provider.calls().length, 1)
  })
  it('verifies evidence digest and preserves settled reservation details for independent readers', async () => {
    const app = await setup()
    const result = await app.bridge.execute(app.request)
    assert.ok(result.evidence)
    const { evidenceDigest, ...core } = result.evidence
    assert.equal(evidenceDigest, sha256Canonical(core))
    assert.equal(result.evidence.budgetReservations.length, 3)
    assert.ok(result.evidence.budgetReservations.every(item => item.state === 'COMMITTED'))
    assert.equal(result.evidence.requests.every(request => request.physical_attempts.length === 1), true)
    assert.ok(Object.isFrozen(result.evidence.budgetReservations))
  })
})
