import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'

import { runAgentTurn } from '../src/agent-loop.js'
import {
  HarnessTraceRecorder,
  readTraceEvents,
  type AgentLoopTraceEvent,
} from '../src/debug/harness-trace.js'
import {
  INTEGRATION_SCHEMA_VERSION,
  RuntimeEventEnvelopeSchema as ContractRuntimeEventSchema,
  type ArtifactRef,
} from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentLoopTraceBridge,
  AgentRuntime,
  RuntimeContextFactory,
  RuntimeEventSchema,
  TraceCollector,
  parseRuntimeEvent,
  toContractRuntimeEvent,
  type AgentContext,
  type RuntimeEvent,
} from '../src/runtime/index.js'
import { ToolRegistry, type ToolDefinition } from '../src/tool.js'
import type { ModelAdapter } from '../src/types.js'

const FIXED_TIME = '2026-09-20T08:00:00.000Z'

function context(): AgentContext {
  return new RuntimeContextFactory({ namespace: 'phase9.2.2-tests' }).create({
    task_id: 'task-trace-001',
    run_id: 'run-trace-001',
    session_id: 'session-trace-001',
    agent_id: 'agent-trace-001',
    model_identity: {
      routing_profile: 'single-agent-quality',
      preferred_target_id: 'logical-primary',
    },
  })
}

function collector(
  agentContext = context(),
  options: ConstructorParameters<typeof TraceCollector>[1] = {},
): TraceCollector {
  return new TraceCollector(agentContext.run, {
    clock: () => new Date(FIXED_TIME),
    ...options,
  })
}

function finalModel(content = 'trace parity result'): ModelAdapter {
  return {
    async next() {
      return { type: 'assistant', content }
    },
  }
}

function toolFlow(): { model: ModelAdapter; tools: ToolRegistry } {
  let request = 0
  const tool: ToolDefinition<{ value: string }> = {
    name: 'offline_echo',
    description: 'Deterministic offline trace fixture.',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    schema: z.object({ value: z.string() }),
    async run(input) {
      return { ok: true, output: `echo:${input.value}` }
    },
  }
  return {
    model: {
      async next() {
        request += 1
        if (request === 1) {
          return {
            type: 'tool_calls',
            calls: [{
              id: 'tool-call-trace-001',
              toolName: 'offline_echo',
              input: { value: 'hello' },
            }],
          }
        }
        return { type: 'assistant', content: 'tool flow complete' }
      },
    },
    tools: new ToolRegistry([tool as ToolDefinition<unknown>]),
  }
}

function legacyFacts(events: readonly AgentLoopTraceEvent[]): unknown[] {
  return events.map(event => ({
    event_type: event.event_type,
    turn_index: event.turn_index,
    tool_name: event.tool_name,
    tool_call_id: event.tool_call_id,
    response_type: event.response_type,
    termination_reason: event.termination_reason,
  }))
}

function artifact(runId = 'run-trace-001'): ArtifactRef {
  return {
    schema_version: INTEGRATION_SCHEMA_VERSION,
    artifact_id: 'artifact-trace-001',
    task_id: 'task-trace-001',
    run_id: runId,
    kind: 'TEST_RESULT',
    relative_path: 'artifacts/test-result.json',
    sha256: 'a'.repeat(64),
    size_bytes: 42,
    media_type: 'application/json',
    created_at: FIXED_TIME,
    producer: 'MINICODE',
  }
}

