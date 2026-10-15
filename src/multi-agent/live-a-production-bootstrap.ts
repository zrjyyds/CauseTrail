import { createLiveAHostComposition, type LiveAHostPorts } from './live-a-host-composition.js'
import { createLiveANodeTerminal, type LiveANodeTerminalIO } from './live-a-node-terminal.js'

export type LiveAProductionDependencies = Readonly<{
  terminalIO: LiveANodeTerminalIO
  requestEntropy: (complete: (error: Error | null, bytes?: Uint8Array) => void) => void
  time: LiveAHostPorts['time']
  readSupervisorKey: () => string | undefined
  fetchImpl: typeof fetch
  subscribeTermination: (cancel: () => void) => () => void
}>
type Root = ReturnType<typeof createLiveAHostComposition>
type Query = Awaited<ReturnType<Root['query']>>
export type LiveAProductionMode = 'PREFLIGHT_ONLY' | 'LIVE_A_ONE_SHOT'
export type LiveAProductionResult = Readonly<{
  status: 'PREFLIGHT_ONLY' | 'BLOCKED' | 'COMPLETED' | 'FAILED'; code: string
  result?: Awaited<ReturnType<Root['execute']>>; observation?: Query
}>
const blocked = (): LiveAProductionResult => Object.freeze({ status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' })

/** Trusted composition, not a sandbox against stolen callbacks or arbitrary local JS.
 * All system capabilities are explicit. There is no host/Authority factory injection. */
export function createLiveAProductionBootstrap(dependencies: LiveAProductionDependencies) {
  const keys = ['terminalIO', 'requestEntropy', 'time', 'readSupervisorKey', 'fetchImpl', 'subscribeTermination']
  if (!dependencies || Object.keys(dependencies).length !== keys.length || !keys.every(key => Object.hasOwn(dependencies, key))
    || !dependencies.terminalIO || !dependencies.time || typeof dependencies.time.wallTime !== 'function'
    || typeof dependencies.time.monotonicTime !== 'function'
    || !keys.slice(1).filter(key => key !== 'time').every(key => typeof dependencies[key as keyof LiveAProductionDependencies] === 'function')) {
    throw new Error('LIVE_A_PRODUCTION_DEPENDENCIES_REQUIRED')
  }
  const io = dependencies.terminalIO
  if (!io.input || !io.output || typeof io.isatty !== 'function'
    || !['on', 'off', 'setRawMode', 'resume', 'pause'].every(key => typeof io.input[key as keyof typeof io.input] === 'function')
    || !['on', 'off', 'write'].every(key => typeof io.output[key as keyof typeof io.output] === 'function')) {
    throw new Error('LIVE_A_PRODUCTION_DEPENDENCIES_REQUIRED')
  }
  const { requestEntropy, readSupervisorKey, fetchImpl, subscribeTermination } = dependencies
  const terminalIO = Object.freeze({ ...dependencies.terminalIO })
  const time = Object.freeze({ wallTime: dependencies.time.wallTime.bind(dependencies.time),
    monotonicTime: dependencies.time.monotonicTime.bind(dependencies.time) })
  const controller = new AbortController()
  let root: Root | undefined, started = false, keyRead = false, executionActive = false
  let unsubscribe: (() => void) | undefined, closeTerminal: (() => void | Promise<void>) | undefined
  let terminalCloseRequested = false, queryWork: Promise<Query | undefined> | undefined, queryWait: Promise<Query | undefined> | undefined
  const close = () => {
    if (terminalCloseRequested) return
    terminalCloseRequested = true
    try { void Promise.resolve(closeTerminal?.()).then(undefined, () => undefined) } catch { /* Never expose cleanup errors. */ }
  }
  const dispose = () => {
    controller.abort()
    root?.dispose()
    close()
    const remove = unsubscribe; unsubscribe = undefined
    try { remove?.() } catch { /* No retry or raw termination errors. */ }
  }
  const challenge = (): Promise<string> => new Promise((resolve, reject) => {
    let settled = false
    const finish = (value?: string) => {
      if (settled) return
      settled = true; clearTimeout(timer); controller.signal.removeEventListener('abort', abort)
      if (value && !controller.signal.aborted) resolve(value); else reject(new Error('LIVE_A_ENTROPY_UNAVAILABLE'))
    }
    const abort = () => finish()
    const timer = setTimeout(abort, 5000)
    controller.signal.addEventListener('abort', abort, { once: true })
    if (controller.signal.aborted) { abort(); return }
    try {
      requestEntropy((error, bytes) => {
        if (settled) return
        try { finish(!error && bytes instanceof Uint8Array && bytes.byteLength === 32 ? Buffer.from(bytes).toString('hex') : undefined) }
        catch { finish() }
      })
    } catch { finish() }
  })
  const query = (): Promise<Query | undefined> => {
    if (!root) return Promise.resolve(undefined)
    if (queryWait) return queryWait
    // At most one outstanding ledger read and one bounded waiter, including a noncooperative store.
    queryWork ??= root.query().then(value => value, () => undefined)
    const work = queryWork
    queryWait = new Promise(resolve => {
      const timer = setTimeout(() => resolve(undefined), 100)
      void work.then(value => { clearTimeout(timer); queryWork = undefined; queryWait = undefined; resolve(value) })
    })
    return queryWait
  }
  return Object.freeze({
    async run(mode: LiveAProductionMode = 'PREFLIGHT_ONLY'): Promise<LiveAProductionResult> {
      if (started || controller.signal.aborted) return blocked()
      started = true
      if (mode === 'PREFLIGHT_ONLY') return Object.freeze({ status: 'PREFLIGHT_ONLY', code: 'NETWORK_DISABLED' })
      if (mode !== 'LIVE_A_ONE_SHOT') return blocked()
      try {
        if (terminalIO.input.fd !== 0 || terminalIO.output.fd !== 1 || terminalIO.input.isTTY !== true
          || terminalIO.output.isTTY !== true || !terminalIO.isatty(0) || !terminalIO.isatty(1)) return blocked()
        const remove = subscribeTermination(dispose)
        if (typeof remove !== 'function') throw new Error('LIVE_A_TERMINATION_PORT_INVALID')
        if (controller.signal.aborted) { try { remove() } catch { /* Already terminal. */ }; return blocked() }
        unsubscribe = remove
        const seed = await challenge()
        if (controller.signal.aborted) return blocked()
        let entropyUsed = false
        const terminal = createLiveANodeTerminal(terminalIO, dispose)
        closeTerminal = terminal.close.bind(terminal)
        root = createLiveAHostComposition({ terminal, time, entropy: () => {
          if (entropyUsed || controller.signal.aborted) throw new Error('LIVE_A_ENTROPY_UNAVAILABLE')
          entropyUsed = true; return seed
        }, fetchImpl, readCredential: reference => {
          if (!executionActive || controller.signal.aborted || keyRead || reference !== 'env:MINICODE_SUPERVISOR_API_KEY') {
            throw new Error('LIVE_A_CREDENTIAL_UNAVAILABLE')
          }
          keyRead = true
          try {
            const value = readSupervisorKey()
            if (controller.signal.aborted || typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value)) throw new Error()
            return value
          } catch { throw new Error('LIVE_A_CREDENTIAL_UNAVAILABLE') }
        } })
        const prepared = await root.prepareAndConfirm()
        if (prepared.status !== 'APPROVED' || controller.signal.aborted) return blocked()
        executionActive = true
        const result = await root.execute()
        executionActive = false
        const observation = await query()
        return Object.freeze({ status: result.status, code: result.code, result, observation })
      } catch { return blocked() }
      finally { executionActive = false; dispose() }
    },
    query,
    cancel: dispose,
    dispose,
  })
}
