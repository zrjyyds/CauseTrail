import type { ToolRegistry } from '../../tool.js'
import { ToolRegistry as ConcreteToolRegistry } from '../../tool.js'
import { z } from 'zod'
import type {
  AgentStep,
  ChatMessage,
  ModelAdapter,
  ModelRequestOptions,
} from '../../types.js'
import {
  RuntimeInvocationAmbiguousError,
  RuntimeInvocationDispatchError,
  RuntimeInvocationPreDispatchError,
  createRuntimeInvocationIdentity,
  type RuntimeInvocationIdentity,
} from '../context/index.js'
import {
  BaseModelProvider,
  createProviderMetadata,
  createProviderModelRequest,
  type ModelStreamEvent,
  type ProviderMetadata,
  type ProviderModelRequest,
  type ProviderToolDescriptor,
} from './base-model-provider.js'
import {
  createModelCapability,
  createModelIdentity,
  modelIdentityKey,
  type ModelCapability,
  type ModelIdentity,
} from './model-types.js'
import { ProviderRegistryDisposedError, UnknownModelError } from './provider-errors.js'

export type LegacyModelAdapterFactoryInput = Readonly<{
  model: ModelIdentity
  tools: ToolRegistry
  /** Optional request envelope for protocol-specific option mapping. */
  request?: ProviderModelRequest
}>

export type LegacyModelAdapterBinding = ModelAdapter & Readonly<{
  /** Optional adapter-side assertion for factories that expose bound model metadata. */
  model_identity?: ModelIdentity
}>

export type LegacyModelAdapterProviderOptions = Readonly<{
  metadata: ProviderMetadata
  createAdapter: (input: LegacyModelAdapterFactoryInput) => ModelAdapter
}>

function descriptorToolRegistry(
  descriptors: readonly ProviderToolDescriptor[],
): ToolRegistry {
  return new ConcreteToolRegistry(descriptors.map(descriptor => ({
    name: descriptor.name,
    description: descriptor.description,
    inputSchema: structuredClone(descriptor.input_schema) as Record<string, unknown>,
    // The compatibility Provider only supplies visibility to the adapter.
    // Tool execution remains owned by AgentRuntime's scoped registry.
    schema: z.unknown(),
    run: async () => {
      throw new Error('Compatibility Provider tool descriptors are not executable')
    },
  })))
}

function sameInvocation(
  left: RuntimeInvocationIdentity,
  right: RuntimeInvocationIdentity,
): boolean {
  return left.task_id === right.task_id
    && left.run_id === right.run_id
    && left.session_id === right.session_id
    && left.agent_id === right.agent_id
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Offline/runtime compatibility boundary for an existing legacy ModelAdapter.
 * It translates Provider metadata and visibility snapshots without reimplementing
 * any HTTP, protocol, SSE, or tool execution behavior.
 */
export class LegacyModelAdapterProvider extends BaseModelProvider {
  private readonly providerMetadata: ProviderMetadata
  private readonly modelCapabilities: ReadonlyMap<string, ModelCapability>
  private disposed = false

  constructor(private readonly options: LegacyModelAdapterProviderOptions) {
    super()
    this.providerMetadata = createProviderMetadata(options.metadata)
    this.modelCapabilities = new Map(
      this.providerMetadata.models.map(registration => [
        modelIdentityKey(registration.identity),
        createModelCapability(registration.capabilities),
      ]),
    )
  }

  metadata(): ProviderMetadata {
    return this.providerMetadata
  }

  capabilities(model: ModelIdentity): ModelCapability {
    this.assertActive()
    const identity = createModelIdentity(model)
    const capabilities = this.modelCapabilities.get(modelIdentityKey(identity))
    if (!capabilities) {
      throw new UnknownModelError(identity.provider_id, identity.model_id, identity.model_version)
    }
    return capabilities
  }

  async request(request: ProviderModelRequest): Promise<AgentStep> {
    this.assertActive()
    const normalized = this.normalizeRequest(request)
    const adapter = this.createLegacyAdapter(normalized)
    try {
      return await adapter.next(
        structuredClone(normalized.messages) as ChatMessage[],
      )
    } catch (error) {
      throw this.normalizeProviderError(error, normalized.invocation_identity)
    }
  }

  async *stream(request: ProviderModelRequest): AsyncIterable<ModelStreamEvent> {
    this.assertActive()
    const normalized = this.normalizeRequest(request)
    const adapter = this.createLegacyAdapter(normalized)
    const deltas: string[] = []
    let resolve: (() => void) | undefined
    let settled = false
    let result: AgentStep | undefined
    let failure: unknown

    const pending = adapter.next(
      structuredClone(normalized.messages) as ChatMessage[],
      {
        onTextDelta(delta) {
          deltas.push(delta)
          resolve?.()
          resolve = undefined
        },
      } satisfies ModelRequestOptions,
    ).then(step => {
      result = step
      settled = true
      resolve?.()
      resolve = undefined
    }).catch(error => {
      failure = error
      settled = true
      resolve?.()
      resolve = undefined
    })

    while (!settled || deltas.length > 0) {
      if (deltas.length > 0) {
        yield Object.freeze({ type: 'TEXT_DELTA' as const, delta: deltas.shift() as string })
        continue
      }
      await new Promise<void>(wake => { resolve = wake })
    }
    await pending
    if (failure !== undefined) {
      throw this.normalizeProviderError(failure, normalized.invocation_identity)
    }
    if (result === undefined) {
      throw new Error('Legacy ModelAdapter completed without an AgentStep')
    }
    yield Object.freeze({ type: 'COMPLETED' as const, step: result })
  }

  override async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
  }

  private normalizeRequest(request: ProviderModelRequest): ProviderModelRequest {
    const normalized = createProviderModelRequest(request)
    this.capabilities(normalized.model)
    return normalized
  }

  private createLegacyAdapter(request: ProviderModelRequest): ModelAdapter {
    const tools = descriptorToolRegistry(request.tools)
    try {
      const adapter = this.options.createAdapter({
        model: createModelIdentity(request.model),
        tools,
        request,
      })
      if (typeof adapter !== 'object' || adapter === null || typeof adapter.next !== 'function') {
        throw new TypeError('Legacy adapter factory must return a ModelAdapter')
      }
      const declared = (adapter as Partial<LegacyModelAdapterBinding>).model_identity
      if (declared !== undefined && modelIdentityKey(declared) !== modelIdentityKey(request.model)) {
        throw new TypeError('Legacy ModelAdapter physical model does not match the routed model')
      }
      return adapter
    } catch (error) {
      if (error instanceof RuntimeInvocationDispatchError) throw error
      throw new RuntimeInvocationPreDispatchError(
        request.invocation_identity,
        `Legacy ModelAdapter construction failed: ${errorMessage(error)}`,
      )
    }
  }

  private normalizeProviderError(
    error: unknown,
    identity: RuntimeInvocationIdentity,
  ): Error {
    if (error instanceof RuntimeInvocationDispatchError) {
      if (!sameInvocation(createRuntimeInvocationIdentity(error.invocation_identity), identity)) {
        throw new TypeError('Provider dispatch error identity does not match request')
      }
      return error
    }
    if (error instanceof RuntimeInvocationAmbiguousError) return error
    return new RuntimeInvocationAmbiguousError(
      identity,
      `Legacy ModelAdapter provider failure: ${errorMessage(error)}`,
      { cause: error },
    )
  }

  private assertActive(): void {
    if (this.disposed) throw new ProviderRegistryDisposedError()
  }
}
