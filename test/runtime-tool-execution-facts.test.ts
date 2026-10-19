import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { RuntimeContextFactory } from '../src/runtime/agent-context.js'
import { BudgetManager, createBudgetGrant, createBudgetOperationSequence, createBudgetUsage,
  createBudgetedToolRegistry } from '../src/runtime/budget/index.js'
import { TraceCollector } from '../src/runtime/trace/trace-collector.js'
import { createPermissionContext } from '../src/runtime/permission/permission-context.js'
import { ScopedToolRegistry, getToolExecutionObservation } from '../src/runtime/permission/scoped-tool-registry.js'
import { ToolRegistry, type ToolDefinition, type ToolResult } from '../src/tool.js'

const name = 'memory_fact'
const toolContext = { cwd: '.' }
let sequence = 0
function setup(run: ToolDefinition<{ value: string }>['run'], denied = false) {
  const id = `tool-facts-${++sequence}`
  const context = new RuntimeContextFactory({ namespace: id }).create({ task_id: id, run_id: id,
    session_id: id, agent_id: id, agent_role: 'assistant' })
  const definition: ToolDefinition<{ value: string }> = { name, description: 'In-memory execution facts',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    schema: z.object({ value: z.string() }).strict(), run }
  const tools = new ScopedToolRegistry({ base: new ToolRegistry([definition as ToolDefinition<unknown>]), context,
    trace: new TraceCollector(context.run), permission: createPermissionContext({ agent_id: id,
      agent_role: 'assistant', allowed_tools: [name], denied_tools: denied ? [name] : [], policy_version: 'tool-facts-v1' }) })
  return tools
}

async function budgetedForwarder(tools: ScopedToolRegistry, forward: () => Promise<ToolResult>, optIn = true) {
  const limits = { max_turns: 4, max_tool_calls: 4, max_input_tokens: 1000, max_output_tokens: 100,
    max_provider_attempts: 4, max_agent_attempts: 4, max_revisions: 2 }
  const budget = await BudgetManager.create({ context: tools.context, trace: tools.trace,
    clock: () => new Date('2026-10-18T00:00:00.000Z'),
    budget_grant: createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: `grant-${tools.context.run.run_id}`, root_grant_id: `root-${tools.context.run.run_id}`,
      task_id: tools.context.run.task_id, run_id: tools.context.run.run_id, allocation_sequence: 0,
      scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
      issued_at: '2026-10-18T00:00:00.000Z', allocated_before: createBudgetUsage(), root_limits: limits, limits }) })
  let forwards = 0
  const base = new ToolRegistry([{ name, description: 'Trusted in-memory result forwarding', inputSchema: {},
    schema: z.unknown(), run: async () => { forwards++; return forward() } }])
  const registry = createBudgetedToolRegistry({ base, budget, ...(optIn ? { executionFactSource: tools } : {}), sequence: createBudgetOperationSequence({
    run_id: tools.context.run.run_id, identity: tools.context.identity, parent_operation_id: 'tool-facts-budget' }) })
  return { registry, budget, forwards: () => forwards }
}

