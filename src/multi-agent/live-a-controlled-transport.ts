import type { LiveAIntentDisclosure } from './live-a-transport-admission.js'
import { validateLiveADisclosure } from './live-a-local-consent.js'
import { requireResponse as requireCondition } from './response-body-guard.js'

export type LiveATransportBinding = Readonly<{
  scope: object; disclosure: LiveAIntentDisclosure; signal: AbortSignal
  assertCredential: () => void; assertDispatch: () => void
}>

/** No defaults, response reads, authority consumption, budget issuance, or retries. */
export function createLiveAControlledTransport(dependencies: Readonly<{
  scope: object; binding: () => LiveATransportBinding; clock: () => Date
  fetchImpl: typeof fetch; readCredential: (reference: string) => string | undefined
}>) {
  requireCondition(dependencies.scope && ['binding', 'clock', 'fetchImpl', 'readCredential'].every(
    key => typeof dependencies[key as keyof typeof dependencies] === 'function'), 'LIVE_A_DEPENDENCIES_REQUIRED')
  const { scope, binding, clock, fetchImpl, readCredential } = dependencies
  let credential: string | undefined, resolved = false, resolving = false, closed = false
  let controlledCalls = 0, nativeFetchInvoked = false
  const current = () => {
    requireCondition(!closed, 'LIVE_A_TRANSPORT_CLOSED')
    const value = binding()
    requireCondition(value.scope === scope && !value.signal.aborted, 'LIVE_A_SESSION_MISMATCH')
    validateLiveADisclosure(value.disclosure)
    const intent = value.disclosure.intent, now = clock().getTime()
    requireCondition(Number.isFinite(now) && now < Date.parse(intent.absoluteDeadline)
      && intent.stage === 'LIVE-A' && intent.role === 'supervisor' && intent.providerType === 'openai-responses'
      && intent.model === 'gpt-6.1-sol' && intent.url === 'https://yunbay.xyz/v1/responses' && intent.method === 'POST'
      && intent.credentialRef === 'env:MINICODE_SUPERVISOR_API_KEY' && intent.maxPhysicalSends === 1
      && intent.maxLogicalRequests === 1 && intent.maxOutputTokens === 2048 && intent.maxInputTokens === 16000
      && intent.httpTimeoutMs === 20000 && intent.allowedTools.length === 0
      && intent.httpRetries === 0 && intent.taskRetries === 0, 'LIVE_A_TRANSPORT_BINDING_INVALID')
    return value
  }
  const resolve = (reference: string): string | undefined => {
    try {
      const value = current()
      value.assertCredential()
      requireCondition(reference === 'env:MINICODE_SUPERVISOR_API_KEY' && !resolved && !resolving && !nativeFetchInvoked,
        'LIVE_A_CREDENTIAL_REJECTED')
      resolving = true; resolved = true
      const raw = readCredential(reference)
      const candidate = typeof raw === 'string' ? raw.trim() : undefined
      // Authority may have been revoked synchronously by a trusted dependency.
      current().assertCredential()
      requireCondition(candidate && !/[\x00-\x20\x7f]/.test(candidate), 'LIVE_A_CREDENTIAL_UNAVAILABLE')
      credential = candidate
      return credential
    } catch { throw new Error('LIVE_A_CREDENTIAL_UNAVAILABLE') }
    finally { resolving = false }
  }
  const dispatch: typeof fetch = (url, init) => {
    controlledCalls++
    requireCondition(controlledCalls === 1 && !nativeFetchInvoked, 'LIVE_A_TRANSPORT_ALREADY_USED')
    const value = current(), intent = value.disclosure.intent
    value.assertDispatch()
    const signal = init?.signal
    requireCondition(typeof url === 'string' && url === intent.url && init?.method === 'POST' && init.redirect === 'error'
      && init.body === value.disclosure.exactRequestBody && signal && !signal.aborted,
      'LIVE_A_TRANSPORT_REQUEST_REJECTED')
    const headers = new Headers(init.headers)
    let count = 0
    headers.forEach(() => { count++ })
    requireCondition(credential && count === 2 && headers.get('authorization') === `Bearer ${credential}`
      && headers.get('content-type') === 'application/json', 'LIVE_A_TRANSPORT_HEADERS_REJECTED')
    // Headers/RequestInit can invoke getters or iterators. Recheck after inspecting them.
    const final = current()
    final.assertDispatch()
    requireCondition(final.disclosure === value.disclosure && controlledCalls === 1 && !signal.aborted,
      'LIVE_A_TRANSPORT_REQUEST_REJECTED')
    // No await: retain synchronous throws as synchronous throws, and never unlock.
    nativeFetchInvoked = true
    return fetchImpl(intent.url, { method: 'POST', body: value.disclosure.exactRequestBody,
      redirect: 'error', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, signal })
  }
  return Object.freeze({ dispatch, resolve,
    clearCredential: () => { credential = undefined },
    dispose: () => { closed = true; credential = undefined },
    snapshot: () => Object.freeze({ controlledCalls, nativeFetchInvoked, closed }),
  })
}
