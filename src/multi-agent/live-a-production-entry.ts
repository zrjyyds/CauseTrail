import type { createLiveAProductionBootstrap, LiveAProductionMode, LiveAProductionResult } from './live-a-production-bootstrap.js'

// Importing this module acquires no handles, entropy, credentials or network connection.
// Trust boundary: the Node runtime, module loader and controlling local host are trusted.
let invoked = false, cancelled = false
let active: ReturnType<typeof createLiveAProductionBootstrap> | undefined

/** Explicit invocation only. Mode selection is not consent; the Root still requires its challenge. */
export async function startLiveAProduction(mode: LiveAProductionMode = 'PREFLIGHT_ONLY'): Promise<LiveAProductionResult> {
  if (mode === 'PREFLIGHT_ONLY') return Object.freeze({ status: 'PREFLIGHT_ONLY', code: 'NETWORK_DISABLED' })
  if (mode !== 'LIVE_A_ONE_SHOT' || invoked) return Object.freeze({ status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' })
  invoked = true
  let proxy: Awaited<ReturnType<typeof import('./live-a-loopback-proxy.js')['createLiveALoopbackProxyFetch']>> | undefined
  try {
    // Runtime graph includes legacy module initializers; load it only on explicit activation.
    const { createLiveAProductionBootstrap } = await import('./live-a-production-bootstrap.js')
    if (cancelled) return Object.freeze({ status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' })
    const [{ default: process }, { randomBytes }, { isatty }] = await Promise.all([
      import('node:process'), import('node:crypto'), import('node:tty'),
    ])
    if (cancelled) return Object.freeze({ status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' })
    // These capabilities remain private and are handed only to the governed composition.
    const nativeFetch = globalThis.fetch
    if (typeof nativeFetch !== 'function') throw new Error('LIVE_A_PRODUCTION_UNAVAILABLE')
    const { createLiveALoopbackProxyFetch } = await import('./live-a-loopback-proxy.js')
    proxy = await createLiveALoopbackProxyFetch(nativeFetch, process.env.MINICODE_LIVE_A_PROXY_URL)
    if (cancelled) return Object.freeze({ status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' })
    const input = process.stdin, output = process.stdout
    active = createLiveAProductionBootstrap({
      terminalIO: { input, output, isatty },
      requestEntropy: complete => { randomBytes(32, (error, bytes) => complete(error, bytes)) },
      time: { wallTime: () => Date.now(), monotonicTime: () => Number(process.hrtime.bigint() / 1_000_000n) },
      // Do not probe availability, enumerate env, load config, or use another credential.
      readSupervisorKey: () => process.env.MINICODE_SUPERVISOR_API_KEY,
      // Ordinary function: preserve synchronous throws and the original Promise.
      fetchImpl: (url, init) => proxy!.fetchImpl(url, init),
      subscribeTermination: cancel => {
        const events = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
        const installed: (typeof events[number])[] = []
        try {
          for (const event of events) { process.on(event, cancel); installed.push(event) }
        } catch {
          for (const event of installed) process.off(event, cancel)
          throw new Error('LIVE_A_TERMINATION_UNAVAILABLE')
        }
        return () => { for (const event of installed) process.off(event, cancel) }
      },
    })
    return await active.run(mode)
  } catch {
    active?.dispose()
    return Object.freeze({ status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' })
  } finally { proxy?.dispose() }
}

/** Safe same-process observation only; no restart/resume or dependency extraction. */
export function queryLiveAProduction() { return active?.query() ?? Promise.resolve(undefined) }
// Latch cancellation while module loading is pending, before active exists.
export function cancelLiveAProduction(): void { if (invoked) cancelled = true; active?.dispose() }
