import { trustedLookup } from './trusted-authorization-fixture.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setup, NOW } from './executor-single-step-fixture.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge, type SupervisorHandoffBridgeOptions } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { AuthorizationConsistencyError } from '../src/multi-agent/trusted-authorization-lookup.js'
import { CheckpointControlDecisionBridge } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createScopedModelSession, FileResourceScope, createCheckpointDecision, ProviderRegistry,
  ExplicitModelRouter, createProviderConfiguration, createOpenAICompatibleProvider, CheckpointRuntime } from '../src/runtime/index.js'
import type { AgentStep } from '../src/types.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
type App = Awaited<ReturnType<typeof setup>>
async function executionFacts(app: App) {
  return { ledger: await app.domain.budget.getLedgerSnapshot(), trace: app.domain.trace.read(),
    providerCalls: app.provider.calls(), tools: { ...app.calls }, status: app.domain.status }
}
async function boundBridge(app: App, options: Partial<SupervisorHandoffBridgeOptions> = {}) {
  const authorization = new SupervisorHandoffBridge({ ...app.handoffOptions, ...options })
  const candidate = await authorization.createCandidate(app.proposal, { handoffId: app.candidate.handoff.handoff_id,
    assignmentId: app.candidate.handoff.assignment_id })
  assert.ok(candidate.ok)
  return { authorization, bridge: new ExecutorSingleStepBridge(authorization, app.router),
    request: { ...app.request, candidate: candidate.candidate } }
}
function runDomain(app: App, maxSteps = 2, router = app.router) {
  const session = createScopedModelSession(app.domain.tools, tools => router.createModelAdapter(
    router.routeForAgent('executor'), app.domain.runtime.invocationIdentity, tools))
  return app.domain.runtime.runTurn({ model: session.model, tools: session.tools, cwd: process.cwd(), maxSteps,
    messages: [{ role: 'user', content: 'Offline lifecycle test' }] })
}
async function approve(app: App, result: Awaited<ReturnType<App['bridge']['execute']>>) {
  const request = { domain: app.domain, candidate: app.candidate, result, approvalRef: app.request.approvalRef,
    checkpointId: 'checkpoint-step-final', decisionRef: 'decision-lifecycle' }
  const binding = new CheckpointControlDecisionBridge(app.handoffBridge, async () => undefined).binding(request)
  const record = { binding, source: 'OFFLINE_CONTROL_FIXTURE' as const, role: 'supervisor' as const, revoked: false as const,
    issuedAt: NOW, expiresAt: '2026-10-14T01:00:00Z',
    decision: createCheckpointDecision({ decision_id: request.decisionRef, checkpoint_id: request.checkpointId,
      validation_id: binding.validationId, decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
      reason_code: 'OFFLINE_LIFECYCLE_APPROVAL', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }) }
  return new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(new Map([[request.decisionRef, record]])), () => new Date(NOW)).apply(request)
}

