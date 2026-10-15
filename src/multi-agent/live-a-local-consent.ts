import { createHash } from 'node:crypto'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { LiveAIntentDisclosure } from './live-a-transport-admission.js'
import type { LiveAUserApproval, LiveAUserAuthorizationSource } from './live-a-user-authorization.js'
import { abortable, requireResponse as requireCondition, ResponseGuardError } from './response-body-guard.js'

export type LiveATerminalPort = Readonly<{
  open: (signal: AbortSignal) => Promise<'INTERACTIVE' | 'NON_INTERACTIVE'>
  present: (text: string, signal: AbortSignal) => Promise<Readonly<{ kind: 'DISPLAYED'; digest: string; utf8Bytes: number }> | Readonly<{ kind: 'FAILED' | 'TRUNCATED' }>>
  read: (signal: AbortSignal) => Promise<Readonly<{ kind: 'LINE'; line: string }> | Readonly<{ kind: 'EOF' | 'CANCEL' }>>
  close: () => void | Promise<void>
}>
export type LocalConsentState = 'PREPARED' | 'DISPLAYED' | 'APPROVED' | 'CONSUMED' | 'CANCELLED' | 'EXPIRED' | 'REVOKED'
export const liveADisplayDigest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

export function validateLiveADisclosure(disclosure: LiveAIntentDisclosure): void {
  const { intentDigest, ...fields } = disclosure.intent
  const body = JSON.parse(disclosure.exactRequestBody) as Record<string, unknown>
  requireCondition(sha256Canonical(fields) === intentDigest
    && liveADisplayDigest(disclosure.exactRequestBody) === disclosure.intent.requestPayloadDigest
    && sha256Canonical(body) === disclosure.intent.requestConstraintsDigest
    && sha256Canonical(body.input) === disclosure.intent.completePromptDigest
    && sha256Canonical(disclosure.completePrompt) === disclosure.intent.completePromptDigest
    && disclosure.authorizationExpiry === disclosure.intent.absoluteDeadline, 'LIVE_A_DISCLOSURE_INVALID')
}

