import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { runAgentTurn } from '../src/agent-loop.js'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  BudgetManager,
  BudgetReconciliationRequired,
  ExplicitModelRouter,
  MockModelProvider,
  ProviderRegistry,
  RuntimeContextFactory,
  RuntimeInvocationDispatchError,
  RuntimeInvocationLifecycle,
  ScopedToolRegistry,
  TraceCollector,
  assertRuntimeInvocationIdentityMatchesAgentContext,
  createBudgetGrant,
  createPermissionContext,
  createRuntimeInvocationIdentity,
  deserializeRuntimeInvocationIdentity,
  runtimeInvocationIdentityFromAgentContext,
  serializeRuntimeInvocationIdentity,
  type AgentContext,
  type ExplicitModelRoute,
  type RuntimeInvocationIdentity,
  type RuntimeInvocationBoundModelAdapter,
} from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import type { AgentStep, ModelAdapter } from '../src/types.js'

const NOW = '2026-09-21T15:00:00.000Z'

function context(suffix: string): AgentContext {
  return new RuntimeContextFactory({ namespace: `invocation-${suffix}` }).create({
    task_id: `task-invocation-${suffix}`,
    run_id: `run-invocation-${suffix}`,
    session_id: `session-invocation-${suffix}`,
    agent_id: `agent-invocation-${suffix}`,
  })
}

function fixture(input: {
  suffix: string
  responses?: readonly AgentStep[]
  stream_chunks?: readonly string[]
  dispatch_failure?: string
  provider?: MockModelProvider
}): Readonly<{
  provider: MockModelProvider
  registry: ProviderRegistry
  router: ExplicitModelRouter
  route: ExplicitModelRoute
}> {
  const providerId = `invocation-provider-${input.suffix}`
  const provider = input.provider ?? new MockModelProvider({
    provider_id: providerId,
    responses: input.responses,
    stream_chunks: input.stream_chunks,
    dispatch_failure: input.dispatch_failure,
  })
  const registry = new ProviderRegistry()
  registry.registerProvider(provider)
  const route = Object.freeze({
    provider_id: provider.metadata().provider_id,
    model_id: 'deterministic-chat',
    model_version: '1',
  })
  const router = new ExplicitModelRouter(registry, { assistant: route })
  return Object.freeze({ provider, registry, router, route })
}

function limits() {
  return {
    max_turns: 3,
    max_tool_calls: 3,
    max_input_tokens: 10_000,
    max_output_tokens: 100,
    max_provider_attempts: 3,
    max_agent_attempts: 1,
    max_revisions: 0,
  }
}

async function budget(
  agentContext: AgentContext,
  trace: TraceCollector,
): Promise<BudgetManager> {
  return BudgetManager.create({
    context: agentContext,
    trace,
    clock: () => new Date(NOW),
    budget_grant: createBudgetGrant({
      schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: `grant-${agentContext.run.run_id}`,
      root_grant_id: `root-${agentContext.run.run_id}`,
      allocation_sequence: 0,
      task_id: agentContext.run.task_id,
      run_id: agentContext.run.run_id,
      scope: 'INITIAL_EXECUTION',
      revision_no: 0,
      issued_by: 'SUPERVISOR',
      accounting_owner: 'MINICODE_RUNTIME',
      issued_at: NOW,
      allocated_before: {
        turns: 0,
        tool_calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cost_amount_micros: 0,
        provider_attempts: 0,
        agent_attempts: 0,
        revisions: 0,
      },
      root_limits: limits(),
      limits: limits(),
    }),
  })
}

function scopedTools(
  agentContext: AgentContext,
  trace: TraceCollector,
): ScopedToolRegistry {
  return new ScopedToolRegistry({
    base: new ToolRegistry([]),
    context: agentContext,
    trace,
    permission: createPermissionContext({
      agent_id: agentContext.identity.agent_id,
      agent_role: agentContext.identity.agent_role,
      allowed_tools: [],
      policy_version: 'invocation-contract-v1',
    }),
  })
}

