import { createPublicKey, randomUUID, sign, timingSafeEqual, type KeyObject } from 'node:crypto'
import { INTEGRATION_SCHEMA_VERSION, ReviewDecisionSchema, createReviewIdempotencyKey } from '../integration/supervisor-contract-v1/index.js'
import { canonicalJson } from '../integration/supervisor-contract-v1/semantics.js'
import { createLiveANodeTerminal, type LiveANodeTerminalIO } from './live-a-node-terminal.js'
import { liveADisplayDigest } from './live-a-local-consent.js'
import { validateExecutorReviewRequest, reviewSigningBytes,
  type ExecutorReviewRequest, type ReviewCommandPayload, type ReviewerTrustRoot, type SignedReviewCommand } from './independent-review-authority.js'

// Process-local ownership of the actual input handle, shared across reviewer instances.
// This does not coordinate other processes or unrelated terminal consumers.
const inputOwners = new WeakMap<LiveANodeTerminalIO['input'], object>()

/** Run ONLY in the independent reviewer security context. The Executor Host
 * never imports this module or receives its key. There is no default key,
 * environment loading, automatic approval, CLI --yes, or key generation.
 * Holding the pinned key plus explicit TTY confirmation is this minimal identity
 * root, not proof of OS-user separation in an arbitrary shared Node process. */
export function createIndependentReviewerTerminal(options: Readonly<{
  identity: ReviewerTrustRoot; privateKey: KeyObject; terminalIO: LiveANodeTerminalIO; clock?: () => Date
}>) {
  const identity = Object.freeze({ ...options.identity }), key = options.privateKey
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519' || identity.publicKey.type !== 'public'
    || identity.publicKey.asymmetricKeyType !== 'ed25519'
    || !timingSafeEqual(createPublicKey(key).export({ format: 'der', type: 'spki' }), identity.publicKey.export({ format: 'der', type: 'spki' }))) {
    throw new Error('INDEPENDENT_REVIEWER_IDENTITY_INVALID')
  }
  const clock = options.clock ?? (() => new Date()), io = options.terminalIO
  let busy = false
  const perform = async (value: ExecutorReviewRequest, signal: AbortSignal, revoke: boolean): Promise<SignedReviewCommand | undefined> => {
    if (busy || inputOwners.has(io.input)) return undefined
    const lease = {}, input = io.input
    inputOwners.set(input, lease)
    busy = true
    const controller = new AbortController(), abort = () => controller.abort()
    let port: ReturnType<typeof createLiveANodeTerminal> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      port = createLiveANodeTerminal(io, abort)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) return undefined
      const request = JSON.parse(canonicalJson(value)) as ExecutorReviewRequest
      validateExecutorReviewRequest(request)
      if (request.reviewerId !== identity.reviewerId || request.keyId !== identity.keyId) return undefined
      const now = clock().getTime(), expiry = Date.parse(request.expiresAt)
      if (!Number.isFinite(now) || now < Date.parse(request.createdAt) || now >= expiry) return undefined
      timer = setTimeout(abort, Math.max(1, expiry - now))
      const challenge = randomUUID(), actions = revoke ? ['REVOKE'] : ['APPROVE', 'REJECT']
      const disclosure = { request, monetaryHardCap: 'NOT_ENFORCED', remoteAbortMayStillBeBilled: true,
        independentReviewDoesNotReplaceExecutorConsent: true, finalCheckpointApproval: 'NOT_PERFORMED' }
      const text = `Independent Reviewer full Candidate disclosure (JSON escaped)\n${JSON.stringify(disclosure, null, 2).replace(/[^\x20-\x7e\n]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`
        + actions.map(action => `Type ${action}: REVIEW ${action} ${request.nonce} ${challenge}\n`).join('')
      if (await port.open(controller.signal) !== 'INTERACTIVE') return undefined
      const delivered = await port.present(text, controller.signal)
      if (delivered.kind !== 'DISPLAYED' || delivered.digest !== liveADisplayDigest(text) || delivered.utf8Bytes !== Buffer.byteLength(text)) return undefined
      const line = await port.read(controller.signal)
      if (line.kind !== 'LINE') return undefined
      const action = actions.find(action => line.line === `REVIEW ${action} ${request.nonce} ${challenge}`)
      if (!action || controller.signal.aborted || signal.aborted) return undefined
      const issuedAt = clock().toISOString()
      if (Date.parse(issuedAt) < Date.parse(request.createdAt) || Date.parse(issuedAt) >= expiry) return undefined
      const c = request.candidate, stage = c.planRevision === 0 ? 'EXECUTION_REVIEW' : 'REVISION_REVIEW'
      const decision = revoke ? undefined : ReviewDecisionSchema.parse({ schema_version: INTEGRATION_SCHEMA_VERSION,
        review_id: request.reviewId, request_id: c.approvalRequestId, task_id: c.handoff.task_id, run_id: c.binding.identity.run_id,
        revision_no: c.planRevision, review_stage: stage,
        idempotency_key: createReviewIdempotencyKey(c.handoff.task_id, c.binding.identity.run_id, c.planRevision, stage),
        decision: action === 'APPROVE' ? 'APPROVED' : 'REJECTED', summary: 'Independent key holder explicitly reviewed the disclosed Candidate.', decided_at: issuedAt })
      const payload: ReviewCommandPayload = { domain: request.domain, reviewerId: identity.reviewerId, keyId: identity.keyId,
        nonce: request.nonce, requestDigest: request.digest, candidateDigest: request.candidateDigest, sequence: revoke ? 2 : 1,
        action: revoke ? 'REVOKE' : 'DECISION', issuedAt, expiresAt: request.expiresAt, ...(decision ? { decision } : {}) }
      return Object.freeze({ payload: Object.freeze(payload), signature: sign(null, reviewSigningBytes(payload), key).toString('base64url') })
    } catch { return undefined }
    finally {
      try { clearTimeout(timer); signal.removeEventListener('abort', abort); port?.close() }
      finally { if (inputOwners.get(input) === lease) inputOwners.delete(input); busy = false }
    }
  }
  return Object.freeze({ review: (request: ExecutorReviewRequest, signal: AbortSignal) => perform(request, signal, false),
    revoke: (request: ExecutorReviewRequest, signal: AbortSignal) => perform(request, signal, true) })
}
