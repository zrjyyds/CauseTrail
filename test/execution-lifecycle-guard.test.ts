import { trustedLookup } from './trusted-authorization-fixture.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setup, NOW } from './executor-single-step-fixture.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint } from '../src/multi-agent/executor-single-step-bridge.js'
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
})
