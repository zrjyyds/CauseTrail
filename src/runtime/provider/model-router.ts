import { randomUUID } from 'node:crypto'
import type {
  AgentStep,
  ChatMessage,
  ModelAdapter,
  ModelRequestOptions,
  ProviderRequestIdentity,
} from '../../types.js'
import type { ToolRegistry } from '../../tool.js'
import {
  createRuntimeInvocationIdentity,
  assertRuntimeExecutionDispatch,
  type RuntimeInvocationIdentity,
} from '../context/index.js'
import {
  RUNTIME_AGENT_ROLES,
  type RuntimeAgentRole,
} from '../identity.js'
import {
  createProviderModelRequest,
  createProviderToolDescriptor,
  type ModelStreamEvent,
  type ProviderModelRequest,
  type ProviderToolDescriptor,
} from './base-model-provider.js'
import {
  createModelIdentity,
  type ModelCapability,
  type ModelIdentity,
} from './model-types.js'
import {
  ModelRouteNotConfiguredError,
  ProviderCapabilityError,
  ProviderProtocolError,
} from './provider-errors.js'
import {
  ProviderRegistry,
  type ModelSelector,
  type ResolvedModel,
} from './provider-registry.js'

export type ExplicitModelRoute = ModelSelector

export type AgentModelRouteBindings = Readonly<
  Partial<Record<RuntimeAgentRole, ExplicitModelRoute>>
>

export type RoutedModelRequest = Readonly<{
  route: ExplicitModelRoute
  messages: readonly ChatMessage[]
  tools?: readonly ProviderToolDescriptor[]
  invocation_identity: RuntimeInvocationIdentity
  request_identity?: ProviderRequestIdentity
}>

export interface RuntimeInvocationBoundModelAdapter extends ModelAdapter {
  readonly invocation_identity: RuntimeInvocationIdentity
}

export interface ModelRouter {
  select(route: ExplicitModelRoute): ResolvedModel
  request(request: RoutedModelRequest): Promise<AgentStep>
  execute(request: RoutedModelRequest): Promise<AgentStep>
  stream(request: RoutedModelRequest): AsyncIterable<ModelStreamEvent>
  routeForAgent(agentRole: RuntimeAgentRole): ExplicitModelRoute
  createModelAdapter(
    route: ExplicitModelRoute,
    invocationIdentity: RuntimeInvocationIdentity,
    tools?: ToolRegistry,
  ): RuntimeInvocationBoundModelAdapter
}

function freezeRoute(route: ExplicitModelRoute): ExplicitModelRoute {
  const resolved = createModelIdentity({
    provider_id: route.provider_id,
    model_id: route.model_id,
    model_version: route.model_version ?? 'route-validation',
  })
  return Object.freeze({
    provider_id: resolved.provider_id,
    model_id: resolved.model_id,
    ...(route.model_version === undefined
      ? {}
      : { model_version: resolved.model_version }),
  })
}

const ROUTED_MODEL_IDENTITIES = new WeakMap<object, ModelIdentity>()
const ROUTED_INVOCATION_IDENTITIES = new WeakMap<
  object,
  RuntimeInvocationIdentity
>()

class RoutedModelAdapter implements RuntimeInvocationBoundModelAdapter {
  readonly invocation_identity: RuntimeInvocationIdentity

  constructor(
    private readonly router: ModelRouter,
    private readonly route: ExplicitModelRoute,
    identity: ModelIdentity,
    private readonly capabilities: ModelCapability,
    private readonly tools: readonly ProviderToolDescriptor[],
    invocationIdentity: RuntimeInvocationIdentity,
  ) {
    ROUTED_MODEL_IDENTITIES.set(this, createModelIdentity(identity))
    this.invocation_identity = createRuntimeInvocationIdentity(invocationIdentity)
    ROUTED_INVOCATION_IDENTITIES.set(this, this.invocation_identity)
  }

  async next(
    messages: ChatMessage[],
    options?: ModelRequestOptions,
  ): Promise<AgentStep> {
    const request = Object.freeze({
      route: this.route,
      messages: Object.freeze([...messages]),
      tools: this.tools,
      invocation_identity: this.invocation_identity,
      request_identity: Object.freeze({
        logical_request_id: `logical-${randomUUID()}`,
      }),
    })
    if (options?.onTextDelta && this.capabilities.stream) {
      let completed: AgentStep | undefined
      for await (const event of this.router.stream(request)) {
        if (event.type === 'TEXT_DELTA') {
          options.onTextDelta(event.delta)
          continue
        }
        if (completed !== undefined) {
          throw new ProviderProtocolError('Provider stream produced multiple COMPLETED events')
        }
        completed = event.step
      }
      if (completed === undefined) {
        throw new ProviderProtocolError('Provider stream ended without a COMPLETED event')
      }
      return completed
    }
    return this.router.request(request)
  }
}

