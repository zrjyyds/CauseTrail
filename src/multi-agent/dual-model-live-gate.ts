export type DualModelRunMode = 'OFFLINE_MOCK' | 'LIVE_GATED'

export type DualModelBudgetLimits = Readonly<{
  maxLogicalRequests: number
  maxPhysicalSends: number
  maxTokens: number
  maxToolCalls: number
  maxDurationMs: number
}>

export type DualModelRunGateOptions = Readonly<{
  mode?: DualModelRunMode
  budgetLimits?: DualModelBudgetLimits
}>

export type DualModelRunGateResult = Readonly<{
  mode: DualModelRunMode | 'INVALID'
  status: 'OFFLINE_ONLY' | 'BLOCKED'
  allowed: boolean
  reasons: readonly string[]
  budgetLimits?: DualModelBudgetLimits
  realIndependentReviewReady: 'NO'
  realExecutorReadiness: 'NO_GO'
  realExecutorExecutionAuthorized: 'NO'
  monetaryHardCap: 'NOT_ENFORCED'
}>

const budgetKeys = ['maxLogicalRequests', 'maxPhysicalSends', 'maxTokens', 'maxToolCalls', 'maxDurationMs'] as const

function ownDataProperties(value: unknown, allowed: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key))) return undefined
  if (Object.values(descriptors).some(descriptor => !('value' in descriptor))) return undefined
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]))
}

/** This is a capability preflight, not an authorization issuer. No production
 * deployment adapter has been accepted for this composition. Keep LIVE_GATED
 * closed until such an adapter connects the existing independent authority and
 * host boundary; caller claims, model output and environment flags are not proof. */
export function evaluateDualModelRunGate(options: DualModelRunGateOptions = {}): DualModelRunGateResult {
  const reasons: string[] = []
  const properties = ownDataProperties(options, ['mode', 'budgetLimits'])
  const candidate = properties?.mode === undefined ? 'OFFLINE_MOCK' : properties.mode
  const mode = candidate === 'OFFLINE_MOCK' || candidate === 'LIVE_GATED' ? candidate : 'INVALID'
  if (!properties || mode === 'INVALID') reasons.push('DUAL_MODEL_CONFIGURATION_INVALID')
  const budget = ownDataProperties(properties?.budgetLimits, budgetKeys)
  const validBudget = budget && budgetKeys.every(key => Number.isSafeInteger(budget[key]) && (budget[key] as number) > 0)
  if (!validBudget) reasons.push('DUAL_MODEL_FINITE_BUDGET_REQUIRED')
  if (mode === 'LIVE_GATED') {
    reasons.push('REAL_REVIEWER_DEPLOYMENT_NOT_ACCEPTED', 'REAL_EXECUTION_AUTHORIZATION_NOT_AVAILABLE',
      'LIVE_DUAL_MODEL_ADAPTER_NOT_ACCEPTED')
  }
  const allowed = mode === 'OFFLINE_MOCK' && reasons.length === 0
  return Object.freeze({ mode, status: allowed ? 'OFFLINE_ONLY' : 'BLOCKED', allowed,
    reasons: Object.freeze(reasons),
    ...(validBudget ? { budgetLimits: Object.freeze(Object.fromEntries(budgetKeys.map(key => [key, budget[key]]))) as DualModelBudgetLimits } : {}),
    realIndependentReviewReady: 'NO', realExecutorReadiness: 'NO_GO', realExecutorExecutionAuthorized: 'NO',
    monetaryHardCap: 'NOT_ENFORCED' })
}
