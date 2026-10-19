import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint, summarizeToolExecutionFacts, type SingleStepEvidence, type SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'
import { createCheckpointDecision, type ExecutionDomain } from '../src/runtime/execution-domain/index.js'
import { workflowFixture } from './controlled-workflow-coordinator-fixture.js'
import { setup, NOW } from './executor-single-step-fixture.js'
import { trustedLookup } from './trusted-authorization-fixture.js'

type App = Awaited<ReturnType<typeof setup>>
type Observable = { domain: ExecutionDomain; provider: { calls(): readonly unknown[] }; calls: unknown }
type WorkflowApp = Awaited<ReturnType<typeof workflowFixture>>

async function facts(app: Observable) {
  return structuredClone({ status: app.domain.status, record: app.domain.record,
    sends: app.provider.calls().length, tools: app.calls, ledger: await app.domain.budget.getLedgerSnapshot(),
    trace: app.domain.trace.read(), traceHealth: app.domain.trace.health() })
}

function assertFact(result: SingleStepResult, fact: SingleStepResult['executionFact'], outcome: SingleStepResult['executionOutcome']) {
  assert.equal(result.executionFact, fact)
  assert.equal(result.executionOutcome, outcome)
  assert.equal(result.stepExecuted, fact === 'EXECUTED', 'boolean reports confirmed body entry, including unknown outcomes')
}

function assertToolFact(result: SingleStepResult, outcome: 'RETURNED' | 'UNKNOWN') {
  assertFact(result, 'EXECUTED', outcome)
  assert.ok(result.evidence)
  assert.equal(result.evidence.tools.length, 1)
  const tool = result.evidence.tools[0]
  assert.equal(tool.executionFact, 'EXECUTED')
  assert.equal(tool.executionOutcome, outcome)
  assert.equal(tool.outputDigest, sha256Canonical(tool.output))
  const { evidenceDigest, ...core } = result.evidence
  assert.equal(evidenceDigest, sha256Canonical(core))
  return tool
}

async function replayUnchanged(app: App, result: SingleStepResult) {
  const before = await facts(app)
  const checkpoint = getSingleStepCheckpoint(result, app.domain, 'checkpoint-step-final')
  for (let query = 0; query < 3; query++) {
    const replay = await app.bridge.execute(app.request)
    assert.strictEqual(replay, result)
    assert.strictEqual(replay.evidence, result.evidence)
    assert.strictEqual(getSingleStepCheckpoint(replay, app.domain, 'checkpoint-step-final'), checkpoint)
    assert.equal(replay.executionFact, result.executionFact)
    assert.equal(replay.executionOutcome, result.executionOutcome)
  }
  assert.deepEqual(await facts(app), before)
}

async function pending(app: WorkflowApp, stepId: 'A' | 'B') {
  const current = await app.coordinator.run()
  assert.equal(current.status, 'reviewing_step')
  assert.equal(current.pending?.phase, 'STEP_LOCAL')
  assert.equal(current.pending?.stepId, stepId)
  assert.ok(current.pending)
  assertToolFact(current.pending.result, 'RETURNED')
  return current.pending
}

