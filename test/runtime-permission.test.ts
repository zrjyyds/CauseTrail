import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'

import { runAgentTurn } from '../src/agent-loop.js'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  BudgetExceeded,
  BudgetManager,
  PermissionDenied,
  RuntimeContextFactory,
  ScopedToolRegistry,
  ToolNotFound,
  ToolScope,
  TraceCollector,
  createBudgetGrant,
  createPermissionContext,
  createRolePermissionContext,
  createScopedModelSession,
  deserializePermissionContext,
  serializePermissionContext,
  ScopedModelBindingRequired,
  type AgentContext,
  type BudgetGrant,
  type RuntimeAgentRole,
} from '../src/runtime/index.js'
import {
  ToolRegistry,
  type ToolDefinition,
} from '../src/tool.js'
import { createDefaultToolRegistry } from '../src/tools/index.js'
import type { ModelAdapter } from '../src/types.js'

const NOW = '2026-09-21T08:00:00.000Z'
const BUILT_INS = Object.freeze([
  'ask_user',
  'list_files',
  'grep_files',
  'read_file',
  'write_file',
  'modify_file',
  'edit_file',
  'patch_file',
  'run_command',
  'load_skill',
  'web_fetch',
  'web_search',
])
const READ_ONLY = Object.freeze(['grep_files', 'list_files', 'read_file'])

function context(
  role: RuntimeAgentRole = 'assistant',
  suffix: string = role,
): AgentContext {
  return new RuntimeContextFactory({ namespace: `phase9.2.4-${suffix}` }).create({
    task_id: `task-permission-${suffix}`,
    run_id: `run-permission-${suffix}`,
    session_id: `session-permission-${suffix}`,
    agent_id: `agent-permission-${suffix}`,
    agent_role: role,
  })
}

function collector(agentContext: AgentContext): TraceCollector {
  return new TraceCollector(agentContext.run, {
    clock: () => new Date(NOW),
  })
}

function definition(
  name: string,
  onRun: () => void = () => {},
): ToolDefinition<{ value?: string }> {
  return {
    name,
    description: `Offline ${name} fixture`,
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
    },
    schema: z.object({ value: z.string().optional() }),
    async run(input) {
      onRun()
      return { ok: true, output: `${name}:${input.value ?? 'ok'}` }
    },
  }
}

function registry(names: readonly string[], onRun: () => void = () => {}): ToolRegistry {
  return new ToolRegistry(
    names.map(name => definition(name, onRun) as ToolDefinition<unknown>),
  )
}

function scoped(input: {
  agentContext: AgentContext
  base: ToolRegistry
  allowed: readonly string[]
  denied?: readonly string[]
  trace?: TraceCollector
}): ScopedToolRegistry {
  const trace = input.trace ?? collector(input.agentContext)
  return new ScopedToolRegistry({
    base: input.base,
    context: input.agentContext,
    permission: createPermissionContext({
      agent_id: input.agentContext.identity.agent_id,
      agent_role: input.agentContext.identity.agent_role,
      allowed_tools: input.allowed,
      denied_tools: input.denied,
      policy_version: 'permission-policy-v1',
    }),
    trace,
  })
}

function toolCallingModel(toolName: string): ModelAdapter {
  let request = 0
  return {
    async next() {
      request += 1
      if (request === 1) {
        return {
          type: 'tool_calls',
          calls: [{
            id: `call-${toolName}`,
            toolName,
            input: { value: 'hello' },
          }],
          usage: {
            inputTokens: 2,
            outputTokens: 2,
            totalTokens: 4,
            source: 'offline-test',
          },
        }
      }
      return {
        type: 'assistant',
        content: 'complete',
        usage: {
          inputTokens: 2,
          outputTokens: 2,
          totalTokens: 4,
          source: 'offline-test',
        },
      }
    },
  }
}

