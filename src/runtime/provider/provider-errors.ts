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
