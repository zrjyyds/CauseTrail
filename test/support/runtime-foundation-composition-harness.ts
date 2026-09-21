import { z } from 'zod'

import { INTEGRATION_SCHEMA_VERSION } from '../../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  BudgetManager,
  ExplicitModelRouter,
  InMemoryBudgetLedgerStore,
  MockModelProvider,
  ProviderRegistry,
  RuntimeContextFactory,
  ScopedToolRegistry,
  TraceCollector,
  createBudgetGrant,
  createPermissionContext,
  createProviderModelRequest,
  type AgentContext,
  type BudgetContext,
  type BudgetLedgerMutation,
  type BudgetLedgerSnapshot,
  type BudgetLedgerStore,
  type BudgetLimits,
  type ExplicitModelRoute,
  type MockModelProviderOptions,
  type MockProviderCall,
  type ModelRegistration,
  type ProviderModelRequest,
  type RoutedAgentRuntimeTurnOptions,
  type RoutedAgentTurnArguments,
  type RoutedModelRequest,
  type RuntimeEvent,
  type RuntimeEventInput,
  type RuntimeTraceSink,
} from '../../src/runtime/index.js'
import {
  ToolRegistry,
  type ToolDefinition,
  type ToolResult,
} from '../../src/tool.js'
import type { AgentStep, ChatMessage } from '../../src/types.js'

export const COMPOSITION_NOW = '2026-09-21T16:00:00.000Z'

export type CompositionTimelineSource =
  | 'TRACE'
  | 'BUDGET'
  | 'ROUTER'
  | 'PROVIDER'
  | 'TOOL'

export type CompositionTimelineEntry = Readonly<{
  source: CompositionTimelineSource
  action: string
  detail?: string
}>

export type CompositionToolCall = Readonly<{
  tool_name: string
  input: unknown
  result: ToolResult
}>

export type CompositionToolSpec = Readonly<{
  name: string
  output?: string
  ok?: boolean
}>

export type RuntimeReplaySummary = Readonly<{
  run_started: boolean
  model_requests: number
  model_responses: readonly RuntimeEvent['status'][]
  tool_calls: readonly Readonly<{
    tool_name: string
    tool_call_id?: string
    status?: RuntimeEvent['status']
  }>[]
  terminal_status?: RuntimeEvent['status']
  blocked: boolean
  failed: boolean
}>

const DEFAULT_LIMITS: BudgetLimits = Object.freeze({
  max_turns: 3,
  max_tool_calls: 5,
  max_input_tokens: 20_000,
  max_output_tokens: 2_000,
  max_provider_attempts: 6,
  max_agent_attempts: 1,
  max_revisions: 0,
})

function copyLimits(limits: BudgetLimits): BudgetLimits {
  return Object.freeze({ ...limits })
}

function record(
  timeline: CompositionTimelineEntry[],
  source: CompositionTimelineSource,
  action: string,
  detail?: string,
): void {
  timeline.push(Object.freeze({
    source,
    action,
    ...(detail === undefined ? {} : { detail }),
  }))
}

function reservationState(
  snapshot: BudgetLedgerSnapshot | undefined,
  reservationId: string,
): string | undefined {
  return snapshot?.reservations.find(
    entry => entry.reservation_id === reservationId,
  )?.state
}

/** Records real ledger transitions while delegating atomicity to the real store. */
class TimelineBudgetLedgerStore implements BudgetLedgerStore {
  constructor(
    private readonly base: BudgetLedgerStore,
    private readonly timeline: CompositionTimelineEntry[],
  ) {}

  read(key: string): Promise<BudgetLedgerSnapshot | undefined> {
    return this.base.read(key)
  }

  async transact(
    key: string,
    mutation: BudgetLedgerMutation,
  ): Promise<BudgetLedgerSnapshot> {
    let previous: BudgetLedgerSnapshot | undefined
    const next = await this.base.transact(key, current => {
      previous = current
      return mutation(current)
    })

    if (previous === undefined) {
      record(this.timeline, 'BUDGET', 'LEDGER_CREATED')
      return next
    }

    for (const consumption of next.consumptions) {
      if (!previous.consumptions.some(entry => (
        entry.operation.operation_id === consumption.operation.operation_id
      ))) {
        record(
          this.timeline,
          'BUDGET',
          'CONSUMED',
          consumption.operation.kind,
        )
      }
    }

    for (const reservation of next.reservations) {
      const oldState = reservationState(previous, reservation.reservation_id)
      if (oldState !== reservation.state) {
        record(
          this.timeline,
          'BUDGET',
          reservation.state,
          reservation.operation.kind,
        )
      }
    }
    return next
  }
}

