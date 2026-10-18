import { randomUUID, verify, type KeyObject } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { ReviewDecisionSchema, createReviewIdempotencyKey, type ReviewDecision } from '../integration/supervisor-contract-v1/index.js'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { EXECUTOR_TRIAL_POLICY } from './controlled-executor-runner.js'
import { abortable } from './response-body-guard.js'
import type { CandidateHandoff } from './supervisor-handoff-bridge.js'
import type { IndependentExecutorReview, IndependentExecutorReviewSource } from './trusted-executor-host.js'

export const REVIEW_SIGNATURE_DOMAIN = 'MINICODE_EXECUTOR_INDEPENDENT_REVIEW_V1' as const
export type ReviewerTrustRoot = Readonly<{ reviewerId: string; keyId: string; publicKey: KeyObject }>
export type ExecutorReviewRequest = Readonly<{
  domain: typeof REVIEW_SIGNATURE_DOMAIN; reviewerId: string; keyId: string
  nonce: string; reviewId: string; candidate: CandidateHandoff; candidateDigest: string
  policy: typeof EXECUTOR_TRIAL_POLICY; createdAt: string; expiresAt: string; digest: string
}>
const payloadSchema = z.object({
  domain: z.literal(REVIEW_SIGNATURE_DOMAIN), reviewerId: z.string().min(1).max(128), keyId: z.string().min(1).max(128),
  nonce: z.string().uuid(), requestDigest: z.string().regex(/^[a-f0-9]{64}$/), candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
  sequence: z.number().int().min(1).max(2), action: z.enum(['DECISION', 'REVOKE']),
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), decision: ReviewDecisionSchema.optional(),
}).strict()
export type ReviewCommandPayload = z.infer<typeof payloadSchema>
export type SignedReviewCommand = Readonly<{ payload: ReviewCommandPayload; signature: string }>
const commandSchema = z.object({ payload: payloadSchema, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).strict()
function requireReview(value: unknown): asserts value { if (!value) throw new Error('INDEPENDENT_REVIEW_REJECTED') }
function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze); Object.freeze(value)
  }
  return value
}
export function reviewSigningBytes(payload: ReviewCommandPayload): Buffer {
  return Buffer.from(canonicalJson(payload), 'utf8')
}
/** Reused by the separate reviewer process. No private key or approval is created here. */
export function validateExecutorReviewRequest(value: ExecutorReviewRequest): void {
  const { digest, ...fields } = value
  requireReview(value.domain === REVIEW_SIGNATURE_DOMAIN && value.reviewId === `independent-review-${value.nonce}`
    && sha256Canonical(fields) === digest && sha256Canonical(value.candidate) === value.candidateDigest
    && canonicalJson(value.policy) === canonicalJson(EXECUTOR_TRIAL_POLICY)
    && Number.isFinite(Date.parse(value.createdAt)) && Date.parse(value.expiresAt) > Date.parse(value.createdAt)
    && Date.parse(value.expiresAt) - Date.parse(value.createdAt) <= EXECUTOR_TRIAL_POLICY.deadlineMs)
}

/** One trial, one Candidate, one in-process authoritative state owner.
 * Only this owner acknowledges signed commands. Revocation takes effect before
 * submit returns; a remote cache/file watcher is NOT an equivalent authority.
 * The embedding control owner must invalidate on loss of its reviewer channel.
 * No production key, identity, transport or test signer is installed by default. */
