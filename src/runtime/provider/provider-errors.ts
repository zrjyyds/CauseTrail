import type { ProviderRequestTelemetry } from '../../types.js'

export class ProviderRegistryError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ProviderRegistryError'
    this.code = code
  }
}

export class DuplicateProviderError extends ProviderRegistryError {
  constructor(providerId: string) {
    super('DUPLICATE_PROVIDER', `Provider is already registered: ${providerId}`)
    this.name = 'DuplicateProviderError'
  }
}

export class UnknownProviderError extends ProviderRegistryError {
  constructor(providerId: string) {
    super('UNKNOWN_PROVIDER', `Unknown Provider: ${providerId}`)
    this.name = 'UnknownProviderError'
  }
}

export class UnknownModelError extends ProviderRegistryError {
  constructor(providerId: string, modelId: string, modelVersion?: string) {
    super(
      'UNKNOWN_MODEL',
      `Unknown model: ${providerId}/${modelId}${modelVersion === undefined ? '' : `@${modelVersion}`}`,
    )
    this.name = 'UnknownModelError'
  }
}

export class AmbiguousModelError extends ProviderRegistryError {
  constructor(providerId: string, modelId: string) {
    super(
      'AMBIGUOUS_MODEL',
      `Model version is required because multiple versions are registered: ${providerId}/${modelId}`,
    )
    this.name = 'AmbiguousModelError'
  }
}

export class ProviderCapabilityError extends ProviderRegistryError {
  constructor(message: string) {
    super('PROVIDER_CAPABILITY_UNAVAILABLE', message)
    this.name = 'ProviderCapabilityError'
  }
}

export class ProviderRegistryDisposedError extends ProviderRegistryError {
  constructor() {
    super('PROVIDER_REGISTRY_DISPOSED', 'ProviderRegistry has been disposed')
    this.name = 'ProviderRegistryDisposedError'
  }
}

export class ModelRouteNotConfiguredError extends ProviderRegistryError {
  constructor(agentRole: string) {
    super('MODEL_ROUTE_NOT_CONFIGURED', `No explicit model route for Agent role: ${agentRole}`)
    this.name = 'ModelRouteNotConfiguredError'
  }
}

export class ModelRouterNotConfiguredError extends ProviderRegistryError {
  constructor() {
    super('MODEL_ROUTER_NOT_CONFIGURED', 'AgentRuntime has no ModelRouter')
    this.name = 'ModelRouterNotConfiguredError'
  }
}

export class ProviderProtocolError extends ProviderRegistryError {
  constructor(message: string) {
    super('PROVIDER_PROTOCOL_ERROR', message)
    this.name = 'ProviderProtocolError'
  }
}

export type ProviderErrorClassification =
  | 'AUTHENTICATION'
  | 'RATE_LIMIT'
  | 'INVALID_REQUEST'
  | 'SERVER_ERROR'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'STREAM_INTERRUPTED'
  | 'MALFORMED_STREAM'
  | 'INVALID_TOOL_CALL'
  | 'AMBIGUOUS_PROVIDER_FAILURE'
  | 'CONTEXT_LENGTH'
  | 'UNKNOWN'


export type ProviderErrorOptions = Readonly<{
  cause?: unknown
  status?: number
  retryable?: boolean
  classification?: ProviderErrorClassification
  telemetry?: ProviderRequestTelemetry
}>

export class ProviderError extends Error {
  readonly code: string
  readonly classification: ProviderErrorClassification
  readonly retryable: boolean
  readonly status?: number
  readonly telemetry?: ProviderRequestTelemetry
  override readonly cause?: unknown

  constructor(
    message: string,
    options: ProviderErrorOptions = {},
    code = 'PROVIDER_ERROR',
  ) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.classification = options.classification ?? 'UNKNOWN'
    this.retryable = options.retryable ?? false
    this.status = options.status
    this.telemetry = options.telemetry
    this.cause = options.cause
  }
}

export class AuthenticationError extends ProviderError {
  constructor(message = 'Provider authentication failed', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'AUTHENTICATION', retryable: false }, 'AUTHENTICATION_ERROR')
    this.name = 'AuthenticationError'
  }
}

export class RateLimitError extends ProviderError {
  constructor(message = 'Provider rate limit exceeded', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'RATE_LIMIT', retryable: true }, 'RATE_LIMIT_ERROR')
    this.name = 'RateLimitError'
  }
}

export class InvalidRequestError extends ProviderError {
  constructor(message = 'Provider rejected the request', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'INVALID_REQUEST', retryable: false }, 'INVALID_REQUEST_ERROR')
    this.name = 'InvalidRequestError'
  }
}

export class ServerError extends ProviderError {
  constructor(message = 'Provider server error', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'SERVER_ERROR', retryable: true }, 'SERVER_ERROR')
    this.name = 'ServerError'
  }
}

export class NetworkError extends ProviderError {
  constructor(message = 'Provider network request failed', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'NETWORK', retryable: true }, 'NETWORK_ERROR')
    this.name = 'NetworkError'
  }
}

export class TimeoutError extends ProviderError {
  constructor(message = 'Provider request timed out', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'TIMEOUT', retryable: true }, 'TIMEOUT_ERROR')
    this.name = 'TimeoutError'
  }
}

