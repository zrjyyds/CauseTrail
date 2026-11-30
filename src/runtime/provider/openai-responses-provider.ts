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
import { randomUUID } from 'node:crypto'
import type { DisplayProgressEvent } from '../../web/contracts.js'
import type { ResponsesProgress } from '../../real-agent/responses-stream.js'
import type { ProviderDiagnosticObservation } from '../../web/capture-records.js'
import { currentRunDiagnostics } from './diagnostic-observation.js'

export type OpenAIResponsesProviderOptions = Readonly<{
  /** Explicit tool proposal binding; execution still requires a scoped Runtime and independent authorization. */
  binding?: 'SUPERVISOR_TEXT_ONLY' | 'EXECUTOR_TEXT_ONLY' | 'CONTROLLED_EXECUTION'
  omitNonStreamingResponsesOutputLimit?: boolean
  credentialResolver?: ProviderCredentialResolver
  fetchImpl?: typeof fetch
  sleep?: (milliseconds: number) => Promise<void>
  beforePhysicalAttempt?: () => void
  onInternalTimeout?: () => void
  /** Local business validation only. No relay-specific structured-output request is assumed. */
  outputSchema?: ZodType
  onProgress?: (event: Omit<DisplayProgressEvent, 'sequence'>) => void
  onValidatedResponse?: (response: unknown) => void
  onProtocolEvent?: (event: import('../../real-agent/responses-stream.js').ResponsesProtocolEvent) => void
  onDiagnosticObservation?: (event: ProviderDiagnosticObservation) => void
}>

// Fixed local-boundary codes only; never derive diagnostics from exception text.
export const RESPONSES_LOCAL_FAILURE_CODES = Object.freeze([
  'RESPONSES_ADAPTER_CONSTRUCTION_TYPE_ERROR', 'RESPONSES_ADAPTER_CONSTRUCTION_REFERENCE_ERROR',
  'RESPONSES_ADAPTER_CONSTRUCTION_RANGE_ERROR', 'RESPONSES_ADAPTER_CONSTRUCTION_SYNTAX_ERROR',
  'RESPONSES_ADAPTER_CONSTRUCTION_ERROR', 'RESPONSES_ADAPTER_PRE_SEND_TYPE_ERROR',
  'RESPONSES_ADAPTER_PRE_SEND_REFERENCE_ERROR', 'RESPONSES_ADAPTER_PRE_SEND_RANGE_ERROR',
  'RESPONSES_ADAPTER_PRE_SEND_SYNTAX_ERROR', 'RESPONSES_ADAPTER_PRE_SEND_ERROR', 'RESPONSES_REQUEST_PRE_DISPATCH_REJECTED',
  'RESPONSES_RUNTIME_DISPATCH_REJECTED', 'RESPONSES_REQUEST_TYPE_ERROR', 'RESPONSES_REQUEST_LOCAL_ERROR',
  'PHYSICAL_ATTEMPT_BUDGET_UNAVAILABLE', 'PHYSICAL_ATTEMPT_RECONCILIATION_REQUIRED',
  'REQUEST_BUDGET_EXCEEDED', 'PHYSICAL_ATTEMPT_PRE_DISPATCH_REJECTED',
] as const)
/** Responses binding with explicit streaming opt-in; Supervisor text-only is the default contract. */
export class OpenAIResponsesProvider extends BaseModelProvider {
  private readonly legacy: LegacyModelAdapterProvider
  private readonly streaming: boolean
  private readonly controlledExecution: boolean
  private readonly executorTextOnly: boolean
  private disposed = false
  private readonly diagnosticObserver: OpenAIResponsesProviderOptions['onDiagnosticObservation']

