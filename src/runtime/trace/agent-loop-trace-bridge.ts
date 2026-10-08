import type {
  AgentLoopObserver,
  AgentLoopTraceEvent,
} from '../../debug/harness-trace.js'
import type { AgentStep } from '../../types.js'
import { ProviderError } from '../provider/provider-errors.js'
import type {
  ModelIdentity as ProviderModelIdentity,
} from '../provider/model-types.js'
import { createRuntimeErrorMetadata } from './runtime-event.js'
import type { TraceEmitter } from './trace-collector.js'

type OpenToolOperation = Readonly<{
  tool_name: string
  tool_call_id?: string
}>

function stringField(event: AgentLoopTraceEvent, key: string): string | undefined {
  const value = event[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Maps only unambiguous Agent Loop facts and never copies large legacy payloads. */
export class AgentLoopTraceBridge implements AgentLoopObserver {
  private modelRequestOpen = false
  private readonly openTools = new Map<string, OpenToolOperation>()
  private anonymousToolSequence = 0

  constructor(
    private readonly emitter: TraceEmitter,
    private readonly providerModelIdentity?: ProviderModelIdentity,
  ) {}

  async onEvent(event: AgentLoopTraceEvent): Promise<void> {
    switch (event.event_type) {
      case 'model_request':
        this.modelRequestOpen = (await this.emitter.append({
          event_type: 'MODEL_REQUESTED',
          status: 'STARTED',
          model_identity: this.emitter.identity.model_identity,
          ...(this.providerModelIdentity === undefined
            ? {}
            : { provider_model_identity: this.providerModelIdentity }),
        })) !== undefined
        return

      case 'model_response':
        try {
          const telemetry = (event.response as AgentStep | undefined)?.provider_telemetry
          await this.emitter.append({
            event_type: 'MODEL_RESPONDED',
            status: 'SUCCEEDED',
            ...(telemetry === undefined ? {} : { provider_metadata: telemetry }),
            model_identity: this.emitter.identity.model_identity,
            ...(this.providerModelIdentity === undefined
              ? {}
              : { provider_model_identity: this.providerModelIdentity }),
          })
        } finally {
          this.modelRequestOpen = false
        }
        return

      case 'tool_call_started': {
        const toolName = stringField(event, 'tool_name') ?? 'unknown_tool'
        const toolCallId = stringField(event, 'tool_call_id')
        const recorded = await this.emitter.append({
          event_type: 'TOOL_CALLED',
          status: 'STARTED',
          tool_name: toolName,
          ...(toolCallId === undefined ? {} : { tool_call_id: toolCallId }),
        })
        if (recorded !== undefined) {
          this.openTools.set(this.openToolKey(toolCallId), {
            tool_name: toolName,
            ...(toolCallId === undefined ? {} : { tool_call_id: toolCallId }),
          })
        }
        return
      }

      case 'tool_call_completed':
      case 'tool_call_failed': {
        const failed = event.event_type === 'tool_call_failed'
        const toolName = stringField(event, 'tool_name') ?? 'unknown_tool'
        const toolCallId = stringField(event, 'tool_call_id')
        try {
          await this.emitter.append({
            event_type: 'TOOL_COMPLETED',
            status: failed ? 'FAILED' : 'SUCCEEDED',
            tool_name: toolName,
            ...(toolCallId === undefined ? {} : { tool_call_id: toolCallId }),
            ...(failed
              ? {
                  error_metadata: createRuntimeErrorMetadata(
                    { name: 'ToolError', message: 'Tool call failed' },
                    'TOOL_CALL_FAILED',
                  ),
                }
              : {}),
          })
        } finally {
          this.closeTool(toolCallId, toolName)
        }
        return
      }

      default:
        // Compaction, messages, permissions, prompts, and output payloads stay in legacy trace.
        return
    }
  }

  async failOpenOperations(error: unknown): Promise<void> {
    await this.closeOpenOperations(error, 'FAILED')
  }

  async blockOpenOperations(error: unknown): Promise<void> {
    await this.closeOpenOperations(error, 'BLOCKED')
  }

  private async closeOpenOperations(
    error: unknown,
    outcome: 'FAILED' | 'BLOCKED',
  ): Promise<void> {
    const errorMetadata = createRuntimeErrorMetadata(error, 'AGENT_RUNTIME_ERROR')

    if (this.modelRequestOpen) {
      this.modelRequestOpen = false
      try {
        await this.emitter.append({
          event_type: 'MODEL_RESPONDED',
          status: outcome === 'BLOCKED' ? 'CANCELLED' : 'FAILED',
          model_identity: this.emitter.identity.model_identity,
          ...(this.providerModelIdentity === undefined
            ? {}
            : { provider_model_identity: this.providerModelIdentity }),
          error_metadata: errorMetadata,
          ...(error instanceof ProviderError && error.telemetry
            ? { provider_metadata: error.telemetry } : {}),
        })
      } catch {
        // Operation closure is best-effort telemetry.
      }
    }

    const openTools = [...this.openTools.values()]
    this.openTools.clear()
    for (const tool of openTools) {
      try {
        await this.emitter.append({
          event_type: 'TOOL_COMPLETED',
          status: outcome,
          tool_name: tool.tool_name,
          ...(tool.tool_call_id === undefined
            ? {}
            : { tool_call_id: tool.tool_call_id }),
          error_metadata: errorMetadata,
        })
      } catch {
        // Operation closure is best-effort telemetry.
      }
    }
  }

  private openToolKey(toolCallId: string | undefined): string {
    if (toolCallId !== undefined) return `id:${toolCallId}`
    this.anonymousToolSequence += 1
    return `anonymous:${this.anonymousToolSequence}`
  }

  private closeTool(toolCallId: string | undefined, toolName: string): void {
    if (toolCallId !== undefined) {
      this.openTools.delete(`id:${toolCallId}`)
      return
    }
    for (const [key, tool] of this.openTools) {
      if (tool.tool_call_id === undefined && tool.tool_name === toolName) {
        this.openTools.delete(key)
        return
      }
    }
  }
}

export class CompositeAgentLoopObserver implements AgentLoopObserver {
  private readonly observers: readonly AgentLoopObserver[]

  constructor(observers: readonly (AgentLoopObserver | undefined)[]) {
    this.observers = Object.freeze(
      observers.filter((observer): observer is AgentLoopObserver => observer !== undefined),
    )
  }

  async onEvent(event: AgentLoopTraceEvent): Promise<void> {
    for (const observer of this.observers) {
      try {
        // Keep deterministic listener order and pass the exact legacy object through.
        await observer.onEvent(event)
      } catch {
        // Telemetry failure must not change model or tool execution.
      }
    }
  }
}

export function composeAgentLoopObservers(
  ...observers: readonly (AgentLoopObserver | undefined)[]
): AgentLoopObserver {
  return new CompositeAgentLoopObserver(observers)
}
