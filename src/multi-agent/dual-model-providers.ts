import type { AgentStep } from '../types.js'
import { RuntimeInvocationPreDispatchError } from '../runtime/context/index.js'
import type { ModelStreamEvent, ProviderModelRequest } from '../runtime/provider/base-model-provider.js'
import { ExplicitModelRouter } from '../runtime/provider/model-router.js'
import { createModelCapability, type ModelIdentity } from '../runtime/provider/model-types.js'
import { createOpenAICompatibleProvider } from '../runtime/provider/openai-compatible-provider.js'
import { createOpenAIResponsesProvider } from '../runtime/provider/openai-responses-provider.js'
import { ProviderError } from '../runtime/provider/provider-errors.js'
import { ProviderRegistry } from '../runtime/provider/provider-registry.js'

export const DUAL_MODEL_ROLES = ['SUPERVISOR', 'EXECUTOR', 'REVIEW', 'DIAGNOSIS', 'TAKEOVER'] as const
export type DualModelRole = typeof DUAL_MODEL_ROLES[number]
export type OfflineDualModelProviderOptions = Readonly<{
  transports: Readonly<{ SUPERVISOR: typeof fetch; EXECUTOR: typeof fetch }
    & Partial<Record<'REVIEW' | 'DIAGNOSIS' | 'TAKEOVER', typeof fetch>>>
  maxLogicalRequests: number
  maxPhysicalRequests: number
  maxOutputTokens?: number
  requestTimeoutMs?: number
  executorModelId?: string
}>

type RoleUsage = {
  logicalRequests: number
  physicalAttempts: number
  responses: number
  failedRequests: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  missingUsage: number
}
export type DualModelProviderSnapshot = Readonly<{
  mode: 'OFFLINE_MOCK'
  logicalRequests: number
  physicalAttempts: number
  maxLogicalRequests: number
  maxPhysicalRequests: number
  maxOutputTokensPerRequest: number
  roles: Readonly<Record<DualModelRole, Readonly<RoleUsage>>>
  /** Token admission and settlement remain owned by each existing Runtime BudgetManager. */
  tokenAccounting: 'PROVIDER_USAGE_ONLY_RUNTIME_BUDGET_REQUIRED'
}>
export type OfflineDualModelProviders = Readonly<{
  registryFor(role: DualModelRole): ProviderRegistry
  modelFor(role: DualModelRole): ModelIdentity
  routerFor(role: DualModelRole): ExplicitModelRouter
  snapshot(): DualModelProviderSnapshot
  dispose(): Promise<void>
}>