describe('Phase 9.2.2 Runtime trace dual write', () => {
  it('creates an immutable RuntimeEvent v2 envelope', async () => {
    const trace = collector()
    const event = await trace.append({
      event_type: 'RUN_STARTED',
      status: 'STARTED',
    })

    assert.ok(event)
    assert.deepEqual(event, {
      schema_version: 2,
      event_id: event.event_id,
      task_id: 'task-trace-001',
      run_id: 'run-trace-001',
      session_id: 'session-trace-001',
      agent_id: null,
      agent_role: null,
      event_type: 'RUN_STARTED',
      timestamp: FIXED_TIME,
      sequence: 1,
      status: 'STARTED',
      artifact_refs: [],
    })
    assert.match(event.event_id, /^event-[a-f0-9]{32}$/)
    assert.ok(Object.isFrozen(event))
    assert.ok(Object.isFrozen(event.artifact_refs))
    assert.equal(Reflect.set(event, 'status', 'FAILED'), false)
  })

  it('propagates RunIdentity and AgentIdentity through bound events', async () => {
    const agentContext = context()
    const trace = collector(agentContext)
    const emitter = trace.bind(agentContext.identity)
    const event = await emitter.append({
      event_type: 'MODEL_REQUESTED',
      status: 'STARTED',
      model_identity: agentContext.identity.model_identity,
    })

    assert.ok(event)
    assert.equal(event.task_id, agentContext.run.task_id)
    assert.equal(event.run_id, agentContext.run.run_id)
    assert.equal(event.session_id, agentContext.run.session_id)
    assert.equal(event.agent_id, agentContext.identity.agent_id)
    assert.equal(event.agent_role, agentContext.identity.agent_role)
    assert.deepEqual(event.model_identity, agentContext.identity.model_identity)
    assert.ok(Object.isFrozen(event.model_identity))
    assert.ok(Object.isFrozen(emitter))
    assert.equal(Reflect.set(emitter, 'identity', agentContext.identity), false)
  })

  it('rejects invalid event type and status combinations', async () => {
    const trace = collector()
    const completed = await trace.append({
      event_type: 'RUN_COMPLETED',
      status: 'SUCCEEDED',
    })

    assert.ok(completed)
    const parsed = RuntimeEventSchema.safeParse({
      ...completed,
      status: 'STARTED',
    })
    assert.equal(parsed.success, false)
  })

  it('assigns strict sequence order and deterministic event IDs', async () => {
    const first = collector()
    const replay = collector()
    const inputs = [
      { event_type: 'RUN_STARTED', status: 'STARTED' },
      { event_type: 'STATE_CHANGED', status: 'OBSERVED' },
      { event_type: 'RUN_COMPLETED', status: 'SUCCEEDED' },
    ] as const

    for (const input of inputs) await first.append(input)
    for (const input of inputs) await replay.append(input)

    assert.deepEqual(first.read().map(event => event.sequence), [1, 2, 3])
    assert.equal(new Set(first.read().map(event => event.event_id)).size, 3)
    assert.equal(first.export(), replay.export())
  })

  it('exports deterministic JSONL that validates and round-trips', async () => {
    const trace = collector()
    await trace.append({ event_type: 'RUN_STARTED', status: 'STARTED' })
    await trace.append({ event_type: 'RUN_COMPLETED', status: 'SUCCEEDED' })

    const parsed = trace.export()
      .trim()
      .split('\n')
      .map(line => parseRuntimeEvent(JSON.parse(line) as unknown))

    assert.deepEqual(parsed, trace.read())
    assert.equal(
      `${parsed.map(event => JSON.stringify(event)).join('\n')}\n`,
      trace.export(),
    )
    assert.ok(parsed.every(event => RuntimeEventSchema.safeParse(event).success))
    assert.ok(Object.isFrozen(trace.read()))
  })

  it('bridges only bounded model/tool facts and ignores raw legacy payloads', async () => {
    const agentContext = context()
    const trace = collector(agentContext)
    const bridge = new AgentLoopTraceBridge(trace.bind(agentContext.identity))

    await bridge.onEvent({
      event_type: 'model_request',
      turn_index: 1,
      model_messages: [{ role: 'user', content: 'Bearer do-not-copy' }],
    })
    await bridge.onEvent({
      event_type: 'tool_call_started',
      turn_index: 1,
      tool_name: 'offline_echo',
      tool_call_id: 'tool-call-trace-001',
      tool_input: { secret: 'do-not-copy' },
    })
    await bridge.onEvent({
      event_type: 'permission_decision',
      turn_index: 1,
      decision: 'denied',
    })
    await bridge.onEvent({
      event_type: 'tool_call_failed',
      turn_index: 1,
      tool_name: 'offline_echo',
      tool_call_id: 'tool-call-trace-001',
      error_message: 'large tool output do-not-copy',
    })

    assert.deepEqual(trace.read().map(event => event.event_type), [
      'MODEL_REQUESTED',
      'TOOL_CALLED',
      'TOOL_COMPLETED',
    ])
    assert.deepEqual(trace.read().map(event => event.status), [
      'STARTED',
      'STARTED',
      'FAILED',
    ])
    const serialized = trace.export()
    assert.doesNotMatch(serialized, /do-not-copy|model_messages|tool_input|large tool output/)
    assert.match(serialized, /TOOL_CALL_FAILED/)
  })

  it('dual-writes without changing legacy facts or Agent messages', async () => {
    const directLegacy: AgentLoopTraceEvent[] = []
    const facadeLegacy: AgentLoopTraceEvent[] = []
    const directFlow = toolFlow()
    const facadeFlow = toolFlow()
    const direct = await runAgentTurn({
      ...directFlow,
      messages: [{ role: 'user', content: 'run tool flow' }],
      cwd: 'workspace',
      maxSteps: 3,
      observer: { onEvent(event) { directLegacy.push(event) } },
    })
    const agentContext = context()
    const trace = collector(agentContext)
    const facade = await new AgentRuntime(
      agentContext,
      undefined,
      trace,
    ).runTurn({
      ...facadeFlow,
      messages: [{ role: 'user', content: 'run tool flow' }],
      cwd: 'workspace',
      maxSteps: 3,
      observer: { onEvent(event) { facadeLegacy.push(event) } },
    })

    assert.deepEqual(facade, direct)
    assert.deepEqual(legacyFacts(facadeLegacy), legacyFacts(directLegacy))
    assert.deepEqual(trace.read().map(event => event.event_type), [
      'RUN_STARTED',
      'TASK_RECEIVED',
      'MODEL_REQUESTED',
      'MODEL_RESPONDED',
      'TOOL_CALLED',
      'TOOL_COMPLETED',
      'MODEL_REQUESTED',
      'MODEL_RESPONDED',
      'RUN_COMPLETED',
    ])
  })

  it('keeps Harness v1 JSONL and its reader unchanged', async () => {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), 'minicode-runtime-trace-'))
    try {
      const agentContext = context()
      const recorder = new HarnessTraceRecorder({
        outputDir,
        runId: agentContext.run.run_id,
        scenario: 'runtime-dual-write',
        modelName: 'offline-model',
        mode: 'summary',
      })
      await recorder.init()
      await new AgentRuntime(agentContext).runTurn({
        model: finalModel(),
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'legacy format' }],
        cwd: 'workspace',
        observer: recorder,
      })
      await recorder.close()

      const events = await readTraceEvents(recorder.jsonlPath)
      assert.ok(events.length > 0)
      assert.ok(events.every(event => event.schema_version === 1))
      assert.ok(events.every(event => event.run_id === agentContext.run.run_id))
      assert.deepEqual(events.map(event => event.sequence),
        events.map((_, index) => index + 1))
      assert.ok(events.some(event => event.event_type === 'model_request'))
      assert.ok(events.every(event => !('task_id' in event)))
      assert.ok(events.every(event => !('agent_id' in event)))
      assert.ok(events.every(event => !('status' in event)))
    } finally {
      await rm(outputDir, { recursive: true, force: true })
    }
  })

  it('isolates Runtime sink failure from legacy trace and execution', async () => {
    const agentContext = context()
    const trace = collector(agentContext, {
      sinks: [{
        async write() {
          await Promise.resolve()
          throw new Error('runtime trace sink exploded')
        },
      }],
    })
    const legacyEvents: AgentLoopTraceEvent[] = []
    const messages = await new AgentRuntime(
      agentContext,
      undefined,
      trace,
    ).runTurn({
      model: finalModel('survived trace failure'),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'continue despite trace' }],
      cwd: 'workspace',
      observer: { onEvent(event) { legacyEvents.push(event) } },
    })
    await trace.flush()

    const lastMessage = messages.at(-1)
    assert.equal(lastMessage?.role, 'assistant')
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.equal(
      lastMessage.content,
      'survived trace failure',
    )
    assert.ok(legacyEvents.some(event => event.event_type === 'model_response'))
    assert.equal(trace.health().incomplete, true)
    assert.ok(trace.health().errors.every(error => error.includes('sink exploded')))
    assert.ok(trace.read().some(event => event.event_type === 'RUN_COMPLETED'))
  })

  it('does not await a pending Runtime sink on the Agent execution path', async () => {
    const agentContext = context()
    let releaseSink: () => void = () => {}
    const sinkGate = new Promise<void>(resolve => {
      releaseSink = resolve
    })
    const deliveredSequences: number[] = []
    const trace = collector(agentContext, {
      sinks: [{
        async write(event) {
          deliveredSequences.push(event.sequence)
          await sinkGate
        },
      }],
    })
    let turnSettled = false
    const turn = new AgentRuntime(agentContext, undefined, trace).runTurn({
      model: finalModel('pending sink did not block'),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'do not await telemetry' }],
      cwd: 'workspace',
    }).then(messages => {
      turnSettled = true
      return messages
    })

    await new Promise<void>(resolve => setImmediate(resolve))
    try {
      assert.equal(turnSettled, true)
    } finally {
      releaseSink()
      await turn
      await trace.flush()
    }

    assert.deepEqual(
      deliveredSequences,
      trace.read().map(event => event.sequence),
    )
  })

  it('continues Runtime trace when the legacy observer fails', async () => {
    const agentContext = context()
    const trace = collector(agentContext)
    const messages = await new AgentRuntime(
      agentContext,
      undefined,
      trace,
    ).runTurn({
      model: finalModel('legacy observer isolated'),
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'legacy observer fault' }],
      cwd: 'workspace',
      observer: {
        onEvent() {
          throw new Error('legacy observer failed')
        },
      },
    })

    assert.equal(messages.at(-1)?.role, 'assistant')
    assert.ok(trace.read().some(event => event.event_type === 'MODEL_REQUESTED'))
    assert.ok(trace.read().some(event => event.event_type === 'MODEL_RESPONDED'))
    assert.ok(trace.read().some(event => event.event_type === 'RUN_COMPLETED'))
    assert.equal(trace.health().incomplete, false)
  })

  it('records a redacted error and rethrows the original kernel failure', async () => {
    const original = new Error('Authorization: Bearer top-secret-token')
    const agentContext = context()
    const trace = collector(agentContext)
    let caught: unknown
    try {
      await new AgentRuntime(agentContext, undefined, trace).runTurn({
        model: {
          async next() {
            throw original
          },
        },
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'fail offline' }],
        cwd: 'workspace',
      })
    } catch (error) {
      caught = error
    }

    assert.strictEqual(caught, original)
    assert.deepEqual(trace.read().map(event => event.event_type), [
      'RUN_STARTED',
      'TASK_RECEIVED',
      'MODEL_REQUESTED',
      'MODEL_RESPONDED',
      'ERROR_OCCURRED',
      'RUN_COMPLETED',
    ])
    assert.deepEqual(trace.read().map(event => event.status), [
      'STARTED',
      'OBSERVED',
      'STARTED',
      'FAILED',
      'FAILED',
      'FAILED',
    ])
    assert.doesNotMatch(trace.export(), /top-secret-token/)
    assert.match(trace.export(), /\[REDACTED\]/)
  })

  it('closes an open tool operation and the run when a kernel throws', async () => {
    const original = new Error('kernel failed during tool execution')
    const agentContext = context()
    const trace = collector(agentContext)
    let caught: unknown
    try {
      await new AgentRuntime(
        agentContext,
        async (_context, args) => {
          await args.observer?.onEvent({
            event_type: 'tool_call_started',
            turn_index: 1,
            tool_name: 'offline_echo',
            tool_call_id: 'tool-call-open-001',
          })
          throw original
        },
        trace,
      ).runTurn({
        model: finalModel(),
        tools: new ToolRegistry([]),
        messages: [{ role: 'user', content: 'fail with open tool' }],
        cwd: 'workspace',
      })
    } catch (error) {
      caught = error
    }

    assert.strictEqual(caught, original)
    assert.deepEqual(trace.read().map(event => [event.event_type, event.status]), [
      ['RUN_STARTED', 'STARTED'],
      ['TASK_RECEIVED', 'OBSERVED'],
      ['TOOL_CALLED', 'STARTED'],
      ['TOOL_COMPLETED', 'FAILED'],
      ['ERROR_OCCURRED', 'FAILED'],
      ['RUN_COMPLETED', 'FAILED'],
    ])
  })

  it('stores only validated ArtifactRef metadata and rejects cross-run references', async () => {
    const trace = collector()
    const accepted = await trace.append({
      event_type: 'STATE_CHANGED',
      status: 'OBSERVED',
      artifact_refs: [artifact()],
    })
    const rejected = await trace.append({
      event_type: 'STATE_CHANGED',
      status: 'OBSERVED',
      artifact_refs: [artifact('run-other-001')],
    })

    assert.ok(accepted)
    assert.equal(rejected, undefined)
    assert.equal(trace.read().length, 1)
    assert.deepEqual(accepted.artifact_refs, [artifact()])
    assert.ok(Object.isFrozen(accepted.artifact_refs[0]))
    assert.deepEqual(Object.keys(accepted).filter(key => (
      key.includes('output') || key.includes('content') || key.includes('evidence')
    )), [])
    assert.equal(trace.health().incomplete, true)
  })

  it('projects only safe Runtime events into Contract V1 with no Evidence claim', async () => {
    const agentContext = context()
    const trace = collector(agentContext)
    const started = await trace.append({
      event_type: 'RUN_STARTED',
      status: 'STARTED',
    })
    const model = await trace.bind(agentContext.identity).append({
      event_type: 'MODEL_REQUESTED',
      status: 'STARTED',
      model_identity: agentContext.identity.model_identity,
    })
    const tool = await trace.bind(agentContext.identity).append({
      event_type: 'TOOL_COMPLETED',
      status: 'SUCCEEDED',
      tool_name: 'offline_echo',
      tool_call_id: 'tool-call-trace-001',
      artifact_refs: [artifact()],
    })

    assert.ok(started && model && tool)
    assert.equal(ContractRuntimeEventSchema.safeParse(started).success, false)

    const contractStarted = toContractRuntimeEvent(started)
    const contractTool = toContractRuntimeEvent(tool)
    assert.ok(contractStarted && contractTool)
    assert.equal(ContractRuntimeEventSchema.safeParse(contractStarted).success, true)
    assert.equal(ContractRuntimeEventSchema.safeParse(contractTool).success, true)
    assert.equal(contractStarted.event_type, 'run.started')
    assert.equal(contractTool.event_type, 'tool.completed')
    assert.equal(contractTool.agent?.agent_role, 'SINGLE')
    assert.equal(contractTool.evidence_candidate, false)
    assert.deepEqual(contractTool.artifact_refs, [artifact()])
    assert.equal(toContractRuntimeEvent(model), null)
  })
})
