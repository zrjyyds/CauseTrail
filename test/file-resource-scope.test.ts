import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  BudgetManager,
  FileResourceAccessError,
  FileResourceScope,
  PermissionDenied,
  RuntimeContextFactory,
  ScopedToolRegistry,
  ToolArgumentInvalid,
  ToolNotFound,
  TraceCollector,
  createBudgetGrant,
  createPermissionContext,
  createScopedModelSession,
  isCanonicalPathWithin,
  type AgentContext,
} from '../src/runtime/index.js'
import {
  ToolRegistry,
  type ToolDefinition,
} from '../src/tool.js'
import { readFileTool } from '../src/tools/read-file.js'
import type { AgentStep, ModelAdapter } from '../src/types.js'

const NOW = '2026-09-27T00:00:00.000Z'

type Fixture = Readonly<{
  root: string
  outside: string
  probe: string
  sibling: string
  secret: string
  content: string
}>

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-file-scope-'))
  const outside = await mkdtemp(path.join(os.tmpdir(), 'minicode-file-outside-'))
  const content = `MINICODE_TOOL_PROBE_${randomUUID()}`
  const probe = path.join(root, 'probe.txt')
  const sibling = path.join(root, 'sibling.txt')
  const secret = path.join(outside, 'secret.txt')
  await writeFile(probe, content, 'utf8')
  await writeFile(sibling, 'sibling-content', 'utf8')
  await writeFile(secret, 'outside-content', 'utf8')
  return Object.freeze({ root, outside, probe, sibling, secret, content })
}

async function withFixture<T>(run: (value: Fixture) => Promise<T>): Promise<T> {
  const value = await fixture()
  try {
    return await run(value)
  } finally {
    await Promise.all([
      rm(value.root, { recursive: true, force: true }),
      rm(value.outside, { recursive: true, force: true }),
    ])
  }
}

function context(label: string): AgentContext {
  return new RuntimeContextFactory({ namespace: `phase9352-${label}` }).create({
    task_id: `task-file-scope-${label}`,
    run_id: `run-file-scope-${label}`,
    session_id: `session-file-scope-${label}`,
    agent_id: `agent-file-scope-${label}`,
    agent_role: 'assistant',
  })
}

function trace(agentContext: AgentContext): TraceCollector {
  return new TraceCollector(agentContext.run, {
    clock: () => new Date(NOW),
  })
}

async function scopeFor(
  agentContext: AgentContext,
  input: Pick<Fixture, 'root' | 'probe'> & Partial<Pick<Fixture, 'sibling'>>,
  options: { roots?: readonly string[]; files?: readonly string[] } = {},
): Promise<FileResourceScope> {
  return FileResourceScope.create({
    context: agentContext,
    policy_version: 'phase9352-file-read-v1',
    resolution_base: input.root,
    allowed_roots: options.roots ?? [],
    allowed_files: options.files ?? [input.probe],
  })
}

function scopedRead(
  agentContext: AgentContext,
  resourceScope: FileResourceScope | undefined,
  base: ToolRegistry = new ToolRegistry([
    readFileTool as ToolDefinition<unknown>,
  ]),
  traceCollector = trace(agentContext),
): ScopedToolRegistry {
  return new ScopedToolRegistry({
    base,
    context: agentContext,
    permission: createPermissionContext({
      agent_id: agentContext.identity.agent_id,
      agent_role: agentContext.identity.agent_role,
      allowed_tools: ['read_file'],
      policy_version: 'phase9352-capability-v1',
    }),
    trace: traceCollector,
    ...(resourceScope === undefined
      ? {}
      : { file_resource_scope: resourceScope }),
  })
}

function countingReadTool(counter: { value: number }): ToolDefinition<unknown> {
  return {
    name: 'read_file',
    resource_policy: 'read_existing_file',
    description: 'Offline scoped read fixture',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    schema: z.object({ path: z.string() }),
    async run(input) {
      counter.value += 1
      return { ok: true, output: `read:${input.path}` }
    },
  }
}

