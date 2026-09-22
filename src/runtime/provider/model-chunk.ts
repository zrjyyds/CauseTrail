import type { ProviderUsage } from '../../types.js'

export const MODEL_CHUNK_TYPES = [
  'TEXT_DELTA',
  'TOOL_DELTA',
  'USAGE',
  'FINISH',
  'ERROR',
] as const

export type ModelChunkType = (typeof MODEL_CHUNK_TYPES)[number]

export type ModelChunkError = Readonly<{
  code: string
  message: string
}>

export type ModelChunk = Readonly<{
  type: ModelChunkType
  delta?: string
  tool_delta?: Readonly<Record<string, unknown>>
  usage?: ProviderUsage
  finish?: string
  error?: ModelChunkError
  sequence?: number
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

function cloneUsage(usage: ProviderUsage): ProviderUsage {
  if (
    !Number.isInteger(usage.inputTokens)
    || usage.inputTokens < 0
    || !Number.isInteger(usage.outputTokens)
    || usage.outputTokens < 0
    || !Number.isInteger(usage.totalTokens)
    || usage.totalTokens < 0
    || typeof usage.source !== 'string'
  ) {
    throw new TypeError('chunk usage is invalid')
  }
  return Object.freeze({ ...usage })
}

export function createModelChunk(input: ModelChunk): ModelChunk {
  if (!MODEL_CHUNK_TYPES.includes(input.type)) {
    throw new TypeError(`Unknown model chunk type: ${String(input.type)}`)
  }
  if (
    input.sequence !== undefined
    && (!Number.isInteger(input.sequence) || input.sequence < 0)
  ) {
    throw new TypeError('chunk sequence must be a non-negative integer')
  }
  if (input.delta !== undefined && typeof input.delta !== 'string') {
    throw new TypeError('chunk delta must be a string')
  }
  if (
    input.tool_delta !== undefined
    && (typeof input.tool_delta !== 'object'
      || input.tool_delta === null
      || Array.isArray(input.tool_delta))
  ) {
    throw new TypeError('chunk tool_delta must be an object')
  }
  if (input.finish !== undefined && typeof input.finish !== 'string') {
    throw new TypeError('chunk finish must be a string')
  }
  if (
    input.error !== undefined
    && (typeof input.error !== 'object'
      || input.error === null
      || typeof input.error.code !== 'string'
      || typeof input.error.message !== 'string')
  ) {
    throw new TypeError('chunk error is invalid')
  }
  return deepFreeze({
    type: input.type,
    ...(input.delta === undefined ? {} : { delta: input.delta }),
    ...(input.tool_delta === undefined
      ? {}
      : { tool_delta: structuredClone(input.tool_delta) }),
    ...(input.usage === undefined ? {} : { usage: cloneUsage(input.usage) }),
    ...(input.finish === undefined ? {} : { finish: input.finish }),
    ...(input.error === undefined
      ? {}
      : { error: { code: input.error.code, message: input.error.message } }),
    ...(input.sequence === undefined ? {} : { sequence: input.sequence }),
  })
}

export function serializeModelChunk(chunk: ModelChunk): string {
  return JSON.stringify(createModelChunk(chunk))
}

export function deserializeModelChunk(serialized: string): ModelChunk {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `ModelChunk is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return createModelChunk(value as ModelChunk)
}
