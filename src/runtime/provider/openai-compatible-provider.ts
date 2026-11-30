import type { AgentStep, ModelAdapter } from '../../types.js'
import {
  OpenAIChatCompletionsRealAdapter,
} from '../../real-agent/adapters.js'
import type { ResolvedRealAgentConfig } from '../../real-agent/config.js'
import { observeProviderRequest } from './provider-request-telemetry.js'
import {
  BaseModelProvider,
  createProviderMetadata,
  type ModelStreamEvent,
  type ProviderMetadata,
  type ProviderModelRequest,
} from './base-model-provider.js'
import { providerResponseFromAgentStep } from './provider-response.js'
import {
  createModelChunk,
  type ModelChunk,
} from './model-chunk.js'
import {
  createModelRegistration,
  type ModelCapability,
  type ModelIdentity,
  type ModelRegistration,
} from './model-types.js'
import {
  createProviderConfiguration,
  type ProviderConfiguration,
} from './provider-configuration-registry.js'
import {
  createEnvironmentCredentialResolver,
  requireProviderCredential,
  type ProviderCredentialResolver,
} from './provider-credentials.js'
import {
  mapProviderError,
  ProviderConfigurationError,
  ProviderError,
} from './provider-errors.js'
import {
  RuntimeInvocationAmbiguousError,
  RuntimeInvocationDispatchError,
} from '../context/index.js'
import {
  LegacyModelAdapterProvider,
} from './legacy-model-adapter-provider.js'

type FetchLike = typeof fetch

export type OpenAICompatibleProviderOptions = Readonly<{
  credentialResolver?: ProviderCredentialResolver
  fetchImpl?: FetchLike
  sleep?: (milliseconds: number) => Promise<void>
  sourcePath?: string
  /** Trusted runner guard, called before every physical HTTP dispatch, including retries. */
  beforePhysicalAttempt?: () => void
  onInternalTimeout?: () => void
}>

function normalizedRegistrations(
  configuration: ProviderConfiguration,
): readonly ModelRegistration[] {
  return Object.freeze(configuration.models.map(model =>
    createModelRegistration(model as ModelRegistration),
  ))
}

function normalizedResponseFormat(
  request: ProviderModelRequest,
  configuration: ProviderConfiguration,
): Record<string, unknown> | undefined {
  const requestFormat = request.options?.response_format
  if (requestFormat !== undefined) {
    return structuredClone(requestFormat) as Record<string, unknown>
  }
  if (request.options?.json_mode === true) return { type: 'json_object' }
  const configured = configuration.options?.response_format
  return configured === undefined ? undefined : structuredClone(configured)
}

function adapterConfig(
  configuration: ProviderConfiguration,
  request: ProviderModelRequest,
  apiKey: string,
  sourcePath: string,
): ResolvedRealAgentConfig {
  const options = configuration.options ?? {}
  const requestOptions = request.options ?? {}
  return {
    protocol: 'openai-chat-completions',
    baseUrl: configuration.base_url,
    apiKey,
    model: request.model.model_id,
    requestTimeoutMs: options.request_timeout_ms ?? 30000,
    maxOutputTokens: requestOptions.max_tokens
      ?? options.max_output_tokens
      ?? 1024,
    temperature: requestOptions.temperature ?? options.temperature,
    responseFormat: normalizedResponseFormat(request, configuration),
    maxRetries: options.max_retries ?? 0,
    stream: request.stream ?? options.stream ?? false,
    streamIncludeUsage: options.stream_include_usage ?? false,
    streamToolCallIdPrefix: options.stream_tool_call_id_prefix,
    chatCompletionsPath: options.chat_completions_path ?? '/v1/chat/completions',
    chatOutputLimitParameter: options.chat_output_limit_parameter,
    mcpServers: {},
    sourcePath,
  }
}

function unwrapRuntimeCause(error: unknown): unknown {
  if (error instanceof RuntimeInvocationAmbiguousError && error.cause !== undefined) {
    return error.cause
  }
  return error
}

function normalizeBindingError(error: unknown): Error {
  if (error instanceof RuntimeInvocationDispatchError) return error
  const candidate = unwrapRuntimeCause(error)
  if (candidate instanceof ProviderError) return candidate
  return mapProviderError(candidate)
}

/**
 * Configuration-driven binding for any Provider using OpenAI Chat Completions
 * wire semantics. It delegates HTTP, SSE, tool, and usage mechanics to the
 * existing OpenAIChatCompletionsRealAdapter through the legacy compatibility
 * boundary.
 */
export class OpenAICompatibleProvider extends BaseModelProvider {
  private readonly configuration: ProviderConfiguration
  private readonly providerMetadata: ProviderMetadata
  private readonly registrations: readonly ModelRegistration[]
  private readonly credentialResolver: ProviderCredentialResolver
  private readonly legacyProvider: LegacyModelAdapterProvider
  private readonly options: OpenAICompatibleProviderOptions
  private disposed = false