describe('ExecutionDomain lifecycle dispatch guards', () => {
  for (const transition of ['cancel', 'block', 'fail'] as const) {
    it(`blocks tools when ${transition} occurs during an already dispatched model request`, async () => {
      const app = await setup()
      const entered = deferred(); const release = deferred()
      const original = app.provider.request.bind(app.provider)
      app.provider.request = async request => {
        const response = await original(request)
        entered.resolve()
        await release.promise
        return response
      }
      const execution = app.bridge.execute(app.request)
      await entered.promise
      await app.domain[transition]()
      release.resolve()
      const result = await execution
      assert.equal(app.calls.read, 0)
      assert.equal(app.provider.calls().length, 1)
      assert.equal(result.ok, false)
      assert.equal(result.checkpointApproved, false)
      assert.equal(result.code, 'EXECUTION_DOMAIN_STATE_FAILURE')
      assert.equal(result.deterministicValidation, 'NOT_RUN')
      assert.deepEqual(result.checkpoints, [])
      assert.equal(app.domain.status, { cancel: 'CANCELLED', block: 'BLOCKED', fail: 'FAILED' }[transition])
      const ledger = await app.domain.budget.getLedgerSnapshot()
      const model = ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!
      assert.equal(model.state, 'COMMITTED')
      assert.equal(model.accounting_quality, 'ACTUAL')
      assert.equal(model.actual?.input_tokens, 3)
      assert.equal(model.actual?.output_tokens, 4)
      assert.equal(result.evidence?.requests[0].logical_request_id, 'logical-offline-1')
      assert.equal(app.domain.trace.read().some(event => event.event_type === 'RUN_COMPLETED' && event.status === 'SUCCEEDED'), false)
      assert.strictEqual(await app.bridge.execute(app.request), result)
      const facts = await executionFacts(app)
      assert.strictEqual(await new ExecutorSingleStepBridge(app.handoffBridge, app.router).execute(app.request), result)
      assert.deepEqual(await executionFacts(app), facts)
      assert.equal(app.provider.calls().length, 1)
    })
  }
  it('retains ESTIMATED consumption for a dispatched response without Usage after cancellation', async () => {
    const app = await setup({ noUsage: true })
    const entered = deferred(); const release = deferred()
    const original = app.provider.request.bind(app.provider)
    app.provider.request = async request => { const response = await original(request); entered.resolve(); await release.promise; return response }
    const execution = app.bridge.execute(app.request)
    await entered.promise; await app.domain.cancel(); release.resolve()
    const result = await execution
    assert.equal(result.ok, false); assert.equal(app.calls.read, 0)
    const reservation = (await app.domain.budget.getLedgerSnapshot()).reservations[0]
    assert.equal(reservation.state, 'COMMITTED'); assert.equal(reservation.accounting_quality, 'ESTIMATED')
    assert.equal(reservation.actual?.provider_attempts, 1)
  })
  for (const state of ['ADMITTED', 'FAILED', 'CANCELLED', 'BLOCKED', 'COMPLETED'] as const) {
    it(`rejects direct domain Runtime and scoped tools in ${state} without new side effects`, async () => {
      const app = await setup({ noCheckpoint: true })
      if (state !== 'ADMITTED') {
        await app.domain.start()
        if (state === 'COMPLETED') await app.domain.complete()
        else if (state === 'FAILED') await app.domain.fail()
        else if (state === 'CANCELLED') await app.domain.cancel()
        else await app.domain.block()
      }
      const ledger = await app.domain.budget.getLedgerSnapshot()
      await assert.rejects(runDomain(app), /ExecutionDomain/)
      await assert.rejects(app.domain.tools.execute('read_file', { path: 'unused' }, { cwd: '.' }), /ExecutionDomain/)
      assert.equal(app.provider.calls().length, 0); assert.equal(app.calls.read, 0)
      assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), ledger)
    })
  }
  it('releases an unsent model reservation when cancelled during its asynchronous reserve', async () => {
    const app = await setup(); const entered = deferred(); const release = deferred()
    const original = app.domain.budget.reserve.bind(app.domain.budget)
    app.domain.budget.reserve = async (...args) => {
      const receipt = await original(...args)
      if (args[0].kind === 'MODEL_REQUEST') { entered.resolve(); await release.promise }
      return receipt
    }
    const execution = app.bridge.execute(app.request)
    await entered.promise; await app.domain.cancel(); release.resolve()
    const result = await execution
    assert.equal(result.ok, false); assert.equal(app.provider.calls().length, 0); assert.equal(app.calls.read, 0)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    const model = ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!
    assert.equal(model.state, 'RELEASED'); assert.equal(ledger.consumed.provider_attempts, 0)
    assert.equal(ledger.consumed.input_tokens, 0); assert.equal(ledger.reserved.output_tokens, 0)
  })
  it('releases an unstarted tool reservation when cancelled during its asynchronous reserve', async () => {
    const app = await setup(); const entered = deferred(); const release = deferred()
    const original = app.domain.budget.reserve.bind(app.domain.budget)
    app.domain.budget.reserve = async (...args) => {
      const receipt = await original(...args)
      if (args[0].kind === 'TOOL_CALL') { entered.resolve(); await release.promise }
      return receipt
    }
    const execution = app.bridge.execute(app.request)
    await entered.promise; await app.domain.cancel(); release.resolve()
    const result = await execution
    assert.equal(result.ok, false); assert.equal(app.calls.read, 0); assert.equal(app.provider.calls().length, 1)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations.find(item => item.operation.kind === 'TOOL_CALL')?.state, 'RELEASED')
    assert.equal(ledger.consumed.tool_calls, 0); assert.equal(ledger.consumed.input_tokens, 3)
  })
  it('checks lifecycle after the asynchronous remaining-budget read and releases the unsent request', async () => {
    const app = await setup(); await app.domain.start()
    const entered = deferred(); const release = deferred()
    const original = app.domain.budget.remaining.bind(app.domain.budget)
    app.domain.budget.remaining = async () => { const value = await original(); entered.resolve(); await release.promise; return value }
    const execution = runDomain(app)
    const rejection = assert.rejects(execution)
    await entered.promise; await app.domain.cancel(); release.resolve(); await rejection
    assert.equal(app.provider.calls().length, 0); assert.equal(app.calls.read, 0)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations[0].state, 'RELEASED'); assert.equal(ledger.consumed.provider_attempts, 0)
  })
  it('checks lifecycle after an awaited pre-request hook without acquiring a model reservation', async () => {
    const app = await setup(); await app.domain.start()
    const entered = deferred(); const release = deferred()
    const session = createScopedModelSession(app.domain.tools, tools => app.router.createModelAdapter(
      app.router.routeForAgent('executor'), app.domain.runtime.invocationIdentity, tools))
    const execution = app.domain.runtime.runTurn({ model: session.model, tools: session.tools, cwd: process.cwd(), maxSteps: 2,
      messages: [{ role: 'user', content: 'offline' }] }, { before_model_request: async () => { entered.resolve(); await release.promise } })
    const rejection = assert.rejects(execution, /CANCELLED/)
    await entered.promise; await app.domain.cancel(); release.resolve(); await rejection
    assert.equal(app.provider.calls().length, 0); assert.equal(app.calls.read, 0)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).reservations.length, 0)
  })
  it('isolates dispatch guards for two simultaneously active domains', async () => {
    const first = await setup(); const second = await setup()
    const entered = deferred(); const release = deferred()
    const original = first.domain.budget.reserve.bind(first.domain.budget)
    first.domain.budget.reserve = async (...args) => {
      const receipt = await original(...args)
      if (args[0].kind === 'MODEL_REQUEST') { entered.resolve(); await release.promise }
      return receipt
    }
    const firstExecution = first.bridge.execute(first.request)
    await entered.promise; await first.domain.cancel()
    const secondResult = await second.bridge.execute(second.request)
    release.resolve(); const firstResult = await firstExecution
    assert.equal(firstResult.ok, false); assert.equal(first.provider.calls().length, 0)
    assert.equal(secondResult.ok, true); assert.equal(second.calls.read, 1); assert.equal(second.provider.calls().length, 2)
  })
  it('checks the lifecycle again after asynchronous file resource authorization', async () => {
    const app = await setup(); const entered = deferred(); const release = deferred()
    const original = FileResourceScope.prototype.authorize
    let paused = false
    FileResourceScope.prototype.authorize = async function (...args) {
      const result = await original.apply(this, args)
      if (!paused && this.scope_id.startsWith('step-resource-') && app.domain.status === 'RUNNING') {
        paused = true; entered.resolve(); await release.promise
      }
      return result
    }
    try {
      const execution = app.bridge.execute(app.request)
      await entered.promise; await app.domain.cancel(); release.resolve()
      const result = await execution
      assert.equal(result.ok, false); assert.equal(app.calls.read, 0); assert.equal(app.provider.calls().length, 1)
      assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 0)
    } finally { FileResourceScope.prototype.authorize = original }
  })
  it('checks the lifecycle at physical fetch entry after a synchronous transport hook changes state', async () => {
    const app = await setup(); await app.domain.start()
    let sent = 0
    const metadata = app.provider.metadata()
    const provider = createOpenAICompatibleProvider(createProviderConfiguration({ provider_id: metadata.provider_id,
      type: 'openai-compatible', base_url: 'https://offline.invalid/v1', auth_reference: 'env:OFFLINE_LIFECYCLE_SENTINEL',
      models: [...metadata.models], options: { max_retries: 0 } }), {
      credentialResolver: () => 'OFFLINE_LIFECYCLE_SENTINEL',
      beforePhysicalAttempt: () => { void app.domain.cancel() },
      fetchImpl: async () => { sent++; throw new Error('Injected fetch must not be reached') },
    })
    const registry = new ProviderRegistry(); registry.registerProvider(provider)
    const router = new ExplicitModelRouter(registry, { executor: metadata.models[0].identity })
    await assert.rejects(runDomain(app, 1, router))
    assert.equal(sent, 0); assert.equal(app.domain.status, 'CANCELLED')
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations[0].state, 'RELEASED'); assert.equal(ledger.consumed.provider_attempts, 0)
  })
  it('cancellation after the first tool of a legal batch prevents the second tool body', async () => {
    const app: App = await setup({ mode: 'batch', toolRun: async () => { await app.domain.cancel(); return { ok: true, output: 'FIRST_MEMORY_EFFECT_RECORDED' } } })
    const bridge = new ExecutorSingleStepBridge(app.handoffBridge, app.router, { maxModelRounds: 2, maxToolCalls: 2 })
    const result = await bridge.execute(app.request)
    assert.equal(app.calls.read, 1); assert.equal(app.provider.calls().length, 1); assert.equal(result.ok, false)
    assert.equal(result.evidence?.tools.length, 1); assert.equal(result.evidence?.tools[0].output, 'FIRST_MEMORY_EFFECT_RECORDED')
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
    assert.equal(app.domain.trace.read().filter(event => event.event_type === 'TOOL_COMPLETED' && event.status === 'SUCCEEDED').length, 1)
    assert.equal(app.domain.trace.read().filter(event => event.event_type === 'TOOL_COMPLETED' && event.status === 'FAILED').length, 1)
    assert.equal(app.domain.status, 'CANCELLED')
  })
  it('keeps already started tool effects and settlement without validating cancelled completion or replaying', async () => {
    const entered = deferred(); const release = deferred()
    const app = await setup({ toolRun: async () => { entered.resolve(); await release.promise; return { ok: true, output: 'STARTED_MEMORY_EFFECT' } } })
    const bridge = new ExecutorSingleStepBridge(app.handoffBridge, app.router, { maxModelRounds: 1, maxToolCalls: 1 })
    const execution = bridge.execute(app.request)
    await entered.promise; assert.equal(app.calls.read, 1); await app.domain.cancel(); release.resolve()
    const result = await execution
    assert.equal(result.ok, false); assert.equal(result.runtimeCompleted, false); assert.equal(result.stepExecuted, true)
    assert.equal(result.deterministicValidation, 'NOT_RUN'); assert.equal(result.checkpointApproved, false)
    assert.equal(result.evidence?.tools[0].output, 'STARTED_MEMORY_EFFECT')
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.tool_calls, 1); assert.equal(ledger.consumed.input_tokens, 3)
    assert.equal(ledger.reservations.every(item => item.state === 'COMMITTED'), true)
    assert.strictEqual(await bridge.execute(app.request), result); assert.equal(app.calls.read, 1)
    const facts = await executionFacts(app)
    assert.strictEqual(await new ExecutorSingleStepBridge(app.handoffBridge, app.router,
      { maxModelRounds: 1, maxToolCalls: 1 }).execute(app.request), result)
    assert.deepEqual(await executionFacts(app), facts)
    assert.equal(app.domain.trace.read().some(event => event.event_type === 'TOOL_COMPLETED'), true)
  })
  it('rejects a follow-up model call when cancellation occurs during the post-response hook', async () => {
    const app = await setup(); await app.domain.start()
    const session = createScopedModelSession(app.domain.tools, tools => app.router.createModelAdapter(
      app.router.routeForAgent('executor'), app.domain.runtime.invocationIdentity, tools))
    await assert.rejects(app.domain.runtime.runTurn({ model: session.model, tools: session.tools,
      cwd: process.cwd(), maxSteps: 2, messages: [{ role: 'user', content: 'offline' }] }, {
      validate_model_step: async (_step: AgentStep) => { await app.domain.cancel() },
    }), /CANCELLED/)
    assert.equal(app.calls.read, 0); assert.equal(app.provider.calls().length, 1)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.input_tokens, 3)
  })
  it('cancellation during completed validation preserves its PASS fact and Barrier but cannot return successful completion', async () => {
    const app = await setup(); const entered = deferred(); const release = deferred()
    const original = CheckpointRuntime.prototype.validate
    CheckpointRuntime.prototype.validate = async function (...args) {
      const result = await original.apply(this, args)
      if (this.contract.execution_domain_id === app.domain.record.execution_domain_id) {
        entered.resolve(); await release.promise
      }
      return result
    }
    try {
      const execution = app.bridge.execute(app.request)
      await entered.promise; assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT')
      await app.domain.cancel(); release.resolve()
      const result = await execution
      assert.equal(result.ok, false); assert.equal(result.code, 'EXECUTION_DOMAIN_STATE_FAILURE')
      assert.equal(result.deterministicValidation, 'PASS')
      const checkpoint = getSingleStepCheckpoint(result, app.domain, 'checkpoint-step-final')!
      assert.equal(checkpoint.barrier.active, true); assert.equal(checkpoint.decision, undefined)
      assert.equal((await approve(app, result)).ok, false); assert.equal(app.domain.status, 'CANCELLED')
      assert.equal(app.calls.read, 1); assert.equal(app.provider.calls().length, 2); assert.equal(app.calls.list, 0)
    } finally { CheckpointRuntime.prototype.validate = original }
  })
  it('normal execution stays blocked until a trusted Checkpoint decision, and approval schedules no work', async () => {
    const app = await setup(); const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, true); assert.equal(app.provider.calls().length, 2); assert.equal(app.calls.read, 1)
    const checkpoint = getSingleStepCheckpoint(result, app.domain, 'checkpoint-step-final')!
    assert.equal(checkpoint.barrier.active, true); assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT')
    await assert.rejects(runDomain(app), /Checkpoint/)
    assert.equal((await approve(app, result)).checkpointApproved, true)
    assert.equal(checkpoint.status, 'APPROVED'); assert.equal(app.domain.status, 'RUNNING')
    assert.equal(app.provider.calls().length, 2); assert.equal(app.calls.list, 0)
  })
  for (const transition of ['cancel', 'fail', 'block'] as const) {
    it(`an old PASS Checkpoint cannot revive a domain after ${transition}`, async () => {
      const app = await setup(); const result = await app.bridge.execute(app.request)
      const checkpoint = getSingleStepCheckpoint(result, app.domain, 'checkpoint-step-final')!
      await app.domain[transition]()
      const outcome = await approve(app, result)
      assert.equal(outcome.ok, false); assert.equal(outcome.checkpointApproved, false)
      assert.equal(checkpoint.barrier.active, true); assert.equal(checkpoint.status, 'VALIDATING')
      assert.equal(app.domain.status, { cancel: 'CANCELLED', fail: 'FAILED', block: 'BLOCKED' }[transition])
      assert.equal(app.provider.calls().length, 2); assert.equal(app.calls.read, 1); assert.equal(app.calls.list, 0)
    })
  }

  for (const mode of ['success', 'tool-failure', 'model-failure', 'ambiguous-failure', 'claim'] as const) {
    it(`retains the exact ${mode} outcome and budget facts across terminal readback`, async () => {
      const app = await setup(mode === 'success' ? {} : mode === 'ambiguous-failure'
        ? { ambiguousModelFailure: true } : { mode })
      const result = await app.bridge.execute(app.request)
      assert.equal(result.ok, mode === 'success')
      const checkpoint = getSingleStepCheckpoint(result, app.domain, 'checkpoint-step-final')
      await app.domain.cancel()
      const facts = await executionFacts(app)
      assert.strictEqual(await app.bridge.execute(app.request), result)
      assert.strictEqual(await new ExecutorSingleStepBridge(app.handoffBridge, app.router).execute(app.request), result)
      assert.strictEqual(getSingleStepCheckpoint(result, app.domain, 'checkpoint-step-final'), checkpoint)
      assert.deepEqual(await executionFacts(app), facts)
      assert.equal(result.checkpointApproved, false)
      if (checkpoint) { assert.equal(checkpoint.barrier.active, true); assert.equal(checkpoint.decision, undefined) }
    })
  }
  for (const transition of ['cancel', 'block', 'fail', 'complete'] as const) {
    it(`rejects ${transition} without an existing attempt instead of claiming a cache slot`, async () => {
      const app = await setup({ noCheckpoint: true })
      if (transition === 'complete') await app.domain.start()
      await app.domain[transition]()
      const facts = await executionFacts(app)
      const result = await app.bridge.execute(app.request)
      assert.equal(result.ok, false); assert.equal(result.code, 'EXECUTION_DOMAIN_TERMINATED')
      assert.equal(result.evidence, undefined)
      assert.deepEqual(await executionFacts(app), facts)
    })
  }
  it('retains a cancelled outcome before the tool body without repeating released reservations', async () => {
    const app = await setup(), entered = deferred(), release = deferred()
    const reserve = app.domain.budget.reserve.bind(app.domain.budget)
    app.domain.budget.reserve = async (...args) => {
      const receipt = await reserve(...args)
      if (args[0].kind === 'TOOL_CALL') { entered.resolve(); await release.promise }
      return receipt
    }
    const execution = app.bridge.execute(app.request)
    await entered.promise; await app.domain.cancel(); release.resolve()
    const result = await execution
    assert.equal(result.stepExecuted, false); assert.equal(app.calls.read, 0)
    const facts = await executionFacts(app)
    assert.equal(facts.ledger.reservations.find(item => item.operation.kind === 'TOOL_CALL')?.state, 'RELEASED')
    assert.strictEqual(await app.bridge.execute(app.request), result)
    assert.deepEqual(await executionFacts(app), facts)
  })
  it('reads back a completed domain without rescheduling work or changing historical approval facts', async () => {
    const app = await setup(), result = await app.bridge.execute(app.request)
    assert.ok(result.ok); assert.equal((await approve(app, result)).checkpointApproved, true)
    await app.domain.complete()
    const facts = await executionFacts(app)
    assert.strictEqual(await app.bridge.execute(app.request), result)
    assert.equal(result.checkpointApproved, false); assert.equal(app.domain.status, 'COMPLETED')
    assert.deepEqual(await executionFacts(app), facts)
  })
  it('retains a tool fact when cancellation prevents the follow-up model send', async () => {
    const app: App = await setup({ toolRun: async () => {
      await app.domain.cancel(); return { ok: true, output: 'SETTLED_BEFORE_FOLLOWUP' }
    } })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.stepExecuted, true); assert.equal(result.evidence?.tools[0].output, 'SETTLED_BEFORE_FOLLOWUP')
    assert.equal(app.calls.read, 1); assert.equal(app.provider.calls().length, 1)
    const facts = await executionFacts(app)
    assert.strictEqual(await app.bridge.execute(app.request), result)
    assert.deepEqual(await executionFacts(app), facts)
  })
  it('rejects terminal readback with mismatched request, owner, candidate or limits', async () => {
    const app = await setup()
    const alternate = await boundBridge(app)
    const result = await app.bridge.execute(app.request)
    assert.ok(result.ok); await app.domain.cancel()
    const facts = await executionFacts(app)
    const requests = [
      { ...app.request, attemptId: 'different-terminal-attempt' },
      { ...app.request, stepId: 'B' },
      { ...app.request, executorId: 'other-executor' },
      { ...app.request, budgetGrantId: 'other-budget' },
      { ...app.request, budgetGrantDigest: '0'.repeat(64) },
      { ...app.request, approvalRef: '' },
      { ...app.request, candidate: { ...app.candidate } },
    ]
    for (const request of requests) {
      const replay = await app.bridge.execute(request)
      assert.equal(replay.ok, false); assert.equal(replay.evidence, undefined)
    }
    const otherOwner = await alternate.bridge.execute(alternate.request)
    assert.equal(otherOwner.code, 'DOMAIN_STEP_ATTEMPT_CONFLICT'); assert.equal(otherOwner.evidence, undefined)
    for (const limits of [{ maxModelRounds: 1, maxToolCalls: 1 }, { maxModelRounds: 2, maxToolCalls: 2 }]) {
      const replay = await new ExecutorSingleStepBridge(app.handoffBridge, app.router, limits).execute(app.request)
      assert.equal(replay.code, 'DOMAIN_STEP_ATTEMPT_CONFLICT'); assert.equal(replay.evidence, undefined)
    }
    assert.deepEqual(await executionFacts(app), facts)
  })
  it('pins approvalRef even when another live approval is bound to the same candidate', async () => {
    const app = await setup()
    const approval = app.approvals.get(app.request.approvalRef)!
    app.approvals.set('other-review-ref', { ...approval, decision: { ...approval.decision, review_id: 'other-review-ref' } })
    const result = await app.bridge.execute(app.request); assert.ok(result.ok); await app.domain.cancel()
    const facts = await executionFacts(app)
    const replay = await app.bridge.execute({ ...app.request, approvalRef: 'other-review-ref' })
    assert.equal(replay.code, 'DOMAIN_STEP_ATTEMPT_CONFLICT'); assert.equal(replay.evidence, undefined)
    assert.deepEqual(await executionFacts(app), facts)
  })
  for (const denial of ['revoked', 'expired', 'stale', 'query-failure'] as const) {
    it(`rejects a ${denial} authority during terminal readback without falling back to cached approval`, async t => {
      const app = await setup()
      let queryFailed = false
      const bound = await boundBridge(app, { lookupApproval: trustedLookup(app.approvals, async ref => {
        if (queryFailed) throw Error('OFFLINE_QUERY_FAILURE')
        return app.approvals.get(ref)
      }) })
      const result = await bound.bridge.execute(bound.request); assert.ok(result.ok); await app.domain.cancel()
      if (denial === 'revoked') app.approvals.clear()
      if (denial === 'expired') app.approvals.get(app.request.approvalRef)!.expiresAt = NOW
      if (denial === 'query-failure') queryFailed = true
      if (denial === 'stale') {
        const current = app.registry.getCurrent.bind(app.registry)
        t.mock.method(app.registry, 'getCurrent', (...args: Parameters<typeof current>) => ({ ...current(...args)!, contract_digest: '0'.repeat(64) }))
      }
      const facts = await executionFacts(app)
      const replay = await bound.bridge.execute(bound.request)
      assert.equal(replay.ok, false); assert.equal(replay.evidence, undefined); assert.notStrictEqual(replay, result)
      if (denial === 'stale') assert.equal(replay.code, 'EXECUTION_ADMISSION_BINDING_MISMATCH')
      assert.deepEqual(await executionFacts(app), facts)
    })
  }
  for (const fault of ['revoke', 'replace-equal', 'throw', 'nan'] as const) {
    it(`rejects ${fault} from the final synchronous clock before returning a terminal cache`, async () => {
      const app = await setup()
      let active = false, triggered = false, finalCheck = false
      const bound = await boundBridge(app, { clock: () => {
        if (active && finalCheck && !triggered) {
          triggered = true
          if (fault === 'revoke') app.approvals.clear()
          if (fault === 'replace-equal') app.approvals.set(app.request.approvalRef, { ...app.approvals.get(app.request.approvalRef)! })
          if (fault === 'throw') throw Error('OFFLINE_FINAL_CLOCK')
          if (fault === 'nan') return new Date(NaN)
        }
        return new Date(NOW)
      } })
      const result = await bound.bridge.execute(bound.request); assert.ok(result.ok); await app.domain.cancel()
      const check = bound.authorization.validateExecutionAdmissionCurrent.bind(bound.authorization)
      bound.authorization.validateExecutionAdmissionCurrent = (...args) => {
        finalCheck = true
        try { return check(...args) } finally { finalCheck = false }
      }
      active = true
      const facts = await executionFacts(app)
      const replay = await bound.bridge.execute(bound.request)
      assert.equal(triggered, true); assert.equal(replay.ok, false); assert.equal(replay.evidence, undefined)
      assert.deepEqual(await executionFacts(app), facts)
    })
  }
  for (const source of ['prepare', 'read'] as const) for (const errorKind of ['same-code', 'old-terminal-error'] as const) {
    it(`rejects ${source} throwing ${errorKind} instead of treating a check failure as terminal readback`, async () => {
      const app = await setup()
      const lookup = trustedLookup(app.approvals)
      let active = false, finalCheck = false, injected: unknown, injectionHits = 0
      const readCurrent = lookup.readCurrent!
      lookup.readCurrent = ref => {
        if (active && finalCheck && source === 'read') { injectionHits++; throw injected }
        return readCurrent(ref)
      }
      lookup.prepareCurrent = () => { if (active && finalCheck && source === 'prepare') { injectionHits++; throw injected } }
      const bound = await boundBridge(app, { lookupApproval: lookup })
      const result = await bound.bridge.execute(bound.request); assert.ok(result.ok); await app.domain.cancel()
      if (errorKind === 'same-code') injected = new AuthorizationConsistencyError('EXECUTION_DOMAIN_TERMINATED')
      else {
        assert.throws(() => bound.authorization.createExecutionAuthorizationGuard(bound.request.candidate,
          bound.request.approvalRef, app.domain), error => {
          assert.ok(error instanceof Error && 'code' in error && error.code === 'EXECUTION_DOMAIN_TERMINATED')
          injected = error; return true
        })
        assert.ok(injected)
      }
      const check = bound.authorization.validateExecutionAdmissionCurrent.bind(bound.authorization)
      bound.authorization.validateExecutionAdmissionCurrent = (...args) => {
        finalCheck = true
        try { return check(...args) } finally { finalCheck = false }
      }
      active = true
      const facts = await executionFacts(app)
      const replay = await bound.bridge.execute(bound.request)
      assert.ok(injectionHits >= 1)
      assert.equal(replay.ok, false); assert.equal(replay.evidence, undefined)
      assert.equal(replay.code, 'HANDOFF_BRIDGE_INVALID_INPUT'); assert.notStrictEqual(replay, result)
      assert.deepEqual(await executionFacts(app), facts)
    })
  }
  for (const errorKind of ['same-code', 'old-terminal-error'] as const) {
    it(`rejects asynchronous query ${errorKind} before a healthy synchronous terminal readback`, async () => {
      const app = await setup()
      let active = false, injected: unknown, injectionHits = 0
      const lookup = trustedLookup(app.approvals, async ref => {
        if (active) { injectionHits++; throw injected }
        return app.approvals.get(ref)
      })
      const bound = await boundBridge(app, { lookupApproval: lookup })
      const result = await bound.bridge.execute(bound.request); assert.ok(result.ok); await app.domain.cancel()
      if (errorKind === 'same-code') injected = new AuthorizationConsistencyError('EXECUTION_DOMAIN_TERMINATED')
      else assert.throws(() => bound.authorization.createExecutionAuthorizationGuard(bound.request.candidate,
        bound.request.approvalRef, app.domain), error => {
        assert.ok(error instanceof Error && 'code' in error && error.code === 'EXECUTION_DOMAIN_TERMINATED')
        injected = error; return true
      })
      const facts = await executionFacts(app); active = true
      const replay = await bound.bridge.execute(bound.request)
      assert.ok(injectionHits >= 1); assert.equal(replay.code, 'HANDOFF_BRIDGE_INVALID_INPUT')
      assert.equal(replay.evidence, undefined); assert.notStrictEqual(replay, result)
      assert.deepEqual(await executionFacts(app), facts)
    })
  }
  for (const denial of ['revoke', 'stale', 'cancel'] as const) {
    it(`rechecks ${denial} after remaining-budget await before a first attempt claim`, async t => {
      const app = await setup(), entered = deferred(), release = deferred()
      const remaining = app.domain.budget.remaining.bind(app.domain.budget)
      app.domain.budget.remaining = async () => { const value = await remaining(); entered.resolve(); await release.promise; return value }
      const execution = app.bridge.execute(app.request)
      await entered.promise
      if (denial === 'revoke') app.approvals.clear()
      if (denial === 'cancel') await app.domain.cancel()
      if (denial === 'stale') {
        const current = app.registry.getCurrent.bind(app.registry)
        t.mock.method(app.registry, 'getCurrent', (...args: Parameters<typeof current>) => ({ ...current(...args)!, contract_digest: '0'.repeat(64) }))
      }
      const facts = await executionFacts(app); release.resolve()
      const result = await execution
      assert.equal(result.ok, false); assert.equal(result.evidence, undefined)
      assert.deepEqual(await executionFacts(app), facts)
    })
  }
  it('rechecks revocation after remaining-budget await before returning a concurrently claimed cache', async () => {
    const app = await setup(), entered = deferred(), release = deferred()
    const remaining = app.domain.budget.remaining.bind(app.domain.budget)
    let first = true
    app.domain.budget.remaining = async () => {
      const value = await remaining()
      if (first) { first = false; entered.resolve(); await release.promise }
      return value
    }
    const paused = app.bridge.execute(app.request)
    await entered.promise
    const result = await new ExecutorSingleStepBridge(app.handoffBridge, app.router).execute(app.request)
    assert.ok(result.ok); app.approvals.clear()
    const facts = await executionFacts(app); release.resolve()
    const denied = await paused
    assert.equal(denied.ok, false); assert.equal(denied.evidence, undefined); assert.notStrictEqual(denied, result)
    assert.deepEqual(await executionFacts(app), facts)
  })
})