/** A reversible ASCII view. Display escaping never changes the frozen HTTP bytes. */
export function renderLiveADisclosure(disclosure: LiveAIntentDisclosure, challenge: string): string {
  validateLiveADisclosure(disclosure)
  requireCondition(/^[A-Za-z0-9_-]{16,128}$/.test(challenge), 'LIVE_A_CHALLENGE_INVALID')
  const view = JSON.stringify(disclosure, null, 2).replace(/[^\x20-\x7e\n]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return `LIVE-A exact request disclosure (JSON escaped view; no truncation)\n${view}\n`
    + `Confirm once: APPROVE LIVE-A ${disclosure.intent.intentId} ${challenge}\n`
}

/** Trusted controller, held only by the composition root. Injected events do not prove a real TTY. */
export function createLiveALocalConsent(dependencies: Readonly<{
  terminal: LiveATerminalPort; entropy: () => string; clock: () => Date
}>) {
  const port = dependencies.terminal
  requireCondition(port && ['open', 'present', 'read', 'close'].every(key => typeof port[key as keyof LiveATerminalPort] === 'function')
    && typeof dependencies.entropy === 'function' && typeof dependencies.clock === 'function', 'LIVE_A_DEPENDENCIES_REQUIRED')
  const open = port.open.bind(port), present = port.present.bind(port), read = port.read.bind(port), close = port.close.bind(port)
  const entropy = dependencies.entropy, clock = dependencies.clock
  const controller = new AbortController(), listeners = new Set<() => void>()
  let disclosure: LiveAIntentDisclosure | undefined, approval: LiveAUserApproval | undefined
  let state: LocalConsentState = 'PREPARED', generation = 1, attempted = false, sealed = false, closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const closeOnce = () => {
    if (closed) return
    // This marks the close request, not completion of underlying terminal cleanup.
    closed = true
    try { void Promise.resolve(close()).then(undefined, () => undefined) }
    catch { /* Synchronous close/normalization failures cannot restore authority. */ }
  }
  const terminal = () => ['CANCELLED', 'EXPIRED', 'REVOKED'].includes(state)
  const now = () => { const value = clock().getTime(); requireCondition(Number.isFinite(value), 'LIVE_A_CLOCK_INVALID'); return value }
  const live = () => !sealed && !terminal() && !!disclosure && now() < Date.parse(disclosure.authorizationExpiry)
  const enoughTime = () => !!disclosure && Date.parse(disclosure.authorizationExpiry) - now() >= disclosure.intent.httpTimeoutMs
  const end = (reason: 'CANCELLED' | 'EXPIRED' | 'REVOKED', notify = true) => {
    if (terminal()) return
    state = reason; generation++; clearTimeout(timer)
    if (approval) approval = Object.freeze({ ...approval, approvalState: 'REVOKED', authorizationGeneration: generation })
    if (notify) {
      controller.abort(new ResponseGuardError('LIVE_A_INTERACTION_TERMINATED'))
      const pending = [...listeners]
      listeners.clear()
      closeOnce()
      for (const listener of pending) { try { listener() } catch { /* Terminal state survives subscriber errors. */ } }
    }
  }
  const seal = () => {
    sealed = true; clearTimeout(timer); listeners.clear()
    closeOnce()
  }
  const source: LiveAUserAuthorizationSource = Object.freeze({
    readCurrent: (id: string) => disclosure?.intent.intentId === id ? approval : undefined,
    consume: (expected: LiveAUserApproval): boolean => {
      // No subscriber calls or asynchronous work in this linearization boundary.
      if (sealed || terminal() || state !== 'APPROVED' || !approval) return false
      if (!live() || !enoughTime()) { end('EXPIRED', false); return false }
      if (approval.consumedState !== 'UNUSED'
        || sha256Canonical(expected) !== sha256Canonical(approval)) return false
      approval = Object.freeze({ ...approval, consumedState: 'CONSUMED' })
      state = 'CONSUMED'
      return true
    },
    subscribe: (id: string, changed: () => void) => {
      requireCondition(disclosure?.intent.intentId === id && !sealed && !terminal(), 'LIVE_A_AUTHORITY_UNAVAILABLE')
      listeners.add(changed)
      return () => { listeners.delete(changed) }
    },
  })
  return Object.freeze({ source,
    register(value: LiveAIntentDisclosure): void {
      requireCondition(!disclosure && !sealed && !terminal(), 'LIVE_A_SESSION_ALREADY_USED')
      validateLiveADisclosure(value)
      // Snapshot trusted display data so later caller mutation cannot change the challenge binding.
      disclosure = Object.freeze({ ...value, intent: Object.freeze({ ...value.intent, allowedTools: Object.freeze([]) as readonly [] }),
        completePrompt: Object.freeze(value.completePrompt.map(message => Object.freeze({ ...message }))) })
      requireCondition(live(), 'LIVE_A_INTENT_EXPIRED')
      timer = setTimeout(() => end('EXPIRED'), Date.parse(value.authorizationExpiry) - now())
      timer.unref()
    },
    async confirm(): Promise<boolean> {
      if (attempted || !live()) { end('CANCELLED'); seal(); return false }
      attempted = true
      try {
        requireCondition(await abortable(controller.signal, () => open(controller.signal)) === 'INTERACTIVE', 'LIVE_A_INTERACTIVE_REQUIRED')
        requireCondition(live(), 'LIVE_A_INTENT_EXPIRED')
        const challenge = entropy(), text = renderLiveADisclosure(disclosure!, challenge)
        const receipt = await abortable(controller.signal, () => present(text, controller.signal))
        const displayed = receipt.kind === 'DISPLAYED' && receipt.digest === liveADisplayDigest(text)
          && receipt.utf8Bytes === Buffer.byteLength(text, 'utf8')
        requireCondition(live() && displayed, 'LIVE_A_DISPLAY_INCOMPLETE')
        state = 'DISPLAYED'
        const event = await abortable(controller.signal, () => read(controller.signal))
        const line = event.kind === 'LINE' ? event.line : undefined
        requireCondition(live() && line === `APPROVE LIVE-A ${disclosure!.intent.intentId} ${challenge}`, 'LIVE_A_CONFIRMATION_REJECTED')
        requireCondition(enoughTime(), 'LIVE_A_CONFIRMATION_TIME_INSUFFICIENT')
        const intent = disclosure!.intent
        approval = Object.freeze({ authorizationId: `approval-${sha256Canonical([intent.intentId, challenge]).slice(0, 48)}`,
          intentId: intent.intentId, taskId: intent.taskId, runId: intent.runId, intentDigest: intent.intentDigest,
          authorizationGeneration: generation, approvalState: 'APPROVED', approvedScope: intent.intentDigest,
          approvedAt: new Date(now()).toISOString(), expiresAt: disclosure!.authorizationExpiry, consumedState: 'UNUSED' })
        state = 'APPROVED'
        return true
      } catch { end('CANCELLED'); seal(); return false }
    },
    assertCurrent(consumed: boolean): void {
      requireCondition(live() && state === (consumed ? 'CONSUMED' : 'APPROVED') && approval
        && (consumed || enoughTime())
        && approval.authorizationGeneration === generation
        && approval.consumedState === (consumed ? 'CONSUMED' : 'UNUSED'), 'LIVE_A_AUTHORITY_UNAVAILABLE')
    },
    revoke: () => { end('REVOKED'); seal() },
    cancel: () => { end('CANCELLED'); seal() },
    seal,
    snapshot: () => Object.freeze({ state, generation, consumed: approval?.consumedState === 'CONSUMED',
      listenerCount: listeners.size, closed }),
  })
}