class AmbiguousFailureProvider extends MockModelProvider {
  override async request(request: Parameters<MockModelProvider['request']>[0]): Promise<AgentStep> {
    await super.request(request)
    throw new Error('provider outcome is unknown')
  }
}

class MismatchingRouter extends ExplicitModelRouter {
  constructor(
    registry: ProviderRegistry,
    route: ExplicitModelRoute,
    private readonly mismatchedIdentity: RuntimeInvocationIdentity,
  ) {
    super(registry, { assistant: route })
  }

  override createModelAdapter(
    route: ExplicitModelRoute,
    _invocationIdentity: RuntimeInvocationIdentity,
    tools?: ToolRegistry,
  ): RuntimeInvocationBoundModelAdapter {
    return super.createModelAdapter(route, this.mismatchedIdentity, tools)
  }
}

describe('Phase 9.2.6 Runtime Invocation Contract', () => {
  it('serializes one immutable deterministic RuntimeInvocationIdentity', () => {
    const agentContext = context('identity')
    const identity = runtimeInvocationIdentityFromAgentContext(agentContext)
    const serialized = serializeRuntimeInvocationIdentity(identity)
    const restored = deserializeRuntimeInvocationIdentity(serialized)

    assert.equal(
      serialized,
      '{"task_id":"task-invocation-identity","run_id":"run-invocation-identity","session_id":"session-invocation-identity","agent_id":"agent-invocation-identity"}',
    )
    assert.deepEqual(restored, identity)
    assert.ok(Object.isFrozen(identity))
    assert.ok(Object.isFrozen(restored))
    assert.throws(() => createRuntimeInvocationIdentity({
      ...identity,
      extra: true,
    }))
    assert.throws(() => deserializeRuntimeInvocationIdentity(
      '{"task_id":"task-only"}',
    ))
  })

  it('defines the model invocation lifecycle and rejects invalid transitions', () => {
    const identity = runtimeInvocationIdentityFromAgentContext(context('lifecycle'))
    const lifecycle = new RuntimeInvocationLifecycle(identity)

    assert.equal(lifecycle.state(), 'CREATED')
    lifecycle.markReserved('budget-op-lifecycle', 'budget-reservation-lifecycle')
    assert.equal(lifecycle.state(), 'RESERVED')
    lifecycle.markDispatching()
    lifecycle.markDispatchFailed()
    lifecycle.markReleased()
    assert.deepEqual(lifecycle.snapshot(), {
      invocation_identity: identity,
      state: 'RELEASED',
      operation_id: 'budget-op-lifecycle',
      reservation_id: 'budget-reservation-lifecycle',
    })
    assert.throws(() => lifecycle.markCommitted())
  })

  it('lets AgentRuntime create the Provider invocation identity', async () => {
    const agentContext = context('runtime-creates')
    const setup = fixture({ suffix: 'runtime-creates' })
    const runtime = new AgentRuntime(
      agentContext,
      undefined,
      undefined,
      undefined,
      setup.router,
    )

    await runtime.runRoutedTurn({
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'invoke' }],
      cwd: 'workspace',
    })

    assert.deepEqual(
      runtime.invocationIdentity,
      runtimeInvocationIdentityFromAgentContext(agentContext),
    )
    assert.deepEqual(
      setup.provider.last_invocation_identity,
      runtime.invocationIdentity,
    )
  })

  it('forwards a caller-owned identity through Router without rewriting it', async () => {
    const identity = runtimeInvocationIdentityFromAgentContext(context('router-forward'))
    const setup = fixture({ suffix: 'router-forward' })

    await setup.router.request({
      route: setup.route,
      messages: [{ role: 'user', content: 'router' }],
      invocation_identity: identity,
    })

    const recorded = setup.provider.calls()[0]?.invocation_identity
    assert.deepEqual(recorded, identity)
    assert.ok(Object.isFrozen(recorded))
    assert.notEqual(recorded, identity)
  })

  it('forwards the same identity on the streaming Provider path', async () => {
    const identity = runtimeInvocationIdentityFromAgentContext(context('stream'))
    const setup = fixture({
      suffix: 'stream',
      responses: [{ type: 'assistant', content: 'AB' }],
      stream_chunks: ['A', 'B'],
    })
    const adapter = setup.router.createModelAdapter(setup.route, identity)
    const deltas: string[] = []

    await adapter.next(
      [{ role: 'user', content: 'stream' }],
      { onTextDelta: delta => deltas.push(delta) },
    )

    assert.deepEqual(deltas, ['A', 'B'])
    assert.deepEqual(setup.provider.last_invocation_identity, identity)
    assert.equal(setup.provider.calls()[0]?.mode, 'STREAM')
  })

  it('keeps Trace model facts correlated with the Provider identity', async () => {
    const agentContext = context('trace')
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const setup = fixture({ suffix: 'trace' })
    const runtime = new AgentRuntime(
      agentContext,
      undefined,
      trace,
      undefined,
      setup.router,
    )

    await runtime.runRoutedTurn({
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'trace' }],
      cwd: 'workspace',
    })

    const providerIdentity = setup.provider.last_invocation_identity
    assert.deepEqual(providerIdentity, runtime.invocationIdentity)
    const modelEvents = trace.read().filter(event => (
      event.event_type === 'MODEL_REQUESTED'
      || event.event_type === 'MODEL_RESPONDED'
    ))
    assert.equal(modelEvents.length, 2)
    for (const event of modelEvents) {
      assert.deepEqual(createRuntimeInvocationIdentity({
        task_id: event.task_id,
        run_id: event.run_id,
        session_id: event.session_id,
        agent_id: event.agent_id,
      }), providerIdentity)
    }
  })

  it('commits a successful routed Provider reservation with actual usage', async () => {
    const agentContext = context('commit')
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const manager = await budget(agentContext, trace)
    const setup = fixture({
      suffix: 'commit',
      responses: [{
        type: 'assistant',
        content: 'committed',
        usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11, source: 'offline' },
      }],
    })

    await new AgentRuntime(
      agentContext,
      undefined,
      trace,
      manager,
      setup.router,
    ).runRoutedTurn({
      tools: scopedTools(agentContext, trace),
      messages: [{ role: 'user', content: 'commit' }],
      cwd: 'workspace',
    }, { operation_id: 'turn-invocation-commit' })

    const ledger = await manager.getLedgerSnapshot()
    const modelReservation = ledger.reservations.find(
      record => record.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(modelReservation?.state, 'COMMITTED')
    assert.equal(modelReservation?.accounting_quality, 'ACTUAL')
    assert.equal(ledger.consumed.provider_attempts, 1)
    assert.equal(ledger.consumed.input_tokens, 8)
    assert.equal(ledger.consumed.output_tokens, 3)
    assert.equal(ledger.reserved.provider_attempts, 0)
    assert.deepEqual(setup.provider.calls()[0]?.tool_names, [])
    assert.deepEqual((await manager.getContext()).active_reservation_ids, [])
    assert.deepEqual(
      trace.read()
        .flatMap(event => event.budget_metadata?.action ?? []),
      ['CONSUMED', 'RESERVED', 'COMMITTED'],
    )
  })

  it('releases a definitive Provider dispatch failure reservation', async () => {
    const agentContext = context('release')
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const manager = await budget(agentContext, trace)
    const setup = fixture({
      suffix: 'release',
      dispatch_failure: 'offline Provider rejected before producing a result',
    })
    const runtime = new AgentRuntime(
      agentContext,
      undefined,
      trace,
      manager,
      setup.router,
    )

    await assert.rejects(
      runtime.runRoutedTurn({
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'release' }],
        cwd: 'workspace',
      }, { operation_id: 'turn-invocation-release' }),
      RuntimeInvocationDispatchError,
    )

    const ledger = await manager.getLedgerSnapshot()
    const modelReservation = ledger.reservations.find(
      record => record.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(setup.provider.calls().length, 1)
    assert.equal(modelReservation?.state, 'RELEASED')
    assert.equal(
      modelReservation?.release_reason,
      'model provider dispatch failed',
    )
    assert.equal(ledger.consumed.turns, 1)
    assert.equal(ledger.consumed.provider_attempts, 0)
    assert.equal(ledger.consumed.input_tokens, 0)
    assert.equal(ledger.consumed.output_tokens, 0)
    assert.equal(ledger.reserved.provider_attempts, 0)
    assert.deepEqual(
      trace.read()
        .flatMap(event => event.budget_metadata?.action ?? []),
      ['CONSUMED', 'RESERVED', 'RELEASED'],
    )
  })

  it('keeps ambiguous Provider failures conservatively committed', async () => {
    const suffix = 'ambiguous'
    const agentContext = context(suffix)
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const manager = await budget(agentContext, trace)
    const provider = new AmbiguousFailureProvider({
      provider_id: `invocation-provider-${suffix}`,
    })
    const setup = fixture({ suffix, provider })

    await assert.rejects(
      new AgentRuntime(
        agentContext,
        undefined,
        trace,
        manager,
        setup.router,
      ).runRoutedTurn({
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'ambiguous' }],
        cwd: 'workspace',
      }, { operation_id: 'turn-invocation-ambiguous' }),
      /provider outcome is unknown/,
    )

    const reservation = (await manager.getLedgerSnapshot()).reservations.find(
      record => record.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(reservation?.state, 'COMMITTED')
    assert.equal(reservation?.accounting_quality, 'ESTIMATED')
  })

  it('rejects a routed identity mismatch before Trace, Budget, or Provider dispatch', async () => {
    const agentContext = context('mismatch-runtime')
    const mismatched = runtimeInvocationIdentityFromAgentContext(
      context('mismatch-other'),
    )
    assert.throws(
      () => assertRuntimeInvocationIdentityMatchesAgentContext(
        mismatched,
        agentContext,
      ),
      /does not match AgentContext/,
    )

    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const manager = await budget(agentContext, trace)
    const setup = fixture({ suffix: 'mismatch-runtime' })
    const router = new MismatchingRouter(
      setup.registry,
      setup.route,
      mismatched,
    )

    await assert.rejects(
      new AgentRuntime(
        agentContext,
        undefined,
        trace,
        manager,
        router,
      ).runRoutedTurn({
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'mismatch' }],
        cwd: 'workspace',
      }),
      /does not match AgentContext/,
    )

    assert.equal(setup.provider.calls().length, 0)
    assert.equal(trace.read().length, 0)
    assert.equal((await manager.getContext()).consumed.turns, 0)
    assert.equal((await manager.getLedgerSnapshot()).reservations.length, 0)
  })

  it('does not redispatch a released operation without reconciliation', async () => {
    const agentContext = context('released-replay')
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const manager = await budget(agentContext, trace)
    const setup = fixture({
      suffix: 'released-replay',
      dispatch_failure: 'offline dispatch failed',
    })
    const runtime = new AgentRuntime(
      agentContext,
      undefined,
      trace,
      manager,
      setup.router,
    )
    const args = {
      tools: new ToolRegistry([]),
      messages: [{ role: 'user' as const, content: 'stable retry' }],
      cwd: 'workspace',
    }

    await assert.rejects(
      runtime.runRoutedTurn(args, { operation_id: 'turn-released-replay' }),
      RuntimeInvocationDispatchError,
    )
    await assert.rejects(
      runtime.runRoutedTurn(args, { operation_id: 'turn-released-replay' }),
      BudgetReconciliationRequired,
    )
    assert.equal(setup.provider.calls().length, 1)
  })

  it('keeps the legacy kernel and direct AgentRuntime path behavior unchanged', async () => {
    const model = (): ModelAdapter => ({
      async next() {
        return { type: 'assistant', content: 'legacy-compatible' }
      },
    })
    const args = {
      tools: new ToolRegistry([]),
      messages: [{ role: 'user' as const, content: 'parity' }],
      cwd: 'workspace',
    }

    const direct = await runAgentTurn({ ...args, model: model() })
    const managed = await new AgentRuntime(context('legacy-parity')).runTurn({
      ...args,
      model: model(),
    })

    assert.deepEqual(managed, direct)
  })
})
