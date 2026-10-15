/** Display data is not authority. The owning host keeps the corresponding record private. */
export type LiveAIntent = Readonly<{
  intentId: string; taskId: string; runId: string; stage: 'LIVE-A'; role: 'supervisor'
  providerType: 'openai-responses'; model: 'gpt-6.1-sol'; method: 'POST'; url: string; credentialRef: string
  completePromptDigest: string; requestPayloadDigest: string; requestConstraintsDigest: string
  budgetGrantId: string; budgetGrantDigest: string; maxLogicalRequests: 1; maxPhysicalSends: 1
  maxInputTokens: 16000; maxOutputTokens: 2048; httpTimeoutMs: 20000; httpRetries: 0; taskRetries: 0
  allowedTools: readonly []; absoluteDeadline: string; authorizationGeneration: number; intentDigest: string
}>

export type LiveAUserApproval = Readonly<{
  authorizationId: string; intentId: string; taskId: string; runId: string; intentDigest: string
  authorizationGeneration: number; approvalState: 'APPROVED' | 'REVOKED'
  approvedScope: string; approvedAt: string; expiresAt: string; consumedState: 'UNUSED' | 'CONSUMED'
}>

/** Trusted host dependency, never accepted as an activation argument or ordinary configuration.
 * readCurrent must be synchronous, pure and authoritative (not a remote cached lookup).
 * consume must synchronously compare every expected field and irreversibly transition UNUSED
 * to CONSUMED exactly once. It must not call user code, yield, or return a Promise.
 * Revocation/replacement must change generation and synchronously notify subscribers.
 * Expiry/revocation are terminal even after clock rollback; never restore a consumed record.
 * Successful consume is observed by readCurrent before returning; it does not notify subscribers
 * inside consume (notification is reserved for external revocation/replacement).
 * subscribe returns an idempotent disposer; callbacks carry no approval objects or secrets.
 * This contract does not defend against malicious code running inside the trusted host.
 */
export interface LiveAUserAuthorizationSource {
  readCurrent(intentId: string): LiveAUserApproval | undefined
  consume(expected: LiveAUserApproval): boolean
  subscribe(intentId: string, changed: () => void): () => void
}
