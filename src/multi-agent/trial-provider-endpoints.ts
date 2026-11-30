import type { TrialConfiguration, TrialRole } from './real-model-coding-trial-v1.js'
import { TRIAL_LIMITS } from './trial-limits.js'

export const CONFIRMED_TRIAL_PROVIDERS = Object.freeze({
  SUPERVISOR: Object.freeze({ providerId: 'trial-supervisor', model: 'gpt-6.1-sol', baseUrl: 'https://yunbay.xyz/v1',
    protocol: 'openai-responses', allowedEndpoint: 'https://yunbay.xyz/v1/responses',
    credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY', capabilityStatus: 'CAPABILITY_UNVERIFIED',
    capabilityEvidence: 'USER_CONFIRMED_CONFIGURATION_ONLY', requestTimeoutMs: TRIAL_LIMITS.timeoutMs, maxPhysicalAttempts: 1, maxOutputTokens: 4096 }),
  EXECUTOR: Object.freeze({ providerId: 'trial-executor', model: 'deepseek-v4-pro-0813', baseUrl: 'https://www.codex2api.com/v1',
    protocol: 'openai-responses', allowedEndpoint: 'https://www.codex2api.com/v1/responses',
    credentialRef: 'env:MINICODE_EXECUTOR_API_KEY', capabilityStatus: 'CAPABILITY_UNVERIFIED',
    capabilityEvidence: 'USER_REPORTED_RESPONSES_0813_SUCCESS_NOT_INDEPENDENTLY_VERIFIED', requestTimeoutMs: TRIAL_LIMITS.timeoutMs, maxPhysicalAttempts: 1, maxOutputTokens: 4096 }),
} satisfies TrialConfiguration)

export const CODEX2API_EXECUTOR_RESPONSE_CONTRACT = Object.freeze({
  modelIdentity: 'OWNER_TRUSTS_PINNED_PROVIDER_ROUTE',
  observedAlias: 'deepseek-v4-pro',
  upstreamIdentity: 'NOT_VERIFIED',
  evidenceSha256: 'c5e25cb72f7f2493e9e5e2c443ef394cb3f27ab4f7e1f82419a77f865c4c7366',
} as const)

export function inspectTrialResponseModel(requestedModel: string, value: unknown,
  contract?: typeof CODEX2API_EXECUTOR_RESPONSE_CONTRACT) {
  const observedModel = typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,159}$/.test(value) ? value : null
  const observation = value === undefined || value === null || value === '' ? 'MISSING' as const
    : observedModel === null ? 'INVALID' as const : observedModel === requestedModel ? 'EXACT' as const : 'MISMATCH' as const
  return { requestedModel, observedModel, observation, upstreamIdentity: 'NOT_VERIFIED' as const,
    binding: contract && (observation === 'EXACT' || observedModel === contract.observedAlias) ? contract.modelIdentity
      : observation === 'EXACT' ? 'PINNED_REQUEST_AND_EXACT_ECHO' as const : 'UNVERIFIED' as const }
}

export function assertTrialWireEndpoint(role: TrialRole, target: string): void {
  const expected = new URL(CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint)
  const actual = new URL(target)
  if (actual.protocol !== expected.protocol || actual.hostname !== expected.hostname || actual.port !== expected.port
    || actual.pathname !== expected.pathname || actual.username || actual.password || actual.search || actual.hash
    || actual.href !== expected.href || target !== expected.href) throw new Error('TRIAL_EXACT_ENDPOINT_DENIED')
}

export function confirmedTrialEnvironment(environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {}
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const fixed = CONFIRMED_TRIAL_PROVIDERS[role], prefix = `MINICODE_${role}`
    result[`${prefix}_BASE_URL`] = fixed.baseUrl
    result[`${prefix}_MODEL`] = fixed.model
    result[`${prefix}_PROTOCOL`] = fixed.protocol
    result[`${prefix}_ALLOWED_ENDPOINT`] = fixed.allowedEndpoint
    result[`${prefix}_CAPABILITY_EVIDENCE`] = fixed.capabilityEvidence
    if (Object.hasOwn(environment, `${prefix}_API_KEY`)) result[`${prefix}_API_KEY`] = 'PRESENCE_ONLY_NOT_CREDENTIAL_VALUE'
  }
  return result
}