describe('ScopedToolRegistry trusted execution facts', () => {
  it('reports unknown-tool rejection as definitely not executed', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: true, output: 'unused' } })
    const observed = await tools.executeWithFacts('missing_fact', {}, toolContext)
    assert.equal(observed.returned, false)
    assert.deepEqual(observed.execution, { toolName: 'missing_fact', fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED',
      rejectionCode: 'TOOL_NOT_FOUND' })
    assert.equal(calls, 0)
  })

  it('does not confuse a schema failure result with body entry', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: true, output: 'unused' } })
    const observed = await tools.executeWithFacts(name, { value: 4 }, toolContext)
    assert.equal(observed.returned, true)
    assert.equal(observed.result.ok, false)
    assert.deepEqual(observed.execution, { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED' })
    assert.equal(observed.execution.rejectionCode, undefined)
    assert.equal(getToolExecutionObservation(observed.result, name), observed.execution)
    assert.equal(calls, 0)
  })

  it('confirms successful original-body execution', async () => {
    let calls = 0
    const tools = setup(async input => { calls++; return { ok: true, output: input.value } })
    const observed = await tools.executeWithFacts(name, { value: 'confirmed' }, toolContext)
    assert.equal(observed.returned, true)
    assert.equal(observed.result.output, 'confirmed')
    assert.deepEqual(observed.execution, { toolName: name, fact: 'EXECUTED', outcome: 'RETURNED' })
    assert.equal(calls, 1)
  })

  it('retains confirmed entry for an ordinary returned tool failure', async () => {
    const tools = setup(async () => ({ ok: false, output: 'ordinary failure' }))
    const observed = await tools.executeWithFacts(name, { value: 'failure' }, toolContext)
    assert.equal(observed.returned, true)
    assert.equal(observed.result.ok, false)
    assert.deepEqual(observed.execution, { toolName: name, fact: 'EXECUTED', outcome: 'RETURNED' })
  })

  it('keeps body entry while leaving a thrown operation outcome unknown', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; throw new Error('ordinary body exception') })
    const observed = await tools.executeWithFacts(name, { value: 'throw' }, toolContext)
    assert.equal(observed.returned, true)
    assert.equal(observed.result.ok, false)
    assert.equal(observed.result.output, 'ordinary body exception')
    assert.deepEqual(observed.execution, { toolName: name, fact: 'EXECUTED', outcome: 'UNKNOWN' })
    assert.equal(calls, 1)
  })

  it('never accepts tool JSON or copied result objects as trusted observations', async () => {
    const spoof = { ok: true, output: 'untrusted fields',
      execution: { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED' }, executionFact: 'NOT_EXECUTED' }
    const tools = setup(async () => spoof)
    assert.equal(getToolExecutionObservation(spoof, name), undefined)
    const observed = await tools.executeWithFacts(name, { value: 'json' }, toolContext)
    assert.equal(observed.returned, true)
    assert.equal(observed.execution.fact, 'EXECUTED')
    assert.equal(getToolExecutionObservation(observed.result, name), observed.execution)
    assert.equal(getToolExecutionObservation({ ...observed.result }, name), undefined)
    assert.equal(getToolExecutionObservation(JSON.parse(JSON.stringify(observed.result)), name), undefined)
    assert.equal(getToolExecutionObservation(observed.result, 'different_tool'), undefined)
  })

  it('issues a separate observation when tools reuse the same result object', async () => {
    const shared: ToolResult = { ok: true, output: 'shared' }
    const tools = setup(async () => shared)
    const first = await tools.executeWithFacts(name, { value: 'first' }, toolContext)
    const second = await tools.executeWithFacts(name, { value: 'second' }, toolContext)
    assert.equal(first.returned, true); assert.equal(second.returned, true)
    if (!first.returned || !second.returned) throw new Error('Expected results')
    assert.notEqual(first.result, shared); assert.notEqual(second.result, shared)
    assert.notEqual(first.result, second.result); assert.notEqual(first.execution, second.execution)
    assert.equal(getToolExecutionObservation(shared, name), undefined)
    assert.equal(Object.isFrozen(first.execution), true)
    assert.equal(Reflect.set(first.execution, 'fact', 'UNKNOWN'), false)
    assert.equal(getToolExecutionObservation(first.result, name)?.fact, 'EXECUTED')
  })

  it('isolates overlapping invocations of the same catalog and tool', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const tools = setup(async input => {
      if (input.value === 'slow') { await pending; return { ok: true, output: 'slow result' } }
      throw new Error('fast failure')
    })
    const slow = tools.executeWithFacts(name, { value: 'slow' }, toolContext)
    const fast = await tools.executeWithFacts(name, { value: 'fast' }, toolContext)
    release()
    const completed = await slow
    assert.deepEqual(fast.execution, { toolName: name, fact: 'EXECUTED', outcome: 'UNKNOWN' })
    assert.deepEqual(completed.execution, { toolName: name, fact: 'EXECUTED', outcome: 'RETURNED' })
  })

  it('does not treat an opaque delegate return as proof of catalog body entry', async () => {
    let originalCalls = 0; let delegateCalls = 0
    const original = setup(async () => { originalCalls++; return { ok: true, output: 'original' } })
    const delegate = new ToolRegistry([{ name, description: 'Opaque in-memory delegate',
      inputSchema: {}, schema: z.unknown(), run: async () => { delegateCalls++; return { ok: true, output: 'opaque' } } }])
    const tools = original.withExecutionDelegate(() => delegate)
    const observed = await tools.executeWithFacts(name, { value: 'delegate' }, toolContext)
    assert.equal(observed.returned, true)
    assert.deepEqual(observed.execution, { toolName: name, fact: 'UNKNOWN', outcome: 'UNKNOWN' })
    assert.equal(originalCalls, 0); assert.equal(delegateCalls, 1)
  })

  it('isolates catalog ownership even when another catalog has the same tool name', async () => {
    const original = setup(async () => ({ ok: true, output: 'not reached' }))
    const other = setup(async () => ({ ok: true, output: 'other catalog' }))
    const tools = original.withExecutionDelegate(() => other)
    const observed = await tools.executeWithFacts(name, { value: 'other' }, toolContext)
    assert.equal(observed.returned, true)
    assert.deepEqual(observed.execution, { toolName: name, fact: 'UNKNOWN', outcome: 'UNKNOWN' })
  })

  it('releases tool budget for trusted schema nonexecution and readback changes no ledger facts', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: true, output: 'unused' } })
    const app = await budgetedForwarder(tools, async () => {
      const observed = await tools.executeWithFacts(name, { value: 7 }, toolContext)
      if (!observed.returned) throw observed.error
      return observed.result
    })
    const result = await app.registry.execute(name, {}, toolContext)
    assert.equal(result.ok, false)
    assert.equal(calls, 0); assert.equal(app.forwards(), 1)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.deepEqual(ledger.reservations.map(item => item.state), ['RELEASED'])
    const context = await app.budget.getContext()
    assert.equal(context.consumed.tool_calls, 0); assert.equal(context.reserved.tool_calls, 0)
    for (let index = 0; index < 3; index++) {
      assert.deepEqual(getToolExecutionObservation(result, name), { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED' })
      assert.equal(result.ok, false)
      assert.deepEqual(await app.budget.getLedgerSnapshot(), ledger)
    }
    assert.equal(calls, 0); assert.equal(app.forwards(), 1)
  })

  it('commits tool budget for a returned failure after confirmed body entry', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: false, output: 'body returned failure' } })
    const app = await budgetedForwarder(tools, async () => {
      const observed = await tools.executeWithFacts(name, { value: 'failure' }, toolContext)
      if (!observed.returned) throw observed.error
      return observed.result
    })
    const result = await app.registry.execute(name, {}, toolContext)
    assert.equal(result.ok, false)
    assert.deepEqual(getToolExecutionObservation(result, name), { toolName: name, fact: 'EXECUTED', outcome: 'RETURNED' })
    assert.equal(calls, 1); assert.equal(app.forwards(), 1)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['COMMITTED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 1)
    assert.equal((await app.budget.getContext()).reserved.tool_calls, 0)
  })

  it('conservatively commits budget when an entered body throws with unknown outcome', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; throw new Error('operation outcome unavailable') })
    const app = await budgetedForwarder(tools, async () => {
      const observed = await tools.executeWithFacts(name, { value: 'throw' }, toolContext)
      if (!observed.returned) throw observed.error
      return observed.result
    })
    const result = await app.registry.execute(name, {}, toolContext)
    assert.equal(result.ok, false)
    assert.deepEqual(getToolExecutionObservation(result, name), { toolName: name, fact: 'EXECUTED', outcome: 'UNKNOWN' })
    assert.equal(calls, 1); assert.equal(app.forwards(), 1)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['COMMITTED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 1)
  })

  it('conservatively commits budget for an opaque delegate with unknown execution fact', async () => {
    let originalCalls = 0; let opaqueCalls = 0
    const original = setup(async () => { originalCalls++; return { ok: true, output: 'unused' } })
    const opaque = original.withExecutionDelegate(() => new ToolRegistry([{ name,
      description: 'Opaque in-memory operation', inputSchema: {}, schema: z.unknown(),
      run: async () => { opaqueCalls++; return { ok: false, output: 'unknown external outcome' } } }]))
    const app = await budgetedForwarder(opaque, async () => {
      const observed = await opaque.executeWithFacts(name, { value: 'opaque' }, toolContext)
      if (!observed.returned) throw observed.error
      return observed.result
    })
    const result = await app.registry.execute(name, {}, toolContext)
    assert.deepEqual(getToolExecutionObservation(result, name), { toolName: name, fact: 'UNKNOWN', outcome: 'UNKNOWN' })
    assert.equal(originalCalls, 0); assert.equal(opaqueCalls, 1); assert.equal(app.forwards(), 1)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['COMMITTED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 1)
  })

  it('does not refund budget based on tool JSON or a copy of a valid nonexecution result', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: true, output: 'unused' } })
    const spoof = { ok: false, output: 'model-shaped failure',
      execution: { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED' } }
    let forwards = 0
    const app = await budgetedForwarder(tools, async () => {
      const observed = await tools.executeWithFacts(name, { value: 8 }, toolContext)
      if (!observed.returned) throw observed.error
      assert.equal(observed.execution.fact, 'NOT_EXECUTED')
      forwards++
      return forwards === 1 ? spoof : { ...observed.result }
    })
    for (let index = 0; index < 2; index++) {
      const result = await app.registry.execute(name, {}, toolContext)
      assert.equal(result.ok, false)
      assert.equal(getToolExecutionObservation(result, name), undefined)
    }
    assert.equal(calls, 0); assert.equal(app.forwards(), 2)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['COMMITTED', 'COMMITTED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 2)
    assert.equal((await app.budget.getContext()).reserved.tool_calls, 0)
  })

  it('does not refund a new budget operation using a genuine receipt from an earlier operation', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: true, output: 'unused' } })
    let historical: ToolResult | undefined
    const app = await budgetedForwarder(tools, async () => {
      if (historical) return historical
      const observed = await tools.executeWithFacts(name, { value: 9 }, toolContext)
      if (!observed.returned) throw observed.error
      assert.equal(observed.execution.fact, 'NOT_EXECUTED')
      historical = observed.result
      return historical
    })
    const first = await app.registry.execute(name, {}, toolContext)
    assert.equal(first, historical)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['RELEASED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 0)
    const second = await app.registry.execute(name, {}, toolContext)
    assert.equal(second, first)
    assert.deepEqual(getToolExecutionObservation(second, name), { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED' })
    assert.equal(calls, 0); assert.equal(app.forwards(), 2)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['RELEASED', 'COMMITTED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 1)
    assert.equal((await app.budget.getContext()).reserved.tool_calls, 0)
  })

  it('does not refund for a fresh nonexecution receipt from a foreign catalog with the same tool name', async () => {
    let expectedCalls = 0; let foreignCalls = 0
    const expected = setup(async () => { expectedCalls++; return { ok: true, output: 'unused expected' } })
    const foreign = setup(async () => { foreignCalls++; return { ok: true, output: 'unused foreign' } })
    const app = await budgetedForwarder(expected, async () => {
      const observed = await foreign.executeWithFacts(name, { value: 10 }, toolContext)
      if (!observed.returned) throw observed.error
      assert.equal(observed.execution.fact, 'NOT_EXECUTED')
      return observed.result
    })
    const result = await app.registry.execute(name, {}, toolContext)
    assert.deepEqual(getToolExecutionObservation(result, name), { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED' })
    assert.equal(expectedCalls, 0); assert.equal(foreignCalls, 0); assert.equal(app.forwards(), 1)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['COMMITTED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 1)
  })

  it('keeps legacy conservative accounting without explicit execution-fact-source opt-in', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: true, output: 'unused' } })
    const app = await budgetedForwarder(tools, async () => {
      const observed = await tools.executeWithFacts(name, { value: 11 }, toolContext)
      if (!observed.returned) throw observed.error
      return observed.result
    }, false)
    const result = await app.registry.execute(name, {}, toolContext)
    assert.deepEqual(getToolExecutionObservation(result, name), { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED' })
    assert.equal(calls, 0); assert.equal(app.forwards(), 1)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['COMMITTED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 1)
  })

  it('preserves trusted ordinary permission-rejection facts through Registry error conversion', async () => {
    let calls = 0
    const tools = setup(async () => { calls++; return { ok: true, output: 'unused' } }, true)
    const app = await budgetedForwarder(tools, async () => {
      const observed = await tools.executeWithFacts(name, { value: 'denied' }, toolContext)
      assert.equal(observed.returned, false)
      assert.deepEqual(observed.execution, { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED',
        rejectionCode: 'PERMISSION_DENIED' })
      if (observed.returned) throw new Error('Expected ordinary permission rejection')
      throw observed.error
    })
    const result = await app.registry.execute(name, {}, toolContext)
    assert.equal(result.ok, false)
    assert.match(result.output, /Permission denied/)
    assert.deepEqual(Object.keys(result).sort(), ['ok', 'output'])
    assert.deepEqual(getToolExecutionObservation(result, name), { toolName: name, fact: 'NOT_EXECUTED', outcome: 'NOT_STARTED',
      rejectionCode: 'PERMISSION_DENIED' })
    assert.equal(getToolExecutionObservation(result, name)?.rejectionCode, 'PERMISSION_DENIED')
    assert.equal(calls, 0); assert.equal(app.forwards(), 1)
    assert.deepEqual((await app.budget.getLedgerSnapshot()).reservations.map(item => item.state), ['RELEASED'])
    assert.equal((await app.budget.getContext()).consumed.tool_calls, 0)
    assert.equal((await app.budget.getContext()).reserved.tool_calls, 0)
  })
})
