import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { z } from 'zod'

import { runAgentTurn } from '../src/agent-loop.js'
import type {
  AgentLoopTraceEvent,
} from '../src/debug/harness-trace.js'
import {
  RunIdentitySchema,
  RuntimeEventEnvelopeSchema,
} from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  AmbiguousModelError,
  BudgetExceeded,
  BudgetReconciliationRequired,
  ExplicitModelRouter,
  PermissionDenied,
  RuntimeContextFactory,
  RuntimeInvocationDispatchError,
  ToolNotFound,
  UnknownModelError,
  UnknownProviderError,
  createModelCapability,
  createModelRegistration,
  createProviderModelIdentity,
  runtimeInvocationIdentityFromAgentContext,
  toContractRunIdentity,
  toContractRuntimeEvent,
  type ExplicitModelRoute,
  type RuntimeInvocationBoundModelAdapter,
  type RuntimeInvocationIdentity,
} from '../src/runtime/index.js'
import {
  ToolRegistry,
  type ToolDefinition,
} from '../src/tool.js'
import type {
  AgentStep,
  ChatMessage,
  ModelAdapter,
} from '../src/types.js'
import {
  AmbiguousFailureMockModelProvider,
  FailModelCommitBudgetLedgerStore,
  RuntimeFoundationCompositionHarness,
  replayRuntimeEvents,
  type CompositionTimelineEntry,
} from './support/runtime-foundation-composition-harness.js'

function toolFlowResponses(
  toolName = 'read_file',
  finalContent = 'composition complete',
): readonly AgentStep[] {
  return Object.freeze([{
    type: 'tool_calls' as const,
    calls: [{
      id: `call-${toolName}`,
      toolName,
      input: { path: 'fixture.txt' },
    }],
    usage: {
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
      source: 'offline-composition',
    },
  }, {
    type: 'assistant' as const,
    content: finalContent,
    usage: {
      inputTokens: 7,
      outputTokens: 2,
      totalTokens: 9,
      source: 'offline-composition',
    },
  }])
}

function finalResponse(content = 'composition complete'): readonly AgentStep[] {
  return Object.freeze([{
    type: 'assistant' as const,
    content,
    usage: {
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      source: 'offline-composition',
    },
  }])
}

function scriptedModel(responses: readonly AgentStep[]): ModelAdapter {
  let index = 0
  return {
    async next(): Promise<AgentStep> {
      const response = responses[Math.min(index, responses.length - 1)]
      index += 1
      if (response === undefined) throw new Error('scripted model has no response')
      return structuredClone(response)
    },
  }
}

function legacyTool(
  name: string,
  calls: Array<{ name: string; input: unknown }>,
  output = 'fixture-body',
): ToolDefinition<unknown> {
  return {
    name,
    description: `Legacy parity tool ${name}`,
    inputSchema: { type: 'object', additionalProperties: true },
    schema: z.object({}).passthrough(),
    async run(input: unknown) {
      calls.push({ name, input: structuredClone(input) })
      return { ok: true, output }
    },
  }
}

function timelineIndex(
  timeline: readonly CompositionTimelineEntry[],
  source: CompositionTimelineEntry['source'],
  action: string,
  detail?: string,
  after = -1,
): number {
  const index = timeline.findIndex((entry, candidate) => (
    candidate > after
    && entry.source === source
    && entry.action === action
    && (detail === undefined || entry.detail === detail)
  ))
  assert.notEqual(
    index,
    -1,
    `missing timeline entry ${source}/${action}/${detail ?? '*'}`,
  )
  return index
}

function assertStrictlyIncreasing(values: readonly number[]): void {
  for (let index = 1; index < values.length; index += 1) {
    assert.ok(
      (values[index] as number) > (values[index - 1] as number),
      `expected ${values.join(', ')} to be strictly increasing`,
    )
  }
}

class MismatchingExplicitModelRouter extends ExplicitModelRouter {
  constructor(
    registry: ConstructorParameters<typeof ExplicitModelRouter>[0],
    route: ExplicitModelRoute,
    private readonly mismatch: RuntimeInvocationIdentity,
  ) {
    super(registry, { assistant: route })
  }