/** Fails one real model-commit transaction before it reaches durable state. */
export class FailModelCommitBudgetLedgerStore implements BudgetLedgerStore {
  private failed = false

  constructor(
    private readonly base: BudgetLedgerStore = new InMemoryBudgetLedgerStore(),
  ) {}

  read(key: string): Promise<BudgetLedgerSnapshot | undefined> {
    return this.base.read(key)
  }

  transact(
    key: string,
    mutation: BudgetLedgerMutation,
  ): Promise<BudgetLedgerSnapshot> {
    return this.base.transact(key, current => {
      const next = mutation(current)
      if (!this.failed && current !== undefined) {
        const modelCommit = next.reservations.some(reservation => (
          reservation.operation.kind === 'MODEL_REQUEST'
          && reservation.state === 'COMMITTED'
          && reservationState(current, reservation.reservation_id) === 'RESERVED'
        ))
        if (modelCommit) {
          this.failed = true
          throw new Error('offline model budget commit failed')
        }
      }
      return next
    })
  }
}

class TimelineTraceCollector extends TraceCollector {
  constructor(
    context: AgentContext,
    private readonly timeline: CompositionTimelineEntry[],
    sinks: readonly RuntimeTraceSink[],
  ) {
    super(context.run, {
      clock: () => new Date(COMPOSITION_NOW),
      sinks,
    })
  }

  override async append(
    input: RuntimeEventInput,
  ): Promise<RuntimeEvent | undefined> {
    const event = await super.append(input)
    if (event !== undefined) {
      const detail = event.budget_metadata?.action
        ?? event.permission_metadata?.action
        ?? event.status
      record(this.timeline, 'TRACE', event.event_type, detail)
    }
    return event
  }
}

export class RecordingMockModelProvider extends MockModelProvider {
  private readonly requestStore: ProviderModelRequest[] = []

  constructor(
    private readonly timeline: CompositionTimelineEntry[],
    options: MockModelProviderOptions = {},
  ) {
    super(options)
  }

  override async request(request: ProviderModelRequest): Promise<AgentStep> {
    const normalized = createProviderModelRequest(request)
    this.requestStore.push(normalized)
    record(
      this.timeline,
      'PROVIDER',
      'REQUEST',
      `${normalized.model.provider_id}/${normalized.model.model_id}@${normalized.model.model_version}`,
    )
    return super.request(request)
  }

  providerRequests(): readonly ProviderModelRequest[] {
    return Object.freeze([...this.requestStore])
  }
}

export class AmbiguousFailureMockModelProvider extends RecordingMockModelProvider {
  override async request(request: ProviderModelRequest): Promise<AgentStep> {
    await super.request(request)
    throw new Error('offline Provider outcome is ambiguous')
  }
}

export class RecordingExplicitModelRouter extends ExplicitModelRouter {
  private readonly requestStore: RoutedModelRequest[] = []

  constructor(
    registry: ProviderRegistry,
    routes: ConstructorParameters<typeof ExplicitModelRouter>[1],
    private readonly timeline: CompositionTimelineEntry[],
  ) {
    super(registry, routes)
  }

  override select(route: ExplicitModelRoute) {
    record(
      this.timeline,
      'ROUTER',
      'SELECT',
      `${route.provider_id}/${route.model_id}@${route.model_version ?? 'unspecified'}`,
    )
    return super.select(route)
  }

  override async request(request: RoutedModelRequest): Promise<AgentStep> {
    this.requestStore.push(request)
    record(this.timeline, 'ROUTER', 'REQUEST')
    return super.request(request)
  }

  routedRequests(): readonly RoutedModelRequest[] {
    return Object.freeze([...this.requestStore])
  }
}

function createToolDefinitions(input: {
  specs: readonly CompositionToolSpec[]
  calls: CompositionToolCall[]
  timeline: CompositionTimelineEntry[]
}): ToolDefinition<unknown>[] {
  return input.specs.map(spec => ({
    name: spec.name,
    description: `Offline composition tool ${spec.name}`,
    inputSchema: {
      type: 'object',
      additionalProperties: true,
    },
    schema: z.object({}).passthrough(),
    async run(toolInput: unknown): Promise<ToolResult> {
      const result = Object.freeze({
        ok: spec.ok ?? true,
        output: spec.output ?? `${spec.name}:ok`,
      })
      input.calls.push(Object.freeze({
        tool_name: spec.name,
        input: structuredClone(toolInput),
        result,
      }))
      record(input.timeline, 'TOOL', 'DISPATCH', spec.name)
      return result
    },
  }))
}

