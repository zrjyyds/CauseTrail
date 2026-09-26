import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  BudgetManager,
  ExplicitModelRouter,
  InMemoryBudgetLedgerStore,
  MockModelProvider,
  ProviderRegistry,
  RuntimeContextFactory,
  RuntimeInvocationDispatchError,
  ScopedToolRegistry,
  TraceCollector,
  createBudgetGrant,
  createModelCapability,
  createPermissionContext,
  createProviderModelIdentity,
} from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'

const modelA = createProviderModelIdentity({
  provider_id: 'deepseek-offline',
  model_id: 'deepseek-model-a',
  model_version: 'offline-a-v1',
})
const modelB = createProviderModelIdentity({
  provider_id: 'openai-offline',
  model_id: 'openai-model-b',
  model_version: 'offline-b-v2',
})

const capabilities = createModelCapability({
  chat: true,
  stream: false,
  tool_calling: false,
  vision: false,
  context_window: 8192,
})

function limits() {
  return {
    max_turns: 5,
    max_tool_calls: 0,
    max_input_tokens: 10000,
    max_output_tokens: 100,
    max_provider_attempts: 5,
    max_agent_attempts: 1,
    max_revisions: 0,
  }
}

function context() {
  return new RuntimeContextFactory({ namespace: 'multi-provider-offline' }).create({
    task_id: 'task-multi-provider-offline',
    run_id: 'run-multi-provider-offline',
    session_id: 'session-multi-provider-offline',
    agent_id: 'agent-multi-provider-offline',
  })
}

async function budgetFor(
  agentContext: ReturnType<typeof context>,
  trace: TraceCollector,
): Promise<BudgetManager> {
  const budgetLimits = limits()
  return BudgetManager.create({
    context: agentContext,
    trace,
    store: new InMemoryBudgetLedgerStore(),
    budget_grant: createBudgetGrant({
      schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: 'grant-multi-provider-offline',
      root_grant_id: 'root-multi-provider-offline',
      allocation_sequence: 0,
      task_id: agentContext.run.task_id,
      run_id: agentContext.run.run_id,
      scope: 'INITIAL_EXECUTION',
      revision_no: 0,
      issued_by: 'SUPERVISOR',
      accounting_owner: 'MINICODE_RUNTIME',
      issued_at: '2026-09-23T00:00:00.000Z',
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
      root_limits: budgetLimits,
      limits: budgetLimits,
    }),
  })
}

function scopedTools(
  agentContext: ReturnType<typeof context>,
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
      policy_version: 'phase934-offline',
    }),
  })
}

function providerA(): MockModelProvider {
  return new MockModelProvider({
    provider_id: modelA.provider_id,
    models: [{ identity: modelA, capabilities }],
    responses: [
      {
        type: 'assistant',
        content: 'DEEPSEEK_OFFLINE_A1',
        usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, source: 'mock' },
      },
      {
        type: 'assistant',
        content: 'DEEPSEEK_OFFLINE_A2',
        usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, source: 'mock' },
      },
    ],
  })
}

function providerB(): MockModelProvider {
  return new MockModelProvider({
    provider_id: modelB.provider_id,
    models: [{ identity: modelB, capabilities }],
    dispatch_failure: 'openai-offline dispatch rejected before acceptance',
  })
}

describe('Multi-provider offline composition', () => {
  it('routes two Providers explicitly through one Runtime governance boundary', async () => {
    const agentContext = context()
    const trace = new TraceCollector(agentContext.run)
    const budget = await budgetFor(agentContext, trace)
    const a = providerA()
    const b = providerB()
    const registry = new ProviderRegistry()
    registry.registerProvider(a)
    registry.registerProvider(b)
    const router = new ExplicitModelRouter(registry, {
      assistant: {
        provider_id: modelA.provider_id,
        model_id: modelA.model_id,
        model_version: modelA.model_version,
      },
    })
    const runtime = new AgentRuntime(
      agentContext,
      undefined,
      trace,
      budget,
      router,
    )

    const run = async (route: { provider_id: string; model_id: string; model_version: string }, operation_id: string) => (
      runtime.runRoutedTurn({
        tools: scopedTools(agentContext, trace),
        messages: [{ role: 'user', content: 'offline multi-provider turn' }],
        cwd: 'workspace',
        maxSteps: 1,
      }, { route, operation_id })
    )

    const firstA = await run(modelA, 'multi-provider-a-1')
    assert.equal(firstA.at(-1)?.content, 'DEEPSEEK_OFFLINE_A1')

    await assert.rejects(
      run(modelB, 'multi-provider-b-failure'),
      error => error instanceof RuntimeInvocationDispatchError,
    )

    const secondA = await run(modelA, 'multi-provider-a-2')
    assert.equal(secondA.at(-1)?.content, 'DEEPSEEK_OFFLINE_A2')

    assert.equal(a.calls().length, 2)
    assert.equal(a.calls()[0]?.model.provider_id, modelA.provider_id)
    assert.equal(a.calls()[1]?.model.model_id, modelA.model_id)
    assert.equal(b.calls().length, 1)
    assert.equal(b.calls()[0]?.model.provider_id, modelB.provider_id)

    const events = trace.read()
    const modelEvents = events.filter(event => (
      event.event_type === 'MODEL_REQUESTED'
      || event.event_type === 'MODEL_RESPONDED'
    ))
    assert.equal(modelEvents.length, 6)
    assert.deepEqual(
      modelEvents.map(event => event.provider_model_identity),
      [
        modelA, modelA,
        modelB, modelB,
        modelA, modelA,
      ],
    )
    assert.ok(modelEvents.every(event => (
      event.task_id === agentContext.run.task_id
      && event.run_id === agentContext.run.run_id
      && event.session_id === agentContext.run.session_id
      && event.agent_id === agentContext.identity.agent_id
    )))
    for (const event of modelEvents) {
      assert.deepEqual(event.model_identity, agentContext.identity.model_identity)
    }
    assert.ok(events.some(event => (
      event.event_type === 'MODEL_RESPONDED'
      && event.status === 'FAILED'
      && event.provider_model_identity?.provider_id === modelB.provider_id
    )))

    const ledger = await budget.getLedgerSnapshot()
    const modelReservations = ledger.reservations.filter(
      reservation => reservation.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(modelReservations.length, 3)
    assert.deepEqual(
      modelReservations.map(reservation => reservation.state),
      ['COMMITTED', 'RELEASED', 'COMMITTED'],
    )
    assert.ok(modelReservations.filter(reservation => reservation.state === 'COMMITTED')
      .every(reservation => reservation.accounting_quality === 'ACTUAL'))
    assert.equal(ledger.consumed.input_tokens, 12)
    assert.equal(ledger.consumed.output_tokens, 5)
    assert.equal(ledger.consumed.provider_attempts, 2)
  })
})