  constructor(configuration: ProviderConfiguration, options: OpenAIResponsesProviderOptions = {}) {
    super()
    this.diagnosticObserver = options.onDiagnosticObservation
    if (options.binding !== undefined && !['SUPERVISOR_TEXT_ONLY', 'EXECUTOR_TEXT_ONLY', 'CONTROLLED_EXECUTION'].includes(options.binding)) {
      throw new ProviderConfigurationError('Unknown Responses binding')
    }
    this.controlledExecution = options.binding === 'CONTROLLED_EXECUTION'
    this.executorTextOnly = options.binding === 'EXECUTOR_TEXT_ONLY'
    const normalized = createProviderConfiguration(configuration)
    this.streaming = normalized.options?.stream === true
    const url = new URL(normalized.base_url)
    if (normalized.type !== 'openai-responses'
      || normalized.auth_reference !== (this.executorTextOnly ? 'env:MINICODE_EXECUTOR_API_KEY' : 'env:MINICODE_SUPERVISOR_API_KEY')
      || (this.executorTextOnly && normalized.provider_id !== 'trial-executor')
      || url.username || url.password || url.search || url.hash
      || normalized.options?.response_format || (this.streaming && (normalized.options?.max_retries ?? 0) !== 0)
      || normalized.models.some(model => (!this.controlledExecution && model.capabilities.tool_calling) || model.capabilities.stream !== this.streaming)
      || (this.controlledExecution && options.outputSchema !== undefined)) {
      throw new ProviderConfigurationError('Responses requires an independent credential reference, matching streaming capability and zero streaming retries')
    }
    const resolver = options.credentialResolver ?? createEnvironmentCredentialResolver()
    this.legacy = new LegacyModelAdapterProvider({
      metadata: {
        provider_id: normalized.provider_id, provider_version: 'responses-text-1',
        models: normalized.models.map(model => createModelRegistration(model as ModelRegistration)),
      },
      createAdapter: ({ model, tools, request }): ModelAdapter => {
        try {
          const credential = requireProviderCredential(normalized.provider_id, normalized.auth_reference, resolver)
          const settings = normalized.options ?? {}
          const requestId = request?.request_identity?.logical_request_id ?? randomUUID()
          let diagnosticSequence = 0
          let failedObservationId: string | undefined
          const entryObserver = currentRunDiagnostics()?.provider
          const observe = (event: Omit<ProviderDiagnosticObservation, 'eventId' | 'taskId' | 'runId' | 'requestId' | 'role' | 'providerId' | 'model'>) => {
            const observation: ProviderDiagnosticObservation = { ...event, eventId: `${requestId}:${++diagnosticSequence}`,
              taskId: request?.invocation_identity?.task_id ?? 'UNKNOWN', runId: request?.invocation_identity?.run_id ?? 'UNKNOWN', requestId,
              role: this.executorTextOnly ? 'EXECUTOR' : 'SUPERVISOR', providerId: normalized.provider_id, model: model.model_id }
            try { options.onDiagnosticObservation?.(observation) } catch {}
            try { entryObserver?.(observation) } catch {}
            return observation.eventId
          }
          const progress = (event: ResponsesProgress, causeEventId?: string) => {
            if (event.phase === 'started') observe({ phase: 'REQUEST_STARTED' })
            if (event.phase === 'failed') failedObservationId = observe({ phase: 'REQUEST_FAILED', code: event.code, causeEventId })
            if (event.phase === 'completed') observe({ phase: 'RESPONSE_VALIDATED' })
            if (event.phase === 'delta' && event.receivedChars !== undefined) observe({ phase: 'DELTA_OBSERVED' })
            try { options.onProgress?.({ ...event, displayOnly: true, timestamp: new Date().toISOString(),
              taskId: request?.invocation_identity?.task_id ?? 'UNKNOWN', runId: request?.invocation_identity?.run_id ?? 'UNKNOWN',
              role: this.executorTextOnly ? 'EXECUTOR' : 'SUPERVISOR', providerId: normalized.provider_id, requestId }) } catch {}
          }
          const adapter = observeProviderRequest({
            logicalRequestId: requestId,
            credential, stream: this.streaming, fetchImpl: options.onDiagnosticObservation || entryObserver ? async (target, init) => {
              observe({ phase: 'PHYSICAL_DISPATCH_ATTEMPTED' })
              const response = await (options.fetchImpl ?? fetch)(target, init)
              observe({ phase: 'HTTP_RESPONSE', httpStatus: response.status,
                sseContentType: (response.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream') })
              return response
            } : options.fetchImpl ?? fetch,
            sleep: options.sleep, beforeAttempt: options.beforePhysicalAttempt,
            onPreDispatchFailure: error => this.recordLocalFailure(request, model, 'ADAPTER_REQUEST', error),
            createAdapter: (fetchImpl, sleep) => new OpenAIResponsesRealAdapter({
              config: {
                protocol: 'openai-responses', baseUrl: normalized.base_url, apiKey: credential,
                model: model.model_id, requestTimeoutMs: settings.request_timeout_ms ?? 30000,
                maxOutputTokens: settings.max_output_tokens ?? 512, maxRetries: settings.max_retries ?? 0,
                stream: this.streaming, streamIncludeUsage: false, mcpServers: {}, sourcePath: 'runtime-responses-binding',
              },
              tools, fetchImpl, sleep, onInternalTimeout: options.onInternalTimeout, responsesTextOnly: !this.controlledExecution,
              omitNonStreamingResponsesOutputLimit: options.omitNonStreamingResponsesOutputLimit === true && options.binding === 'SUPERVISOR_TEXT_ONLY' && !this.streaming,
              responsesControlledTools: this.controlledExecution,
              onResponsesProgress: progress, onResponsesValidated: options.onValidatedResponse,
              onResponsesProtocolEvent: event => { observe({ phase: 'PROTOCOL_EVENT', protocol: event }); options.onProtocolEvent?.(event) },
              ...(options.outputSchema === undefined ? {} : {
                responsesOutputValidator: (value: unknown) => options.outputSchema!.safeParse(value).success,
              }),
            }),
          })
          return { next: async (messages, requestOptions) => {
            try {
              const step = await adapter.next(messages, requestOptions)
              if (this.streaming) progress({ phase: 'completed', code: 'RESPONSE_AND_DELTA_PARTS_VALIDATED' })
              return step
            } catch (error) {
              if (this.streaming) progress({ phase: 'failed', code: 'RESPONSES_FINAL_REJECTED' }, failedObservationId)
              throw error
            }
          } }
        } catch (error) {
          this.recordLocalFailure(request, model, 'ADAPTER_CONSTRUCTION', error)
          throw error
        }
      },
    })
  }

  private recordLocalFailure(request: ProviderModelRequest | undefined, model: ModelIdentity,
    boundary: 'ADAPTER_CONSTRUCTION' | 'ADAPTER_REQUEST' | 'REQUEST', error: unknown) {
    let code: string | undefined
    if (boundary === 'ADAPTER_CONSTRUCTION') {
      code = error instanceof TypeError ? 'RESPONSES_ADAPTER_CONSTRUCTION_TYPE_ERROR'
        : error instanceof ReferenceError ? 'RESPONSES_ADAPTER_CONSTRUCTION_REFERENCE_ERROR'
          : error instanceof RangeError ? 'RESPONSES_ADAPTER_CONSTRUCTION_RANGE_ERROR'
            : error instanceof SyntaxError ? 'RESPONSES_ADAPTER_CONSTRUCTION_SYNTAX_ERROR' : 'RESPONSES_ADAPTER_CONSTRUCTION_ERROR'
    } else {
      const cause = error instanceof RuntimeInvocationAmbiguousError ? error.cause : error
      if (cause instanceof RuntimeInvocationPreDispatchError) code = 'RESPONSES_REQUEST_PRE_DISPATCH_REJECTED'
      else if (cause instanceof RuntimeInvocationDispatchError) code = 'RESPONSES_RUNTIME_DISPATCH_REJECTED'
      else if (cause instanceof ProviderError) {
        if ((RESPONSES_LOCAL_FAILURE_CODES as readonly string[]).includes(cause.code)) code = cause.code
      } else if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string'
        && (RESPONSES_LOCAL_FAILURE_CODES as readonly string[]).includes(cause.code)) {
        code = cause.code
      } else if (!(error instanceof RuntimeInvocationAmbiguousError)) {
        code = boundary === 'ADAPTER_REQUEST'
          ? error instanceof TypeError ? 'RESPONSES_ADAPTER_PRE_SEND_TYPE_ERROR'
            : error instanceof ReferenceError ? 'RESPONSES_ADAPTER_PRE_SEND_REFERENCE_ERROR'
              : error instanceof RangeError ? 'RESPONSES_ADAPTER_PRE_SEND_RANGE_ERROR'
                : error instanceof SyntaxError ? 'RESPONSES_ADAPTER_PRE_SEND_SYNTAX_ERROR' : 'RESPONSES_ADAPTER_PRE_SEND_ERROR'
          : error instanceof TypeError ? 'RESPONSES_REQUEST_TYPE_ERROR' : 'RESPONSES_REQUEST_LOCAL_ERROR'
      }
    }
    if (!code) return
    const observation: ProviderDiagnosticObservation = { phase: 'REQUEST_FAILED', code,
      eventId: `local-${randomUUID()}`, taskId: request?.invocation_identity?.task_id ?? 'UNKNOWN',
      runId: request?.invocation_identity?.run_id ?? 'UNKNOWN',
      requestId: request?.request_identity?.logical_request_id ?? 'UNKNOWN',
      role: this.executorTextOnly ? 'EXECUTOR' : 'SUPERVISOR', providerId: model.provider_id, model: model.model_id }
    try { this.diagnosticObserver?.(observation) } catch {}
    try { currentRunDiagnostics()?.provider?.(observation) } catch {}
  }
  metadata() { return this.legacy.metadata() }
  capabilities(model: ModelIdentity) { return this.legacy.capabilities(model) }

  async request(request: ProviderModelRequest): Promise<AgentStep> {
    if (this.disposed) throw new ProviderConfigurationError('Responses Provider is disposed')
    if ((!this.controlledExecution && request.tools.length) || (request.stream && !this.streaming) || request.options !== undefined
      || (!this.controlledExecution && request.messages.some(message => message.role === 'assistant_tool_call' || message.role === 'tool_result'))) {
      const error = new RuntimeInvocationPreDispatchError(request.invocation_identity, 'Responses Supervisor only supports tool-free configured text requests')
      this.recordLocalFailure(request, request.model, 'REQUEST', error)
      throw error
    }
    try {
      const step = await this.legacy.request(request)
      if (!this.executorTextOnly) return step
      if (step.type !== 'assistant' || step.kind !== 'final' || step.diagnostics?.stopReason !== 'completed'
        || step.provider_telemetry?.finish_reason !== 'completed' || !step.usage) {
        throw new ProviderConfigurationError('Responses Executor requires a validated completed text response')
      }
      return { ...step, provider_telemetry: { ...step.provider_telemetry, finish_reason: 'stop' } }
    } catch (error) {
      this.recordLocalFailure(request, request.model, 'REQUEST', error)
      if (error instanceof RuntimeInvocationDispatchError) throw error
      const cause = error instanceof RuntimeInvocationAmbiguousError ? error.cause : error
      if (cause instanceof ProviderError) throw cause
      throw mapProviderError(cause)
    }
  }

  stream(request: ProviderModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.streaming) return this.streamConfigured(request)
    throw new RuntimeInvocationPreDispatchError(request.invocation_identity, 'Responses Supervisor streaming is not supported')
  }

  private async *streamConfigured(request: ProviderModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.disposed || request.options !== undefined || (!this.controlledExecution && (request.tools.length
      || request.messages.some(message => message.role === 'assistant_tool_call' || message.role === 'tool_result')))) {
      throw new RuntimeInvocationPreDispatchError(request.invocation_identity, 'Responses stream scope rejected')
    }
    for await (const event of this.legacy.stream(request)) {
      if (event.type !== 'COMPLETED' || !this.executorTextOnly) { yield event; continue }
      const step = event.step
      if (step.type !== 'assistant' || step.kind !== 'final' || step.diagnostics?.stopReason !== 'completed'
        || step.provider_telemetry?.finish_reason !== 'completed' || !step.usage) throw new ProviderConfigurationError('Responses Executor final rejected')
      yield { type: 'COMPLETED', step: { ...step, provider_telemetry: { ...step.provider_telemetry, finish_reason: 'stop' } } }
    }
  }

  override async dispose(): Promise<void> {
    this.disposed = true
    await this.legacy.dispose()
  }
}

export function createOpenAIResponsesProvider(configuration: ProviderConfiguration, options: OpenAIResponsesProviderOptions = {}) {
  return new OpenAIResponsesProvider(configuration, options)
}