  override createModelAdapter(
    route: ExplicitModelRoute,
    _invocationIdentity: RuntimeInvocationIdentity,
    tools?: ToolRegistry,
  ): RuntimeInvocationBoundModelAdapter {
    return super.createModelAdapter(route, this.mismatch, tools)
  }
}

describe('Phase 9.2.6 Runtime Foundation Composition Gate Retry V2', () => {
  it('runs the complete managed Runtime pipeline through model and Tool dispatch', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'full-success',
      responses: toolFlowResponses(),
      tools: [{ name: 'read_file', output: 'fixture-body' }],
      allowed_tools: ['read_file'],
    })

    const messages = await harness.run()
    const ledger = await harness.ledger()
    const events = harness.events()

    const lastMessage = messages.at(-1)
    assert.equal(lastMessage?.role, 'assistant')
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.equal(
      lastMessage.content,
      'composition complete',
    )
    assert.deepEqual(harness.toolCalls().map(call => call.tool_name), ['read_file'])
    assert.equal(harness.providerCalls().length, 2)
    assert.ok(ledger.reservations.every(entry => entry.state === 'COMMITTED'))
    assert.equal(ledger.consumed.turns, 1)
    assert.equal(ledger.consumed.tool_calls, 1)
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.equal(ledger.reserved.tool_calls, 0)
    assert.deepEqual(
      harness.providerCalls().map(call => call.tool_names),
      [['read_file'], ['read_file']],
    )

    const eventTypes = events.map(event => event.event_type)
    for (const required of [
      'RUN_STARTED',
      'MODEL_REQUESTED',
      'MODEL_RESPONDED',
      'TOOL_CALLED',
      'TOOL_COMPLETED',
      'RUN_COMPLETED',
    ] as const) {
      assert.ok(eventTypes.includes(required), `missing ${required}`)
    }

    const timeline = harness.timeline()
    const firstRouterSelection = timelineIndex(timeline, 'ROUTER', 'SELECT')
    const runStarted = timelineIndex(timeline, 'TRACE', 'RUN_STARTED')
    const modelRequested = timelineIndex(timeline, 'TRACE', 'MODEL_REQUESTED')
    const modelReserved = timelineIndex(
      timeline,
      'BUDGET',
      'RESERVED',
      'MODEL_REQUEST',
    )
    const routed = timelineIndex(timeline, 'ROUTER', 'REQUEST')
    const provider = timelineIndex(timeline, 'PROVIDER', 'REQUEST')
    const modelCommitted = timelineIndex(
      timeline,
      'BUDGET',
      'COMMITTED',
      'MODEL_REQUEST',
    )
    const modelResponded = timelineIndex(timeline, 'TRACE', 'MODEL_RESPONDED')
    assert.ok(firstRouterSelection < runStarted)
    assertStrictlyIncreasing([
      modelRequested,
      modelReserved,
      routed,
      provider,
      modelCommitted,
      modelResponded,
    ])

    const toolCalled = timelineIndex(timeline, 'TRACE', 'TOOL_CALLED')
    const toolReserved = timelineIndex(
      timeline,
      'BUDGET',
      'RESERVED',
      'TOOL_CALL',
    )
    const toolDispatch = timelineIndex(timeline, 'TOOL', 'DISPATCH')
    const toolCommitted = timelineIndex(
      timeline,
      'BUDGET',
      'COMMITTED',
      'TOOL_CALL',
    )
    const toolCompleted = timelineIndex(timeline, 'TRACE', 'TOOL_COMPLETED')
    assertStrictlyIncreasing([
      toolCalled,
      toolReserved,
      toolDispatch,
      toolCommitted,
      toolCompleted,
    ])
  })

  it('preserves Single Agent semantics against direct runAgentTurn', async () => {
    const responses = toolFlowResponses('read_file', 'parity-complete')
    const initialMessages: ChatMessage[] = [{ role: 'user', content: 'parity' }]
    const legacyToolCalls: Array<{ name: string; input: unknown }> = []
    const legacyCallbacks: string[] = []
    const legacyEvents: AgentLoopTraceEvent[] = []
    const direct = await runAgentTurn({
      model: scriptedModel(responses),
      tools: new ToolRegistry([
        legacyTool('read_file', legacyToolCalls),
      ]),
      messages: structuredClone(initialMessages),
      cwd: 'workspace',
      onToolStart: name => legacyCallbacks.push(`start:${name}`),
      onToolResult: (name, output, failed) => {
        legacyCallbacks.push(`result:${name}:${output}:${String(failed)}`)
      },
      observer: {
        async onEvent(event) {
          legacyEvents.push(event)
        },
      },
    })

    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'single-parity',
      responses,
      tools: [{ name: 'read_file', output: 'fixture-body' }],
      allowed_tools: ['read_file'],
    })
    const managedCallbacks: string[] = []
    const managedEvents: AgentLoopTraceEvent[] = []
    const managed = await harness.run(
      structuredClone(initialMessages),
      { operation_id: 'turn-single-parity' },
      {
        onToolStart: name => managedCallbacks.push(`start:${name}`),
        onToolResult: (name, output, failed) => {
          managedCallbacks.push(`result:${name}:${output}:${String(failed)}`)
        },
        observer: {
          async onEvent(event) {
            managedEvents.push(event)
          },
        },
      },
    )

    assert.deepEqual(managed, direct)
    assert.deepEqual(
      harness.toolCalls().map(call => ({ name: call.tool_name, input: call.input })),
      legacyToolCalls,
    )
    assert.deepEqual(managedCallbacks, legacyCallbacks)
    assert.deepEqual(
      managedEvents
        .filter(event => event.event_type === 'turn_completed')
        .map(event => event.termination_reason),
      legacyEvents
        .filter(event => event.event_type === 'turn_completed')
        .map(event => event.termination_reason),
    )
  })

  it('propagates one authoritative identity through every managed component', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'identity-e2e',
      responses: finalResponse('identity-complete'),
      tools: [{ name: 'read_file' }],
      allowed_tools: ['read_file'],
    })
    await harness.run()

    const expected = runtimeInvocationIdentityFromAgentContext(harness.context)
    const ledger = await harness.ledger()
    assert.deepEqual(harness.runtime.invocationIdentity, expected)
    assert.deepEqual(harness.routedRequests()[0]?.invocation_identity, expected)
    assert.deepEqual(harness.providerRequests()[0]?.invocation_identity, expected)
    assert.deepEqual(harness.providerCalls()[0]?.invocation_identity, expected)
    assert.equal(ledger.task_id, expected.task_id)
    assert.equal(ledger.run_id, expected.run_id)
    assert.equal(ledger.session_id, expected.session_id)
    assert.equal(ledger.agent_id, expected.agent_id)
    assert.equal(harness.permission.agent_id, expected.agent_id)
    assert.equal(harness.scopedTools.context.run.task_id, expected.task_id)
    assert.equal(harness.scopedTools.context.run.run_id, expected.run_id)
    assert.equal(harness.scopedTools.context.run.session_id, expected.session_id)

    const modelEvents = harness.events().filter(event => (
      event.event_type === 'MODEL_REQUESTED'
      || event.event_type === 'MODEL_RESPONDED'
    ))
    assert.ok(modelEvents.length > 0)
    for (const event of modelEvents) {
      assert.deepEqual({
        task_id: event.task_id,
        run_id: event.run_id,
        session_id: event.session_id,
        agent_id: event.agent_id,
      }, expected)
    }
    for (const event of harness.events()) {
      assert.equal(event.task_id, expected.task_id)
      assert.equal(event.run_id, expected.run_id)
      assert.equal(event.session_id, expected.session_id)
      if (['RUN_STARTED', 'TASK_RECEIVED', 'RUN_COMPLETED'].includes(event.event_type)) {
        assert.equal(event.agent_id, null)
      }
    }
  })

  it('rejects mismatched routed identity before Trace, Budget, or Provider', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'identity-mismatch',
      responses: finalResponse(),
    })
    const mismatchContext = new RuntimeContextFactory({
      namespace: 'composition-mismatch-other',
    }).create({
      task_id: 'task-composition-mismatch-other',
      run_id: 'run-composition-mismatch-other',
      session_id: 'session-composition-mismatch-other',
      agent_id: 'agent-composition-mismatch-other',
    })
    const router = new MismatchingExplicitModelRouter(
      harness.providerRegistry,
      harness.route,
      runtimeInvocationIdentityFromAgentContext(mismatchContext),
    )
    const runtime = new AgentRuntime(
      harness.context,
      undefined,
      harness.trace,
      harness.budget,
      router,
    )

    await assert.rejects(
      runtime.runRoutedTurn({
        tools: harness.scopedTools,
        messages: [{ role: 'user', content: 'identity mismatch' }],
        cwd: 'workspace',
      }),
      /does not match AgentContext/,
    )
    const ledger = await harness.ledger()
    assert.equal(harness.providerCalls().length, 0)
    assert.equal(harness.events().length, 0)
    assert.equal(ledger.consumed.turns, 0)
    assert.equal(ledger.reservations.length, 0)
  })

  it('uses the same scoped predicate for allowed visibility and execution', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'permission-allowed',
      responses: toolFlowResponses(),
      tools: [
        { name: 'read_file', output: 'allowed-output' },
        { name: 'dangerous_action', output: 'must-not-run' },
      ],
      allowed_tools: ['read_file'],
      denied_tools: ['dangerous_action'],
    })
    const decision = harness.scopedTools.checkPermission('read_file')
    const messages = await harness.run()
    const toolReservation = (await harness.ledger()).reservations.find(
      entry => entry.operation.kind === 'TOOL_CALL',
    )

    assert.equal(decision.allowed, true)
    assert.deepEqual(harness.scopedTools.list().map(tool => tool.name), ['read_file'])
    assert.deepEqual(harness.providerCalls()[0]?.tool_names, ['read_file'])
    assert.deepEqual(harness.toolCalls().map(call => call.tool_name), ['read_file'])
    assert.equal(toolReservation?.state, 'COMMITTED')
    assert.equal(
      harness.events().find(event => event.event_type === 'TOOL_COMPLETED')?.status,
      'SUCCEEDED',
    )
    assert.equal(messages.at(-1)?.role, 'assistant')
  })

  it('blocks denied Tool before Tool Budget reservation or dispatch', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'permission-denied',
      responses: toolFlowResponses('dangerous_action'),
      tools: [
        { name: 'read_file' },
        { name: 'dangerous_action', output: 'must-not-run' },
      ],
      allowed_tools: ['read_file', 'dangerous_action'],
      denied_tools: ['dangerous_action'],
    })

    await assert.rejects(harness.run(), PermissionDenied)
    const ledger = await harness.ledger()
    assert.equal(harness.providerCalls().length, 1)
    assert.equal(harness.toolCalls().length, 0)
    assert.equal(ledger.consumed.turns, 1)
    assert.equal(ledger.consumed.provider_attempts, 1)
    assert.equal(ledger.consumed.tool_calls, 0)
    assert.equal(
      ledger.reservations.some(entry => entry.operation.kind === 'TOOL_CALL'),
      false,
    )
    assert.ok(harness.events().some(event => (
      event.permission_metadata?.action === 'TOOL_PERMISSION_DENIED'
      && event.status === 'BLOCKED'
    )))
    assert.ok(harness.events().some(event => (
      event.event_type === 'TOOL_COMPLETED' && event.status === 'BLOCKED'
    )))
    assert.equal(harness.events().at(-1)?.event_type, 'RUN_COMPLETED')
    assert.equal(harness.events().at(-1)?.status, 'BLOCKED')
    assert.equal(
      harness.events().some(event => event.event_type === 'ERROR_OCCURRED'),
      false,
    )
    const replay = replayRuntimeEvents(harness.events())
    assert.equal(replay.blocked, true)
    assert.equal(replay.failed, false)
    assert.equal(replay.terminal_status, 'BLOCKED')
  })

  it('fails closed for a Tool registered after the scoped snapshot', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'late-tool',
      responses: toolFlowResponses('late_tool'),
      tools: [{ name: 'read_file' }],
      allowed_tools: ['read_file'],
    })
    let lateRuns = 0
    harness.rootTools.addTools([{
      name: 'late_tool',
      description: 'Late tool must not enter an existing scope',
      inputSchema: { type: 'object' },
      schema: z.object({}).passthrough(),
      async run() {
        lateRuns += 1
        return { ok: true, output: 'late' }
      },
    }])

    await assert.rejects(harness.run(), ToolNotFound)
    const ledger = await harness.ledger()
    assert.deepEqual(harness.rootTools.list().map(tool => tool.name), [
      'read_file',
      'late_tool',
    ])
    assert.deepEqual(harness.scopedTools.list().map(tool => tool.name), ['read_file'])
    assert.deepEqual(harness.providerCalls()[0]?.tool_names, ['read_file'])
    assert.equal(lateRuns, 0)
    assert.equal(ledger.consumed.tool_calls, 0)
    assert.equal(
      ledger.reservations.some(entry => entry.operation.kind === 'TOOL_CALL'),
      false,
    )
    assert.ok(harness.events().some(event => (
      event.permission_metadata?.action === 'TOOL_NOT_FOUND'
      && event.status === 'FAILED'
    )))
  })

  it('commits successful model invocation after real reservation and dispatch', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'budget-model-commit',
      responses: finalResponse('budget-committed'),
    })
    await harness.run()

    const reservation = (await harness.ledger()).reservations.find(
      entry => entry.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(reservation?.state, 'COMMITTED')
    assert.equal(reservation?.accounting_quality, 'ACTUAL')
    assert.equal(harness.providerCalls().length, 1)
    const timeline = harness.timeline()
    assertStrictlyIncreasing([
      timelineIndex(timeline, 'TRACE', 'MODEL_REQUESTED'),
      timelineIndex(timeline, 'BUDGET', 'RESERVED', 'MODEL_REQUEST'),
      timelineIndex(timeline, 'ROUTER', 'REQUEST'),
      timelineIndex(timeline, 'PROVIDER', 'REQUEST'),
      timelineIndex(timeline, 'BUDGET', 'COMMITTED', 'MODEL_REQUEST'),
      timelineIndex(timeline, 'TRACE', 'MODEL_RESPONDED'),
    ])
  })

  it('releases only an explicit non-billable dispatch failure', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'dispatch-release',
      dispatch_failure: 'offline dispatch rejected before acceptance',
    })
    let failure: unknown
    try {
      await harness.run()
    } catch (error) {
      failure = error
    }

    assert.ok(failure instanceof RuntimeInvocationDispatchError)
    assert.equal(failure.budget_disposition, 'RELEASE')
    const ledger = await harness.ledger()
    const reservation = ledger.reservations.find(
      entry => entry.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(reservation?.state, 'RELEASED')
    assert.equal(reservation?.release_reason, 'model provider dispatch failed')
    assert.equal(ledger.consumed.provider_attempts, 0)
    assert.equal(ledger.reserved.provider_attempts, 0)
    assert.equal(harness.providerCalls().length, 1)
    const timeline = harness.timeline()
    assertStrictlyIncreasing([
      timelineIndex(timeline, 'BUDGET', 'RESERVED', 'MODEL_REQUEST'),
      timelineIndex(timeline, 'PROVIDER', 'REQUEST'),
      timelineIndex(timeline, 'BUDGET', 'RELEASED', 'MODEL_REQUEST'),
    ])
    assert.ok(harness.events().some(event => (
      event.event_type === 'MODEL_RESPONDED' && event.status === 'FAILED'
    )))
  })

  it('conservatively commits an ambiguous Provider failure as estimated', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'ambiguous-provider',
      provider_factory: (timeline, options) => (
        new AmbiguousFailureMockModelProvider(timeline, options)
      ),
    })

    await assert.rejects(harness.run(), /outcome is ambiguous/)
    const reservation = (await harness.ledger()).reservations.find(
      entry => entry.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(reservation?.state, 'COMMITTED')
    assert.equal(reservation?.accounting_quality, 'ESTIMATED')
    assert.equal(harness.providerCalls().length, 1)
    assert.equal(harness.events().some(event => (
      event.budget_metadata?.action === 'RELEASED'
    )), false)
    assert.ok(harness.events().some(event => (
      event.budget_metadata?.action === 'COMMITTED'
      && event.budget_metadata.accounting_quality === 'ESTIMATED'
    )))
  })

  it('leaves Provider success plus commit failure reserved for reconciliation', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'commit-reconciliation',
      responses: finalResponse('provider-succeeded'),
      store: new FailModelCommitBudgetLedgerStore(),
    })
    const messages: ChatMessage[] = [{ role: 'user', content: 'commit failure' }]
    const options = { operation_id: 'turn-commit-reconciliation' }

    await assert.rejects(harness.run(structuredClone(messages), options), /commit failed/)
    const afterFailure = await harness.ledger()
    const reservation = afterFailure.reservations.find(
      entry => entry.operation.kind === 'MODEL_REQUEST',
    )
    assert.equal(reservation?.state, 'RESERVED')
    assert.equal(afterFailure.reserved.provider_attempts, 1)
    assert.equal(harness.providerCalls().length, 1)
    assert.equal(harness.events().some(event => (
      event.budget_metadata?.action === 'RELEASED'
    )), false)

    await assert.rejects(
      harness.run(structuredClone(messages), options),
      BudgetReconciliationRequired,
    )
    assert.equal(harness.providerCalls().length, 1)
    assert.equal(
      (await harness.ledger()).reservations.find(
        entry => entry.operation.kind === 'MODEL_REQUEST',
      )?.state,
      'RESERVED',
    )
    assert.ok(harness.events().some(event => (
      event.event_type === 'RUN_COMPLETED' && event.status === 'BLOCKED'
    )))
  })

  it('blocks exhausted Tool Budget after permission and before Tool dispatch', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'budget-exhausted',
      responses: toolFlowResponses('read_file'),
      tools: [{ name: 'read_file', output: 'must-not-run' }],
      allowed_tools: ['read_file'],
      budget_limits: {
        max_turns: 1,
        max_tool_calls: 0,
        max_input_tokens: 20_000,
        max_output_tokens: 2_000,
        max_provider_attempts: 2,
      },
    })

    await assert.rejects(harness.run(), BudgetExceeded)
    const ledger = await harness.ledger()
    assert.equal(harness.scopedTools.checkPermission('read_file').allowed, true)
    assert.equal(harness.toolCalls().length, 0)
    assert.equal(ledger.consumed.tool_calls, 0)
    assert.equal(
      ledger.reservations.some(entry => entry.operation.kind === 'TOOL_CALL'),
      false,
    )
    assert.ok(harness.events().some(event => (
      event.budget_metadata?.action === 'EXHAUSTED'
      && event.status === 'BLOCKED'
    )))
    assert.equal(harness.events().at(-1)?.status, 'BLOCKED')
  })

  it('keeps logical routing identity distinct from physical Provider identity', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'model-identities',
      responses: finalResponse('routed'),
    })
    await harness.run()

    const resolved = harness.providerRegistry.resolveModel(harness.route)
    const modelEvents = harness.events().filter(event => (
      event.event_type === 'MODEL_REQUESTED'
      || event.event_type === 'MODEL_RESPONDED'
    ))
    assert.ok(modelEvents.length > 0)
    for (const event of modelEvents) {
      assert.deepEqual(event.model_identity, harness.context.identity.model_identity)
      assert.deepEqual(event.provider_model_identity, resolved.identity)
      assert.notDeepEqual(event.model_identity, event.provider_model_identity)
    }
    assert.deepEqual(harness.providerRequests()[0]?.model, resolved.identity)
    assert.equal(harness.providerCalls().length, 1)
  })

  it('fails closed for unknown Provider, model, version, and ambiguous version', async () => {
    const providerId = 'composition-provider-routing-failures'
    const models = [
      createModelRegistration({
        identity: createProviderModelIdentity({
          provider_id: providerId,
          model_id: 'versioned-chat',
          model_version: '1',
        }),
        capabilities: createModelCapability({
          chat: true,
          stream: true,
          tool_calling: true,
          vision: false,
          context_window: 8192,
        }),
      }),
      createModelRegistration({
        identity: createProviderModelIdentity({
          provider_id: providerId,
          model_id: 'versioned-chat',
          model_version: '2',
        }),
        capabilities: createModelCapability({
          chat: true,
          stream: true,
          tool_calling: true,
          vision: false,
          context_window: 8192,
        }),
      }),
    ]
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'routing-failures',
      models,
      responses: finalResponse(),
    })
    const messages: ChatMessage[] = [{ role: 'user', content: 'route' }]

    await assert.rejects(
      harness.run(messages, {
        operation_id: 'turn-unknown-provider',
        route: {
          provider_id: 'missing-provider',
          model_id: 'versioned-chat',
          model_version: '1',
        },
      }),
      UnknownProviderError,
    )
    await assert.rejects(
      harness.run(messages, {
        operation_id: 'turn-unknown-model',
        route: {
          provider_id: providerId,
          model_id: 'missing-model',
          model_version: '1',
        },
      }),
      UnknownModelError,
    )
    await assert.rejects(
      harness.run(messages, {
        operation_id: 'turn-unknown-version',
        route: {
          provider_id: providerId,
          model_id: 'versioned-chat',
          model_version: '999',
        },
      }),
      UnknownModelError,
    )
    await assert.rejects(
      harness.run(messages, {
        operation_id: 'turn-ambiguous-version',
        route: {
          provider_id: providerId,
          model_id: 'versioned-chat',
        },
      }),
      AmbiguousModelError,
    )
    assert.equal(harness.providerCalls().length, 0)
    assert.equal(harness.events().length, 0)
    assert.equal((await harness.ledger()).consumed.turns, 0)
  })

  it('produces stable ordered Trace that replays execution facts', async () => {
    const createAndRun = async () => {
      const harness = await RuntimeFoundationCompositionHarness.create({
        suffix: 'trace-replay',
        responses: toolFlowResponses(),
        tools: [{ name: 'read_file', output: 'replay-body' }],
        allowed_tools: ['read_file'],
      })
      await harness.run()
      return harness
    }
    const first = await createAndRun()
    const second = await createAndRun()
    const events = first.events()

    assert.deepEqual(
      events.map(event => event.sequence),
      events.map((_event, index) => index + 1),
    )
    assert.equal(new Set(events.map(event => event.event_id)).size, events.length)
    assert.deepEqual(
      events.map(event => event.event_id),
      second.events().map(event => event.event_id),
    )
    assert.deepEqual(replayRuntimeEvents(events), {
      run_started: true,
      model_requests: 2,
      model_responses: ['SUCCEEDED', 'SUCCEEDED'],
      tool_calls: [{
        tool_name: 'read_file',
        tool_call_id: 'call-read_file',
        status: 'SUCCEEDED',
      }],
      terminal_status: 'SUCCEEDED',
      blocked: false,
      failed: false,
    })
  })

  it('isolates Trace sink failure from the Agent result and accounting', async () => {
    const baseline = await RuntimeFoundationCompositionHarness.create({
      suffix: 'trace-sink-baseline',
      responses: toolFlowResponses(),
      tools: [{ name: 'read_file', output: 'sink-body' }],
      allowed_tools: ['read_file'],
    })
    const failing = await RuntimeFoundationCompositionHarness.create({
      suffix: 'trace-sink-failure',
      responses: toolFlowResponses(),
      tools: [{ name: 'read_file', output: 'sink-body' }],
      allowed_tools: ['read_file'],
      trace_sinks: [{
        async write() {
          throw new Error('offline trace sink failed')
        },
      }],
    })

    const expected = await baseline.run()
    const actual = await failing.run()
    await failing.trace.flush()

    assert.deepEqual(actual, expected)
    assert.equal(failing.toolCalls().length, 1)
    assert.ok((await failing.ledger()).reservations.every(
      entry => entry.state === 'COMMITTED',
    ))
    assert.equal(failing.trace.health().incomplete, true)
    assert.ok(failing.trace.health().errors.length > 0)
    assert.equal(failing.events().at(-1)?.event_type, 'RUN_COMPLETED')
    assert.equal(failing.events().at(-1)?.status, 'SUCCEEDED')
  })

  it('classifies Tool execution failure separately from permission denial', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'tool-failure',
      responses: toolFlowResponses('read_file', 'recovered-after-tool-error'),
      tools: [{ name: 'read_file', ok: false, output: 'offline tool failed' }],
      allowed_tools: ['read_file'],
    })

    const messages = await harness.run()
    const toolEvent = harness.events().find(event => (
      event.event_type === 'TOOL_COMPLETED'
    ))
    const toolReservation = (await harness.ledger()).reservations.find(
      entry => entry.operation.kind === 'TOOL_CALL',
    )
    assert.equal(harness.toolCalls().length, 1)
    assert.equal(toolReservation?.state, 'COMMITTED')
    assert.equal(toolEvent?.status, 'FAILED')
    assert.equal(toolEvent?.error_metadata?.code, 'TOOL_CALL_FAILED')
    assert.equal(toolEvent?.permission_metadata, undefined)
    assert.equal(harness.events().at(-1)?.status, 'SUCCEEDED')
    assert.equal(messages.at(-1)?.role, 'assistant')
    const replay = replayRuntimeEvents(harness.events())
    assert.equal(replay.failed, true)
    assert.equal(replay.blocked, false)
    assert.equal(replay.terminal_status, 'SUCCEEDED')
    assert.equal(
      messages.some(message => (
        message.role === 'tool_result' && message.isError === true
      )),
      true,
    )
  })

  it('projects only the currently supported Integration Contract V1 boundary', async () => {
    const toolOutput = 'large-tool-body-must-not-enter-runtime-trace'
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'contract-projection',
      responses: toolFlowResponses(),
      tools: [{ name: 'read_file', output: toolOutput }],
      allowed_tools: ['read_file'],
    })
    await harness.run()

    const runIdentity = toContractRunIdentity(harness.context)
    RunIdentitySchema.parse(runIdentity)
    const projections = harness.events()
      .map(toContractRuntimeEvent)
      .filter(event => event !== null)
    for (const event of projections) RuntimeEventEnvelopeSchema.parse(event)

    assert.deepEqual(
      projections.map(event => event.event_type),
      ['run.started', 'tool.completed', 'run.completed'],
    )
    assert.ok(projections.every(event => event.evidence_candidate === false))
    assert.ok(projections.every(event => event.artifact_refs.length === 0))
    assert.equal(
      harness.events().filter(event => event.event_type === 'MODEL_REQUESTED')
        .every(event => toContractRuntimeEvent(event) === null),
      true,
    )
    assert.equal(
      harness.events().filter(event => event.budget_metadata !== undefined)
        .every(event => toContractRuntimeEvent(event) === null),
      true,
    )
    assert.equal(harness.trace.export().includes(toolOutput), false)
    assert.equal('review_state' in runIdentity, false)
    assert.equal('seal_state' in runIdentity, false)
  })

  it('extracts the currently ready composition metrics without inventing gaps', async () => {
    const harness = await RuntimeFoundationCompositionHarness.create({
      suffix: 'metrics',
      responses: toolFlowResponses(),
      tools: [{ name: 'read_file', output: 'metrics-body' }],
      allowed_tools: ['read_file'],
    })
    await harness.run()
    const events = harness.events()
    const budget = await harness.budgetContext()
    const reservations = (await harness.ledger()).reservations
    const metrics = {
      model_calls: events.filter(event => event.event_type === 'MODEL_REQUESTED').length,
      tool_calls: events.filter(event => event.event_type === 'TOOL_CALLED').length,
      tool_failures: events.filter(event => (
        event.event_type === 'TOOL_COMPLETED' && event.status === 'FAILED'
      )).length,
      permission_denials: events.filter(event => (
        event.permission_metadata?.action === 'TOOL_PERMISSION_DENIED'
      )).length,
      budget_consumed: budget.consumed,
      budget_reserved: budget.reserved,
      token_quality: reservations
        .filter(entry => entry.operation.kind === 'MODEL_REQUEST')
        .map(entry => entry.accounting_quality),
      provider_attempts: budget.consumed.provider_attempts,
      termination_status: events.findLast(
        event => event.event_type === 'RUN_COMPLETED',
      )?.status,
    }

    assert.equal(metrics.model_calls, 2)
    assert.equal(metrics.tool_calls, 1)
    assert.equal(metrics.tool_failures, 0)
    assert.equal(metrics.permission_denials, 0)
    assert.equal(metrics.budget_consumed.tool_calls, 1)
    assert.equal(metrics.budget_reserved.tool_calls, 0)
    assert.deepEqual(metrics.token_quality, ['ACTUAL', 'ACTUAL'])
    assert.equal(metrics.provider_attempts, 2)
    assert.equal(metrics.termination_status, 'SUCCEEDED')
    assert.equal(
      events.some(event => 'latency_ms' in event),
      false,
    )
    assert.equal(
      events.some(event => 'termination_reason' in event),
      false,
    )
  })
})
