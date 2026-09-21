import type { AgentStep } from '../../types.js'
import {
  RuntimeInvocationDispatchError,
  type RuntimeInvocationIdentity,
} from '../context/index.js'
import {
  BaseModelProvider,
  createProviderMetadata,
  createProviderModelRequest,
  type ModelStreamEvent,
  type ProviderMetadata,
  type ProviderModelRequest,
} from './base-model-provider.js'
import {
  createModelCapability,
  createModelIdentity,
  modelIdentityKey,
  type ModelCapability,
  type ModelIdentity,
  type ModelRegistration,
} from './model-types.js'
import {
  ProviderRegistryDisposedError,
  UnknownModelError,
} from './provider-errors.js'

export type MockModelProviderOptions = Readonly<{
  provider_id?: string
  provider_version?: string
  display_name?: string
  models?: readonly ModelRegistration[]
  responses?: readonly AgentStep[]
  stream_chunks?: readonly string[]
  /** Deterministic definitive pre-result failure for offline lifecycle tests. */
  dispatch_failure?: string
}>

export type MockProviderCall = Readonly<{
  mode: 'REQUEST' | 'STREAM'
  model: ModelIdentity
  message_count: number
  tool_names: readonly string[]
  invocation_identity: RuntimeInvocationIdentity
}>

const DEFAULT_CAPABILITIES: ModelCapability = Object.freeze({
  chat: true,
  stream: true,
  tool_calling: true,
  vision: false,
  context_window: 8192,
})

function cloneStep(step: AgentStep): AgentStep {
  return structuredClone(step)
}

/** Deterministic offline Provider fixture. It never opens a network resource. */
export class MockModelProvider extends BaseModelProvider {
  private readonly providerMetadata: ProviderMetadata
  private readonly models: ReadonlyMap<string, ModelRegistration>
  private readonly responses: readonly AgentStep[]
  private readonly streamChunks: readonly string[] | undefined
  private readonly dispatchFailure: string | undefined
  private readonly callStore: MockProviderCall[] = []
  private responseSequence = 0
  private disposed = false
  private disposeCountValue = 0

  constructor(options: MockModelProviderOptions = {}) {
    super()
    const providerId = options.provider_id ?? 'offline-mock'
    const defaultModel: ModelRegistration = Object.freeze({
      identity: createModelIdentity({
        provider_id: providerId,
        model_id: 'deterministic-chat',
        model_version: '1',
      }),
      capabilities: DEFAULT_CAPABILITIES,
    })
    this.providerMetadata = createProviderMetadata({
      provider_id: providerId,
      provider_version: options.provider_version ?? '1',
      display_name: options.display_name ?? 'Offline Mock Provider',
      models: options.models ?? [defaultModel],
    })
    this.models = new Map(this.providerMetadata.models.map(model => [
      modelIdentityKey(model.identity),
      model,
    ]))
    this.responses = Object.freeze(
      (options.responses ?? [{ type: 'assistant', content: 'offline mock response' }])
        .map(cloneStep),
    )
    if (this.responses.length === 0) {
      throw new TypeError('MockModelProvider requires at least one response')
    }
    this.streamChunks = options.stream_chunks === undefined
      ? undefined
      : Object.freeze([...options.stream_chunks])
    if (
      options.dispatch_failure !== undefined
      && (
        options.dispatch_failure.length === 0
        || options.dispatch_failure.length > 512
        || /[\u0000-\u001f\u007f]/.test(options.dispatch_failure)
      )
    ) {
      throw new TypeError('dispatch_failure must be a bounded non-empty string')
    }
    this.dispatchFailure = options.dispatch_failure
  }

  metadata(): ProviderMetadata {
    return this.providerMetadata
  }

  capabilities(model: ModelIdentity): ModelCapability {
    this.assertActive()
    const registration = this.models.get(modelIdentityKey(model))
    if (!registration) {
      throw new UnknownModelError(model.provider_id, model.model_id, model.model_version)
    }
    return createModelCapability(registration.capabilities)
  }

  async request(request: ProviderModelRequest): Promise<AgentStep> {
    const normalized = this.record('REQUEST', request)
    this.throwDispatchFailure(normalized)
    return this.nextResponse(normalized)
  }

  async *stream(request: ProviderModelRequest): AsyncIterable<ModelStreamEvent> {
    const normalized = this.record('STREAM', request)
    this.throwDispatchFailure(normalized)
    const response = this.nextResponse(normalized)
    const chunks = this.streamChunks ?? (
      response.type === 'assistant' && response.content.length > 0
        ? [response.content]
        : []
    )
    for (const delta of chunks) {
      yield Object.freeze({ type: 'TEXT_DELTA' as const, delta })
    }
    yield Object.freeze({ type: 'COMPLETED' as const, step: response })
  }

  calls(): readonly MockProviderCall[] {
    return Object.freeze([...this.callStore])
  }

  get last_invocation_identity(): RuntimeInvocationIdentity | undefined {
    return this.callStore.at(-1)?.invocation_identity
  }

  disposeCount(): number {
    return this.disposeCountValue
  }

  override async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.disposeCountValue += 1
  }

  private record(
    mode: MockProviderCall['mode'],
    request: ProviderModelRequest,
  ): ProviderModelRequest {
    this.assertActive()
    const normalized = createProviderModelRequest(request)
    this.capabilities(normalized.model)
    this.callStore.push(Object.freeze({
      mode,
      model: normalized.model,
      message_count: normalized.messages.length,
      tool_names: Object.freeze(normalized.tools.map(tool => tool.name)),
      invocation_identity: normalized.invocation_identity,
    }))
    return normalized
  }

  private nextResponse(_request: ProviderModelRequest): AgentStep {
    const index = Math.min(this.responseSequence, this.responses.length - 1)
    this.responseSequence += 1
    return cloneStep(this.responses[index] as AgentStep)
  }

  private throwDispatchFailure(request: ProviderModelRequest): void {
    if (this.dispatchFailure === undefined) return
    throw new RuntimeInvocationDispatchError(
      request.invocation_identity,
      this.dispatchFailure,
    )
  }

  private assertActive(): void {
    if (this.disposed) throw new ProviderRegistryDisposedError()
  }
}
