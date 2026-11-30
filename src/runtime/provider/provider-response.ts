import type { AgentStep, ProviderUsage, ToolCall } from '../../types.js'
import {
  createModelIdentity,
  type ModelIdentity,
} from './model-types.js'

export type ProviderModelResponse = Readonly<{
  content: string
  tool_calls: readonly ToolCall[]
  finish_reason?: string
  usage?: ProviderUsage
  model_identity: ModelIdentity
  metadata?: Readonly<Record<string, unknown>>
}>

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child)
  }
  return Object.freeze(value)
}

function cloneRecord(
  value: Readonly<Record<string, unknown>>,
  field: string,
): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`)
  }
  return deepFreeze(structuredClone(value))
}

function cloneUsage(value: ProviderUsage): ProviderUsage {
  if (
    !Number.isInteger(value.inputTokens)
    || value.inputTokens < 0
    || !Number.isInteger(value.outputTokens)
    || value.outputTokens < 0
    || !Number.isInteger(value.totalTokens)
    || value.totalTokens < 0
    || typeof value.source !== 'string'
    || (value.cachedInputTokens !== undefined && (!Number.isSafeInteger(value.cachedInputTokens) || value.cachedInputTokens < 0 || value.cachedInputTokens > value.inputTokens))
    || (value.reasoningTokens !== undefined && (!Number.isSafeInteger(value.reasoningTokens) || value.reasoningTokens < 0 || value.reasoningTokens > value.outputTokens))
  ) {
    throw new TypeError('usage must contain non-negative token counts and source')
  }
  return Object.freeze({
    inputTokens: value.inputTokens,
    outputTokens: value.outputTokens,
    totalTokens: value.totalTokens,
    source: value.source,
    ...(value.cachedInputTokens === undefined ? {} : { cachedInputTokens: value.cachedInputTokens }),
    ...(value.reasoningTokens === undefined ? {} : { reasoningTokens: value.reasoningTokens }),
    ...(value.totalTokensSource === undefined ? {} : { totalTokensSource: value.totalTokensSource }),
  })
}

function cloneToolCalls(value: readonly ToolCall[]): readonly ToolCall[] {
  if (!Array.isArray(value)) {
    throw new TypeError('tool_calls must be an array')
  }
  return Object.freeze(
    value.map(call => {
      if (
        typeof call !== 'object'
        || call === null
        || typeof call.id !== 'string'
        || typeof call.toolName !== 'string'
      ) {
        throw new TypeError('tool_calls must contain valid tool call objects')
      }
      return deepFreeze({
        id: call.id,
        toolName: call.toolName,
        input: structuredClone(call.input),
      })
    }),
  )
}

export function createProviderModelResponse(
  input: ProviderModelResponse,
): ProviderModelResponse {
  if (typeof input.content !== 'string') {
    throw new TypeError('content must be a string')
  }
  if (
    input.finish_reason !== undefined
    && typeof input.finish_reason !== 'string'
  ) {
    throw new TypeError('finish_reason must be a string when provided')
  }
  return Object.freeze({
    content: input.content,
    tool_calls: cloneToolCalls(input.tool_calls),
    ...(input.finish_reason === undefined
      ? {}
      : { finish_reason: input.finish_reason }),
    ...(input.usage === undefined ? {} : { usage: cloneUsage(input.usage) }),
    model_identity: createModelIdentity(input.model_identity),
    ...(input.metadata === undefined
      ? {}
      : { metadata: cloneRecord(input.metadata, 'metadata') }),
  })
}

export function providerResponseFromAgentStep(
  step: AgentStep,
  model_identity: ModelIdentity,
  metadata?: Readonly<Record<string, unknown>>,
): ProviderModelResponse {
  return createProviderModelResponse({
    content: step.content ?? '',
    tool_calls: step.type === 'tool_calls' ? step.calls : [],
    ...(step.diagnostics?.stopReason === undefined
      ? {}
      : { finish_reason: step.diagnostics.stopReason }),
    ...(step.usage === undefined ? {} : { usage: step.usage }),
    model_identity,
    ...(metadata === undefined ? {} : { metadata }),
  })
}

export function serializeProviderModelResponse(
  response: ProviderModelResponse,
): string {
  return JSON.stringify(createProviderModelResponse(response))
}

export function deserializeProviderModelResponse(
  serialized: string,
): ProviderModelResponse {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `ProviderModelResponse is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return createProviderModelResponse(value as ProviderModelResponse)
}
