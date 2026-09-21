import type {
  AgentStep,
  ChatMessage,
} from '../../types.js'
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

export type ProviderModelRequest = Readonly<{
  model: ModelIdentity
  messages: readonly ChatMessage[]
  /** Visibility snapshot supplied by Runtime; Provider cannot expand it. */
  tools: readonly ProviderToolDescriptor[]
  /** Runtime-owned correlation; Provider must preserve and never generate it. */
  invocation_identity: RuntimeInvocationIdentity
}>

export type ModelStreamEvent = Readonly<
  | { type: 'TEXT_DELTA'; delta: string }
  | { type: 'COMPLETED'; step: AgentStep }
>

export abstract class BaseModelProvider {
  abstract request(request: ProviderModelRequest): Promise<AgentStep>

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
  return Object.freeze({
    model: createModelIdentity(input.model),
    messages: deepFreeze(structuredClone(input.messages)),
    tools: Object.freeze(input.tools.map(createProviderToolDescriptor)),
    invocation_identity: createRuntimeInvocationIdentity(
      input.invocation_identity,
    ),
  })
}