function modelWithSteps(steps: readonly AgentStep[]): ModelAdapter {
  let index = 0
  return {
    async next() {
      const step = steps[index]
      index += 1
      if (step === undefined) throw new Error('offline model exhausted')
      return structuredClone(step)
    },
  }
}

function toolCallModel(toolName: string, input: unknown, final?: string): ModelAdapter {
  return modelWithSteps([
    {
      type: 'tool_calls',
      calls: [{ id: 'offline-tool-call-1', toolName, input }],
      usage: {
        inputTokens: 5,
        outputTokens: 3,
        totalTokens: 8,
        source: 'phase9352-offline',
      },
    },
    {
      type: 'assistant',
      content: final ?? 'offline-complete',
      usage: {
        inputTokens: 7,
        outputTokens: 2,
        totalTokens: 9,
        source: 'phase9352-offline',
      },
    },
  ])
}

function budgetLimits(maxToolCalls = 2) {
  return {
    max_turns: 2,
    max_tool_calls: maxToolCalls,
    max_input_tokens: 10_000,
    max_output_tokens: 2_000,
    max_provider_attempts: 4,
    max_agent_attempts: 2,
    max_revisions: 1,
  }
}

async function budgetFor(
  agentContext: AgentContext,
  traceCollector: TraceCollector,
  maxToolCalls = 2,
): Promise<BudgetManager> {
  const limits = budgetLimits(maxToolCalls)
  return BudgetManager.create({
    context: agentContext,
    trace: traceCollector,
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

describe('Phase 9.3.5.2 file resource permission', () => {
  it('T1 allows an exact existing file and freezes the Invocation-bound scope', async () => {
    await withFixture(async files => {
      const agentContext = context('t1')
      const resourceScope = await scopeFor(agentContext, files)
      assert.ok(Object.isFrozen(resourceScope))
      assert.ok(Object.isFrozen(resourceScope.allowed_files))
      assert.deepEqual(resourceScope.owner.agent_id, agentContext.identity.agent_id)

      const result = await scopedRead(agentContext, resourceScope).execute(
        'read_file',
        { path: 'probe.txt' },
        { cwd: path.join(files.outside, 'caller-cwd') },
      )
      assert.equal(result.ok, true)
      assert.equal(result.output.includes(files.content), true)
      assert.equal(result.output.includes(files.root), false)
    })
  })

  it('T2 denies a same-directory sibling when only allowed_files is set', async () => {
    await withFixture(async files => {
      const agentContext = context('t2')
      const resourceScope = await scopeFor(agentContext, files)
      await assert.rejects(
        scopedRead(agentContext, resourceScope).execute(
          'read_file',
          { path: 'sibling.txt' },
          { cwd: files.root },
        ),
        (error: unknown) => error instanceof PermissionDenied
          && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
      )
    })
  })

  it('T3 allows a regular file inside allowed_roots', async () => {
    await withFixture(async files => {
      const agentContext = context('t3')
      const resourceScope = await scopeFor(agentContext, files, {
        roots: [files.root],
        files: [],
      })
      const result = await scopedRead(agentContext, resourceScope).execute(
        'read_file',
        { path: 'sibling.txt' },
        { cwd: files.root },
      )
      assert.equal(result.ok, true)
      assert.equal(result.output.includes('sibling-content'), true)
    })
  })

  it('T4 denies a sibling outside allowed_roots and a false string prefix', async () => {
    await withFixture(async files => {
      const outsideSibling = `${files.root}-evil`
      await writeFile(outsideSibling, 'outside-prefix', 'utf8')
      try {
        const agentContext = context('t4')
        const resourceScope = await scopeFor(agentContext, files, {
          roots: [files.root],
          files: [],
        })
        await assert.rejects(
          scopedRead(agentContext, resourceScope).execute(
            'read_file',
            { path: outsideSibling },
            { cwd: files.root },
          ),
          (error: unknown) => error instanceof PermissionDenied
            && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
        )
      } finally {
        await rm(outsideSibling, { force: true })
      }
    })
  })

  it('T5 rejects explicit parent traversal before filesystem access', async () => {
    await withFixture(async files => {
      const agentContext = context('t5')
      const resourceScope = await scopeFor(agentContext, files, {
        roots: [files.root],
        files: [],
      })
      await assert.rejects(
        scopedRead(agentContext, resourceScope).execute(
          'read_file',
          { path: '..\\secret.txt' },
          { cwd: files.root },
        ),
        (error: unknown) => error instanceof PermissionDenied
          && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
      )
    })
  })

  it('T6 rejects an absolute outside path even when caller cwd is outside scope', async () => {
    await withFixture(async files => {
      const agentContext = context('t6')
      const resourceScope = await scopeFor(agentContext, files, {
        roots: [files.root],
        files: [],
      })
      await assert.rejects(
        scopedRead(agentContext, resourceScope).execute(
          'read_file',
          { path: files.secret },
          { cwd: files.outside },
        ),
        (error: unknown) => error instanceof PermissionDenied
          && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
      )
    })
  })

  it('T7 rejects a file symlink whose canonical target is outside the root', async t => {
    await withFixture(async files => {
      const link = path.join(files.root, 'outside-link.txt')
      try {
        await symlink(files.secret, link, 'file')
      } catch (error) {
        t.skip(`file symlink unavailable: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      try {
        const agentContext = context('t7')
        const resourceScope = await scopeFor(agentContext, files, {
          roots: [files.root],
          files: [],
        })
        await assert.rejects(
          scopedRead(agentContext, resourceScope).execute(
            'read_file',
            { path: 'outside-link.txt' },
            { cwd: files.root },
          ),
          (error: unknown) => error instanceof PermissionDenied
            && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
        )
      } finally {
        await rm(link, { force: true })
      }
    })
  })

  it('T8 rejects a directory symlink or junction escape', async t => {
    await withFixture(async files => {
      const link = path.join(files.root, 'outside-directory')
      const type = process.platform === 'win32' ? 'junction' : 'dir'
      try {
        await symlink(files.outside, link, type)
      } catch (error) {
        t.skip(`${type} link unavailable: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      try {
        const agentContext = context('t8')
        const resourceScope = await scopeFor(agentContext, files, {
          roots: [files.root],
          files: [],
        })
        await assert.rejects(
          scopedRead(agentContext, resourceScope).execute(
            'read_file',
            { path: path.join('outside-directory', 'secret.txt') },
            { cwd: files.root },
          ),
          (error: unknown) => error instanceof PermissionDenied
            && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
        )
      } finally {
        await rm(link, { recursive: true, force: true })
      }
    })
  })

  it('T9 and T10 classify missing and empty paths as TOOL_ARGUMENT_INVALID', async () => {
    await withFixture(async files => {
      const agentContext = context('t9-t10')
      const resourceScope = await scopeFor(agentContext, files)
      for (const input of [{}, { path: undefined }, { path: null }, { path: '' }, { path: '   ' }]) {
        await assert.rejects(
          scopedRead(agentContext, resourceScope).execute(
            'read_file',
            input,
            { cwd: files.root },
          ),
          (error: unknown) => error instanceof ToolArgumentInvalid
            && error.code === 'TOOL_ARGUMENT_INVALID',
        )
      }
    })
  })

  it('T11 and T12 preserve unknown-tool and capability-denied taxonomy', async () => {
    await withFixture(async files => {
      const agentContext = context('t11-t12')
      const resourceScope = await scopeFor(agentContext, files)
      const base = new ToolRegistry([
        readFileTool as ToolDefinition<unknown>,
        {
          name: 'write_file',
          description: 'Denied test tool',
          inputSchema: { type: 'object' },
          schema: z.object({}),
          async run() {
            throw new Error('must not run')
          },
        },
      ])
      const tools = scopedRead(agentContext, resourceScope, base)
      await assert.rejects(
        tools.execute('unknown_tool', {}, { cwd: files.root }),
        (error: unknown) => error instanceof ToolNotFound
          && error.code === 'TOOL_NOT_FOUND',
      )
      await assert.rejects(
        tools.execute('write_file', {}, { cwd: files.root }),
        (error: unknown) => error instanceof PermissionDenied
          && error.reason === 'NOT_ALLOWED',
      )
    })
  })

  it('T13 executes an authorized resource tool exactly once', async () => {
    await withFixture(async files => {
      const counter = { value: 0 }
      const agentContext = context('t13')
      const resourceScope = await scopeFor(agentContext, files)
      const tools = scopedRead(
        agentContext,
        resourceScope,
        new ToolRegistry([countingReadTool(counter)]),
      )
      const result = await tools.execute(
        'read_file',
        { path: 'probe.txt' },
        { cwd: files.root },
      )
      assert.equal(result.ok, true)
      assert.equal(counter.value, 1)
    })
  })

  it('T14 denies a resource before the tool body executes', async () => {
    await withFixture(async files => {
      const counter = { value: 0 }
      const agentContext = context('t14')
      const resourceScope = await scopeFor(agentContext, files)
      const tools = scopedRead(
        agentContext,
        resourceScope,
        new ToolRegistry([countingReadTool(counter)]),
      )
      await assert.rejects(
        tools.execute(
          'read_file',
          { path: 'sibling.txt' },
          { cwd: files.root },
        ),
        PermissionDenied,
      )
      assert.equal(counter.value, 0)
    })
  })

  it('T15 fails closed when the resource scope is missing or empty', async () => {
    await withFixture(async files => {
      const agentContext = context('t15')
      await assert.rejects(
        scopedRead(agentContext, undefined).execute(
          'read_file',
          { path: 'probe.txt' },
          { cwd: files.root },
        ),
        (error: unknown) => error instanceof PermissionDenied
          && error.reason === 'RESOURCE_SCOPE_MISSING',
      )
      const empty = await scopeFor(agentContext, files, { roots: [], files: [] })
      await assert.rejects(
        scopedRead(agentContext, empty).execute(
          'read_file',
          { path: 'probe.txt' },
          { cwd: files.root },
        ),
        (error: unknown) => error instanceof PermissionDenied
          && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
      )
    })
  })

  it('T16 isolates Agent A and Agent B file scopes', async () => {
    await withFixture(async files => {
      const agentA = context('t16-a')
      const agentB = context('t16-b')
      const scopeA = await scopeFor(agentA, files, { files: [files.probe] })
      const scopeB = await scopeFor(agentB, files, { files: [files.sibling] })
      const toolsA = scopedRead(agentA, scopeA)
      const toolsB = scopedRead(agentB, scopeB)

      assert.equal((await toolsA.execute('read_file', { path: 'probe.txt' }, { cwd: files.root })).ok, true)
      assert.equal((await toolsB.execute('read_file', { path: 'sibling.txt' }, { cwd: files.root })).ok, true)
      await assert.rejects(
        toolsA.execute('read_file', { path: 'sibling.txt' }, { cwd: files.root }),
        PermissionDenied,
      )
      await assert.rejects(
        toolsB.execute('read_file', { path: 'probe.txt' }, { cwd: files.root }),
        PermissionDenied,
      )
      assert.notEqual(scopeA.scope_id, scopeB.scope_id)
      assert.notEqual(scopeA.owner.agent_id, scopeB.owner.agent_id)
    })
  })

  it('T17 emits opaque authorization metadata without path or probe leakage', async () => {
    await withFixture(async files => {
      const agentContext = context('t17')
      const traceCollector = trace(agentContext)
      const resourceScope = await scopeFor(agentContext, files, {
        roots: [files.root],
        files: [],
      })
      const tools = scopedRead(agentContext, resourceScope, undefined, traceCollector)
      await tools.execute('read_file', { path: 'probe.txt' }, { cwd: files.root })
      await assert.rejects(
        tools.execute('read_file', { path: files.secret }, { cwd: files.root }),
        PermissionDenied,
      )
      const serialized = JSON.stringify(traceCollector.read())
      assert.equal(serialized.includes(files.root), false)
      assert.equal(serialized.includes(files.secret), false)
      assert.equal(serialized.includes(files.content), false)
      const decisions = traceCollector.read().filter(event => event.permission_metadata !== undefined)
      assert.ok(decisions.some(event => event.permission_metadata?.action === 'TOOL_PERMISSION_ALLOWED'))
      assert.ok(decisions.some(event => event.permission_metadata?.action === 'TOOL_PERMISSION_DENIED'))
      assert.ok(decisions.every(event => event.permission_metadata?.dimension === 'RESOURCE'))
    })
  })

  it('runs the offline managed read_file loop with one continuation and stable identity', async () => {
    await withFixture(async files => {
      const agentContext = context('managed-loop')
      const traceCollector = trace(agentContext)
      const resourceScope = await scopeFor(agentContext, files)
      const tools = scopedRead(agentContext, resourceScope, undefined, traceCollector)
      const manager = await budgetFor(agentContext, traceCollector)
      const session = createScopedModelSession(
        tools,
        () => toolCallModel('read_file', { path: 'probe.txt' }, files.content),
      )

      const messages = await new AgentRuntime(
        agentContext,
        undefined,
        traceCollector,
        manager,
      ).runTurn({
        model: session.model,
        tools: session.tools,
        messages: [{
          role: 'user',
          content: 'Read the provided probe file and return its content.',
        }],
        cwd: files.root,
      })

      assert.equal(messages.at(-1)?.role, 'assistant')
      assert.equal(messages.at(-1)?.content, files.content)
      const eventTypes = traceCollector.read()
        .map(event => event.event_type)
        .filter(type => (
          type === 'MODEL_REQUESTED'
          || type === 'MODEL_RESPONDED'
          || type === 'TOOL_CALLED'
          || type === 'TOOL_COMPLETED'
        ))
      assert.deepEqual(eventTypes, [
        'MODEL_REQUESTED',
        'MODEL_RESPONDED',
        'TOOL_CALLED',
        'TOOL_COMPLETED',
        'MODEL_REQUESTED',
        'MODEL_RESPONDED',
      ])
      const identityEvents = traceCollector.read()
        .filter(event => event.agent_id !== null)
      assert.ok(identityEvents.every(event => (
        event.task_id === agentContext.run.task_id
        && event.run_id === agentContext.run.run_id
        && event.session_id === agentContext.run.session_id
        && event.agent_id === agentContext.identity.agent_id
      )))
      const ledger = await manager.getLedgerSnapshot()
      assert.equal(ledger.consumed.tool_calls, 1)
      assert.equal(ledger.consumed.provider_attempts, 2)
      assert.equal(ledger.consumed.input_tokens, 12)
      assert.equal(ledger.consumed.output_tokens, 5)
      assert.ok(ledger.reservations.every(entry => entry.state === 'COMMITTED'))
    })
  })

  it('keeps a managed unauthorized tool typed and unexecuted', async () => {
    const agentContext = context('managed-negative')
    const traceCollector = trace(agentContext)
    let executions = 0
    const tools = new ScopedToolRegistry({
      base: new ToolRegistry([{
        name: 'write_file',
        description: 'forbidden offline tool',
        inputSchema: { type: 'object' },
        schema: z.object({}),
        async run() {
          executions += 1
          return { ok: true, output: 'must-not-run' }
        },
      }]),
      context: agentContext,
      permission: createPermissionContext({
        agent_id: agentContext.identity.agent_id,
        agent_role: agentContext.identity.agent_role,
        allowed_tools: [],
        policy_version: 'phase9352-capability-v1',
      }),
      trace: traceCollector,
    })
    const session = createScopedModelSession(
      tools,
      () => toolCallModel('write_file', {}),
    )
    await assert.rejects(
      new AgentRuntime(agentContext, undefined, traceCollector).runTurn({
        model: session.model,
        tools: session.tools,
        messages: [{ role: 'user', content: 'attempt forbidden tool' }],
        cwd: os.tmpdir(),
      }),
      (error: unknown) => error instanceof PermissionDenied
        && error.reason === 'NOT_ALLOWED',
    )
    assert.equal(executions, 0)
    assert.equal(traceCollector.read().at(-1)?.status, 'BLOCKED')
  })

  it('keeps malformed managed read_file arguments typed and unexecuted', async () => {
    await withFixture(async files => {
      const agentContext = context('managed-invalid')
      const traceCollector = trace(agentContext)
      const resourceScope = await scopeFor(agentContext, files)
      const counter = { value: 0 }
      const tools = scopedRead(
        agentContext,
        resourceScope,
        new ToolRegistry([countingReadTool(counter)]),
        traceCollector,
      )
      const session = createScopedModelSession(
        tools,
        () => toolCallModel('read_file', {}),
      )
      await assert.rejects(
        new AgentRuntime(agentContext, undefined, traceCollector).runTurn({
          model: session.model,
          tools: session.tools,
          messages: [{ role: 'user', content: 'missing path' }],
          cwd: files.root,
        }),
        (error: unknown) => error instanceof ToolArgumentInvalid
          && error.code === 'TOOL_ARGUMENT_INVALID',
      )
      assert.equal(counter.value, 0)
      assert.equal(traceCollector.read().at(-1)?.status, 'FAILED')
      assert.ok(traceCollector.read().some(event => (
        event.error_metadata?.code === 'TOOL_ARGUMENT_INVALID'
      )))
    })
  })

  it('charges no tool budget when resource authorization denies before the Budget delegate', async () => {
    await withFixture(async files => {
      const agentContext = context('budget-resource-denied')
      const traceCollector = trace(agentContext)
      const resourceScope = await scopeFor(agentContext, files)
      const manager = await budgetFor(agentContext, traceCollector, 0)
      const tools = scopedRead(agentContext, resourceScope, undefined, traceCollector)
      const session = createScopedModelSession(
        tools,
        () => toolCallModel('read_file', { path: 'sibling.txt' }),
      )
      await assert.rejects(
        new AgentRuntime(agentContext, undefined, traceCollector, manager).runTurn({
          model: session.model,
          tools: session.tools,
          messages: [{ role: 'user', content: 'denied resource before budget' }],
          cwd: files.root,
        }),
        (error: unknown) => error instanceof PermissionDenied
          && error.reason === 'RESOURCE_OUTSIDE_SCOPE',
      )
      const ledger = await manager.getLedgerSnapshot()
      assert.equal(ledger.consumed.tool_calls, 0)
      assert.equal(ledger.reserved.tool_calls, 0)
      assert.equal(
        ledger.reservations.some(entry => entry.operation.kind === 'TOOL_CALL'),
        false,
      )
    })
  })

  it('supports the centralized containment helper without prefix confusion', () => {
    const root = path.resolve('safe-root')
    assert.equal(isCanonicalPathWithin(root, path.join(root, 'file.txt')), true)
    assert.equal(isCanonicalPathWithin(root, path.resolve('safe-root-evil', 'file.txt')), false)
    assert.equal(isCanonicalPathWithin(root, path.resolve(root, '..', 'outside.txt')), false)
  })

  it('checks Windows drive and case boundaries conservatively', async t => {
    if (process.platform !== 'win32') {
      t.skip('Windows-specific drive and case semantics')
      return
    }
    assert.equal(isCanonicalPathWithin('C:\\safe', 'C:\\safe\\file.txt'), true)
    assert.equal(isCanonicalPathWithin('C:\\safe', 'C:\\safe-evil\\file.txt'), false)
    assert.equal(isCanonicalPathWithin('C:\\safe', 'D:\\safe\\file.txt'), false)
    assert.equal(isCanonicalPathWithin('C:\\safe', 'C:\\SAFE\\file.txt'), false)
  })

  it('does not expose a raw native failure path in a failed read result', async () => {
    await withFixture(async files => {
      const agentContext = context('sanitized-failure')
      const resourceScope = await scopeFor(agentContext, files, {
        roots: [files.root],
        files: [],
      })
      const missing = path.join(files.root, 'missing.txt')
      await assert.rejects(
        scopedRead(agentContext, resourceScope).execute(
          'read_file',
          { path: 'missing.txt' },
          { cwd: files.root },
        ),
        (error: unknown) => error instanceof FileResourceAccessError
          && error.code === 'FILE_RESOURCE_ACCESS_FAILED'
          && !error.message.includes(missing),
      )
    })
  })
})
