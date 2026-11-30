import { createHash, KeyObject } from 'node:crypto'
import { types } from 'node:util'
import type { ReviewerTrustRoot } from './independent-review-authority.js'

export type ReviewerDeploymentConfig = Readonly<{
  mode: 'TEST_ONLY' | 'PRODUCTION'
  trustRoot: ReviewerTrustRoot
  publicKeySha256: string
  reviewerPrincipal: string
  executorPrincipal: string
  custodyReference: string
  authenticatedChannelReference: string
  deploymentAcceptanceReference?: string
}>

/** Public material only. Never accepts or exports a private key. */
export function reviewerPublicKeyFingerprint(publicKey: KeyObject): string {
  if (types.isProxy(publicKey) || !(publicKey instanceof KeyObject) || publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') throw new Error('INVALID_REVIEWER_PUBLIC_KEY')
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex')
}

function requireData(value: unknown, allowed: readonly string[], required: readonly string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || types.isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('INVALID_DEPLOYMENT_DATA')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key))
    || required.some(key => !Object.hasOwn(descriptors, key))
    || Object.values(descriptors).some(descriptor => !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable)) throw new Error('INVALID_DEPLOYMENT_DATA')
}

/** Snapshot before validation/async use: getters, proxies, extra fields and
 * private material are rejected without invoking caller getters or toJSON. */
export function snapshotReviewerDeployment(config: ReviewerDeploymentConfig): ReviewerDeploymentConfig {
  const keys = ['mode', 'trustRoot', 'publicKeySha256', 'reviewerPrincipal', 'executorPrincipal', 'custodyReference', 'authenticatedChannelReference']
  requireData(config, [...keys, 'deploymentAcceptanceReference'], keys)
  requireData(config.trustRoot, ['reviewerId', 'keyId', 'publicKey'], ['reviewerId', 'keyId', 'publicKey'])
  for (const key of keys.filter(key => key !== 'trustRoot')) {
    if (typeof (config as unknown as Record<string, unknown>)[key] !== 'string') throw new Error('INVALID_DEPLOYMENT_DATA')
  }
  if (typeof config.trustRoot.reviewerId !== 'string' || typeof config.trustRoot.keyId !== 'string'
    || (Object.hasOwn(config, 'deploymentAcceptanceReference') && typeof config.deploymentAcceptanceReference !== 'string')) throw new Error('INVALID_DEPLOYMENT_DATA')
  return Object.freeze({ ...config, trustRoot: Object.freeze({ ...config.trustRoot }) })
}

/** Configuration references cannot prove Windows identity, ACLs or key custody.
 * No production evidence verifier has been deployed; PRODUCTION stays closed. */
export function assessReviewerDeployment(config: ReviewerDeploymentConfig) {
  const reasons: string[] = []
  const validReference = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/\\ -]{0,255}$/.test(value)
  try {
    config = snapshotReviewerDeployment(config)
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(config.trustRoot.reviewerId)
      || !/^[A-Za-z0-9_-]{1,128}$/.test(config.trustRoot.keyId)) reasons.push('INVALID_REVIEWER_IDENTITY')
    if (!/^[a-f0-9]{64}$/.test(config.publicKeySha256)
      || reviewerPublicKeyFingerprint(config.trustRoot.publicKey) !== config.publicKeySha256) reasons.push('TRUST_ANCHOR_MISMATCH')
    if (![config.reviewerPrincipal, config.executorPrincipal, config.custodyReference, config.authenticatedChannelReference].every(validReference)) {
      reasons.push('MISSING_DEPLOYMENT_REFERENCE')
    }
    if (config.reviewerPrincipal === config.executorPrincipal) reasons.push('SHARED_PRINCIPAL_NOT_ISOLATED')
    if (config.mode === 'TEST_ONLY') {
      if (!config.trustRoot.reviewerId.startsWith('test-') || !config.trustRoot.keyId.startsWith('test-')) reasons.push('TEST_IDENTITY_REQUIRED')
    } else if (config.mode === 'PRODUCTION') {
      if (config.trustRoot.reviewerId.startsWith('test-') || config.trustRoot.keyId.startsWith('test-')) reasons.push('TEST_IDENTITY_FORBIDDEN')
      reasons.push('REAL_DEPLOYMENT_ACCEPTANCE_NOT_VERIFIED')
    } else reasons.push('INVALID_DEPLOYMENT_MODE')
  } catch { reasons.push('INVALID_DEPLOYMENT_CONFIGURATION') }
  return Object.freeze({
    status: reasons.length === 0 ? 'TEST_CHANNEL_CONFIGURED' as const : 'BLOCKED' as const,
    reasons: Object.freeze(reasons),
    realIndependentReviewReady: 'NO' as const,
    keyIsolation: 'NOT_VERIFIED' as const,
    scopedCodingAuthorization: 'UNSUPPORTED' as const,
  })
}
