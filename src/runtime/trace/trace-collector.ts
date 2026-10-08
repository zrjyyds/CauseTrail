import { createHash } from 'node:crypto'
import type { ProviderRequestTelemetry } from '../../types.js'

import type { ArtifactRef } from '../../integration/supervisor-contract-v1/index.js'
import {
  createAgentIdentity,
  createRunIdentity,
  type AgentIdentity,
  type ModelIdentity,
  type RunIdentity,
} from '../identity.js'
import type {
  ModelIdentity as ProviderModelIdentity,
} from '../provider/model-types.js'
import type { AgentContext } from '../agent-context.js'
import {
  RUNTIME_TRACE_SCHEMA_VERSION,
  createRuntimeErrorMetadata,
  parseRuntimeEvent,
  type RuntimeErrorMetadata,
  type RuntimeBudgetMetadata,
  type RuntimePermissionMetadata,
  type RuntimeEvent,
  type RuntimeEventStatus,
  type RuntimeEventType,
} from './runtime-event.js'

export type RuntimeEventInput = Readonly<{
  event_type: RuntimeEventType
  status: RuntimeEventStatus
  actor?: AgentIdentity | null
  execution_domain_id?: string
  handoff_id?: string
  handoff_revision?: number
  execution_attempt_id?: string
  checkpoint_id?: string
  evidence_ref_ids?: readonly string[]
  validation_id?: string
  validator_identity?: string
  decision_id?: string
  supervisor_identity?: string
  causal_parent_ref?: string
  snapshot_id?: string
  failure_id?: string
  recovery_id?: string
  recovery_attempt_id?: string
  model_identity?: ModelIdentity
  provider_model_identity?: ProviderModelIdentity
  provider_metadata?: ProviderRequestTelemetry
  tool_name?: string
  tool_call_id?: string
  artifact_refs?: readonly ArtifactRef[]
  error_metadata?: RuntimeErrorMetadata
  budget_metadata?: RuntimeBudgetMetadata
  permission_metadata?: RuntimePermissionMetadata
}>

export type RuntimeTraceCorrelation = Readonly<Pick<
  RuntimeEventInput,
  'execution_domain_id' | 'handoff_id' | 'handoff_revision' | 'execution_attempt_id'
>>

export type AgentRuntimeEventInput = Omit<RuntimeEventInput, 'actor'>

export type RuntimeTraceSink = Readonly<{
  /** Must return promptly; durable I/O belongs in the returned Promise. */
  write(event: RuntimeEvent): void | Promise<void>
  flush?(): void | Promise<void>
  close?(): void | Promise<void>
}>

export type TraceCollectorHealth = Readonly<{
  incomplete: boolean
  errors: readonly string[]
}>

export type TraceCollectorOptions = Readonly<{
  clock?: () => Date
  initial_sequence?: number
  sinks?: readonly RuntimeTraceSink[]
  max_pending_sink_writes?: number
}>

const DEFAULT_MAX_PENDING_SINK_WRITES = 1024

function eventId(run: RunIdentity, sequence: number): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([
      'minicode-runtime-event/v2',
      run.task_id,
      run.run_id,
      sequence,
    ]))
    .digest('hex')
  return `event-${digest.slice(0, 32)}`
}

function assertInitialSequence(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('initial_sequence must be a non-negative safe integer')
  }
}

function assertMaxPendingSinkWrites(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError('max_pending_sink_writes must be a positive safe integer')
  }
}

function sameRun(left: RunIdentity, right: RunIdentity): boolean {
  return (
    left.task_id === right.task_id
    && left.run_id === right.run_id
    && left.session_id === right.session_id
    && left.parent_run_id === right.parent_run_id
  )
}

export class TraceEmitter {
  readonly identity: AgentIdentity

  constructor(
    private readonly collector: TraceCollector,
    identity: AgentIdentity,
    private readonly correlation: RuntimeTraceCorrelation = {},
  ) {
    this.identity = createAgentIdentity(identity)
    this.correlation = Object.freeze({ ...correlation })
    Object.freeze(this)
  }

