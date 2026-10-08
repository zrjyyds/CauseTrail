import type {
  AgentStep,
  ChatMessage,
  ProviderRequestIdentity,
} from '../../types.js'
import { assertRuntimeIdentifier } from '../identity.js'
import {
  createRuntimeInvocationIdentity,
  type RuntimeInvocationIdentity,
} from '../context/index.js'
import {
  createModelIdentity,
  createModelRegistration,
  ModelProviderIdSchema,
  type ModelCapability,
  type ModelIdentity,
  type ModelRegistration,
} from './model-types.js'
import {
  providerResponseFromAgentStep,
  type ProviderModelResponse,
} from './provider-response.js'

export type ProviderMetadata = Readonly<{
  provider_id: string
  provider_version: string
  display_name?: string
  models: readonly ModelRegistration[]
}>

export type ProviderToolDescriptor = Readonly<{
  name: string
  description: string
  input_schema: Readonly<Record<string, unknown>>
}>

export type ProviderResponseFormat = Readonly<
  | { type: 'text' }
  | { type: 'json_object' }
  | { type: 'json_schema'; json_schema: Readonly<Record<string, unknown>> }
>

export type ProviderModelOptions = Readonly<{
  temperature?: number
  max_tokens?: number
  response_format?: ProviderResponseFormat
  json_mode?: boolean
  reasoning?: Readonly<Record<string, unknown>>
}>

export type ProviderModelRequest = Readonly<{
  model: ModelIdentity
  messages: readonly ChatMessage[]
  /** Visibility snapshot supplied by Runtime; Provider cannot expand it. */
  tools: readonly ProviderToolDescriptor[]
  /** Runtime-owned correlation; Provider must preserve and never generate it. */
  invocation_identity: RuntimeInvocationIdentity
  /** Runtime-generated logical request correlation. */
  request_identity?: ProviderRequestIdentity
  /** Optional protocol options; omitted for legacy requests. */
  stream?: boolean
  options?: ProviderModelOptions
  metadata?: Readonly<Record<string, unknown>>
}>

export type ModelStreamEvent = Readonly<
  | { type: 'TEXT_DELTA'; delta: string }
  | { type: 'COMPLETED'; step: AgentStep }
>

export abstract class BaseModelProvider {
  abstract request(request: ProviderModelRequest): Promise<AgentStep>

  /** Normalized response boundary for Universal Provider implementations. */
  async requestResponse(
    request: ProviderModelRequest,
  ): Promise<ProviderModelResponse> {
    return providerResponseFromAgentStep(
      await this.request(request),
      request.model,
      request.metadata,
    )
  }

  abstract stream(request: ProviderModelRequest): AsyncIterable<ModelStreamEvent>

  abstract metadata(): ProviderMetadata

  abstract capabilities(model: ModelIdentity): ModelCapability

  /** Registry owns lifecycle; the default implementation has no resources. */
  async dispose(): Promise<void> {}
}

function assertMetadataString(
  field: string,
  value: unknown,
  maxLength = 128,
  allowLineBreaks = false,
): asserts value is string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > maxLength
    || (allowLineBreaks
      ? /[\u0000\u007f]/.test(value)
      : /[\u0000-\u001f\u007f]/.test(value))
  ) {
    throw new TypeError(`${field} must be a non-empty bounded string`)
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child)
  }
  return Object.freeze(value)
}

function cloneObject(
  value: Readonly<Record<string, unknown>>,
  field: string,
): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`)
  }
  return deepFreeze(structuredClone(value))
}

function normalizeOptions(
  input: ProviderModelOptions,
): ProviderModelOptions {
  if (
    input.temperature !== undefined
    && (!Number.isFinite(input.temperature) || input.temperature < 0)
  ) {
    throw new TypeError('options.temperature must be a non-negative number')
  }
  if (
    input.max_tokens !== undefined
    && (!Number.isInteger(input.max_tokens) || input.max_tokens <= 0)
  ) {
    throw new TypeError('options.max_tokens must be a positive integer')
  }
  if (input.json_mode !== undefined && typeof input.json_mode !== 'boolean') {
    throw new TypeError('options.json_mode must be a boolean')
  }
  if (input.response_format !== undefined) {
    if (
      typeof input.response_format !== 'object'
      || input.response_format === null
      || typeof input.response_format.type !== 'string'
      || !['text', 'json_object', 'json_schema'].includes(input.response_format.type)
    ) {
      throw new TypeError('options.response_format is invalid')
    }
    if (
      input.response_format.type === 'json_schema'
      && (typeof input.response_format.json_schema !== 'object'
        || input.response_format.json_schema === null
        || Array.isArray(input.response_format.json_schema))
    ) {
      throw new TypeError('options.response_format.json_schema must be an object')
    }
  }
  if (input.reasoning !== undefined) {
    cloneObject(input.reasoning, 'options.reasoning')
  }
  return deepFreeze(structuredClone(input))
}

export function createProviderToolDescriptor(
  input: ProviderToolDescriptor,
): ProviderToolDescriptor {
  assertMetadataString('tool.name', input.name)
  assertMetadataString('tool.description', input.description, 4096, true)
  if (
    typeof input.input_schema !== 'object'
    || input.input_schema === null
    || Array.isArray(input.input_schema)
  ) {
    throw new TypeError('tool.input_schema must be an object')
  }
  return Object.freeze({
    name: input.name,
    description: input.description,
    input_schema: deepFreeze(structuredClone(input.input_schema)),
  })
}

export function createProviderMetadata(input: ProviderMetadata): ProviderMetadata {
  ModelProviderIdSchema.parse(input.provider_id)
  assertMetadataString('provider_version', input.provider_version)
  if (input.display_name !== undefined) {
    assertMetadataString('display_name', input.display_name, 256)
  }

  const models = input.models.map(createModelRegistration)
  for (const model of models) {
    if (model.identity.provider_id !== input.provider_id) {
      throw new TypeError('Every model provider_id must match Provider metadata')
    }
  }

  return Object.freeze({
    provider_id: input.provider_id,
    provider_version: input.provider_version,
    ...(input.display_name === undefined
      ? {}
      : { display_name: input.display_name }),
    models: Object.freeze(models),
  })
}

export function createProviderModelRequest(
  input: ProviderModelRequest,
): ProviderModelRequest {
  if (input.stream !== undefined && typeof input.stream !== 'boolean') {
    throw new TypeError('stream must be a boolean when provided')
  }
  if (input.request_identity !== undefined) {
    assertRuntimeIdentifier(
      'request_identity.logical_request_id',
      input.request_identity.logical_request_id,
    )
  }
  return Object.freeze({
    model: createModelIdentity(input.model),
    messages: deepFreeze(structuredClone(input.messages)),
    tools: Object.freeze(input.tools.map(createProviderToolDescriptor)),
    invocation_identity: createRuntimeInvocationIdentity(
      input.invocation_identity,
    ),
    ...(input.request_identity === undefined
      ? {}
      : {
          request_identity: Object.freeze({
            logical_request_id: input.request_identity.logical_request_id,
          }),
        }),
    ...(input.stream === undefined ? {} : { stream: input.stream }),
    ...(input.options === undefined
      ? {}
      : { options: normalizeOptions(input.options) }),
    ...(input.metadata === undefined
      ? {}
      : { metadata: cloneObject(input.metadata, 'metadata') }),
  })
}
