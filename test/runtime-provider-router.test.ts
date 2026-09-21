import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { runAgentTurn } from '../src/agent-loop.js'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  AmbiguousModelError,
  BudgetManager,
  DuplicateProviderError,
  ExplicitModelRouter,
  MockModelProvider,
  ModelRouteNotConfiguredError,
  ModelRouterNotConfiguredError,
  ProviderCapabilityError,
  ProviderRegistry,
  ProviderRegistryDisposedError,
  RuntimeContextFactory,
  TraceCollector,
  UnknownModelError,
  UnknownProviderError,
  createBudgetGrant,
  createModelCapability,
  createModelRegistration,
  createProviderModelIdentity,
  deserializeProviderModelIdentity,
  serializeProviderModelIdentity,
  runtimeInvocationIdentityFromAgentContext,
  type AgentContext,
  type ModelRegistration,
  type ProviderModelIdentity,
} from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import type { AgentStep } from '../src/types.js'

const NOW = '2026-09-21T12:00:00.000Z'

function context(suffix = 'default'): AgentContext {
  return new RuntimeContextFactory({ namespace: `phase9.2.5-${suffix}` }).create({
    task_id: `task-provider-${suffix}`,
    run_id: `run-provider-${suffix}`,
    session_id: `session-provider-${suffix}`,
    agent_id: `agent-provider-${suffix}`,
  })
}

function identity(
  providerId = 'offline-mock',
  modelId = 'deterministic-chat',
  version = '1',
): ProviderModelIdentity {
  return createProviderModelIdentity({
    provider_id: providerId,
    model_id: modelId,
    model_version: version,
  })
}

function registration(input: {
  identity?: ProviderModelIdentity
  chat?: boolean
  stream?: boolean
  contextWindow?: number | null
} = {}): ModelRegistration {
  return createModelRegistration({
    identity: input.identity ?? identity(),
    capabilities: createModelCapability({
      chat: input.chat ?? true,
      stream: input.stream ?? true,
      tool_calling: true,
      vision: false,
      context_window: input.contextWindow === undefined ? 8192 : input.contextWindow,
    }),
  })
}

function setup(input: {
  suffix?: string
  responses?: readonly AgentStep[]
  models?: readonly ModelRegistration[]
  streamChunks?: readonly string[]
  roleRoute?: boolean
} = {}) {
  const suffix = input.suffix ?? 'setup'
  const provider = new MockModelProvider({
    provider_id: `mock-${suffix}`,
    models: input.models ?? [registration({
      identity: identity(`mock-${suffix}`),
    })],
    responses: input.responses,
    stream_chunks: input.streamChunks,
  })
  const registry = new ProviderRegistry()
  registry.registerProvider(provider)
  const route = Object.freeze({
    provider_id: `mock-${suffix}`,
    model_id: 'deterministic-chat',
    model_version: '1',
  })
  const router = new ExplicitModelRouter(
    registry,
    input.roleRoute === false ? {} : { assistant: route },
  )
  const invocationIdentity = runtimeInvocationIdentityFromAgentContext(
    context(`router-${suffix}`),
  )
  return { provider, registry, route, router, invocationIdentity }
}

async function budget(agentContext: AgentContext, trace: TraceCollector): Promise<BudgetManager> {
  const limits = {
    max_turns: 2,
    max_tool_calls: 2,
    max_input_tokens: 10_000,
    max_output_tokens: 1_000,
    max_provider_attempts: 2,
    max_agent_attempts: 1,
    max_revisions: 0,
  }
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
      root_limits: limits,
      limits,
    }),
  })
}

