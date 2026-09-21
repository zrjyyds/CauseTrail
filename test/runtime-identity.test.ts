import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { runAgentTurn } from '../src/agent-loop.js'
import {
  AgentIdentitySchema as ContractAgentIdentitySchema,
  RunIdentitySchema as ContractRunIdentitySchema,
} from '../src/integration/supervisor-contract-v1/schema.js'
import {
  AgentRuntime,
  RuntimeContextFactory,
  createAgentIdentity,
  deserializeAgentContext,
  serializeAgentContext,
  toContractAgentIdentity,
  toContractRunIdentity,
  type AgentIdentity,
  type RuntimeAgentRole,
} from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import type { ModelAdapter } from '../src/types.js'

function createFactory(): RuntimeContextFactory {
  return new RuntimeContextFactory({ namespace: 'phase9.2.1-tests' })
}

describe('Phase 9.2.1 Runtime identity', () => {
  it('creates an immutable default Single Agent identity', () => {
    const context = createFactory().create({
      task_id: 'task-default-001',
      session_id: 'session-default-001',
    })

    assert.equal(context.identity.agent_role, 'assistant')
    assert.equal(
      context.identity.model_identity.routing_profile,
      'legacy-single-agent',
    )
    assert.deepEqual(context.identity.capabilities, [
      'command.execute',
      'network.access',
      'plan',
      'workspace.read',
      'workspace.write',
    ])
    assert.match(context.identity.agent_id, /^agent-[a-f0-9]{32}$/)
    assert.ok(Object.isFrozen(context))
    assert.ok(Object.isFrozen(context.identity))
    assert.ok(Object.isFrozen(context.identity.model_identity))
    assert.ok(Object.isFrozen(context.identity.capabilities))
    assert.equal(
      Reflect.set(context.identity, 'agent_id', 'agent-mutated'),
      false,
    )
  })

  it('generates unique runs while remaining deterministic for the same factory sequence', () => {
    const firstFactory = createFactory()
    const first = firstFactory.create({
      task_id: 'task-repeatable-001',
      session_id: 'session-repeatable-001',
    })
    const second = firstFactory.create({
      task_id: 'task-repeatable-001',
      session_id: 'session-repeatable-001',
    })

    const replayFactory = createFactory()
    const replayFirst = replayFactory.create({
      task_id: 'task-repeatable-001',
      session_id: 'session-repeatable-001',
    })
    const replaySecond = replayFactory.create({
      task_id: 'task-repeatable-001',
      session_id: 'session-repeatable-001',
    })

    assert.notEqual(first.run.run_id, second.run.run_id)
    assert.notEqual(first.identity.agent_id, second.identity.agent_id)
    assert.equal(first.run.run_id, replayFirst.run.run_id)
    assert.equal(second.run.run_id, replaySecond.run.run_id)
    assert.equal(first.identity.agent_id, replayFirst.identity.agent_id)
    assert.equal(second.identity.agent_id, replaySecond.identity.agent_id)
  })

  it('preserves caller-owned task/session IDs and explicit Runtime IDs', () => {
    const context = createFactory().create({
      task_id: 'task-owned-by-admission',
      session_id: 'session-owned-by-cli',
      run_id: 'run-explicit-001',
      agent_id: 'agent-explicit-001',
      parent_run_id: 'run-parent-001',
    })

    assert.deepEqual(context.run, {
      task_id: 'task-owned-by-admission',
      run_id: 'run-explicit-001',
      session_id: 'session-owned-by-cli',
      parent_run_id: 'run-parent-001',
    })
    assert.equal(context.identity.agent_id, 'agent-explicit-001')
  })

  it('propagates the exact context through the AgentRuntime facade', async () => {
    const context = createFactory().create({
      task_id: 'task-propagation-001',
      session_id: 'session-propagation-001',
      metadata: {
        caller: 'offline-test',
        nested: { revision: 0 },
      },
    })
    let observedContext: typeof context | undefined
    const runtime = new AgentRuntime(context, async (received, args) => {
      observedContext = received
      return args.messages
    })
    const messages = [{ role: 'user', content: 'hello' }] as const

    const result = await runtime.runTurn({
      model: { async next() { return { type: 'assistant', content: 'unused' } } },
      tools: new ToolRegistry([]),
      messages: [...messages],
      cwd: 'workspace',
    })

    assert.strictEqual(runtime.context, context)
    assert.strictEqual(observedContext, context)
    assert.deepEqual(result, messages)
  })

  it('round-trips a context through deterministic JSON serialization', () => {
    const context = createFactory().create({
      task_id: 'task-serialization-001',
      session_id: 'session-serialization-001',
      model_identity: {
        routing_profile: 'quality-route',
        preferred_target_id: 'logical-target-a',
      },
      metadata: {
        z_last: true,
        a_first: ['one', 2, null],
      },
    })

    const serialized = serializeAgentContext(context)
    const roundTripped = deserializeAgentContext(serialized)

    assert.deepEqual(roundTripped, context)
    assert.equal(serializeAgentContext(roundTripped), serialized)
    assert.ok(Object.isFrozen(roundTripped))
    assert.ok(Object.isFrozen(roundTripped.metadata))
    assert.ok(Object.isFrozen(roundTripped.metadata.a_first))
  })

  it('rejects malformed or non-serializable context data', () => {
    assert.throws(
      () => deserializeAgentContext('{"identity":null}'),
      /AgentContext\.identity must be an object/,
    )

    assert.throws(
      () => createFactory().create({
        task_id: 'task-invalid-metadata',
        session_id: 'session-invalid-metadata',
        metadata: { invalid: Number.NaN },
      }),
      /finite JSON numbers/,
    )
  })

  it('projects the default assistant role to the Contract V1 SINGLE role', () => {
    const context = createFactory().create({
      task_id: 'task-contract-001',
      session_id: 'session-contract-001',
    })

    assert.equal(ContractAgentIdentitySchema.safeParse(context.identity).success, false)

    const contractAgent = toContractAgentIdentity(context.identity)
    const contractRun = toContractRunIdentity(context)

    assert.deepEqual(contractAgent, {
      agent_id: context.identity.agent_id,
      agent_role: 'SINGLE',
    })
    assert.deepEqual(Object.keys(contractAgent).sort(), ['agent_id', 'agent_role'])
    assert.equal(ContractAgentIdentitySchema.safeParse(contractAgent).success, true)
    assert.equal(ContractRunIdentitySchema.safeParse(contractRun).success, true)
    assert.equal(contractRun.task_id, context.run.task_id)
    assert.equal(contractRun.run_id, context.run.run_id)
    assert.equal(contractRun.session_id, context.run.session_id)
  })

  it('maps every Runtime role explicitly and rejects an unknown role', () => {
    const expected = {
      assistant: 'SINGLE',
      supervisor: 'SUPERVISOR',
      executor: 'EXECUTOR',
      reviewer: 'REVIEWER',
    } as const

    for (const [role, contractRole] of Object.entries(expected)) {
      const identity = createAgentIdentity({
        agent_id: `agent-${role}`,
        agent_role: role as RuntimeAgentRole,
        model_identity: { routing_profile: `${role}-route` },
        capabilities: [],
      })
      assert.equal(toContractAgentIdentity(identity).agent_role, contractRole)
    }

    const invalid = {
      agent_id: 'agent-unknown',
      agent_role: 'unknown',
      model_identity: { routing_profile: 'unknown-route' },
      capabilities: [],
    } as unknown as AgentIdentity
    assert.throws(
      () => toContractAgentIdentity(invalid),
      /Unsupported Runtime agent_role/,
    )
  })

  it('preserves child-run provenance in the Contract V1 mapping', () => {
    const context = createFactory().create({
      task_id: 'task-child-001',
      session_id: 'session-child-001',
      parent_run_id: 'run-sealed-parent-001',
    })

    const contractRun = toContractRunIdentity(context)
    assert.equal(contractRun.parent_run_id, 'run-sealed-parent-001')
    assert.equal(ContractRunIdentitySchema.safeParse(contractRun).success, true)
  })

  it('keeps existing runAgentTurn behavior unchanged behind the facade', async () => {
    const createModel = (): ModelAdapter => ({
      async next() {
        return { type: 'assistant', content: 'offline parity result' }
      },
    })
    const direct = await runAgentTurn({
      model: createModel(),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'compare' }],
      cwd: 'workspace',
      maxSteps: 2,
    })
    const context = createFactory().create({
      task_id: 'task-parity-001',
      session_id: 'session-parity-001',
    })
    const throughRuntime = await new AgentRuntime(context).runTurn({
      model: createModel(),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'compare' }],
      cwd: 'workspace',
      maxSteps: 2,
    })

    assert.deepEqual(throughRuntime, direct)
  })
})