export type RuntimeFoundationCompositionHarnessOptions = Readonly<{
  suffix: string
  responses?: readonly AgentStep[]
  stream_chunks?: readonly string[]
  dispatch_failure?: string
  provider_factory?: (
    timeline: CompositionTimelineEntry[],
    options: MockModelProviderOptions,
  ) => RecordingMockModelProvider
  models?: readonly ModelRegistration[]
  tools?: readonly CompositionToolSpec[]
  allowed_tools?: readonly string[]
  denied_tools?: readonly string[]
  budget_limits?: BudgetLimits
  store?: BudgetLedgerStore
  trace_sinks?: readonly RuntimeTraceSink[]
}>

export class RuntimeFoundationCompositionHarness {
  readonly context: AgentContext
  readonly trace: TraceCollector
  readonly budget: BudgetManager
  readonly permission: ReturnType<typeof createPermissionContext>
  readonly rootTools: ToolRegistry
  readonly scopedTools: ScopedToolRegistry
  readonly provider: RecordingMockModelProvider
  readonly providerRegistry: ProviderRegistry
  readonly router: RecordingExplicitModelRouter
  readonly route: ExplicitModelRoute
  readonly runtime: AgentRuntime

  private readonly timelineStore: CompositionTimelineEntry[]
  private readonly toolCallStore: CompositionToolCall[]

  private constructor(input: {
    context: AgentContext
    trace: TraceCollector
    budget: BudgetManager
    permission: ReturnType<typeof createPermissionContext>
    rootTools: ToolRegistry
    scopedTools: ScopedToolRegistry
    provider: RecordingMockModelProvider
    providerRegistry: ProviderRegistry
    router: RecordingExplicitModelRouter
    route: ExplicitModelRoute
    runtime: AgentRuntime
    timeline: CompositionTimelineEntry[]
    toolCalls: CompositionToolCall[]
  }) {
    this.context = input.context
    this.trace = input.trace
    this.budget = input.budget
    this.permission = input.permission
    this.rootTools = input.rootTools
    this.scopedTools = input.scopedTools
    this.provider = input.provider
    this.providerRegistry = input.providerRegistry
    this.router = input.router
    this.route = input.route
    this.runtime = input.runtime
    this.timelineStore = input.timeline
    this.toolCallStore = input.toolCalls
  }

