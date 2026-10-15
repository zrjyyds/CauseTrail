import { createAuthorizedLiveAHost, type LiveAIntentDisclosure, type LiveAResult } from './live-a-transport-admission.js'
import { createLiveALocalConsent, type LiveATerminalPort } from './live-a-local-consent.js'
import { createLiveAControlledTransport } from './live-a-controlled-transport.js'
import { requireResponse as requireCondition } from './response-body-guard.js'

export type LiveAHostPorts = Readonly<{
  terminal: LiveATerminalPort; entropy: () => string
  time: Readonly<{ wallTime: () => number; monotonicTime: () => number }>
  fetchImpl: typeof fetch; readCredential: (reference: string) => string | undefined
}>
type SessionState = 'NEW' | 'CONFIRMING' | 'APPROVED' | 'RUNNING' | 'FINISHED' | 'TERMINATED' | 'DISPOSED'
const blocked = (): LiveAResult => Object.freeze({ status: 'BLOCKED', code: 'NETWORK_DISABLED', network: 'NETWORK_DISABLED', planningValidated: false })

/** The only governed composition. All ports are trusted injections, never CLI/JSON approval.
 * There is deliberately no OS terminal, environment reader, native Fetch or bootstrap here.
 * It confines dependency ownership; it is not a sandbox against arbitrary local JavaScript.
 */
export function createLiveAHostComposition(ports: LiveAHostPorts) {
  const keys = ['terminal', 'entropy', 'time', 'fetchImpl', 'readCredential']
  requireCondition(ports && Object.keys(ports).length === keys.length && keys.every(key => Object.hasOwn(ports, key))
    && typeof ports.entropy === 'function' && typeof ports.fetchImpl === 'function' && typeof ports.readCredential === 'function'
    && ports.time && typeof ports.time.wallTime === 'function' && typeof ports.time.monotonicTime === 'function', 'LIVE_A_DEPENDENCIES_REQUIRED')
  const monotonic = ports.time.monotonicTime.bind(ports.time)
  const wall = ports.time.wallTime(), origin = monotonic()
  requireCondition(Number.isFinite(wall) && Number.isFinite(origin) && Number.isFinite(new Date(wall).getTime()), 'LIVE_A_CLOCK_INVALID')
  let last = origin
  const clock = () => {
    const value = monotonic()
    requireCondition(Number.isFinite(value) && value >= last, 'LIVE_A_CLOCK_INVALID')
    last = value
    const result = new Date(wall + value - origin)
    requireCondition(Number.isFinite(result.getTime()), 'LIVE_A_CLOCK_INVALID')
    return result
  }
  const scope = Object.freeze({}), controller = new AbortController()
  const consent = createLiveALocalConsent({ terminal: ports.terminal, entropy: ports.entropy, clock })
  let state: SessionState = 'NEW', disclosure: LiveAIntentDisclosure | undefined
  const transport = createLiveAControlledTransport({ scope, clock, fetchImpl: ports.fetchImpl, readCredential: ports.readCredential,
    binding: () => {
      requireCondition(state === 'RUNNING' && disclosure && !controller.signal.aborted, 'LIVE_A_SESSION_INACTIVE')
      return { scope, disclosure, signal: controller.signal,
        assertCredential: () => { consent.assertCurrent(false); host.assertLiveACredentialAccess(disclosure!.intent) },
        assertDispatch: () => { consent.assertCurrent(true); host.assertConsumedLiveADispatch(disclosure!.intent) } }
    } })
  const host = createAuthorizedLiveAHost({ dispatchFetch: transport.dispatch, credentialResolver: transport.resolve,
    authorizationSource: consent.source, clock })
  const stop = (dispose: boolean) => {
    if (state === 'DISPOSED') return
    state = dispose ? 'DISPOSED' : 'TERMINATED'
    controller.abort()
    consent.cancel()
    if (disclosure) host.revoke(disclosure.intent)
    transport.dispose()
  }
  return Object.freeze({
    async prepareAndConfirm(): Promise<Readonly<{ status: 'APPROVED' | 'BLOCKED'; disclosure?: LiveAIntentDisclosure }>> {
      if (state !== 'NEW') return Object.freeze({ status: 'BLOCKED' })
      state = 'CONFIRMING'
      try {
        const intent = host.prepareLiveAIntent()
        disclosure = host.describeLiveAIntent(intent)
        consent.register(disclosure)
        if (!await consent.confirm() || controller.signal.aborted || state !== 'CONFIRMING') {
          stop(false); return Object.freeze({ status: 'BLOCKED', disclosure })
        }
        consent.assertCurrent(false)
        state = 'APPROVED'
        return Object.freeze({ status: 'APPROVED', disclosure })
      } catch { stop(false); return Object.freeze({ status: 'BLOCKED', disclosure }) }
    },
    disclose: () => disclosure,
    async execute(): Promise<LiveAResult> {
      if (state !== 'APPROVED' || !disclosure) return blocked()
      state = 'RUNNING'
      try {
        consent.assertCurrent(false)
        return await host.activateApprovedLiveA({ intent: disclosure.intent, signal: controller.signal })
      } catch { stop(false); return blocked() }
      finally {
        if (state === 'RUNNING') state = 'FINISHED'
        transport.clearCredential()
        if (consent.snapshot().consumed) consent.seal()
        else consent.cancel()
      }
    },
    async query() {
      return Object.freeze({ session: state, authorization: consent.snapshot(), transport: transport.snapshot(),
        run: disclosure ? await host.query(disclosure.intent) : undefined })
    },
    cancel: () => stop(false),
    dispose: () => stop(true),
  })
}