describe('ExecutorSingleStepBridge trusted execution facts', () => {
  it('purely maps a nonempty confirmed pre-body rejection entry to definite nonexecution', () => {
    // Fixed-data contract only; this does not run or verify any restricted dispatch scenario.
    const tools: SingleStepEvidence['tools'] = [{ callId: 'mapping-not-entered', name: 'memory_mapping_tool',
      ok: false, output: 'DECLINED_BEFORE_BODY', outputDigest: sha256Canonical('DECLINED_BEFORE_BODY'),
      executionFact: 'NOT_EXECUTED', executionOutcome: 'NOT_STARTED' }]
    assert.equal(tools.length, 1)
    assert.deepEqual(summarizeToolExecutionFacts(tools), {
      stepExecuted: false, executionFact: 'NOT_EXECUTED', executionOutcome: 'NOT_STARTED',
    })
  })

  it('purely preserves an unknown fact instead of treating a false confirmation boolean as nonexecution', () => {
    const tools: SingleStepEvidence['tools'] = [{ callId: 'mapping-unknown', name: 'memory_mapping_tool',
      ok: false, output: 'NO_TRUSTED_ENTRY_RECEIPT', outputDigest: sha256Canonical('NO_TRUSTED_ENTRY_RECEIPT'),
      executionFact: 'UNKNOWN', executionOutcome: 'UNKNOWN' }]
    assert.deepEqual(summarizeToolExecutionFacts(tools), {
      stepExecuted: false, executionFact: 'UNKNOWN', executionOutcome: 'UNKNOWN',
    })
    assert.notEqual(summarizeToolExecutionFacts(tools).executionFact, 'NOT_EXECUTED')
  })

  it('reports definite nonexecution when ordinary initial approval is missing', async () => {
    const app = await setup()
    app.approvals.clear()
    const before = await facts(app)
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assertFact(result, 'NOT_EXECUTED', 'NOT_STARTED')
    assert.equal(result.evidence, undefined)
    assert.equal(result.checkpointApproved, false)
    assert.deepEqual(result.checkpoints, [])
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read + app.calls.list, 0)
    assert.deepEqual(await facts(app), before)
  })

  it('issues execution facts from a successful memory tool and binds them to evidence and trace', async () => {
    const app = await setup()
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, true)
    const tool = assertToolFact(result, 'RETURNED')
    assert.equal(tool.ok, true)
    assert.equal(tool.output, 'MEMORY_VALUE_42')
    assert.equal(app.calls.read, 1)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
    assert.equal(result.checkpointApproved, false)
    assert.ok(result.evidence?.traceEventIds.length)
    assert.ok(app.domain.trace.read().some(event => event.event_type === 'TOOL_COMPLETED'
      && event.tool_call_id === tool.callId && result.evidence?.traceEventIds.includes(event.event_id)))
    await replayUnchanged(app, result)
  })

  it('keeps an ordinary returned failure distinct from a pre-body rejection', async () => {
    const app = await setup({ mode: 'tool-failure' })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    const tool = assertToolFact(result, 'RETURNED')
    assert.equal(tool.ok, false)
    assert.equal(tool.output, 'FILE_RESOURCE_EXECUTION_FAILED')
    assert.equal(tool.output.includes('MEMORY_TOOL_FAILED'), false)
    assert.equal(app.calls.read, 1)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
    assert.equal(result.deterministicValidation, 'FAIL')
    assert.equal(result.checkpointApproved, false)
    await replayUnchanged(app, result)
  })

  it('retains confirmed entry and unknown outcome after an ordinary tool body exception', async () => {
    const app = await setup({ toolRun: async () => { throw new Error('MEMORY_BODY_OUTCOME_UNKNOWN') } })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    const tool = assertToolFact(result, 'UNKNOWN')
    assert.equal(tool.ok, false)
    assert.equal(tool.output, 'FILE_RESOURCE_EXECUTION_FAILED')
    assert.equal(tool.output.includes('MEMORY_BODY_OUTCOME_UNKNOWN'), false)
    assert.equal(result.evidenceComplete, false)
    assert.notEqual(result.deterministicValidation, 'PASS')
    assert.equal(result.checkpointApproved, false)
    assert.equal(app.calls.read, 1)
    assert.equal(app.calls.list, 0)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
    const control = new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(new Map()), () => new Date(NOW))
    assert.throws(() => control.binding({ ...app.request, result, checkpointId: 'checkpoint-step-final' }),
      /INDEPENDENT_STEP_EVIDENCE_REQUIRED/)
    await replayUnchanged(app, result)
    const before = await facts(app)
    const retry = await app.bridge.execute({ ...app.request, attemptId: 'unsafe-unknown-auto-retry' })
    assert.equal(retry.ok, false)
    assert.equal(retry.evidence, undefined)
    assert.deepEqual(await facts(app), before)
  })

  it('rejects a second scripted tool call after an unknown body outcome even when call and round limits allow it', async () => {
    const app = await setup({ toolRun: async () => { throw new Error('MEMORY_BODY_OUTCOME_UNKNOWN') } })
    const requestModel = app.provider.request.bind(app.provider)
    app.provider.request = async request => {
      const response = await requestModel(request)
      if (app.provider.calls().length === 2) return { ...response, type: 'tool_calls',
        calls: [{ id: 'unsafe-model-tool-retry', toolName: 'read_file',
          input: { path: 'test/fixtures/supervisor-contract-v1/valid_identity.json' } }] }
      return response
    }
    // The UNKNOWN gate must reject the proposed retry independently of ordinary call/round caps.
    const bridge = new ExecutorSingleStepBridge(app.handoffBridge, app.router, { maxModelRounds: 3, maxToolCalls: 2 })
    let result: SingleStepResult
    try { result = await bridge.execute(app.request) }
    finally { app.provider.request = requestModel }
    assert.equal(result.ok, false)
    assert.equal(result.code, 'STEP_TOOL_OUTCOME_UNKNOWN_DO_NOT_REPLAY')
    const tool = assertToolFact(result, 'UNKNOWN')
    assert.equal(tool.ok, false)
    assert.equal(result.evidenceComplete, false)
    assert.equal(result.checkpointApproved, false)
    assert.equal(app.provider.calls().length, 2)
    assert.equal(app.calls.read, 1)
    assert.equal(app.calls.list, 0)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.tool_calls, 1)
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.equal(ledger.reservations.filter(item => item.operation.kind === 'TOOL_CALL').length, 1)
    const before = await facts(app)
    for (let query = 0; query < 3; query++) assert.strictEqual(await bridge.execute(app.request), result)
    assert.deepEqual(await facts(app), before)
  })

  it('blocks the next call in the same ordinary model batch after the first body outcome becomes unknown', async () => {
    const app = await setup({ toolRun: async () => { throw new Error('MEMORY_BATCH_BODY_OUTCOME_UNKNOWN') } })
    const requestModel = app.provider.request.bind(app.provider)
    app.provider.request = async request => {
      const response = await requestModel(request)
      if (app.provider.calls().length === 1) return { ...response, type: 'tool_calls', calls: [
        { id: 'ordinary-batch-first', toolName: 'read_file',
          input: { path: 'test/fixtures/supervisor-contract-v1/valid_identity.json' } },
        { id: 'ordinary-batch-must-not-enter', toolName: 'read_file',
          input: { path: 'test/fixtures/supervisor-contract-v1/valid_identity.json' } },
      ] }
      return response
    }
    const bridge = new ExecutorSingleStepBridge(app.handoffBridge, app.router, { maxModelRounds: 3, maxToolCalls: 2 })
    let result: SingleStepResult
    try { result = await bridge.execute(app.request) }
    finally { app.provider.request = requestModel }
    assert.equal(result.ok, false)
    assert.equal(result.code, 'STEP_TOOL_OUTCOME_UNKNOWN_DO_NOT_REPLAY')
    const tool = assertToolFact(result, 'UNKNOWN')
    assert.equal(tool.callId, 'ordinary-batch-first')
    assert.equal(tool.ok, false)
    assert.equal(result.evidenceComplete, false)
    assert.equal(result.checkpointApproved, false)
    assert.equal(Object.isFrozen(result), true)
    assert.equal(Object.isFrozen(result.evidence), true)
    assert.equal(Object.isFrozen(tool), true)
    assert.equal(app.calls.read, 1, 'the second body must not enter after an unknown first body outcome')
    assert.equal(app.calls.list, 0)
    assert.equal(app.provider.calls().length, 1)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.tool_calls, 1)
    assert.equal(ledger.reservations.filter(item => item.operation.kind === 'TOOL_CALL').length, 1)
    assert.equal(ledger.consumed.provider_attempts, 1)
    const before = await facts(app)
    const checkpoint = getSingleStepCheckpoint(result, app.domain, 'checkpoint-step-final')
    for (let query = 0; query < 3; query++) {
      const replay = await bridge.execute(app.request)
      assert.strictEqual(replay, result)
      assert.strictEqual(replay.evidence, result.evidence)
      assert.strictEqual(getSingleStepCheckpoint(replay, app.domain, 'checkpoint-step-final'), checkpoint)
    }
    assert.deepEqual(await facts(app), before)
  })

  it('preserves known entry and partial evidence if ordinary evidence snapshot capture fails', async () => {
    let failCapture = false
    const app = await setup({ toolRun: async () => {
      failCapture = true
      return { ok: true, output: 'MEMORY_OPERATION_ALREADY_RETURNED' }
    } })
    const readLedger = app.domain.budget.getLedgerSnapshot.bind(app.domain.budget)
    app.domain.budget.getLedgerSnapshot = async () => {
      if (failCapture) throw new Error('OFFLINE_EVIDENCE_SNAPSHOT_UNAVAILABLE')
      return readLedger()
    }
    let result: SingleStepResult
    try { result = await app.bridge.execute(app.request) }
    finally { app.domain.budget.getLedgerSnapshot = readLedger }
    assert.equal(result.ok, false)
    assert.equal(result.code, 'STEP_OUTCOME_UNKNOWN_DO_NOT_REPLAY')
    assertFact(result, 'EXECUTED', 'UNKNOWN')
    assert.equal(result.evidenceComplete, false)
    assert.equal(result.deterministicValidation, 'INCONCLUSIVE')
    assert.equal(result.checkpointApproved, false)
    assert.deepEqual(result.checkpoints, [])
    assert.ok(result.evidence)
    assert.equal(result.evidence.captureStatus, 'PARTIAL')
    assert.equal(result.evidence.tools[0].executionFact, 'EXECUTED')
    assert.equal(result.evidence.tools[0].executionOutcome, 'RETURNED')
    assert.equal(result.evidence.tools[0].output, 'MEMORY_OPERATION_ALREADY_RETURNED')
    assert.equal(result.evidence.attemptId, app.request.attemptId)
    assert.equal(result.evidence.planDigest, app.candidate.planDigest)
    assert.equal(result.evidence.traceEventIds.every(id => app.domain.trace.read().some(event => event.event_id === id)), true)
    const { evidenceDigest, ...core } = result.evidence
    assert.equal(evidenceDigest, sha256Canonical(core))
    assert.equal(app.calls.read, 1)
    assert.equal((await readLedger()).consumed.tool_calls, 1)
    await replayUnchanged(app, result)
    const before = await facts(app)
    assert.equal((await app.bridge.execute({ ...app.request, attemptId: 'unsafe-partial-evidence-retry' })).ok, false)
    assert.deepEqual(await facts(app), before)
  })

  it('does not accept JSON execution fields supplied by a tool as trusted provenance', async () => {
    const supplied = { ok: true, output: 'MEMORY_VALUE_42', executionFact: 'NOT_EXECUTED',
      executionOutcome: 'NOT_STARTED', stepExecuted: false,
      receipt: { callId: 'forged-call', executionFact: 'NOT_EXECUTED', executionOutcome: 'NOT_STARTED' } }
    const app = await setup({ toolRun: async () => supplied })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, true)
    const tool = assertToolFact(result, 'RETURNED')
    assert.equal(tool.callId, 'call-offline-1')
    assert.equal(Reflect.has(tool, 'receipt'), false)
    supplied.executionFact = 'UNKNOWN'
    supplied.executionOutcome = 'UNKNOWN'
    supplied.output = 'MUTATED_TOOL_ALIAS'
    assert.equal(tool.output, 'MEMORY_VALUE_42')
    assert.equal(Object.isFrozen(result), true)
    assert.equal(Object.isFrozen(tool), true)
    assert.equal(Reflect.set(result, 'executionFact', 'NOT_EXECUTED'), false)
    assert.equal(Reflect.set(tool, 'executionOutcome', 'UNKNOWN'), false)
    await replayUnchanged(app, result)
  })

  it('preserves entry and the returned result when an already entered memory tool cancels the Domain', async () => {
    const app: App = await setup({ toolRun: async () => {
      await app.domain.cancel()
      return { ok: true, output: 'RETURNED_AFTER_IN_BODY_CANCEL' }
    } })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(app.domain.status, 'CANCELLED')
    const tool = assertToolFact(result, 'RETURNED')
    assert.equal(tool.output, 'RETURNED_AFTER_IN_BODY_CANCEL')
    assert.equal(tool.ok, true)
    assert.equal(app.calls.read, 1)
    assert.equal(app.provider.calls().length, 1)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
    await replayUnchanged(app, result)
  })

  it('retains confirmed execution when local workflow validation fails and never starts B', async () => {
    const app = await workflowFixture({ validatorFail: 'A' })
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    const result = failed.steps[0].result
    assert.ok(result)
    assertToolFact(result, 'RETURNED')
    assert.equal(result.deterministicValidation, 'FAIL')
    assert.equal(result.evidence?.validationScope, 'STEP_LOCAL')
    assert.equal(app.calls.A, 1)
    assert.equal(app.calls.B, 0)
    const before = await facts(app)
    assert.strictEqual(await app.bridge.execute(app.request('A')), result)
    assert.strictEqual(app.coordinator.readCurrent().steps[0].result, result)
    assert.deepEqual(await facts(app), before)
  })

  it('blocks B after an ordinary A body exception and retains the entire unknown attempt during workflow replay', async () => {
    const app = await workflowFixture({ beforeTool: async stepId => {
      if (stepId === 'A') throw new Error('WORKFLOW_MEMORY_BODY_OUTCOME_UNKNOWN')
    } })
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    assert.equal(failed.completions.length, 0)
    assert.equal(failed.finalResult, undefined)
    const original = failed.steps[0].result
    assert.ok(original)
    const tool = assertToolFact(original, 'UNKNOWN')
    assert.equal(tool.ok, false)
    assert.equal(original.ok, false)
    assert.equal(original.evidenceComplete, false)
    assert.notEqual(original.deterministicValidation, 'PASS')
    assert.equal(original.evidence?.attemptId, 'workflow-attempt-A')
    assert.equal(original.evidence?.planDigest, app.candidate.planDigest)
    assert.equal(original.checkpointApproved, false)
    assert.equal(failed.steps[1].result, undefined)
    assert.equal(app.calls.A, 1)
    assert.equal(app.calls.B, 0)
    assert.deepEqual(app.calls.order, ['A'])
    assert.equal(app.requests.length, 2, 'unknown A outcome permits only the existing bounded summary request')
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
    const before = await facts(app)
    const controls = structuredClone([...app.records.entries()])
    const checkpoints = original.checkpoints.map(item => app.checkpoint(original, item.id))
    for (let query = 0; query < 3; query++) {
      const replay = await app.bridge.execute(app.request('A'))
      assert.strictEqual(replay, original)
      assert.strictEqual(replay.evidence, original.evidence)
      replay.checkpoints.forEach((item, index) => assert.strictEqual(app.checkpoint(replay, item.id), checkpoints[index]))
      assert.deepEqual(await app.coordinator.run(), failed)
    }
    const retry = await app.bridge.execute(app.request('A', { attemptId: 'unsafe-workflow-unknown-retry' }))
    const B = await app.bridge.execute(app.request('B'))
    assert.equal(retry.ok, false)
    assert.equal(retry.evidence, undefined)
    assert.equal(B.ok, false)
    assert.equal(B.evidence, undefined)
    assert.deepEqual([...app.records.entries()], controls)
    assert.deepEqual(await facts(app), before)
  })

  it('keeps successful tool facts after an independently recorded Checkpoint rejection', async () => {
    const app = await setup({ laterAcceptance: true })
    const result = await app.bridge.execute(app.request)
    assertToolFact(result, 'RETURNED')
    assert.equal(result.deterministicValidation, 'FAIL')
    const records = new Map<string, TrustedCheckpointControlRecord>()
    const control = new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(records), () => new Date(NOW))
    const request = { ...app.request, result, checkpointId: 'checkpoint-step-final', decisionRef: 'fact-reject-checkpoint' }
    const binding = control.binding(request)
    records.set(request.decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: NOW, expiresAt: '2026-10-14T01:00:00Z',
      decision: createCheckpointDecision({ decision_id: request.decisionRef, checkpoint_id: request.checkpointId,
        validation_id: binding.validationId, decision: 'REJECT_RETRY', decided_by: app.candidate.handoff.source_agent_id,
        reason_code: 'MEMORY_FINAL_CRITERIA_NOT_MET', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }) })
    const before = { tools: structuredClone(app.calls), sends: app.provider.calls().length,
      ledger: await app.domain.budget.getLedgerSnapshot() }
    const decision = await control.apply(request)
    assert.equal(decision.ok, true)
    assert.equal(decision.controlDecisionAccepted, true)
    assert.equal(decision.checkpointApproved, false)
    assert.equal(getSingleStepCheckpoint(result, app.domain, request.checkpointId)?.status, 'REJECTED')
    assertToolFact(result, 'RETURNED')
    assert.deepEqual(app.calls, before.tools)
    assert.equal(app.provider.calls().length, before.sends)
    assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), before.ledger)
    await replayUnchanged(app, result)
  })

  it('keeps both executed local steps when task-final validation fails', async () => {
    const app = await workflowFixture({ finalFail: true })
    const A = await pending(app, 'A')
    await app.approve(A.result, A.checkpointId)
    const B = await pending(app, 'B')
    await app.approve(B.result, B.checkpointId)
    const failed = await app.coordinator.run()
    assert.equal(failed.status, 'failed')
    assert.equal(failed.finalTaskApproved, false)
    assert.equal(failed.finalResult?.deterministicValidation, 'FAIL')
    assert.equal(failed.finalResult?.evidence?.validationScope, 'TASK_FINAL')
    assert.ok(failed.finalResult)
    assertFact(failed.finalResult, 'EXECUTED', 'RETURNED')
    assert.equal(failed.finalResult.evidence?.tools.length, 2)
    assert.equal(failed.completions.length, 2)
    assert.deepEqual(app.calls.order, ['A', 'B'])
    const before = await facts(app)
    const historical = app.coordinator.readCurrent()
    for (let query = 0; query < 3; query++) {
      assert.strictEqual(await app.bridge.execute(app.request('A')), A.result)
      assert.strictEqual(await app.bridge.execute(app.request('B', { dependencyCompletions: [failed.completions[0]] })), B.result)
      assert.deepEqual(await app.coordinator.run(), historical)
    }
    assert.deepEqual(await facts(app), before)
  })

  it('retains trusted dependency progression and all approval records after successful terminal replay', async () => {
    const app = await workflowFixture()
    const A = await pending(app, 'A')
    assert.equal(app.calls.B, 0)
    assert.equal(app.coordinator.readCurrent().completions.length, 0)
    await app.approve(A.result, A.checkpointId)
    const B = await pending(app, 'B')
    const completion = app.coordinator.readCurrent().completions[0]
    assert.ok(completion)
    assert.equal(completion.evidenceDigest, A.result.evidence?.evidenceDigest)
    assert.deepEqual(app.calls.consumedRefs, [completion.completionId])
    await app.approve(B.result, B.checkpointId)
    const final = await app.coordinator.run()
    assert.equal(final.pending?.phase, 'TASK_FINAL')
    assert.ok(final.pending)
    await app.approve(final.pending.result, final.pending.checkpointId)
    const completed = await app.coordinator.run()
    assert.equal(completed.status, 'completed')
    assert.equal(completed.finalTaskApproved, true)
    const before = await facts(app)
    const controls = structuredClone([...app.records.entries()])
    for (let query = 0; query < 3; query++) {
      assert.strictEqual(await app.bridge.execute(app.request('A')), A.result)
      assert.strictEqual(await app.bridge.execute(app.request('B', { dependencyCompletions: [completion] })), B.result)
      assert.deepEqual(await app.coordinator.run(), completed)
    }
    assert.deepEqual([...app.records.entries()], controls)
    assert.deepEqual(await facts(app), before)
  })

  for (const identity of ['attempt', 'task', 'revision'] as const) {
    it(`does not expose frozen execution facts through another ${identity}`, async () => {
      const app = await workflowFixture()
      const A = await pending(app, 'A')
      const other = identity === 'attempt' ? undefined : await workflowFixture(identity === 'task'
        ? { taskId: 'other-execution-fact-task' } : { revision: 2 })
      const request = identity === 'attempt' ? app.request('A', { attemptId: 'other-fact-attempt' })
        : app.request('A', { candidate: other!.candidate, domain: other!.domain })
      const before = await facts(app)
      const foreignBefore = other ? await facts(other) : undefined
      const denied = await app.bridge.execute(request)
      assert.equal(denied.ok, false)
      assertFact(denied, 'NOT_EXECUTED', 'NOT_STARTED')
      assert.equal(denied.evidence, undefined)
      assert.deepEqual(denied.checkpoints, [])
      assert.strictEqual(await app.bridge.execute(app.request('A')), A.result)
      assert.deepEqual(await facts(app), before)
      if (other) assert.deepEqual(await facts(other), foreignBefore)
    })
  }
})
