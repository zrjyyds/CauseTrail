import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'

import { runAgentTurn } from '../src/agent-loop.js'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  BudgetExceeded,
  BudgetManager,
  BudgetOperationConflict,
  BudgetReconciliationRequired,
  InMemoryBudgetLedgerStore,
  RuntimeContextFactory,
  TraceCollector,
  createBudgetGrant,
  deserializeBudgetContext,
  deserializeBudgetGrant,
  deserializeBudgetLedgerSnapshot,
  serializeBudgetContext,
  serializeBudgetGrant,
  serializeBudgetLedgerSnapshot,
  type AgentContext,
  type BudgetGrant,
  type BudgetLimits,
} from '../src/runtime/index.js'
import { ToolRegistry, type ToolDefinition } from '../src/tool.js'
import type { ModelAdapter } from '../src/types.js'

const NOW = '2026-09-20T08:00:00.000Z'

function context(): AgentContext {
  return new RuntimeContextFactory({ namespace: 'phase9.2.3-tests' }).create({
    task_id: 'task-budget-001',
    run_id: 'run-budget-001',
    session_id: 'session-budget-001',
    agent_id: 'agent-budget-001',
  })
}

function limits(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  return {
    max_turns: 8,
    max_tool_calls: 8,
    max_input_tokens: 1000,
    max_output_tokens: 100,
    max_cost: { currency: 'USD', amount_micros: 100_000 },
    max_provider_attempts: 8,
    max_agent_attempts: 4,
    max_revisions: 2,
    ...overrides,
  }
}

function grant(overrides: {
  limits?: Partial<BudgetLimits>
  deadline?: string
  task_id?: string
  run_id?: string
} = {}): BudgetGrant {
  const bounded = limits(overrides.limits)
  return createBudgetGrant({
    schema_version: INTEGRATION_SCHEMA_VERSION,
    grant_id: 'grant-budget-001',
    root_grant_id: 'root-grant-budget-001',
    allocation_sequence: 0,
    task_id: overrides.task_id ?? 'task-budget-001',
    run_id: overrides.run_id ?? 'run-budget-001',
    scope: 'INITIAL_EXECUTION',
    revision_no: 0,
    issued_by: 'SUPERVISOR',
    accounting_owner: 'MINICODE_RUNTIME',
    issued_at: '2026-09-20T00:00:00.000Z',
    ...(overrides.deadline === undefined ? {} : { deadline: overrides.deadline }),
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
    root_limits: bounded,
    limits: bounded,
  })
}

async function manager(options: {
  budgetGrant?: BudgetGrant
  store?: InMemoryBudgetLedgerStore
  trace?: TraceCollector
  now?: string
} = {}): Promise<BudgetManager> {
  return BudgetManager.create({
    context: context(),
    budget_grant: options.budgetGrant ?? grant(),
    store: options.store,
    trace: options.trace,
    clock: () => new Date(options.now ?? NOW),
  })
}

function finalModel(content = 'budget parity result'): ModelAdapter {
  return {
    async next() {
      return { type: 'assistant', content }
    },
  }
}