  constructor(
    configuration: ProviderConfiguration,
    options: OpenAICompatibleProviderOptions = {},
  ) {
    super()
    const normalized = createProviderConfiguration(configuration)
    if (normalized.type !== 'openai-compatible') {
      throw new ProviderConfigurationError(
        `Provider configuration is not OpenAI-compatible: ${normalized.provider_id}`,
      )
    }
    this.configuration = normalized
    this.options = options
    this.registrations = normalizedRegistrations(normalized)
    this.providerMetadata = createProviderMetadata({
      provider_id: normalized.provider_id,
      provider_version: 'configuration-1',
      display_name: normalized.provider_id,
      models: this.registrations,
    })
    this.credentialResolver = options.credentialResolver
      ?? createEnvironmentCredentialResolver()
    this.legacyProvider = new LegacyModelAdapterProvider({
      metadata: this.providerMetadata,
      createAdapter: ({ model, tools, request }): ModelAdapter => {
        const credential = requireProviderCredential(
          normalized.provider_id,
          normalized.auth_reference,
          this.credentialResolver,
        )
        const config = adapterConfig(
          normalized,
          request ?? {
            model, messages: [], tools: [], invocation_identity: {
              task_id: 'provider-factory', run_id: 'provider-factory',
              session_id: 'provider-factory', agent_id: 'provider-factory',
            },
          },
          credential,
          options.sourcePath ?? 'runtime-provider-binding',
        )
        return observeProviderRequest({
          logicalRequestId: request?.request_identity?.logical_request_id,
          credential,
          stream: config.stream,
          fetchImpl: options.fetchImpl ?? fetch,
          sleep: options.sleep,
          beforeAttempt: options.beforePhysicalAttempt,
          createAdapter: (fetchImpl, sleep) => new OpenAIChatCompletionsRealAdapter({
          config,
          tools,
          fetchImpl,
          onInternalTimeout: options.onInternalTimeout,
          sleep,
          }),
        })
      },
    })
  }

  metadata(): ProviderMetadata {
    return this.providerMetadata
  }

  capabilities(model: ModelIdentity): ModelCapability {
    return this.legacyProvider.capabilities(model)
  }

  credentialPresent(): boolean {
    return this.credentialResolver(this.configuration.auth_reference) !== undefined
  }

  async request(request: ProviderModelRequest): Promise<AgentStep> {
    this.assertActive()
    this.requireCredential()
    try {
      return await this.legacyProvider.request(request)
    } catch (error) {
      throw normalizeBindingError(error)
    }
  }

  override async requestResponse(request: ProviderModelRequest) {
    const step = await this.request(request)
    return providerResponseFromAgentStep(step, request.model, {
      provider_id: this.configuration.provider_id,
    })
  }

  async *stream(request: ProviderModelRequest): AsyncIterable<ModelStreamEvent> {
    this.assertActive()
    this.requireCredential()
    try {
      yield* this.legacyProvider.stream({ ...request, stream: true })
    } catch (error) {
      throw normalizeBindingError(error)
    }
  }

  async *streamChunks(request: ProviderModelRequest): AsyncIterable<ModelChunk> {
    let sequence = 0
    try {
      for await (const event of this.stream(request)) {
        if (event.type === 'TEXT_DELTA') {
          yield createModelChunk({
            type: 'TEXT_DELTA',
            delta: event.delta,
            sequence: sequence++,
          })
          continue
        }
        if (event.step.usage !== undefined) {
          yield createModelChunk({
            type: 'USAGE',
            usage: event.step.usage,
            sequence: sequence++,
          })
        }
        if (event.step.diagnostics?.stopReason !== undefined) {
          yield createModelChunk({
            type: 'FINISH',
            finish: event.step.diagnostics.stopReason,
            sequence: sequence++,
          })
        }
      }
    } catch (error) {
      throw normalizeBindingError(error)
    }
  }

  override async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.legacyProvider.dispose()
  }

  private requireCredential(): void {
    requireProviderCredential(
      this.configuration.provider_id,
      this.configuration.auth_reference,
      this.credentialResolver,
    )
  }

  private assertActive(): void {
    if (this.disposed) throw new ProviderConfigurationError('Provider is disposed')
  }
}

export function createOpenAICompatibleProvider(
  configuration: ProviderConfiguration,
  options: OpenAICompatibleProviderOptions = {},
): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider(configuration, options)
}

export function createOpenAICompatibleProviderFromRegistry(
  registry: { resolve(providerId: string): ProviderConfiguration },
  providerId: string,
  options: OpenAICompatibleProviderOptions = {},
): OpenAICompatibleProvider {
  return createOpenAICompatibleProvider(registry.resolve(providerId), options)
}
