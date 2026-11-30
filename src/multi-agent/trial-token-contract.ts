import { createPublicKey, verify } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { CODEX2API_EXECUTOR_RESPONSE_CONTRACT, CONFIRMED_TRIAL_PROVIDERS } from './trial-provider-endpoints.js'
import type { TrialTask } from './real-model-coding-trial-v1.js'

export const FORMAL_TOKEN_LIMITS = Object.freeze({ maxRunTokens: 500000, maxSupervisorRequests: 3,
  maxExecutorRequests: 8, maxOutputTokensPerRequest: 16384, maxAutomaticRetries: 0 as const,
  maxModelRequestDurationMs: 300000, maxRunDurationMs: 2700000, maxToolExecutionDurationMs: 120000,
  maxValidatorDurationMs: 300000, warningThreshold: 0.8 })
export const CURRENT_USER_TOKEN_LIMITS = Object.freeze({ strict: 221056, warnOnRequestOverrun: FORMAL_TOKEN_LIMITS.maxRunTokens } as const)
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const extensibleLimitsSchema = z.object({ maxRunTokens: positive, maxSupervisorRequests: positive,
  maxExecutorRequests: positive, maxRunDurationMs: positive }).strict()
export type ExtensibleLimits = z.infer<typeof extensibleLimitsSchema>
export const tokenLimitsSchema = extensibleLimitsSchema.extend({ maxOutputTokensPerRequest: positive,
  usageOverrunPolicy: z.literal('WARN_AND_CONTINUE').optional(),
  maxAutomaticRetries: z.literal(0), maxModelRequestDurationMs: positive.max(2147483647),
  maxToolExecutionDurationMs: positive.max(2147483647), maxValidatorDurationMs: positive.max(2147483647),
  warningThreshold: z.number().gt(0).lt(1) }).strict()
const roleSchema = z.object({ providerId: z.string().min(1), model: z.string().min(1), endpoint: z.string().url(),
  contextWindowTokens: positive, maxInputTokens: positive, maxOutputTokens: positive, maxWireBytes: positive.max(1048576),
  usageFormat: z.enum(['RESPONSES', 'PROMPT_COMPLETION']), outputLimitParameter: z.literal('max_output_tokens'),
  capabilityEvidence: z.string().min(1).max(512), capabilityStatus: z.enum(['REVIEWED_CONFIGURATION_REMOTE_UNVERIFIED', 'REMOTE_VERIFIED']),
  responseContract: z.object({ modelIdentity: z.literal(CODEX2API_EXECUTOR_RESPONSE_CONTRACT.modelIdentity),
    observedAlias: z.literal(CODEX2API_EXECUTOR_RESPONSE_CONTRACT.observedAlias),
    upstreamIdentity: z.literal(CODEX2API_EXECUTOR_RESPONSE_CONTRACT.upstreamIdentity),
    evidenceSha256: z.literal(CODEX2API_EXECUTOR_RESPONSE_CONTRACT.evidenceSha256) }).strict().optional() }).strict()
// Keep complete historical authorities byte-for-byte semantically intact. New
// fixed budgets omit both key fields; partial, null and empty keys are invalid.
const extensionAuthoritySchema = z.union([
  z.object({ authorityId: z.string().min(1), keyId: z.string().min(1),
    publicKeySpki: z.string().min(1).max(4096), extensible: z.boolean() }).strict(),
  z.object({ authorityId: z.string().min(1), extensible: z.literal(false) }).strict(),
])
export const tokenGrantSchema = z.object({ protocol: z.literal('formal-joint-token-grant-v2'), grantId: z.string().uuid(),
  authorityId: z.string().min(1).max(128), taskId: z.string().min(1), runId: z.string().min(1), taskDigest: digest,
  attempts: z.object({ A: z.string(), B: z.string() }).strict(), issuedAt: z.string().datetime(), expiresAt: z.string().datetime(),
  limits: tokenLimitsSchema, roles: z.object({ SUPERVISOR: roleSchema, EXECUTOR: roleSchema }).strict(),
  extensionAuthority: extensionAuthoritySchema,
  riskAcceptance: z.literal('TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP') }).strict()