export class StreamInterruptedError extends ProviderError {
  constructor(message = 'Provider stream was interrupted', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'STREAM_INTERRUPTED', retryable: false }, 'STREAM_INTERRUPTED')
    this.name = 'StreamInterruptedError'
  }
}

export class MalformedStreamError extends ProviderError {
  constructor(message = 'Provider stream was malformed', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'MALFORMED_STREAM', retryable: false }, 'MALFORMED_STREAM')
    this.name = 'MalformedStreamError'
  }
}

export class InvalidToolCallError extends ProviderError {
  constructor(message = 'Provider returned an invalid tool call', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'INVALID_TOOL_CALL', retryable: false }, 'INVALID_TOOL_CALL')
    this.name = 'InvalidToolCallError'
  }
}

export class ContextLengthError extends ProviderError {
  constructor(message = 'Provider context length exceeded', options: ProviderErrorOptions = {}) {
    super(message, { ...options, classification: 'CONTEXT_LENGTH', retryable: false }, 'CONTEXT_LENGTH_ERROR')
    this.name = 'ContextLengthError'
  }
}

export class DuplicateModelCapabilityError extends ProviderRegistryError {
  constructor(identity: { provider_id: string; model_id: string; model_version: string }) {
    super('DUPLICATE_MODEL_CAPABILITY', `Model capability is already registered: ${identity.provider_id}/${identity.model_id}@${identity.model_version}`)
    this.name = 'DuplicateModelCapabilityError'
  }
}

export class DuplicateProviderConfigurationError extends ProviderRegistryError {
  constructor(providerId: string) {
    super('DUPLICATE_PROVIDER_CONFIGURATION', `Provider configuration is already registered: ${providerId}`)
    this.name = 'DuplicateProviderConfigurationError'
  }
}

export class ProviderConfigurationError extends ProviderRegistryError {
  constructor(message: string) {
    super('INVALID_PROVIDER_CONFIGURATION', message)
    this.name = 'ProviderConfigurationError'
  }
}

export class MissingCredentialReferenceError extends ProviderConfigurationError {
  constructor(providerId: string) {
    super(`Provider configuration requires a credential reference: ${providerId}`)
    this.name = 'MissingCredentialReferenceError'
  }
}

export class MissingProviderCredentialError extends AuthenticationError {
  constructor(providerId: string) {
    super(`Provider credential is unavailable: ${providerId}`, {
      classification: 'AUTHENTICATION',
      retryable: false,
    })
    this.name = 'MissingProviderCredentialError'
  }
}

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return undefined
  }
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function providerCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('provider_code' in error)) {
    return undefined
  }
  const code = (error as { provider_code?: unknown }).provider_code
  return typeof code === 'string' ? code : undefined
}

function telemetryOf(error: unknown): ProviderRequestTelemetry | undefined {
  if (typeof error !== 'object' || error === null || !('provider_telemetry' in error)) {
    return undefined
  }
  return (error as { provider_telemetry?: ProviderRequestTelemetry }).provider_telemetry
}

export function mapProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) {
    return error
  }
  const status = statusOf(error)
  const message = messageOf(error)
  const lower = message.toLowerCase()
  const cause = error
  const telemetry = telemetryOf(error)
  const providerCode = providerCodeOf(error)
  if (providerCode === 'TIMEOUT_ERROR') return new TimeoutError(message, { status, telemetry })
  if (providerCode === 'NETWORK_ERROR') return new NetworkError(message, { status, telemetry })
  if (providerCode === 'STREAM_INTERRUPTED') {
    return new StreamInterruptedError(message, { cause, status, telemetry })
  }
  if (providerCode === 'MALFORMED_STREAM') {
    return new MalformedStreamError(message, { cause, status, telemetry })
  }
  if (providerCode === 'INVALID_TOOL_CALL') {
    return new InvalidToolCallError(message, { cause, status, telemetry })
  }
  if (providerCode === 'UNKNOWN_MODEL' || /unknown model|model.*(?:not found|does not exist)/.test(lower)) {
    return new ProviderError('Provider model is unavailable', { status, telemetry, classification: 'INVALID_REQUEST' }, 'UNKNOWN_MODEL')
  }
  if (status === 401 || status === 403 || /unauthori[sz]ed|forbidden|api key|credential/.test(lower)) {
    return new AuthenticationError(message, { cause, status, telemetry })
  }
  if (status === 429 || /rate.?limit|too many requests/.test(lower)) {
    return new RateLimitError(message, { cause, status, telemetry })
  }
  if (status === 413 || /context length|maximum context|too many tokens/.test(lower)) {
    return new ContextLengthError(message, { cause, status, telemetry })
  }
  if (status === 408 || status === 504 || error instanceof DOMException && error.name === 'AbortError' || /timeout|timed out/.test(lower)) {
    return new TimeoutError(message, { cause, status, telemetry })
  }
  if (status !== undefined && status >= 500 && status < 600) {
    return new ServerError(message, { cause, status, telemetry })
  }
  if (status !== undefined && status >= 400 && status < 500) {
    return new InvalidRequestError(message, { cause, status, telemetry })
  }
  if (error instanceof TypeError || /network|fetch|socket|connection|econn/.test(lower)) {
    return new NetworkError(message, { cause, status, telemetry })
  }
  return new ProviderError(message, { cause, status, telemetry })
}