describe('Phase 9.2.3 durable Budget foundation', () => {
  it('validates, freezes, and round-trips the Contract V1 BudgetGrant', () => {
    const value = grant({ deadline: '2026-09-20T12:00:00.000Z' })
    const serialized = serializeBudgetGrant(value)
    const roundTripped = deserializeBudgetGrant(serialized)

    assert.deepEqual(roundTripped, value)
    assert.equal(serializeBudgetGrant(roundTripped), serialized)
    assert.ok(Object.isFrozen(value))
    assert.ok(Object.isFrozen(value.limits))
    assert.ok(Object.isFrozen(value.limits.max_cost))
    assert.throws(() => createBudgetGrant({ ...value, issued_by: 'MINICODE' }))
  })

  it('rejects a grant whose task/run identity differs from AgentContext', async () => {
    await assert.rejects(
      BudgetManager.create({
        context: context(),
        budget_grant: grant({ run_id: 'run-other-001' }),
      }),
      /task_id\/run_id must match/,
    )
  })

  it('consumes known usage and exposes the exact remaining budget', async () => {
    const budget = await manager()
    const state = await budget.consume({
      operation_id: 'operation-consume-001',
      kind: 'MANUAL',
    }, {
      turns: 1,
      input_tokens: 25,
      cost_amount_micros: 2000,
    })

    assert.equal(state.consumed.turns, 1)
    assert.equal(state.consumed.input_tokens, 25)
    assert.equal(state.remaining.turns, 7)
    assert.equal(state.remaining.input_tokens, 975)
    assert.equal(state.remaining.cost_amount_micros, 98_000)
  })

  it('makes direct consumption idempotent by operation_id', async () => {
    const budget = await manager()
    const operation = { operation_id: 'operation-idempotent-001', kind: 'TURN' } as const
    await budget.consume(operation, { turns: 1 })
    await budget.consume(operation, { turns: 1 })

    const state = await budget.getContext()
    assert.equal(state.consumed.turns, 1)
    assert.equal(state.ledger_revision, 1)
  })

  it('reserves capacity atomically before execution', async () => {
    const budget = await manager()
    const receipt = await budget.reserve({
      operation_id: 'operation-reserve-001',
      kind: 'MODEL_REQUEST',
    }, { input_tokens: 100, output_tokens: 40, provider_attempts: 1 })
    const reservation = receipt.reservation
    const state = await budget.getContext()

    assert.equal(receipt.acquired, true)
    assert.equal(reservation.state, 'RESERVED')
    assert.equal(state.reserved.input_tokens, 100)
    assert.equal(state.remaining.input_tokens, 900)
    assert.equal(state.remaining.output_tokens, 60)
    assert.deepEqual(state.active_reservation_ids, [reservation.reservation_id])
  })

  it('commits actual usage and returns unused reservation capacity', async () => {
    const budget = await manager()
    const receipt = await budget.reserve({
      operation_id: 'operation-commit-001',
      kind: 'MODEL_REQUEST',
    }, { input_tokens: 100, output_tokens: 50, provider_attempts: 1 })
    const reservation = receipt.reservation
    const committed = await budget.commit(reservation.reservation_id, {
      input_tokens: 80,
      output_tokens: 12,
      provider_attempts: 1,
    })
    const state = await budget.getContext()

    assert.equal(committed.state, 'COMMITTED')
    assert.equal(state.reserved.input_tokens, 0)
    assert.equal(state.consumed.input_tokens, 80)
    assert.equal(state.consumed.output_tokens, 12)
    assert.equal(state.remaining.output_tokens, 88)
  })

  it('releases a reservation only while no execution was committed', async () => {
    const budget = await manager()
    const receipt = await budget.reserve({
      operation_id: 'operation-release-001',
      kind: 'TOOL_CALL',
      tool_name: 'offline_echo',
    }, { tool_calls: 1 })
    const reservation = receipt.reservation
    const released = await budget.release(
      reservation.reservation_id,
      'dispatch was cancelled',
    )
    const state = await budget.getContext()

    assert.equal(released.state, 'RELEASED')
    assert.equal(state.reserved.tool_calls, 0)
    assert.equal(state.consumed.tool_calls, 0)
    await assert.rejects(
      budget.commit(reservation.reservation_id, { tool_calls: 1 }),
      BudgetOperationConflict,
    )
  })

  it('serializes concurrent reservations so capacity cannot be oversubscribed', async () => {
    const budget = await manager({
      budgetGrant: grant({ limits: { max_tool_calls: 1 } }),
    })
    const outcomes = await Promise.allSettled([
      budget.reserve({
        operation_id: 'operation-atomic-001',
        kind: 'TOOL_CALL',
        tool_name: 'first',
      }, { tool_calls: 1 }),
      budget.reserve({
        operation_id: 'operation-atomic-002',
        kind: 'TOOL_CALL',
        tool_name: 'second',
      }, { tool_calls: 1 }),
    ])

    assert.equal(outcomes.filter(value => value.status === 'fulfilled').length, 1)
    const rejected = outcomes.find(value => value.status === 'rejected')
    assert.ok(rejected && rejected.status === 'rejected')
    assert.ok(rejected.reason instanceof BudgetExceeded)
    assert.equal((await budget.getContext()).reserved.tool_calls, 1)
  })

  it('classifies exhaustion as a BLOCKED Runtime control state', async () => {
    const budget = await manager({
      budgetGrant: grant({ limits: { max_turns: 0 } }),
    })

    await assert.rejects(
      budget.consume({
        operation_id: 'operation-exhausted-001',
        kind: 'TURN',
      }, { turns: 1 }),
      (error: unknown) => {
        assert.ok(error instanceof BudgetExceeded)
        assert.equal(error.code, 'BUDGET_EXHAUSTED')
        assert.equal(error.execution_state, 'BLOCKED')
        assert.equal(error.retryable, false)
        assert.equal(error.violations[0]?.dimension, 'turns')
        return true
      },
    )
  })

  it('blocks admission at the deadline without turning it into task failure', async () => {
    const budget = await manager({
      budgetGrant: grant({ deadline: '2026-09-20T09:00:00.000Z' }),
      now: '2026-09-20T09:00:00.000Z',
    })

    const state = await budget.getContext()
    assert.equal(state.deadline_exceeded, true)
    assert.equal(state.blocked, true)
    await assert.rejects(
      budget.consume({
        operation_id: 'operation-deadline-001',
        kind: 'MANUAL',
      }, { turns: 1 }),
      BudgetExceeded,
    )
  })

  it('settles post-dispatch overage and blocks future work', async () => {
    const budget = await manager({
      budgetGrant: grant({ limits: { max_output_tokens: 10 } }),
    })
    const receipt = await budget.reserve({
      operation_id: 'operation-overage-001',
      kind: 'MODEL_REQUEST',
    }, { output_tokens: 5 })
    const reservation = receipt.reservation
    await budget.commit(reservation.reservation_id, { output_tokens: 12 })

    const state = await budget.getContext()
    assert.equal(state.consumed.output_tokens, 12)
    assert.equal(state.remaining.output_tokens, 0)
    assert.equal(state.blocked, true)
    await assert.rejects(
      budget.consume({
        operation_id: 'operation-after-overage-001',
        kind: 'MANUAL',
      }, { turns: 1 }),
      BudgetExceeded,
    )
  })

  it('rejects reuse of an operation ID with different semantics', async () => {
    const budget = await manager()
    await budget.consume({
      operation_id: 'operation-conflict-001',
      kind: 'TURN',
    }, { turns: 1 })
    await assert.rejects(
      budget.consume({
        operation_id: 'operation-conflict-001',
        kind: 'MANUAL',
      }, { tool_calls: 1 }),
      BudgetOperationConflict,
    )
  })

  it('round-trips BudgetContext and durable ledger snapshots', async () => {
    const budget = await manager()
    await budget.consume({
      operation_id: 'operation-serialization-001',
      kind: 'MANUAL',
    }, { agent_attempts: 1 })
    const state = await budget.getContext()
    const snapshot = await budget.getLedgerSnapshot()

    assert.deepEqual(
      deserializeBudgetContext(serializeBudgetContext(state)),
      state,
    )
    assert.deepEqual(
      deserializeBudgetLedgerSnapshot(serializeBudgetLedgerSnapshot(snapshot)),
      snapshot,
    )
  })

  it('rehydrates a store and preserves operation idempotency across restart', async () => {
    const store = new InMemoryBudgetLedgerStore()
    const first = await manager({ store })
    const operation = {
      operation_id: 'operation-restart-001',
      kind: 'AGENT_RETRY',
    } as const
    await first.consume(operation, { agent_attempts: 1 })

    const restored = new InMemoryBudgetLedgerStore(await store.export())
    const second = await manager({ store: restored })
    await second.consume(operation, { agent_attempts: 1 })

    assert.equal((await second.getContext()).consumed.agent_attempts, 1)
    assert.equal((await second.getContext()).ledger_revision, 1)
  })

  it('associates ledger and BudgetContext with task, run, and Agent identity', async () => {
    const budget = await manager()
    await budget.consume({
      operation_id: 'operation-identity-001',
      kind: 'MANUAL',
    }, { revisions: 1 })
    const state = await budget.getContext()
    const snapshot = await budget.getLedgerSnapshot()

    assert.equal(state.task_id, 'task-budget-001')
    assert.equal(state.run_id, 'run-budget-001')
    assert.equal(state.agent_id, 'agent-budget-001')
    assert.equal(state.agent_role, 'assistant')
    assert.equal(snapshot.consumptions[0]?.operation.agent_id, 'agent-budget-001')
  })

  it('emits bounded Runtime consumption facts with no Evidence field', async () => {
    const agentContext = context()
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const budget = await manager({ trace })
    await budget.consume({
      operation_id: 'operation-trace-001',
      kind: 'MANUAL',
    }, { tool_calls: 1 })

    const event = trace.read()[0]
    assert.equal(event?.event_type, 'STATE_CHANGED')
    assert.equal(event?.status, 'OBSERVED')
    assert.equal(event?.task_id, 'task-budget-001')
    assert.equal(event?.run_id, 'run-budget-001')
    assert.equal(event?.agent_id, 'agent-budget-001')
    assert.equal(event?.budget_metadata?.action, 'CONSUMED')
    assert.equal(event?.budget_metadata?.delta.tool_calls, 1)
    assert.equal('evidence' in (event ?? {}), false)
    assert.ok(Object.isFrozen(event?.budget_metadata))
  })

  it('accounts model and tool boundaries through the optional AgentRuntime facade', async () => {
    const agentContext = context()
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const budget = await manager({ trace })
    let modelCall = 0
    const model: ModelAdapter = {
      async next() {
        modelCall += 1
        if (modelCall === 1) {
          return {
            type: 'tool_calls',
            calls: [{
              id: 'tool-call-budget-001',
              toolName: 'offline_echo',
              input: { value: 'hello' },
            }],
            usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7, source: 'test' },
          }
        }
        return {
          type: 'assistant',
          content: 'budgeted tool flow complete',
          usage: { inputTokens: 6, outputTokens: 2, totalTokens: 8, source: 'test' },
        }
      },
    }
    const tool: ToolDefinition<{ value: string }> = {
      name: 'offline_echo',
      description: 'Offline deterministic tool.',
      inputSchema: { type: 'object' },
      schema: z.object({ value: z.string() }),
      async run(input) {
        return { ok: true, output: input.value }
      },
    }
    const messages = await new AgentRuntime(
      agentContext,
      undefined,
      trace,
      budget,
    ).runTurn({
      model,
      tools: new ToolRegistry([tool as ToolDefinition<unknown>]),
      messages: [{ role: 'user', content: 'use the offline tool' }],
      cwd: 'workspace',
      maxSteps: 3,
    }, { operation_id: 'runtime-turn-budget-001' })
    const state = await budget.getContext()

    assert.equal(messages.at(-1)?.role, 'assistant')
    assert.equal(state.consumed.turns, 1)
    assert.equal(state.consumed.tool_calls, 1)
    assert.equal(state.consumed.provider_attempts, 2)
    assert.equal(state.consumed.input_tokens, 10)
    assert.equal(state.consumed.output_tokens, 5)
    assert.equal(state.consumed.cost_amount_micros, 0)
  })

  it('blocks AgentRuntime before model dispatch when turn budget is exhausted', async () => {
    const agentContext = context()
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const budget = await manager({
      trace,
      budgetGrant: grant({ limits: { max_turns: 0 } }),
    })
    let modelCalls = 0
    await assert.rejects(
      new AgentRuntime(agentContext, undefined, trace, budget).runTurn({
        model: {
          async next() {
            modelCalls += 1
            return { type: 'assistant', content: 'must not execute' }
          },
        },
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'blocked' }],
        cwd: 'workspace',
      }, { operation_id: 'runtime-turn-blocked-001' }),
      BudgetExceeded,
    )

    assert.equal(modelCalls, 0)
    assert.deepEqual(trace.read().map(event => [event.event_type, event.status]), [
      ['RUN_STARTED', 'STARTED'],
      ['TASK_RECEIVED', 'OBSERVED'],
      ['STATE_CHANGED', 'BLOCKED'],
      ['RUN_COMPLETED', 'BLOCKED'],
    ])
    assert.equal(trace.read().some(event => event.event_type === 'ERROR_OCCURRED'), false)
  })

  it('does not dispatch a completed operation again when a turn is replayed', async () => {
    const agentContext = context()
    const trace = new TraceCollector(agentContext.run, {
      clock: () => new Date(NOW),
    })
    const budget = await manager({ trace })
    let modelCalls = 0
    const model: ModelAdapter = {
      async next() {
        modelCalls += 1
        return {
          type: 'assistant',
          content: 'recorded once',
          usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4, source: 'test' },
        }
      },
    }
    const runtime = new AgentRuntime(agentContext, undefined, trace, budget)
    const args = {
      model,
      tools: new ToolRegistry([]),
      messages: [{ role: 'user' as const, content: 'stable replay' }],
      cwd: 'workspace',
    }
    await runtime.runTurn(args, { operation_id: 'runtime-turn-replay-001' })
    await assert.rejects(
      runtime.runTurn(args, { operation_id: 'runtime-turn-replay-001' }),
      BudgetReconciliationRequired,
    )

    const state = await budget.getContext()
    assert.equal(modelCalls, 1)
    assert.equal(state.consumed.turns, 1)
    assert.equal(state.consumed.provider_attempts, 1)
    assert.equal(trace.read().at(-1)?.status, 'BLOCKED')
  })

  it('keeps direct and facade Agent behavior unchanged when no budget is attached', async () => {
    const direct = await runAgentTurn({
      model: finalModel(),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'parity' }],
      cwd: 'workspace',
    })
    const throughFacade = await new AgentRuntime(context()).runTurn({
      model: finalModel(),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'parity' }],
      cwd: 'workspace',
    })

    assert.deepEqual(throughFacade, direct)
  })
})
