import { z } from 'zod'

export const ModelProviderIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)

export const ModelIdSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(value => !/[\u0000-\u001f\u007f]/.test(value))

export const ModelVersionSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(value => !/[\u0000-\u001f\u007f]/.test(value))

export const ModelIdentitySchema = z.object({
  provider_id: ModelProviderIdSchema,
  model_id: ModelIdSchema,
  model_version: ModelVersionSchema,
}).strict()

/** Physical model selected for one Provider dispatch. */
export type ModelIdentity = Readonly<z.infer<typeof ModelIdentitySchema>>

export const ModelCapabilitySchema = z.object({
  chat: z.boolean(),
  /** `stream` is the Phase 9.2 name; `streaming` is the Universal alias. */
  stream: z.boolean().optional(),
  /** Optional Universal Provider alias; legacy callers may omit it. */
  streaming: z.boolean().optional(),
  tool_calling: z.boolean(),
  vision: z.boolean(),
  /** `null` is an explicit unknown value; Runtime never invents a limit. */
  context_window: z.number().int().positive().nullable(),
  reasoning: z.boolean().optional(),
  json_mode: z.boolean().optional(),
  structured_output: z.boolean().optional(),
}).strict().refine(
  value => value.stream !== undefined || value.streaming !== undefined,
  'Either stream or streaming must be provided',
)

export type ModelCapability = Readonly<z.infer<typeof ModelCapabilitySchema>>

export const ModelLimitsSchema = z.object({
  max_input_tokens: z.number().int().positive().nullable().optional(),
  max_output_tokens: z.number().int().positive().nullable().optional(),
}).strict()

export type ModelLimits = Readonly<z.infer<typeof ModelLimitsSchema>>

export type ModelRegistration = Readonly<{
  identity: ModelIdentity
  capabilities: ModelCapability
  limits?: ModelLimits
}>

function freezeModelIdentity(value: z.infer<typeof ModelIdentitySchema>): ModelIdentity {
  return Object.freeze({
    provider_id: value.provider_id,
    model_id: value.model_id,
    model_version: value.model_version,
  })
}

export function createModelIdentity(input: ModelIdentity): ModelIdentity {
  return freezeModelIdentity(ModelIdentitySchema.parse(input))
}

export function serializeModelIdentity(identity: ModelIdentity): string {
  return JSON.stringify(createModelIdentity(identity))
}

export function deserializeModelIdentity(serialized: string): ModelIdentity {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `ModelIdentity is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return createModelIdentity(ModelIdentitySchema.parse(value))
}

export function createModelCapability(input: ModelCapability): ModelCapability {
  const value = ModelCapabilitySchema.parse(input)
  const stream = value.stream ?? value.streaming
  return Object.freeze({
    chat: value.chat,
    stream,
    streaming: value.streaming ?? stream,
    tool_calling: value.tool_calling,
    vision: value.vision,
    context_window: value.context_window,
    ...(value.reasoning === undefined ? {} : { reasoning: value.reasoning }),
    ...(value.json_mode === undefined ? {} : { json_mode: value.json_mode }),
    ...(value.structured_output === undefined
      ? {}
      : { structured_output: value.structured_output }),
  })
}

export function createModelLimits(input: ModelLimits): ModelLimits {
  const value = ModelLimitsSchema.parse(input)
  return Object.freeze({
    ...(value.max_input_tokens === undefined
      ? {}
      : { max_input_tokens: value.max_input_tokens }),
    ...(value.max_output_tokens === undefined
      ? {}
      : { max_output_tokens: value.max_output_tokens }),
  })
}

export function createModelRegistration(
  input: ModelRegistration,
): ModelRegistration {
  return Object.freeze({
    identity: createModelIdentity(input.identity),
    capabilities: createModelCapability(input.capabilities),
    ...(input.limits === undefined
      ? {}
      : { limits: createModelLimits(input.limits) }),
  })
}

export function modelIdentityKey(identity: ModelIdentity): string {
  const value = createModelIdentity(identity)
  return JSON.stringify([
    value.provider_id,
    value.model_id,
    value.model_version,
  ])
}