function grant(agentContext: AgentContext, maxToolCalls: number): BudgetGrant {
  const limits = {
    max_turns: 2,
    max_tool_calls: maxToolCalls,
    max_input_tokens: 10_000,
    max_output_tokens: 1_000,
    max_provider_attempts: 4,
    max_agent_attempts: 2,
    max_revisions: 1,
  }
  return createBudgetGrant({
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
  })
}

async function budget(
  agentContext: AgentContext,
  trace: TraceCollector,
  maxToolCalls: number,
): Promise<BudgetManager> {
  return BudgetManager.create({
    context: agentContext,
    budget_grant: grant(agentContext, maxToolCalls),
    trace,
    clock: () => new Date(NOW),
  })
}

describe('Phase 9.2.4 scoped Tool permission foundation', () => {
  it('normalizes, freezes, and deterministically serializes PermissionContext', () => {
    const value = createPermissionContext({
      agent_id: 'agent-permission-value',
      agent_role: 'assistant',
      allowed_tools: ['write_file', 'read_file', 'read_file'],
      denied_tools: ['run_command', 'run_command'],
      policy_version: 'policy-v1',
    })
    const serialized = serializePermissionContext(value)
    const roundTripped = deserializePermissionContext(serialized)

    assert.deepEqual(value.allowed_tools, ['read_file', 'write_file'])
    assert.deepEqual(value.denied_tools, ['run_command'])
    assert.deepEqual(roundTripped, value)
    assert.equal(serializePermissionContext(roundTripped), serialized)
    assert.ok(Object.isFrozen(value))
    assert.ok(Object.isFrozen(value.allowed_tools))
    assert.ok(Object.isFrozen(value.denied_tools))
  })

  it('rejects malformed policy data and AgentContext identity mismatch', () => {
    assert.throws(
      () => deserializePermissionContext(JSON.stringify({
        schema_version: 1,
        agent_id: 'agent-a',
        agent_role: 'assistant',
        allowed_tools: [],
        denied_tools: [],
        policy_version: 'v1',
        unexpected: true,
      })),
    )

    const agentContext = context('reviewer', 'identity-mismatch')
    assert.throws(() => new ScopedToolRegistry({
      base: registry(['read_file']),
      context: agentContext,
      permission: createPermissionContext({
        agent_id: 'agent-someone-else',
        agent_role: 'reviewer',
        allowed_tools: ['read_file'],
        policy_version: 'v1',
      }),
      trace: collector(agentContext),
    }), /must match AgentContext identity/)
  })

  it('allows tools through an immutable functional ToolScope update', () => {
    const original = new ToolScope({
      registered_tools: ['read_file'],
      allowed_tools: [],
    })
    const allowed = original.allow('read_file')

    assert.equal(original.canExecute('read_file'), false)
    assert.equal(allowed.canExecute('read_file'), true)
    assert.ok(Object.isFrozen(original))
    assert.ok(Object.isFrozen(allowed))
  })

  it('gives explicit deny precedence over allow', () => {
    const denied = new ToolScope({
      registered_tools: ['read_file'],
      allowed_tools: ['read_file'],
      denied_tools: ['read_file'],
    }).allow('read_file')

    assert.equal(denied.canExecute('read_file'), false)
  })

  it('fails closed for a tool outside the catalog snapshot', () => {
    const scope = new ToolScope({
      registered_tools: ['read_file'],
      allowed_tools: ['read_file'],
    }).allow('future_tool')

    assert.equal(scope.canExecute('future_tool'), false)
  })

  it('maps all four roles to deterministic default Tool scopes', () => {
    const registered = [...BUILT_INS, 'mcp__demo__dangerous']
    const expected: Record<RuntimeAgentRole, readonly string[]> = {
      assistant: [...registered].sort(),
      supervisor: READ_ONLY,
      executor: READ_ONLY,
      reviewer: READ_ONLY,
    }

    for (const role of ['assistant', 'supervisor', 'executor', 'reviewer'] as const) {
      const agentContext = context(role, `role-${role}`)
      const permission = createRolePermissionContext({
        identity: agentContext.identity,
        registered_tools: registered,
        policy_version: 'role-default-v1',
      })
      assert.deepEqual(permission.allowed_tools, expected[role])
    }

    const executor = context('executor', 'executor-assignment')
    const assigned = createRolePermissionContext({
      identity: executor.identity,
      registered_tools: registered,
      policy_version: 'executor-assignment-v1',
      additional_allowed_tools: ['write_file', 'run_command'],
    })
    assert.deepEqual(assigned.allowed_tools, [
      ...READ_ONLY,
      'run_command',
      'write_file',
    ].sort())
  })

  it('keeps the frozen role matrix aligned with the actual default registry', async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), 'minicode-permission-'))
    try {
      const tools = await createDefaultToolRegistry({ cwd: workspace, runtime: null })
      assert.deepEqual(tools.list().map(tool => tool.name), BUILT_INS)
      await tools.dispose()
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('prevents a PermissionContext from widening a reviewer role ceiling', () => {
    const agentContext = context('reviewer', 'reviewer-ceiling')
    const tools = scoped({
      agentContext,
      base: registry(['read_file', 'write_file', 'run_command', 'web_fetch']),
      allowed: ['read_file', 'write_file', 'run_command', 'web_fetch'],
    })

    assert.equal(tools.checkPermission('read_file').allowed, true)
    assert.deepEqual(tools.checkPermission('write_file'), {
      allowed: false,
      code: 'PERMISSION_DENIED',
      reason: 'ROLE_CEILING',
    })
    assert.equal(tools.checkPermission('run_command').allowed, false)
    assert.equal(tools.checkPermission('web_fetch').allowed, false)
  })

  it('uses one predicate for list, resolve, find, and permission checks', () => {
    const agentContext = context('assistant', 'visibility')
    const tools = scoped({
      agentContext,
      base: registry(['read_file', 'write_file', 'run_command']),
      allowed: ['read_file', 'write_file'],
      denied: ['write_file'],
    })
    const leaked = tools.list()
    leaked.length = 0

    assert.deepEqual(tools.listAvailableTools().map(tool => tool.name), ['read_file'])
    assert.equal(tools.find('read_file')?.name, 'read_file')
    assert.equal(tools.resolveTool('write_file'), undefined)
    assert.equal(tools.checkPermission('read_file').allowed, true)
    assert.equal(tools.checkPermission('write_file').allowed, false)
  })

  it('enforces PermissionDenied before any ToolDefinition side effect', async () => {
    const agentContext = context('reviewer', 'execution-denied')
    let runs = 0
    const tools = scoped({
      agentContext,
      base: registry(['read_file', 'write_file'], () => { runs += 1 }),
      allowed: ['read_file'],
    })

    await assert.rejects(
      tools.execute('write_file', {}, { cwd: 'workspace' }),
      (error: unknown) => {
        assert.ok(error instanceof PermissionDenied)
        assert.equal(error.code, 'PERMISSION_DENIED')
        assert.equal(error.execution_state, 'BLOCKED')
        assert.equal(error.retryable, false)
        return true
      },
    )
    assert.equal(runs, 0)
  })

  it('classifies unknown tools separately from permission denial', async () => {
    const agentContext = context('assistant', 'unknown-tool')
    let runs = 0
    const tools = scoped({
      agentContext,
      base: registry(['read_file'], () => { runs += 1 }),
      allowed: ['read_file'],
    })

    await assert.rejects(
      tools.execute('missing_tool', {}, { cwd: 'workspace' }),
      (error: unknown) => {
        assert.ok(error instanceof ToolNotFound)
        assert.equal(error.code, 'TOOL_NOT_FOUND')
        assert.equal(error instanceof PermissionDenied, false)
        return true
      },
    )
    assert.equal(runs, 0)
  })

  it('records a bounded identity-linked permission denial Runtime fact', async () => {
    const agentContext = context('reviewer', 'denial-trace')
    const trace = collector(agentContext)
    const tools = scoped({
      agentContext,
      base: registry(['write_file']),
      allowed: ['write_file'],
      trace,
    })

    await assert.rejects(
      tools.execute('write_file', { secret: 'must-not-appear' }, { cwd: 'workspace' }),
      PermissionDenied,
    )
    const event = trace.read().at(-1)
    assert.equal(event?.event_type, 'STATE_CHANGED')
    assert.equal(event?.status, 'BLOCKED')
    assert.equal(event?.task_id, agentContext.run.task_id)
    assert.equal(event?.run_id, agentContext.run.run_id)
    assert.equal(event?.agent_id, agentContext.identity.agent_id)
    assert.equal(event?.tool_name, 'write_file')
    assert.equal(event?.error_metadata?.code, 'PERMISSION_DENIED')
    assert.deepEqual(event?.permission_metadata, {
      action: 'TOOL_PERMISSION_DENIED',
      policy_version: 'permission-policy-v1',
      reason: 'ROLE_CEILING',
    })
    assert.ok(Object.isFrozen(event?.permission_metadata))
    assert.equal(JSON.stringify(event).includes('must-not-appear'), false)
    assert.equal('evidence' in (event ?? {}), false)
  })

  it('keeps enforcement fail-closed when Runtime Trace is unavailable', async () => {
    const agentContext = context('reviewer', 'trace-unavailable')
    const trace = collector(agentContext)
    await trace.close()
    let runs = 0
    const tools = scoped({
      agentContext,
      base: registry(['write_file'], () => { runs += 1 }),
      allowed: ['write_file'],
      trace,
    })

    await assert.rejects(
      tools.execute('write_file', {}, { cwd: 'workspace' }),
      PermissionDenied,
    )
    assert.equal(runs, 0)
    assert.equal(trace.health().incomplete, true)
  })

  it('closes denied Tool and Run operations as BLOCKED in AgentRuntime', async () => {
    const agentContext = context('reviewer', 'runtime-blocked')
    const trace = collector(agentContext)
    const tools = scoped({
      agentContext,
      base: registry(['write_file']),
      allowed: ['write_file'],
      trace,
    })

    const session = createScopedModelSession(
      tools,
      () => toolCallingModel('write_file'),
    )
    await assert.rejects(
      new AgentRuntime(agentContext, undefined, trace).runTurn({
        model: session.model,
        tools: session.tools,
        messages: [{ role: 'user', content: 'attempt write' }],
        cwd: 'workspace',
      }),
      PermissionDenied,
    )

    assert.ok(trace.read().some(event =>
      event.event_type === 'TOOL_COMPLETED' && event.status === 'BLOCKED',
    ))
    assert.equal(trace.read().at(-1)?.event_type, 'RUN_COMPLETED')
    assert.equal(trace.read().at(-1)?.status, 'BLOCKED')
    assert.equal(trace.read().some(event => event.event_type === 'ERROR_OCCURRED'), false)
  })

  it('checks permission before Budget and does not charge a denied call', async () => {
    const agentContext = context('reviewer', 'permission-before-budget')
    const trace = collector(agentContext)
    const manager = await budget(agentContext, trace, 0)
    let runs = 0
    const tools = scoped({
      agentContext,
      base: registry(['write_file'], () => { runs += 1 }),
      allowed: ['write_file'],
      trace,
    })

    const session = createScopedModelSession(
      tools,
      () => toolCallingModel('write_file'),
    )
    await assert.rejects(
      new AgentRuntime(agentContext, undefined, trace, manager).runTurn({
        model: session.model,
        tools: session.tools,
        messages: [{ role: 'user', content: 'denied before budget' }],
        cwd: 'workspace',
      }, { operation_id: 'turn-permission-before-budget' }),
      PermissionDenied,
    )
    const state = await manager.getContext()
    assert.equal(state.consumed.tool_calls, 0)
    assert.equal(state.reserved.tool_calls, 0)
    assert.equal(runs, 0)
  })

  it('blocks an allowed Tool before dispatch when its Budget is exhausted', async () => {
    const agentContext = context('assistant', 'allowed-budget-block')
    const trace = collector(agentContext)
    const manager = await budget(agentContext, trace, 0)
    let runs = 0
    const tools = scoped({
      agentContext,
      base: registry(['read_file'], () => { runs += 1 }),
      allowed: ['read_file'],
      trace,
    })

    const session = createScopedModelSession(
      tools,
      () => toolCallingModel('read_file'),
    )
    await assert.rejects(
      new AgentRuntime(agentContext, undefined, trace, manager).runTurn({
        model: session.model,
        tools: session.tools,
        messages: [{ role: 'user', content: 'budget blocks allowed tool' }],
        cwd: 'workspace',
      }, { operation_id: 'turn-budget-blocks-allowed' }),
      BudgetExceeded,
    )
    assert.equal(runs, 0)
  })

  it('executes and accounts exactly once after Permission and Budget pass', async () => {
    const agentContext = context('assistant', 'permission-budget-pass')
    const trace = collector(agentContext)
    const manager = await budget(agentContext, trace, 1)
    let runs = 0
    const tools = scoped({
      agentContext,
      base: registry(['read_file'], () => { runs += 1 }),
      allowed: ['read_file'],
      trace,
    })

    const session = createScopedModelSession(
      tools,
      () => toolCallingModel('read_file'),
    )
    const messages = await new AgentRuntime(
      agentContext,
      undefined,
      trace,
      manager,
    ).runTurn({
      model: session.model,
      tools: session.tools,
      messages: [{ role: 'user', content: 'allowed and budgeted' }],
      cwd: 'workspace',
    }, { operation_id: 'turn-permission-budget-pass' })
    const state = await manager.getContext()

    assert.equal(messages.at(-1)?.role, 'assistant')
    assert.equal(runs, 1)
    assert.equal(state.consumed.tool_calls, 1)
    assert.equal(state.reserved.tool_calls, 0)
  })

  it('binds Provider visibility to the same scoped registry used for execution', async () => {
    const agentContext = context('assistant', 'provider-visibility')
    const trace = collector(agentContext)
    let runs = 0
    const tools = scoped({
      agentContext,
      base: registry(['read_file', 'write_file'], () => { runs += 1 }),
      allowed: ['read_file'],
      trace,
    })
    let providerVisible: string[] = []
    function modelFactory(scopedTools: ToolRegistry): ModelAdapter {
      providerVisible = scopedTools.list().map(tool => tool.name)
      return toolCallingModel('read_file')
    }

    const session = createScopedModelSession(tools, modelFactory)
    await new AgentRuntime(agentContext, undefined, trace).runTurn({
      model: session.model,
      tools: session.tools,
      messages: [{ role: 'user', content: 'scoped provider binding' }],
      cwd: 'workspace',
    })

    assert.deepEqual(providerVisible, ['read_file'])
    assert.deepEqual(tools.list().map(tool => tool.name), providerVisible)
    assert.equal(runs, 1)
  })

  it('rejects a scoped Runtime model without the mandatory registry binding', async () => {
    const agentContext = context('assistant', 'missing-model-binding')
    const trace = collector(agentContext)
    const tools = scoped({
      agentContext,
      base: registry(['read_file']),
      allowed: ['read_file'],
      trace,
    })

    await assert.rejects(
      new AgentRuntime(agentContext, undefined, trace).runTurn({
        model: toolCallingModel('read_file'),
        tools,
        messages: [{ role: 'user', content: 'invalid binding' }],
        cwd: 'workspace',
      }),
      ScopedModelBindingRequired,
    )
    assert.equal(trace.read().length, 0)
  })

  it('rejects a scoped model paired with an unscoped execution registry', async () => {
    const agentContext = context('assistant', 'unscoped-execution-pair')
    const trace = collector(agentContext)
    const base = registry(['read_file', 'write_file'])
    const tools = scoped({
      agentContext,
      base,
      allowed: ['read_file'],
      trace,
    })
    const session = createScopedModelSession(
      tools,
      () => toolCallingModel('write_file'),
    )

    await assert.rejects(
      new AgentRuntime(agentContext, undefined, trace).runTurn({
        model: session.model,
        tools: base,
        messages: [{ role: 'user', content: 'must not bypass execution scope' }],
        cwd: 'workspace',
      }),
      ScopedModelBindingRequired,
    )
    assert.equal(trace.read().length, 0)
  })

  it('does not expose or execute tools added after the scope snapshot', async () => {
    const agentContext = context('assistant', 'late-registration')
    const base = registry(['read_file'])
    const tools = scoped({
      agentContext,
      base,
      allowed: ['read_file', 'late_tool'],
    })
    let lateRuns = 0
    base.addTools([
      definition('late_tool', () => { lateRuns += 1 }) as ToolDefinition<unknown>,
    ])

    assert.deepEqual(tools.list().map(tool => tool.name), ['read_file'])
    await assert.rejects(
      tools.execute('late_tool', {}, { cwd: 'workspace' }),
      ToolNotFound,
    )
    assert.equal(lateRuns, 0)
  })

  it('executes the captured definition after a root same-name replacement', async () => {
    const agentContext = context('assistant', 'same-name-replacement')
    let originalRuns = 0
    let replacementRuns = 0
    const base = registry(['read_file'], () => { originalRuns += 1 })
    const tools = scoped({
      agentContext,
      base,
      allowed: ['read_file'],
    })
    base.list().splice(
      0,
      1,
      definition('read_file', () => { replacementRuns += 1 }) as ToolDefinition<unknown>,
    )

    const result = await tools.execute('read_file', {}, { cwd: 'workspace' })
    assert.equal(result.ok, true)
    assert.equal(originalRuns, 1)
    assert.equal(replacementRuns, 0)
    assert.equal(tools.list()[0]?.description, 'Offline read_file fixture')
    assert.ok(Object.isFrozen(tools.list()[0]))
  })

  it('leaves root registry resource disposal with the root owner', async () => {
    const agentContext = context('assistant', 'root-disposal')
    let disposals = 0
    const base = new ToolRegistry(
      [definition('read_file') as ToolDefinition<unknown>],
      {},
      async () => { disposals += 1 },
    )
    const tools = scoped({
      agentContext,
      base,
      allowed: ['read_file'],
    })

    await tools.dispose()
    assert.equal(disposals, 0)
    await base.dispose()
    assert.equal(disposals, 1)
  })

  it('keeps direct and facade Agent behavior unchanged without a scope', async () => {
    const finalModel = (): ModelAdapter => ({
      async next() {
        return { type: 'assistant', content: 'unchanged' }
      },
    })
    const args = () => ({
      model: finalModel(),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user' as const, content: 'parity' }],
      cwd: 'workspace',
    })

    const direct = await runAgentTurn(args())
    const throughFacade = await new AgentRuntime(
      context('assistant', 'no-scope-parity'),
    ).runTurn(args())
    assert.deepEqual(throughFacade, direct)
  })

  it('does not change legacy ToolRegistry unknown, schema, or failure behavior', async () => {
    const failing: ToolDefinition<{ value: string }> = {
      name: 'failing_tool',
      description: 'Legacy failure fixture',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      schema: z.object({ value: z.string() }),
      async run() {
        throw new Error('legacy tool failure')
      },
    }
    const tools = new ToolRegistry([failing as ToolDefinition<unknown>])

    assert.deepEqual(
      await tools.execute('missing', {}, { cwd: 'workspace' }),
      { ok: false, output: 'Unknown tool: missing' },
    )
    assert.equal(
      (await tools.execute('failing_tool', {}, { cwd: 'workspace' })).ok,
      false,
    )
    assert.deepEqual(
      await tools.execute('failing_tool', { value: 'x' }, { cwd: 'workspace' }),
      { ok: false, output: 'legacy tool failure' },
    )
  })
})
