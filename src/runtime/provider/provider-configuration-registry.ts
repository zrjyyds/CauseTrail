import { z } from 'zod'
import {
  createModelRegistration,
  ModelProviderIdSchema,
  type ModelCapability,
  type ModelLimits,
  type ModelRegistration,
} from './model-types.js'
import {
  DuplicateProviderConfigurationError,
  MissingCredentialReferenceError,
  ProviderConfigurationError,
  UnknownProviderError,
} from './provider-errors.js'

export const ProviderConfigurationTypeSchema = z.enum([
  'openai-compatible',
  'openai-responses',
  'anthropic',
  'custom',
])

export type ProviderConfigurationType = z.infer<
  typeof ProviderConfigurationTypeSchema
>

export type ProviderConfigurationModel =
  | ModelRegistration
  | Readonly<{
      model_id: string
      model_version: string
      capabilities: ModelCapability
      limits?: ModelLimits
    }>

export type ProviderConfigurationOptions = Readonly<{
  request_timeout_ms?: number
  max_output_tokens?: number
  max_retries?: number
  temperature?: number
  response_format?: Readonly<Record<string, unknown>>
  stream?: boolean
  stream_include_usage?: boolean
  stream_tool_call_id_prefix?: string
  chat_completions_path?: string
  chat_output_limit_parameter?: 'max_tokens' | 'max_completion_tokens'
}>

export type ProviderConfiguration = Readonly<{
  provider_id: string
  type: ProviderConfigurationType
  base_url: string
  /** Reference only, never a secret value. Examples: env:KEY or secret:ref. */
  auth_reference: string
  models: readonly ProviderConfigurationModel[]
  options?: ProviderConfigurationOptions
}>

const AuthReferenceSchema = z
  .string()
  .regex(
    /^(?:(env|secret):[A-Za-z0-9._:/-]+|[A-Z][A-Z0-9_]{0,127})$/,
    'auth_reference must name a credential reference',
  )

const ProviderConfigurationSchema = z.object({
  provider_id: ModelProviderIdSchema,
  type: ProviderConfigurationTypeSchema,
  base_url: z.string().url(),
  auth_reference: AuthReferenceSchema,
  models: z.array(z.unknown()).min(1),
  options: z.object({
    request_timeout_ms: z.number().int().positive().optional(),
    max_output_tokens: z.number().int().positive().optional(),
    max_retries: z.number().int().nonnegative().optional(),
    temperature: z.number().finite().nonnegative().optional(),
    response_format: z.record(z.string(), z.unknown()).optional(),
    stream: z.boolean().optional(),
    stream_include_usage: z.boolean().optional(),
    stream_tool_call_id_prefix: z.string().min(1).max(128).optional(),
    chat_completions_path: z.string().regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%\/-]*$/).optional(),
    chat_output_limit_parameter: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  }).strict().optional(),
}).strict()

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value
  }
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child)
  }
  return Object.freeze(value)
}

export function createProviderConfiguration(
  input: ProviderConfiguration,
): ProviderConfiguration {
  if (!input.auth_reference) {
    throw new MissingCredentialReferenceError(input.provider_id)
  }
  try {
    const value = ProviderConfigurationSchema.parse(input)
    const models = value.models.map(model => {
      const candidate = model as {
        identity?: ModelRegistration['identity']
        model_id?: unknown
        model_version?: unknown
        capabilities?: ModelCapability
        limits?: ModelLimits
      }
      if (candidate.identity !== undefined) {
        return createModelRegistration(model as ModelRegistration)
      }
      if (
        typeof candidate.model_id !== 'string'
        || typeof candidate.model_version !== 'string'
      ) {
        throw new ProviderConfigurationError(
          'Configured models must contain identity or model_id/model_version',
        )
      }
      return createModelRegistration({
        identity: {
          provider_id: value.provider_id,
          model_id: candidate.model_id,
          model_version: candidate.model_version,
        },
        capabilities: candidate.capabilities as ModelCapability,
        ...(candidate.limits !== undefined
          ? { limits: candidate.limits }
          : {}),
      })
    })
    if (models.some(model => model.identity.provider_id !== value.provider_id)) {
      throw new ProviderConfigurationError(
        'Every configured model provider_id must match provider_id',
      )
    }
    return deepFreeze({
      provider_id: value.provider_id,
      type: value.type,
      base_url: value.base_url,
      auth_reference: value.auth_reference,
      models: Object.freeze(models),
      ...(value.options === undefined
        ? {}
        : { options: deepFreeze(structuredClone(value.options)) }),
    })
  } catch (error) {
    if (error instanceof ProviderConfigurationError) {
      throw error
    }
    throw new ProviderConfigurationError(
      error instanceof Error ? error.message : String(error),
    )
  }
}

export const parseProviderConfiguration = createProviderConfiguration

export class ProviderConfigurationRegistry {
  private readonly configurations = new Map<string, ProviderConfiguration>()

  register(input: ProviderConfiguration): ProviderConfiguration {
    const configuration = createProviderConfiguration(input)
    if (this.configurations.has(configuration.provider_id)) {
      throw new DuplicateProviderConfigurationError(configuration.provider_id)
    }
    this.configurations.set(configuration.provider_id, configuration)
    return configuration
  }

  resolve(providerId: string): ProviderConfiguration {
    const configuration = this.configurations.get(providerId)
    if (configuration === undefined) {
      throw new UnknownProviderError(providerId)
    }
    return configuration
  }

  query(providerId: string): ProviderConfiguration | undefined {
    return this.configurations.get(providerId)
  }

  list(): readonly ProviderConfiguration[] {
    return Object.freeze(
      [...this.configurations.values()].sort((left, right) =>
        left.provider_id.localeCompare(right.provider_id),
      ),
    )
  }

  capabilities(providerId: string): readonly ModelCapability[] {
    return this.resolve(providerId).models.map(model => model.capabilities)
  }
}