function positive(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive safe integer`)
  return value
}

/** Uses the existing protocol adapters and registries; this layer owns no execution authority or ledger. */
export function createOfflineDualModelProviders(options: OfflineDualModelProviderOptions): OfflineDualModelProviders {
  if (typeof options.transports?.SUPERVISOR !== 'function' || typeof options.transports?.EXECUTOR !== 'function') {
    throw new TypeError('OFFLINE_MOCK requires explicit Supervisor and Executor mock transports')
  }
  const maxLogical = positive('maxLogicalRequests', options.maxLogicalRequests)
  const maxPhysical = positive('maxPhysicalRequests', options.maxPhysicalRequests)
  const maxOutput = positive('maxOutputTokens', options.maxOutputTokens ?? 1024)
  const timeout = positive('requestTimeoutMs', options.requestTimeoutMs ?? 30000)
  const executorModel = options.executorModelId ?? 'deepseek-v4-1-flash-260910'
  let logicalRequests = 0
  let physicalAttempts = 0
  let disposed = false
  const records = new Map<DualModelRole, { registry: ProviderRegistry; model: ModelIdentity; usage: RoleUsage }>()

  for (const role of DUAL_MODEL_ROLES) {
    const transport = options.transports[role] ?? options.transports.SUPERVISOR
    if (typeof transport !== 'function' || transport === globalThis.fetch) {
      throw new TypeError('OFFLINE_MOCK requires an explicit mock transport for every model path')
    }
    const executor = role === 'EXECUTOR'
    const controlledTools = role === 'TAKEOVER'
    const model: ModelIdentity = Object.freeze({ provider_id: `dual-${role.toLowerCase()}`,
      model_id: executor ? executorModel : 'gpt-6.1-sol', model_version: 'offline-protocol-fixture' })
    const usage: RoleUsage = { logicalRequests: 0, physicalAttempts: 0, responses: 0, failedRequests: 0,
      inputTokens: 0, outputTokens: 0, totalTokens: 0, missingUsage: 0 }
    const beforePhysicalAttempt = () => {
      if (physicalAttempts >= maxPhysical) throw new ProviderError('Dual-model physical request limit reached', {
        classification: 'INVALID_REQUEST', retryable: false,
      }, 'DUAL_MODEL_PHYSICAL_REQUEST_LIMIT')
      physicalAttempts++; usage.physicalAttempts++
    }
    const configuration = {
      provider_id: model.provider_id,
      type: executor ? 'openai-compatible' as const : 'openai-responses' as const,
      base_url: executor ? 'https://executor.invalid' : 'https://supervisor.invalid/v1',
      auth_reference: executor ? 'env:MINICODE_EXECUTOR_API_KEY' : 'env:MINICODE_SUPERVISOR_API_KEY',
      models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false,
        tool_calling: executor || controlledTools, vision: false, context_window: null }) }],
      options: { max_output_tokens: maxOutput, max_retries: 0, request_timeout_ms: timeout },
    }
    const adapterOptions = { fetchImpl: transport, beforePhysicalAttempt,
      credentialResolver: () => 'OFFLINE_DUAL_MODEL_SENTINEL' }
    const delegate = executor ? createOpenAICompatibleProvider(configuration, adapterOptions)
      : createOpenAIResponsesProvider(configuration, { ...adapterOptions,
        binding: controlledTools ? 'CONTROLLED_EXECUTION' : 'SUPERVISOR_TEXT_ONLY' })
    // Keep the concrete Provider identity required by PlanningService and SemanticReviewService.
    const originalRequest = delegate.request.bind(delegate)
    delegate.request = async (request: ProviderModelRequest): Promise<AgentStep> => {
      if (disposed || logicalRequests >= maxLogical || (request.options?.max_tokens ?? maxOutput) > maxOutput) {
        throw new RuntimeInvocationPreDispatchError(request.invocation_identity,
          disposed ? 'Dual-model providers disposed' : 'DUAL_MODEL_LOGICAL_OR_OUTPUT_LIMIT')
      }
      logicalRequests++; usage.logicalRequests++
      try {
        const result = await originalRequest(request)
        usage.responses++
        if (result.usage) {
          usage.inputTokens += result.usage.inputTokens
          usage.outputTokens += result.usage.outputTokens
          usage.totalTokens += result.usage.totalTokens
        } else usage.missingUsage++
        return result
      } catch (error) {
        usage.failedRequests++
        if (error instanceof ProviderError && error.telemetry?.physical_attempts.length) usage.missingUsage++
        throw error
      }
    }
    delegate.stream = (request: ProviderModelRequest): AsyncIterable<ModelStreamEvent> => {
      throw new RuntimeInvocationPreDispatchError(request.invocation_identity, 'Dual-model composition is non-streaming')
    }
    const registry = new ProviderRegistry()
    registry.registerProvider(delegate)
    records.set(role, { registry, model, usage })
  }
  const record = (role: DualModelRole) => {
    const found = records.get(role)
    if (!found) throw new TypeError('Unknown dual-model role')
    return found
  }
  return Object.freeze({
    registryFor: (role: DualModelRole) => record(role).registry,
    modelFor: (role: DualModelRole) => record(role).model,
    routerFor: (role: DualModelRole) => new ExplicitModelRouter(record(role).registry,
      { supervisor: record(role).model, executor: record(role).model }),
    snapshot: () => Object.freeze({ mode: 'OFFLINE_MOCK' as const, logicalRequests, physicalAttempts,
      maxLogicalRequests: maxLogical, maxPhysicalRequests: maxPhysical, maxOutputTokensPerRequest: maxOutput,
      roles: Object.freeze(Object.fromEntries(DUAL_MODEL_ROLES.map(role => [role, Object.freeze({ ...record(role).usage })])) as Record<DualModelRole, Readonly<RoleUsage>>),
      tokenAccounting: 'PROVIDER_USAGE_ONLY_RUNTIME_BUDGET_REQUIRED' as const }),
    dispose: async () => {
      if (disposed) return
      disposed = true
      await Promise.all([...records.values()].map(value => value.registry.dispose()))
    },
  })
}