describe('Phase 9.2.5 Provider Registry and Model Router foundation', () => {
  it('round-trips an immutable physical ModelIdentity deterministically', () => {
    const value = identity('provider-a', 'org/model-a', '2026-09+stable')
    const serialized = serializeProviderModelIdentity(value)
    const restored = deserializeProviderModelIdentity(serialized)

    assert.equal(
      serialized,
      '{"provider_id":"provider-a","model_id":"org/model-a","model_version":"2026-09+stable"}',
    )
    assert.deepEqual(restored, value)
    assert.ok(Object.isFrozen(value))
    assert.ok(Object.isFrozen(restored))
    assert.throws(
      () => deserializeProviderModelIdentity('{"provider_id":"provider-a"}'),
    )
  })

  it('validates capability metadata without inventing a context window', () => {
    const unknown = createModelCapability({
      chat: true,
      stream: false,
      tool_calling: false,
      vision: false,
      context_window: null,
    })

    assert.equal(unknown.context_window, null)
    assert.ok(Object.isFrozen(unknown))
    assert.throws(() => createModelCapability({
      ...unknown,
      context_window: 0,
    }))
    assert.throws(() => createModelCapability({
      ...unknown,
      context_window: null,
      invented: true,
    } as never))
  })

  it('registers Providers and lists immutable metadata in deterministic order', () => {
    const registry = new ProviderRegistry()
    registry.registerProvider(new MockModelProvider({ provider_id: 'provider-z' }))
    registry.registerProvider(new MockModelProvider({ provider_id: 'provider-a' }))

    const metadata = registry.listProviders()
    assert.deepEqual(metadata.map(item => item.provider_id), ['provider-a', 'provider-z'])
    assert.ok(Object.isFrozen(metadata))
    assert.ok(Object.isFrozen(metadata[0]?.models))
    assert.equal(registry.getProvider('provider-z').metadata().provider_id, 'provider-z')
  })

  it('fails deterministically for duplicate and unknown Providers', () => {
    const registry = new ProviderRegistry()
    registry.registerProvider(new MockModelProvider({ provider_id: 'provider-one' }))

    assert.throws(
      () => registry.registerProvider(new MockModelProvider({ provider_id: 'provider-one' })),
      DuplicateProviderError,
    )
    assert.throws(() => registry.getProvider('provider-missing'), UnknownProviderError)
  })

  it('resolves exact models and rejects unknown or ambiguous versions', () => {
    const providerId = 'provider-versions'
    const registry = new ProviderRegistry()
    registry.registerProvider(new MockModelProvider({
      provider_id: providerId,
      models: [
        registration({ identity: identity(providerId, 'chat', '1') }),
        registration({ identity: identity(providerId, 'chat', '2') }),
      ],
    }))

    assert.equal(registry.resolveModel({
      provider_id: providerId,
      model_id: 'chat',
      model_version: '2',
    }).identity.model_version, '2')
    assert.throws(
      () => registry.resolveModel({ provider_id: providerId, model_id: 'chat' }),
      AmbiguousModelError,
    )
    assert.throws(
      () => registry.resolveModel({ provider_id: providerId, model_id: 'missing' }),
      UnknownModelError,
    )
  })

  it('uses only an explicit route or explicit Agent-role binding', () => {
    const configured = setup({ suffix: 'route-configured' })
    assert.equal(
      configured.router.select(configured.route).identity.provider_id,
      'mock-route-configured',
    )
    assert.deepEqual(configured.router.routeForAgent('assistant'), configured.route)

    const unconfigured = setup({ suffix: 'route-unconfigured', roleRoute: false })
    assert.throws(
      () => unconfigured.router.routeForAgent('assistant'),
      ModelRouteNotConfiguredError,
    )
  })

  it('executes the deterministic offline Mock Provider through the Router', async () => {
    const fixture = setup({
      suffix: 'request',
      responses: [{
        type: 'assistant',
        content: 'router response',
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, source: 'offline' },
      }],
    })
    const step = await fixture.router.request({
      route: fixture.route,
      messages: [{ role: 'user', content: 'hello' }],
      invocation_identity: fixture.invocationIdentity,
    })

    assert.equal(step.type, 'assistant')
    assert.equal(step.type === 'assistant' ? step.content : '', 'router response')
    assert.deepEqual(fixture.provider.calls(), [{
      mode: 'REQUEST',
      model: identity('mock-request'),
      message_count: 1,
      tool_names: [],
      invocation_identity: fixture.invocationIdentity,
    }])
  })

  it('adapts Provider streaming to the existing ModelAdapter callback', async () => {
    const fixture = setup({
      suffix: 'stream',
      responses: [{ type: 'assistant', content: 'AB' }],
      streamChunks: ['A', 'B'],
    })
    const deltas: string[] = []
    const adapter = fixture.router.createModelAdapter(
      fixture.route,
      fixture.invocationIdentity,
    )
    const step = await adapter.next(
      [{ role: 'user', content: 'stream' }],
      { onTextDelta: delta => deltas.push(delta) },
    )

    assert.deepEqual(deltas, ['A', 'B'])
    assert.equal(step.type === 'assistant' ? step.content : '', 'AB')
    assert.equal(fixture.provider.calls()[0]?.mode, 'STREAM')
  })

  it('rejects requests when declared model capabilities do not permit them', async () => {
    const providerId = 'mock-no-chat'
    const fixture = setup({
      suffix: 'no-chat',
      models: [registration({
        identity: identity(providerId),
        chat: false,
      })],
    })

    await assert.rejects(
      fixture.router.execute({
        route: fixture.route,
        messages: [{ role: 'user', content: 'must not dispatch' }],
        invocation_identity: fixture.invocationIdentity,
      }),
      ProviderCapabilityError,
    )
    assert.equal(fixture.provider.calls().length, 0)
  })

  it('lets the Registry dispose each Provider exactly once', async () => {
    const fixture = setup({ suffix: 'lifecycle' })
    await fixture.registry.dispose()
    await fixture.registry.dispose()

    assert.equal(fixture.provider.disposeCount(), 1)
    assert.throws(
      () => fixture.registry.getProvider('mock-lifecycle'),
      ProviderRegistryDisposedError,
    )
  })

  it('keeps direct Agent behavior compatible through the Router facade', async () => {
    const response = { type: 'assistant' as const, content: 'compatible result' }
    const directFixture = setup({ suffix: 'direct-parity', responses: [response] })
    const managedFixture = setup({ suffix: 'managed-parity', responses: [response] })
    const direct = await runAgentTurn({
      model: directFixture.router.createModelAdapter(
        directFixture.route,
        directFixture.invocationIdentity,
      ),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'parity' }],
      cwd: 'workspace',
    })
    const managedContext = context('managed-parity')
    const managed = await new AgentRuntime(
      managedContext,
      undefined,
      undefined,
      undefined,
      managedFixture.router,
    ).runRoutedTurn({
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'parity' }],
      cwd: 'workspace',
    })

    assert.deepEqual(managed, direct)
  })

  it('adds actual Provider/model metadata to routed model Trace facts', async () => {
    const agentContext = context('trace')
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const fixture = setup({ suffix: 'trace' })
    await new AgentRuntime(
      agentContext,
      undefined,
      trace,
      undefined,
      fixture.router,
    ).runRoutedTurn({
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'trace' }],
      cwd: 'workspace',
    })

    const modelEvents = trace.read().filter(event => event.event_type.startsWith('MODEL_'))
    assert.equal(modelEvents.length, 2)
    for (const event of modelEvents) {
      assert.deepEqual(event.provider_model_identity, identity('mock-trace'))
      assert.deepEqual(event.model_identity, agentContext.identity.model_identity)
      assert.equal(event.task_id, agentContext.run.task_id)
      assert.equal(event.run_id, agentContext.run.run_id)
      assert.equal(event.agent_id, agentContext.identity.agent_id)
      assert.equal('evidence' in event, false)
    }
  })

  it('does not fabricate Provider metadata for a legacy direct adapter', async () => {
    const agentContext = context('legacy-trace')
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    await new AgentRuntime(agentContext, undefined, trace).runTurn({
      model: {
        async next() {
          return { type: 'assistant', content: 'legacy' }
        },
      },
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'legacy' }],
      cwd: 'workspace',
    })

    const modelEvents = trace.read().filter(event => event.event_type.startsWith('MODEL_'))
    assert.equal(modelEvents.length, 2)
    assert.equal(
      modelEvents.some(event => event.provider_model_identity !== undefined),
      false,
    )
  })

  it('accounts a routed model call through the existing BudgetManager boundary', async () => {
    const agentContext = context('budget')
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const manager = await budget(agentContext, trace)
    const fixture = setup({
      suffix: 'budget',
      responses: [{
        type: 'assistant',
        content: 'budgeted',
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, source: 'mock' },
      }],
    })
    await new AgentRuntime(
      agentContext,
      undefined,
      trace,
      manager,
      fixture.router,
    ).runRoutedTurn({
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'budget' }],
      cwd: 'workspace',
    }, { operation_id: 'turn-routed-budget-001' })
    const state = await manager.getContext()

    assert.equal(state.consumed.turns, 1)
    assert.equal(state.consumed.provider_attempts, 1)
    assert.equal(state.consumed.input_tokens, 7)
    assert.equal(state.consumed.output_tokens, 3)
    assert.equal(state.consumed.cost_amount_micros, 0)
  })

  it('preserves unknown Provider token usage instead of inventing actual values', async () => {
    const fixture = setup({
      suffix: 'unknown-usage',
      responses: [{ type: 'assistant', content: 'usage unavailable' }],
    })
    const step = await fixture.router.execute({
      route: fixture.route,
      messages: [{ role: 'user', content: 'unknown usage' }],
      invocation_identity: fixture.invocationIdentity,
    })

    assert.equal(step.usage, undefined)
  })

  it('requires an injected Router for the routed AgentRuntime entrypoint', async () => {
    await assert.rejects(
      new AgentRuntime(context('missing-router')).runRoutedTurn({
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'missing' }],
        cwd: 'workspace',
      }),
      ModelRouterNotConfiguredError,
    )
  })
})