  append(input: AgentRuntimeEventInput): Promise<RuntimeEvent | undefined> {
    return this.collector.append({
      ...input,
      ...this.correlation,
      actor: this.identity,
    })
  }
}

function metadataString(
  context: AgentContext,
  key: 'execution_domain_id' | 'handoff_id' | 'execution_attempt_id',
): string | undefined {
  const value = context.metadata[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function traceCorrelationFromAgentContext(
  context: AgentContext,
): RuntimeTraceCorrelation {
  const executionDomainId = metadataString(context, 'execution_domain_id')
  const handoffId = metadataString(context, 'handoff_id')
  const executionAttemptId = metadataString(context, 'execution_attempt_id')
  const revision = context.metadata.handoff_revision
  return Object.freeze({
    ...(executionDomainId === undefined ? {} : { execution_domain_id: executionDomainId }),
    ...(handoffId === undefined ? {} : { handoff_id: handoffId }),
    ...(Number.isSafeInteger(revision) && (revision as number) >= 0
      ? { handoff_revision: revision as number }
      : {}),
    ...(executionAttemptId === undefined ? {} : { execution_attempt_id: executionAttemptId }),
  })
}

/** Run-scoped in-memory Runtime trace with optional best-effort sinks. */
export class TraceCollector {
  readonly run: RunIdentity
  private readonly clock: () => Date
  private readonly sinks: readonly RuntimeTraceSink[]
  private readonly maxPendingSinkWrites: number
  private readonly eventStore: RuntimeEvent[] = []
  private readonly errors: string[] = []
  private sequence: number
  private sinkQueue: Promise<void> = Promise.resolve()
  private pendingSinkWrites = 0
  private closed = false

  constructor(run: RunIdentity, options: TraceCollectorOptions = {}) {
    this.run = createRunIdentity(run)
    this.clock = options.clock ?? (() => new Date())
    this.sinks = Object.freeze([...(options.sinks ?? [])])
    this.sequence = options.initial_sequence ?? 0
    this.maxPendingSinkWrites = (
      options.max_pending_sink_writes ?? DEFAULT_MAX_PENDING_SINK_WRITES
    )
    assertInitialSequence(this.sequence)
    assertMaxPendingSinkWrites(this.maxPendingSinkWrites)
  }

  bind(
    identity: AgentIdentity,
    correlation: RuntimeTraceCorrelation = {},
  ): TraceEmitter {
    return new TraceEmitter(this, identity, correlation)
  }

  assertRun(run: RunIdentity): void {
    if (!sameRun(this.run, run)) {
      throw new TypeError('TraceCollector run identity does not match AgentContext')
    }
  }

  async append(input: RuntimeEventInput): Promise<RuntimeEvent | undefined> {
    if (this.closed) {
      this.markIncomplete('TraceCollector is closed')
      return undefined
    }

    let event: RuntimeEvent
    try {
      const nextSequence = this.sequence + 1
      const timestamp = this.clock().toISOString()
      const actor = input.actor ?? null
      event = parseRuntimeEvent({
        schema_version: RUNTIME_TRACE_SCHEMA_VERSION,
        event_id: eventId(this.run, nextSequence),
        task_id: this.run.task_id,
        run_id: this.run.run_id,
        session_id: this.run.session_id,
        ...(this.run.parent_run_id === undefined
          ? {}
          : { parent_run_id: this.run.parent_run_id }),
        agent_id: actor?.agent_id ?? null,
        agent_role: actor?.agent_role ?? null,
        event_type: input.event_type,
        timestamp,
        sequence: nextSequence,
        status: input.status,
        ...(input.execution_domain_id === undefined
          ? {}
          : { execution_domain_id: input.execution_domain_id }),
        ...(input.handoff_id === undefined
          ? {}
          : { handoff_id: input.handoff_id }),
        ...(input.handoff_revision === undefined
          ? {}
          : { handoff_revision: input.handoff_revision }),
        ...(input.execution_attempt_id === undefined
          ? {}
          : { execution_attempt_id: input.execution_attempt_id }),
        ...(input.checkpoint_id === undefined
          ? {}
          : { checkpoint_id: input.checkpoint_id }),
        ...(input.evidence_ref_ids === undefined
          ? {}
          : { evidence_ref_ids: [...input.evidence_ref_ids] }),
        ...(input.validation_id === undefined
          ? {}
          : { validation_id: input.validation_id }),
        ...(input.validator_identity === undefined
          ? {}
          : { validator_identity: input.validator_identity }),
        ...(input.decision_id === undefined
          ? {}
          : { decision_id: input.decision_id }),
        ...(input.supervisor_identity === undefined
          ? {}
          : { supervisor_identity: input.supervisor_identity }),
        ...(input.causal_parent_ref === undefined
          ? {}
          : { causal_parent_ref: input.causal_parent_ref }),
        ...(input.snapshot_id === undefined
          ? {}
          : { snapshot_id: input.snapshot_id }),
        ...(input.failure_id === undefined
          ? {}
          : { failure_id: input.failure_id }),
        ...(input.recovery_id === undefined
          ? {}
          : { recovery_id: input.recovery_id }),
        ...(input.recovery_attempt_id === undefined
          ? {}
          : { recovery_attempt_id: input.recovery_attempt_id }),
        ...(input.model_identity === undefined
          ? {}
          : { model_identity: input.model_identity }),
        ...(input.provider_model_identity === undefined
          ? {}
          : { provider_model_identity: input.provider_model_identity }),
        ...(input.provider_metadata === undefined ? {} : { provider_metadata: input.provider_metadata }),
        ...(input.tool_name === undefined ? {} : { tool_name: input.tool_name }),
        ...(input.tool_call_id === undefined
          ? {}
          : { tool_call_id: input.tool_call_id }),
        artifact_refs: input.artifact_refs ?? [],
        ...(input.error_metadata === undefined
          ? {}
          : { error_metadata: createRuntimeErrorMetadata(input.error_metadata) }),
        ...(input.budget_metadata === undefined
          ? {}
          : { budget_metadata: input.budget_metadata }),
        ...(input.permission_metadata === undefined
          ? {}
          : { permission_metadata: input.permission_metadata }),
      })
      this.sequence = nextSequence
      this.eventStore.push(event)
    } catch (error) {
      this.markIncomplete(error)
      return undefined
    }

    for (const sink of this.sinks) this.enqueueSinkWrite(sink, event)
    return event
  }

  read(): readonly RuntimeEvent[] {
    return Object.freeze([...this.eventStore])
  }

  export(): string {
    if (this.eventStore.length === 0) return ''
    return `${this.eventStore.map(event => JSON.stringify(event)).join('\n')}\n`
  }

  health(): TraceCollectorHealth {
    return Object.freeze({
      incomplete: this.errors.length > 0,
      errors: Object.freeze([...this.errors]),
    })
  }

  async flush(): Promise<void> {
    await this.sinkQueue
    for (const sink of this.sinks) {
      try {
        await sink.flush?.()
      } catch (error) {
        this.markIncomplete(error)
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.flush()
    for (const sink of this.sinks) {
      try {
        await sink.close?.()
      } catch (error) {
        this.markIncomplete(error)
      }
    }
  }

  private enqueueSinkWrite(sink: RuntimeTraceSink, event: RuntimeEvent): void {
    if (this.pendingSinkWrites >= this.maxPendingSinkWrites) {
      this.markIncomplete('Runtime trace sink queue capacity exceeded')
      return
    }

    this.pendingSinkWrites += 1
    this.sinkQueue = this.sinkQueue.then(async () => {
      try {
        await sink.write(event)
      } catch (error) {
        this.markIncomplete(error)
      } finally {
        this.pendingSinkWrites -= 1
      }
    })
  }

  private markIncomplete(error: unknown): void {
    this.errors.push(createRuntimeErrorMetadata(error, 'TRACE_WRITE_FAILED').message)
  }
}