export function getProviderModelIdentity(
  adapter: ModelAdapter,
): ModelIdentity | undefined {
  return ROUTED_MODEL_IDENTITIES.get(adapter)
}

export function getRuntimeInvocationIdentity(
  adapter: ModelAdapter,
): RuntimeInvocationIdentity | undefined {
  const registered = ROUTED_INVOCATION_IDENTITIES.get(adapter)
  if (registered !== undefined) return registered
  const declared = (adapter as Partial<RuntimeInvocationBoundModelAdapter>)
    .invocation_identity
  return declared === undefined
    ? undefined
    : createRuntimeInvocationIdentity(declared)
}

export class ExplicitModelRouter implements ModelRouter {
  private readonly routes: AgentModelRouteBindings

  constructor(
    private readonly registry: ProviderRegistry,
    routes: AgentModelRouteBindings = {},
  ) {
    const normalized: Partial<Record<RuntimeAgentRole, ExplicitModelRoute>> = {}
    const routeKeys = Object.keys(routes).sort()
    for (const key of routeKeys) {
      if (!(RUNTIME_AGENT_ROLES as readonly string[]).includes(key)) {
        throw new TypeError(`Unknown Agent role in model routes: ${key}`)
      }
      const role = key as RuntimeAgentRole
      const route = routes[role]
      if (route !== undefined) normalized[role] = freezeRoute(route)
    }
    this.routes = Object.freeze(normalized)
  }

  select(route: ExplicitModelRoute): ResolvedModel {
    return this.registry.resolveModel(freezeRoute(route))
  }

  async request(request: RoutedModelRequest): Promise<AgentStep> {
    return this.execute(request)
  }

  async execute(request: RoutedModelRequest): Promise<AgentStep> {
    const selected = this.select(request.route)
    this.assertRequestCapabilities(selected, request.tools ?? [], false)
    assertRuntimeExecutionDispatch()
    return selected.provider.request(this.providerRequest(
      selected,
      request.messages,
      request.tools,
      request.invocation_identity,
      request.request_identity,
    ))
  }

  stream(request: RoutedModelRequest): AsyncIterable<ModelStreamEvent> {
    const selected = this.select(request.route)
    this.assertRequestCapabilities(selected, request.tools ?? [], true)
    assertRuntimeExecutionDispatch()
    return selected.provider.stream(this.providerRequest(
      selected,
      request.messages,
      request.tools,
      request.invocation_identity,
      request.request_identity,
    ))
  }

  routeForAgent(agentRole: RuntimeAgentRole): ExplicitModelRoute {
    const route = this.routes[agentRole]
    if (!route) throw new ModelRouteNotConfiguredError(agentRole)
    return route
  }

  createModelAdapter(
    route: ExplicitModelRoute,
    invocationIdentity: RuntimeInvocationIdentity,
    tools?: ToolRegistry,
  ): RuntimeInvocationBoundModelAdapter {
    const frozenRoute = freezeRoute(route)
    const selected = this.select(frozenRoute)
    const frozenInvocationIdentity = createRuntimeInvocationIdentity(
      invocationIdentity,
    )
    const descriptors = Object.freeze((tools?.list() ?? []).map(tool => (
      createProviderToolDescriptor({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      })
    )))
    return new RoutedModelAdapter(
      this,
      Object.freeze({
        provider_id: selected.identity.provider_id,
        model_id: selected.identity.model_id,
        model_version: selected.identity.model_version,
      }),
      selected.identity,
      selected.capabilities,
      descriptors,
      frozenInvocationIdentity,
    )
  }

  private providerRequest(
    selected: ResolvedModel,
    messages: readonly ChatMessage[],
    tools: readonly ProviderToolDescriptor[] = [],
    invocationIdentity: RuntimeInvocationIdentity,
    requestIdentity?: ProviderRequestIdentity,
  ): ProviderModelRequest {
    return createProviderModelRequest({
      model: selected.identity,
      messages,
      tools,
      invocation_identity: invocationIdentity,
      ...(requestIdentity === undefined ? {} : { request_identity: requestIdentity }),
    })
  }

  private assertRequestCapabilities(
    selected: ResolvedModel,
    tools: readonly ProviderToolDescriptor[],
    streaming: boolean,
  ): void {
    const label = `${selected.identity.provider_id}/${selected.identity.model_id}`
    if (!selected.capabilities.chat) {
      throw new ProviderCapabilityError(`Model does not support chat: ${label}`)
    }
    if (streaming && !selected.capabilities.stream) {
      throw new ProviderCapabilityError(`Model does not support streaming: ${label}`)
    }
    if (tools.length > 0 && !selected.capabilities.tool_calling) {
      throw new ProviderCapabilityError(`Model does not support tool calling: ${label}`)
    }
  }
}