export function createIndependentReviewAuthority(options: Readonly<{
  trustRoot?: ReviewerTrustRoot
  deliverRequest?: (request: ExecutorReviewRequest, signal: AbortSignal) => Promise<void>
  clock?: () => Date
}>) {
  const clock = options.clock ?? (() => new Date()), deliver = options.deliverRequest
  const configured = options.trustRoot
  const root = configured ? Object.freeze({ reviewerId: configured.reviewerId, keyId: configured.keyId, publicKey: configured.publicKey }) : undefined
  const ready = !!root && !!deliver && /^[A-Za-z0-9_-]{1,128}$/.test(root.reviewerId)
    && /^[A-Za-z0-9_-]{1,128}$/.test(root.keyId) && root.publicKey.type === 'public' && root.publicKey.asymmetricKeyType === 'ed25519'
  const session = randomUUID(), listeners = new Set<() => void>()
  let request: ExecutorReviewRequest | undefined, record: IndependentExecutorReview | undefined
  let failed = !ready, sequence = 0, generation = 0, terminal = false
  let elapsedExpiry = Infinity, expiryTimer: ReturnType<typeof setTimeout> | undefined
  let resolveRequest: ((ref: string | undefined) => void) | undefined
  const invalidate = () => {
    if (failed) return
    failed = true; terminal = true; generation++; record = undefined
    clearTimeout(expiryTimer)
    resolveRequest?.(undefined); resolveRequest = undefined
    for (const listener of [...listeners]) { try { listener() } catch { /* Other owners must still be notified. */ } }
    listeners.clear()
  }
  // Explicit owner transition. Once observed expired (or time is unreadable),
  // failed/generation are committed before any subscriber runs and never reset.
  const advanceExpiry = () => {
    if (failed || !request) return
    try {
      const now = clock().getTime(), elapsed = performance.now()
      const expiry = Date.parse(record?.value.expiresAt ?? request.expiresAt)
      if (!Number.isFinite(now) || !Number.isFinite(elapsed) || !Number.isFinite(expiry)
        || now >= expiry || elapsed >= elapsedExpiry) invalidate()
    } catch { invalidate() }
  }
  const submit = (input: unknown): boolean => {
    try {
      advanceExpiry()
      requireReview(!failed && root && request && !terminal)
      const command = commandSchema.parse(input), p = command.payload, now = clock().getTime()
      const signature = Buffer.from(command.signature, 'base64url')
      requireReview(signature.length === 64 && signature.toString('base64url') === command.signature)
      requireReview(Number.isFinite(now) && performance.now() < elapsedExpiry && p.reviewerId === root.reviewerId && p.keyId === root.keyId
        && p.nonce === request.nonce && p.domain === request.domain && p.requestDigest === request.digest
        && p.candidateDigest === request.candidateDigest && p.sequence === sequence + 1
        && Date.parse(p.issuedAt) >= Date.parse(request.createdAt) && Date.parse(p.issuedAt) <= now
        && Date.parse(p.expiresAt) > now && Date.parse(p.expiresAt) <= Date.parse(request.expiresAt)
        && Date.parse(p.issuedAt) < Date.parse(p.expiresAt)
        && verify(null, reviewSigningBytes(p), root.publicKey, signature))
      if (p.action === 'REVOKE') {
        requireReview(!p.decision)
        sequence = p.sequence; invalidate(); return true
      }
      requireReview(sequence === 0 && p.sequence === 1 && p.decision)
      const d = p.decision, c = request.candidate, stage = c.planRevision === 0 ? 'EXECUTION_REVIEW' : 'REVISION_REVIEW'
      // The formal Schema and Handoff admission remain the ultimate authority.
      requireReview(['APPROVED', 'REJECTED'].includes(d.decision) && d.review_id === request.reviewId
        && d.task_id === c.handoff.task_id && d.run_id === c.binding.identity.run_id
        && d.revision_no === c.planRevision && d.request_id === c.approvalRequestId && d.review_stage === stage
        && d.idempotency_key === createReviewIdempotencyKey(d.task_id, d.run_id, c.planRevision, stage)
        && d.decided_at === p.issuedAt)
      sequence = p.sequence; generation++
      // Shorter signed expiry may only reduce the original monotonic trial lease.
      elapsedExpiry = Math.min(elapsedExpiry, performance.now() + Date.parse(p.expiresAt) - now)
      clearTimeout(expiryTimer); expiryTimer = setTimeout(invalidate, Math.max(1, elapsedExpiry - performance.now())); expiryTimer.unref()
      record = freeze({ candidateDigest: request.candidateDigest, generation: `${session}:${generation}`,
        value: { decision: d as ReviewDecision, expiresAt: p.expiresAt } })
      terminal = d.decision === 'REJECTED'
      resolveRequest?.(request.reviewId); resolveRequest = undefined
      return true
    } catch { invalidate(); return false }
  }
  // Inspection port only: readCurrent neither samples time nor advances state.
  // It must not be supplied to Host as an authorization source.
  const source = Object.freeze({
    async request(candidate: CandidateHandoff, signal: AbortSignal): Promise<string | undefined> {
      if (failed || request || signal.aborted) return undefined
      let now: number
      try { now = clock().getTime() } catch { invalidate(); return undefined }
      if (!Number.isFinite(now)) { invalidate(); return undefined }
      const nonce = randomUUID(), copy = JSON.parse(canonicalJson(candidate)) as CandidateHandoff
      const fields = { domain: REVIEW_SIGNATURE_DOMAIN, reviewerId: root!.reviewerId, keyId: root!.keyId,
        nonce, reviewId: `independent-review-${nonce}`, candidate: copy, candidateDigest: sha256Canonical(copy), policy: EXECUTOR_TRIAL_POLICY,
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + EXECUTOR_TRIAL_POLICY.deadlineMs).toISOString() }
      request = freeze({ ...fields, digest: sha256Canonical(fields) })
      elapsedExpiry = performance.now() + EXECUTOR_TRIAL_POLICY.deadlineMs
      expiryTimer = setTimeout(invalidate, EXECUTOR_TRIAL_POLICY.deadlineMs); expiryTimer.unref()
      const pending = new Promise<string | undefined>(resolve => { resolveRequest = resolve })
      const cancelled = () => invalidate()
      signal.addEventListener('abort', cancelled, { once: true })
      try {
        signal.throwIfAborted()
        // Attach rejection handling even when the peer ignores Abort or resolves late.
        void Promise.resolve().then(() => { signal.throwIfAborted(); return deliver!(request!, signal) }).catch(invalidate)
        return await abortable(signal, () => pending)
      } catch { invalidate(); return undefined }
      finally { signal.removeEventListener('abort', cancelled) }
    },
    readCurrent(ref: string): IndependentExecutorReview | undefined {
      return !failed && ref === request?.reviewId ? record : undefined
    },
    subscribeInvalidation(listener: () => void) {
      if (failed) { listener(); return () => {} }
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  // The authorization port always advances synchronously before a pure read.
  // No await/yield or caller-selected expiry flag exists between these phases.
  const lookupCurrent = (ref: string) => { advanceExpiry(); return source.readCurrent(ref) }
  const reviewSource: IndependentExecutorReviewSource = Object.freeze({
    request: source.request, lookupCurrent, readCurrent: source.readCurrent, subscribeInvalidation: source.subscribeInvalidation,
  })
  // Host receives only reviewSource. Command ingress and inspection stay with
  // the control owner; neither port has the reviewer's signing key.
  return Object.freeze({ source, reviewSource, advanceExpiry, lookupCurrent, submit, invalidate, close: invalidate })
}