export type TokenTrialGrant = z.infer<typeof tokenGrantSchema>

export function isTokenTrialGrant(value: unknown): value is TokenTrialGrant {
  return (value as { protocol?: unknown } | null)?.protocol === 'formal-joint-token-grant-v2'
}
export function parseTokenTrialGrant(value: unknown, task: TrialTask, now = Date.now()): TokenTrialGrant {
  const grant = tokenGrantSchema.parse(value)
  if (grant.taskId !== task.taskId || grant.runId !== task.runId || grant.taskDigest !== sha256Canonical(task)
    || grant.attempts.A !== task.runId + '-attempt-A' || grant.attempts.B !== task.runId + '-attempt-B'
    || Date.parse(grant.issuedAt) > now || Date.parse(grant.expiresAt) <= now
    || grant.extensionAuthority.authorityId !== grant.authorityId) throw new Error('TRIAL_TOKEN_AUTHORIZATION_BINDING_REJECTED')
  if ('publicKeySpki' in grant.extensionAuthority
    && createPublicKey(grant.extensionAuthority.publicKeySpki).asymmetricKeyType !== 'ed25519') throw new Error('TRIAL_TOKEN_AUTHORITY_KEY_REJECTED')
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const entry = grant.roles[role], endpoint = CONFIRMED_TRIAL_PROVIDERS[role]
    if (entry.model !== endpoint.model || entry.providerId !== endpoint.providerId || entry.endpoint !== endpoint.allowedEndpoint
      || (entry.responseContract && (role !== 'EXECUTOR' || entry.usageFormat !== 'RESPONSES'
        || entry.maxOutputTokens !== endpoint.maxOutputTokens || grant.limits.usageOverrunPolicy !== 'WARN_AND_CONTINUE'))
      || !Number.isSafeInteger(entry.maxInputTokens + entry.maxOutputTokens)
      || entry.maxInputTokens + entry.maxOutputTokens > entry.contextWindowTokens
      || entry.maxOutputTokens > grant.limits.maxOutputTokensPerRequest) throw new Error('TRIAL_TOKEN_PROVIDER_SCOPE_REJECTED')
  }
  return grant
}

export const extensionPayloadSchema = z.object({ protocol: z.literal('formal-joint-token-extension-v2'),
  approvalId: z.string().uuid(), requestId: z.string().uuid(), grantId: z.string().uuid(), grantDigest: digest,
  taskId: z.string(), runId: z.string(), attemptId: z.string(), authorityId: z.string(), keyId: z.string(),
  previousBudgetDigest: digest, pauseDigest: digest, limits: extensibleLimitsSchema,
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), decision: z.enum(['APPROVE', 'DENY']) }).strict()
export type BudgetExtensionPayload = z.infer<typeof extensionPayloadSchema>
export function verifyBudgetExtension(value: unknown, grant: TokenTrialGrant, now: number): BudgetExtensionPayload {
  const envelope = z.object({ payload: extensionPayloadSchema, signature: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(128) }).strict().parse(value)
  const payload = envelope.payload, authority = grant.extensionAuthority
  if (!authority.extensible || payload.grantId !== grant.grantId || payload.grantDigest !== sha256Canonical(grant)
    || payload.taskId !== grant.taskId || payload.runId !== grant.runId || payload.authorityId !== authority.authorityId
    || payload.keyId !== authority.keyId || Date.parse(payload.issuedAt) > now || Date.parse(payload.expiresAt) <= now
    || Date.parse(payload.expiresAt) > Date.parse(grant.expiresAt)
    || !verify(null, Buffer.from(canonicalJson(payload)), createPublicKey(authority.publicKeySpki), Buffer.from(envelope.signature, 'base64'))) {
    throw new Error('TRIAL_TOKEN_EXTENSION_SIGNATURE_OR_SCOPE_REJECTED')
  }
  return payload
}