  static async create(
    options: RuntimeFoundationCompositionHarnessOptions,
  ): Promise<RuntimeFoundationCompositionHarness> {
    const timeline: CompositionTimelineEntry[] = []
    const toolCalls: CompositionToolCall[] = []
    const context = new RuntimeContextFactory({
      namespace: `composition-${options.suffix}`,
    }).create({
      task_id: `task-composition-${options.suffix}`,
      run_id: `run-composition-${options.suffix}`,
      session_id: `session-composition-${options.suffix}`,
      agent_id: `agent-composition-${options.suffix}`,
      model_identity: {
        routing_profile: `logical-${options.suffix}`,
        preferred_target_id: `target-${options.suffix}`,
      },
    })
    const trace = new TimelineTraceCollector(
      context,
      timeline,
      options.trace_sinks ?? [],
    )
    const limits = copyLimits(options.budget_limits ?? DEFAULT_LIMITS)
    const store = new TimelineBudgetLedgerStore(
      options.store ?? new InMemoryBudgetLedgerStore(),
      timeline,
    )
    const budget = await BudgetManager.create({
      context,
      trace,
      store,
      clock: () => new Date(COMPOSITION_NOW),
      budget_grant: createBudgetGrant({
        schema_version: INTEGRATION_SCHEMA_VERSION,
        grant_id: `grant-${context.run.run_id}`,
        root_grant_id: `root-${context.run.run_id}`,
        allocation_sequence: 0,
        task_id: context.run.task_id,
        run_id: context.run.run_id,
        scope: 'INITIAL_EXECUTION',
        revision_no: 0,
        issued_by: 'SUPERVISOR',
        accounting_owner: 'MINICODE_RUNTIME',
        issued_at: COMPOSITION_NOW,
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
    const specs = options.tools ?? [{ name: 'read_file' }]
    const rootTools = new ToolRegistry(createToolDefinitions({
      specs,
      calls: toolCalls,
      timeline,
    }))
    const permission = createPermissionContext({
      agent_id: context.identity.agent_id,
      agent_role: context.identity.agent_role,
      allowed_tools: options.allowed_tools ?? specs.map(tool => tool.name),
      denied_tools: options.denied_tools,
      policy_version: 'composition-policy-v1',
    })
    const scopedTools = new ScopedToolRegistry({
      base: rootTools,
      context,
      permission,
      trace,
    })
    const providerOptions: MockModelProviderOptions = {
      provider_id: `composition-provider-${options.suffix}`,
      responses: options.responses,
      stream_chunks: options.stream_chunks,
      dispatch_failure: options.dispatch_failure,
      models: options.models,
    }
    const provider = options.provider_factory?.(timeline, providerOptions)
      ?? new RecordingMockModelProvider(timeline, providerOptions)
    const providerRegistry = new ProviderRegistry()
    providerRegistry.registerProvider(provider)
    const firstModel = provider.metadata().models[0]
    if (firstModel === undefined) {
      throw new TypeError('Composition Provider requires at least one model')
    }
    const route = Object.freeze({
      provider_id: firstModel.identity.provider_id,
      model_id: firstModel.identity.model_id,
      model_version: firstModel.identity.model_version,
    })
    const router = new RecordingExplicitModelRouter(
      providerRegistry,
      { assistant: route },
      timeline,
    )
    const runtime = new AgentRuntime(
      context,
      undefined,
      trace,
      budget,
      router,
    )
    return new RuntimeFoundationCompositionHarness({
      context,
      trace,
      budget,
      permission,
      rootTools,
      scopedTools,
      provider,
      providerRegistry,
      router,
      route,
      runtime,
      timeline,
      toolCalls,
    })
  }

  run(
    messages: ChatMessage[] = [{ role: 'user', content: 'composition task' }],
    options: RoutedAgentRuntimeTurnOptions = {
      operation_id: `turn-${this.context.run.run_id}`,
    },
    overrides: Partial<
      Omit<RoutedAgentTurnArguments, 'tools' | 'messages' | 'cwd'>
    > = {},
  ): Promise<ChatMessage[]> {
    return this.runtime.runRoutedTurn({
      ...overrides,
      tools: this.scopedTools,
      messages,
      cwd: 'workspace',
    }, options)
  }

  ledger(): Promise<BudgetLedgerSnapshot> {
    return this.budget.getLedgerSnapshot()
  }

  budgetContext(): Promise<BudgetContext> {
    return this.budget.getContext()
  }

  events(): readonly RuntimeEvent[] {
    return this.trace.read()
  }

  providerCalls(): readonly MockProviderCall[] {
    return this.provider.calls()
  }

  providerRequests(): readonly ProviderModelRequest[] {
    return this.provider.providerRequests()
  }

  routedRequests(): readonly RoutedModelRequest[] {
    return this.router.routedRequests()
  }

  toolCalls(): readonly CompositionToolCall[] {
    return Object.freeze([...this.toolCallStore])
  }

  timeline(): readonly CompositionTimelineEntry[] {
    return Object.freeze([...this.timelineStore])
  }
}

/** Sequence replay summarizes observed facts; it never re-executes a model. */
export function replayRuntimeEvents(
  events: readonly RuntimeEvent[],
): RuntimeReplaySummary {
  const ordered = [...events].sort((left, right) => left.sequence - right.sequence)
  const calls = new Map<string, {
    tool_name: string
    tool_call_id?: string
    status?: RuntimeEvent['status']
  }>()
  for (const event of ordered) {
    if (event.event_type === 'TOOL_CALLED' && event.tool_name !== undefined) {
      const key = event.tool_call_id ?? `${event.tool_name}:${event.sequence}`
      calls.set(key, {
        tool_name: event.tool_name,
        ...(event.tool_call_id === undefined
          ? {}
          : { tool_call_id: event.tool_call_id }),
      })
    }
    if (event.event_type === 'TOOL_COMPLETED' && event.tool_name !== undefined) {
      const key = event.tool_call_id ?? [...calls.entries()]
        .find(([, call]) => call.tool_name === event.tool_name)?.[0]
        ?? `${event.tool_name}:${event.sequence}`
      const current = calls.get(key) ?? { tool_name: event.tool_name }
      calls.set(key, { ...current, status: event.status })
    }
  }
  const terminal = ordered.findLast(event => event.event_type === 'RUN_COMPLETED')
  return Object.freeze({
    run_started: ordered.some(event => event.event_type === 'RUN_STARTED'),
    model_requests: ordered.filter(
      event => event.event_type === 'MODEL_REQUESTED',
    ).length,
    model_responses: Object.freeze(ordered
      .filter(event => event.event_type === 'MODEL_RESPONDED')
      .map(event => event.status)),
    tool_calls: Object.freeze([...calls.values()].map(call => Object.freeze(call))),
    ...(terminal === undefined ? {} : { terminal_status: terminal.status }),
    blocked: ordered.some(event => event.status === 'BLOCKED'),
    failed: ordered.some(event => event.status === 'FAILED'),
  })
}
