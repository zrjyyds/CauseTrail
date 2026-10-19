import type { ZodType } from 'zod'
import type { AgentStep, ModelAdapter } from '../../types.js'
import { OpenAIResponsesRealAdapter } from '../../real-agent/adapters.js'
import {
  RuntimeInvocationAmbiguousError,
  RuntimeInvocationDispatchError,
  RuntimeInvocationPreDispatchError,
} from '../context/index.js'
import { BaseModelProvider, type ProviderModelRequest, type ModelStreamEvent } from './base-model-provider.js'
import { LegacyModelAdapterProvider } from './legacy-model-adapter-provider.js'
import { createModelRegistration, type ModelIdentity, type ModelRegistration } from './model-types.js'
import { createProviderConfiguration, type ProviderConfiguration } from './provider-configuration-registry.js'
import { createEnvironmentCredentialResolver, requireProviderCredential, type ProviderCredentialResolver } from './provider-credentials.js'
import { mapProviderError, ProviderConfigurationError, ProviderError } from './provider-errors.js'
import { observeProviderRequest } from './provider-request-telemetry.js'

export type OpenAIResponsesProviderOptions = Readonly<{
  /** Explicit tool proposal binding; execution still requires a scoped Runtime and independent authorization. */
  binding?: 'SUPERVISOR_TEXT_ONLY' | 'CONTROLLED_EXECUTION'
  credentialResolver?: ProviderCredentialResolver
  fetchImpl?: typeof fetch
  sleep?: (milliseconds: number) => Promise<void>
  beforePhysicalAttempt?: () => void
  /** Local business validation only. No relay-specific structured-output request is assumed. */
  outputSchema?: ZodType
}>

/** Non-streaming Responses binding; Supervisor text-only is the default contract. */
export class OpenAIResponsesProvider extends BaseModelProvider {
  private readonly legacy: LegacyModelAdapterProvider
  private readonly controlledExecution: boolean
  private disposed = false

  constructor(configuration: ProviderConfiguration, options: OpenAIResponsesProviderOptions = {}) {
    super()
    if (options.binding !== undefined && !['SUPERVISOR_TEXT_ONLY', 'CONTROLLED_EXECUTION'].includes(options.binding)) {
      throw new ProviderConfigurationError('Unknown Responses binding')
    }
    this.controlledExecution = options.binding === 'CONTROLLED_EXECUTION'
    const normalized = createProviderConfiguration(configuration)
    const url = new URL(normalized.base_url)
    if (normalized.type !== 'openai-responses'
      || normalized.auth_reference !== 'env:MINICODE_SUPERVISOR_API_KEY'
      || url.username || url.password || url.search || url.hash
      || normalized.options?.stream || normalized.options?.response_format
      || normalized.models.some(model => (!this.controlledExecution && model.capabilities.tool_calling) || model.capabilities.stream)
      || (this.controlledExecution && options.outputSchema !== undefined)) {
      throw new ProviderConfigurationError('Responses Supervisor requires its independent credential reference and text-only non-streaming configuration')
    }
    const resolver = options.credentialResolver ?? createEnvironmentCredentialResolver()
    this.legacy = new LegacyModelAdapterProvider({
      metadata: {
        provider_id: normalized.provider_id, provider_version: 'responses-text-1',
        models: normalized.models.map(model => createModelRegistration(model as ModelRegistration)),
      },
      createAdapter: ({ model, tools, request }): ModelAdapter => {
        const credential = requireProviderCredential(normalized.provider_id, normalized.auth_reference, resolver)
        const settings = normalized.options ?? {}
        return observeProviderRequest({
          logicalRequestId: request?.request_identity?.logical_request_id,
          credential, stream: false, fetchImpl: options.fetchImpl ?? fetch,
          sleep: options.sleep, beforeAttempt: options.beforePhysicalAttempt,
          createAdapter: (fetchImpl, sleep) => new OpenAIResponsesRealAdapter({
            config: {
              protocol: 'openai-responses', baseUrl: normalized.base_url, apiKey: credential,
              model: model.model_id, requestTimeoutMs: settings.request_timeout_ms ?? 30000,
              maxOutputTokens: settings.max_output_tokens ?? 512, maxRetries: settings.max_retries ?? 0,
              stream: false, streamIncludeUsage: false, mcpServers: {}, sourcePath: 'runtime-responses-binding',
            },
            tools, fetchImpl, sleep, responsesTextOnly: !this.controlledExecution,
            responsesControlledTools: this.controlledExecution,
            ...(options.outputSchema === undefined ? {} : {
              responsesOutputValidator: (value: unknown) => options.outputSchema!.safeParse(value).success,
            }),
          }),
        })
      },
    })
  }

  metadata() { return this.legacy.metadata() }
  capabilities(model: ModelIdentity) { return this.legacy.capabilities(model) }

  async request(request: ProviderModelRequest): Promise<AgentStep> {
    if (this.disposed) throw new ProviderConfigurationError('Responses Provider is disposed')
    if ((!this.controlledExecution && request.tools.length) || request.stream || request.options !== undefined
      || (!this.controlledExecution && request.messages.some(message => message.role === 'assistant_tool_call' || message.role === 'tool_result'))) {
      throw new RuntimeInvocationPreDispatchError(request.invocation_identity, 'Responses Supervisor only supports tool-free configured text requests')
    }
    try {
      return await this.legacy.request(request)
    } catch (error) {
      if (error instanceof RuntimeInvocationDispatchError) throw error
      const cause = error instanceof RuntimeInvocationAmbiguousError ? error.cause : error
      if (cause instanceof ProviderError) throw cause
      throw mapProviderError(cause)
    }
  }

  stream(request: ProviderModelRequest): AsyncIterable<ModelStreamEvent> {
    throw new RuntimeInvocationPreDispatchError(request.invocation_identity, 'Responses Supervisor streaming is not supported')
  }

  override async dispose(): Promise<void> {
    this.disposed = true
    await this.legacy.dispose()
  }
}

export function createOpenAIResponsesProvider(configuration: ProviderConfiguration, options: OpenAIResponsesProviderOptions = {}) {
  return new OpenAIResponsesProvider(configuration, options)
}
