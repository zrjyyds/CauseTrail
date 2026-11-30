import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { it } from 'node:test'
import { assessReviewerDeployment, reviewerPublicKeyFingerprint, type ReviewerDeploymentConfig } from '../src/multi-agent/reviewer-deployment-config.js'
import { createReviewerTestProcessChannel, type ReviewerTestProcessTransport } from '../src/multi-agent/reviewer-deployment-channel.js'
import type { CandidateHandoff } from '../src/multi-agent/supervisor-handoff-bridge.js'

function configuration(): ReviewerDeploymentConfig {
  const { publicKey } = generateKeyPairSync('ed25519')
  return { mode: 'TEST_ONLY', trustRoot: { reviewerId: 'test-reviewer', keyId: 'test-key', publicKey },
    publicKeySha256: reviewerPublicKeyFingerprint(publicKey), reviewerPrincipal: 'test-reviewer-principal',
    executorPrincipal: 'test-executor-principal', custodyReference: 'test-memory-only', authenticatedChannelReference: 'test-stdio' }
}
const inert: ReviewerTestProcessTransport = { async sendRequest() {}, subscribe() { return () => {} } }

it('temporary test configuration remains unverified for real identity and scoped Coding', () => {
  const result = assessReviewerDeployment(configuration())
  assert.equal(result.status, 'TEST_CHANNEL_CONFIGURED')
  assert.equal(result.realIndependentReviewReady, 'NO')
  assert.equal(result.keyIsolation, 'NOT_VERIFIED')
  assert.equal(result.scopedCodingAuthorization, 'UNSUPPORTED')
})
it('fingerprint pins only Ed25519 public material', () => {
  const keys = generateKeyPairSync('ed25519')
  assert.throws(() => reviewerPublicKeyFingerprint(keys.privateKey), /INVALID_REVIEWER_PUBLIC_KEY/)
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
  assert.throws(() => reviewerPublicKeyFingerprint(rsa.publicKey), /INVALID_REVIEWER_PUBLIC_KEY/)
})
it('changed public fingerprint fails before channel subscription', () => {
  const config = { ...configuration(), publicKeySha256: '0'.repeat(64) }
  let subscribed = false
  assert.throws(() => createReviewerTestProcessChannel({ config, transport: { ...inert, subscribe() { subscribed = true; return () => {} } } }))
  assert.equal(subscribed, false)
  assert.ok(assessReviewerDeployment(config).reasons.includes('TRUST_ANCHOR_MISMATCH'))
})
it('missing deployment references and shared principal do not establish custody', () => {
  const config = configuration()
  assert.equal(assessReviewerDeployment({ ...config, custodyReference: '' }).status, 'BLOCKED')
  assert.ok(assessReviewerDeployment({ ...config, executorPrincipal: config.reviewerPrincipal }).reasons.includes('SHARED_PRINCIPAL_NOT_ISOLATED'))
})
it('non-test identity cannot enter the test process channel', () => {
  const config = configuration()
  assert.equal(assessReviewerDeployment({ ...config, trustRoot: { ...config.trustRoot, reviewerId: 'reviewer' } }).status, 'BLOCKED')
})
it('production references never substitute for independent deployment acceptance', () => {
  const config = configuration()
  const production: ReviewerDeploymentConfig = { ...config, mode: 'PRODUCTION', deploymentAcceptanceReference: 'claimed-accepted',
    trustRoot: { ...config.trustRoot, reviewerId: 'reviewer', keyId: 'key' } }
  assert.ok(assessReviewerDeployment(production).reasons.includes('REAL_DEPLOYMENT_ACCEPTANCE_NOT_VERIFIED'))
  assert.throws(() => createReviewerTestProcessChannel({ config: production, transport: inert }))
})
it('test identities are explicitly forbidden as production identities', () => {
  assert.ok(assessReviewerDeployment({ ...configuration(), mode: 'PRODUCTION' }).reasons.includes('TEST_IDENTITY_FORBIDDEN'))
})
it('unavailable process synchronously invalidates existing authority ports', () => {
  let handlers: Parameters<ReviewerTestProcessTransport['subscribe']>[0] | undefined
  let unsubscribed = 0, invalidated = 0
  const channel = createReviewerTestProcessChannel({ config: configuration(), transport: { ...inert,
    subscribe(h) { handlers = h; return () => { unsubscribed++ } } } })
  channel.reviewSource.subscribeInvalidation(() => { invalidated++ })
  handlers!.unavailable()
  assert.equal(channel.summary().closed, true)
  assert.equal(channel.reviewSource.lookupCurrent('anything'), undefined)
  assert.equal(invalidated, 1)
  channel.close()
  assert.equal(unsubscribed, 1)
})
it('malformed or unsolicited signature closes the channel without accepting a command', () => {
  let handlers: Parameters<ReviewerTestProcessTransport['subscribe']>[0] | undefined
  const channel = createReviewerTestProcessChannel({ config: configuration(), transport: { ...inert,
    subscribe(h) { handlers = h; return () => {} } } })
  handlers!.command({ payload: 'malformed', signature: 'not-a-signature' })
  handlers!.command({})
  assert.deepEqual(channel.summary(), { protocol: 'FROZEN_V1_TRIAL_ONLY', mode: 'TEST_ONLY', closed: true,
    deliveredRequests: 0, receivedCommands: 1, acceptedCommands: 0, realIndependentReviewReady: 'NO',
    keyIsolation: 'NOT_VERIFIED', scopedCodingAuthorization: 'UNSUPPORTED' })
})
it('subscription failure produces a closed authority without leaking transport errors', () => {
  const channel = createReviewerTestProcessChannel({ config: configuration(), transport: { ...inert,
    subscribe() { throw new Error('TEST_SECRET_NOT_TO_LOG') } } })
  assert.equal(channel.summary().closed, true)
  assert.ok(!JSON.stringify(channel.summary()).includes('TEST_SECRET_NOT_TO_LOG'))
})
it('synchronous channel loss during subscription still releases the subscription', () => {
  let unsubscribed = 0
  const channel = createReviewerTestProcessChannel({ config: configuration(), transport: { ...inert,
    subscribe(h) { h.unavailable(); return () => { unsubscribed++ } } } })
  assert.equal(channel.summary().closed, true)
  assert.equal(unsubscribed, 1)
})
it('unknown ready flags and private material are rejected as configuration fields', () => {
  for (const extra of [{ reviewerReady: true }, { privateKey: 'TEST_ONLY_PRIVATE_MARKER' }]) {
    assert.equal(assessReviewerDeployment({ ...configuration(), ...extra }).status, 'BLOCKED')
  }
  const config = configuration()
  const trustRoot = { ...config.trustRoot, privateKey: 'TEST_ONLY_PRIVATE_MARKER' }
  assert.equal(assessReviewerDeployment({ ...config, trustRoot }).status, 'BLOCKED')
})
it('configuration getters and proxies are rejected without running their code', () => {
  let reads = 0
  const config = configuration()
  Object.defineProperty(config, 'mode', { enumerable: true, get() { reads++; return 'TEST_ONLY' } })
  assert.equal(assessReviewerDeployment(config).status, 'BLOCKED')
  assert.equal(reads, 0)
  const proxy = new Proxy(configuration(), { get() { reads++; throw new Error('SHOULD_NOT_RUN') } })
  assert.equal(assessReviewerDeployment(proxy).status, 'BLOCKED')
  assert.equal(reads, 0)
})
it('channel pins a data snapshot before later caller config mutation', async () => {
  const config = configuration()
  const abort = new AbortController()
  let requestReviewer: string | undefined
  const channel = createReviewerTestProcessChannel({ config, transport: { ...inert,
    async sendRequest(request) { requestReviewer = request.reviewerId; abort.abort() } } })
  Object.assign(config.trustRoot, { reviewerId: 'test-mutated', publicKey: generateKeyPairSync('ed25519').publicKey })
  // A minimal candidate exercises request pinning only, not Handoff admission.
  await channel.reviewSource.request({} as CandidateHandoff, abort.signal)
  assert.equal(requestReviewer, 'test-reviewer')
  channel.close()
})
it('oversized, accessor, cyclic and proxy command frames close without evaluating hooks', () => {
  let reads = 0
  const accessor = Object.defineProperty({}, 'payload', { enumerable: true, get() { reads++; return {} } })
  const toJSON = { toJSON() { reads++; return {} } }
  const cycle: Record<string, unknown> = {}; cycle.self = cycle
  const proxy = new Proxy({}, { get() { reads++; throw new Error('SHOULD_NOT_RUN') } })
  for (const frame of [{ payload: 'x'.repeat(65_537) }, accessor, toJSON, cycle, proxy]) {
    let handlers: Parameters<ReviewerTestProcessTransport['subscribe']>[0] | undefined
    const channel = createReviewerTestProcessChannel({ config: configuration(), transport: { ...inert,
      subscribe(h) { handlers = h; return () => {} } } })
    handlers!.command(frame)
    assert.equal(channel.summary().closed, true)
    assert.equal(channel.summary().acceptedCommands, 0)
  }
  assert.equal(reads, 0)
})
