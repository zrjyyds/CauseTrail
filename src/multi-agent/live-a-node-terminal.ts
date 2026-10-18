import { liveADisplayDigest, type LiveATerminalPort } from './live-a-local-consent.js'

type Listener = (...args: unknown[]) => void
type Events = { on: (event: string, listener: Listener) => unknown; off: (event: string, listener: Listener) => unknown }
export type LiveANodeTerminalIO = Readonly<{
  input: Events & { fd: number; isTTY?: boolean; isRaw?: boolean; destroyed?: boolean; readable?: boolean
    setRawMode: (value: boolean) => unknown; resume: () => unknown; pause: () => unknown }
  output: Events & { fd: number; isTTY?: boolean; destroyed?: boolean; writable?: boolean; closed?: boolean
    write: (text: string, callback: (error?: Error | null) => void) => boolean }
  isatty: (fd: number) => boolean
}>

// UI ownership ends at close; an unfinished native write continues to reserve
// its output until late callback/error/backpressure evidence retires its guard.
const outputOwners = new WeakMap<LiveANodeTerminalIO['output'], object>()
const pendingWrites = new WeakMap<LiveANodeTerminalIO['output'], object>()

/** Trusted injected handles, never a caller-supplied isTTY assertion. No ambient I/O. */
export function createLiveANodeTerminal(io: LiveANodeTerminalIO, onTerminate: () => void): LiveATerminalPort {
  let opened = false, closed = false, presented = false, presenting = false, readUsed = false
  let previousRaw = false, rawChanged = false, line = '', trailingLF = false
  let finishRead: ((event: { kind: 'LINE'; line: string } | { kind: 'EOF' | 'CANCEL' }) => void) | undefined
  const outputLease = {}
  const pending = new AbortController()
  const removers: (() => void)[] = []
  const error = () => new Error('LIVE_A_TERMINAL_UNAVAILABLE')
  const interactive = () => io.input.fd === 0 && io.output.fd === 1 && io.isatty(0) && io.isatty(1)
    && io.input.isTTY === true && io.output.isTTY === true && !io.input.destroyed && !io.output.destroyed
    && io.input.readable !== false && io.output.writable !== false && io.output.closed !== true
  const listen = (port: Events, event: string, listener: Listener) => {
    port.on(event, listener); removers.push(() => { port.off(event, listener) })
  }
  const close = () => {
    if (closed) return
    closed = true
    pending.abort()
    finishRead?.({ kind: 'CANCEL' }); finishRead = undefined
    for (const remove of removers.splice(0)) { try { remove() } catch { /* Best-effort owned cleanup. */ } }
    if (rawChanged) { try { io.input.setRawMode(previousRaw) } catch { /* Never expose terminal errors. */ } }
    try { if (opened) io.input.pause() } catch { /* Local termination does not wait for the device. */ }
    line = ''
    if (outputOwners.get(io.output) === outputLease) outputOwners.delete(io.output)
  }
  const terminate = (kind: 'EOF' | 'CANCEL' = 'CANCEL') => {
    if (closed) return
    finishRead?.({ kind }); finishRead = undefined
    close()
    try { onTerminate() } catch { /* No raw host errors or restored eligibility. */ }
  }
  const data: Listener = chunk => {
    if (closed) return
    try { if (!interactive()) { terminate(); return } } catch { terminate(); return }
    if (!(typeof chunk === 'string' || Buffer.isBuffer(chunk))) { terminate(); return }
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (text.includes('\x03') || text.includes('\x04')) { terminate(text.includes('\x04') ? 'EOF' : 'CANCEL'); return }
    if (!finishRead) {
      // Before read, discard typeahead. After LINE, keep observing until close:
      // only one LF completing a split CRLF is permitted; violations terminate
      // synchronously through the existing callback even after LINE resolved.
      if (!readUsed || !text.length) return
      if (trailingLF && text === '\n') { trailingLF = false; return }
      terminate(); return
    }
    line += text
    if (line.length > 512 || /[^\x20-\x7e\r\n]/.test(line)) { terminate(); return }
    if (/[\r\n]/.test(line)) {
      if (!/^[\x20-\x7e]*(?:\r\n|\r|\n)$/.test(line)) { terminate(); return }
      const value = line.replace(/(?:\r\n|\r|\n)$/, '')
      trailingLF = line.endsWith('\r')
      line = ''; const done = finishRead; finishRead = undefined
      done({ kind: 'LINE', line: value })
    }
  }
  const write = (text: string, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    const writeLease = {}
    let settled = false, callbackDone = false, callbackFailed = false, drained = false
    let errorSeen = false, closeSeen = false, protectedWrite = false, accepted: boolean | undefined
    const cleanup = () => {
      signal.removeEventListener('abort', abort); pending.signal.removeEventListener('abort', abort)
    }
    const done = (failure = false) => {
      if (settled) return
      if (!failure && !(callbackDone && accepted !== undefined && (accepted || drained))) return
      settled = true; cleanup()
      if (failure) reject(error()); else resolve()
    }
    const release = () => {
      if (!protectedWrite) return
      protectedWrite = false
      let removed = true
      for (const [event, listener] of [['error', writeError], ['close', writeClose], ['drain', drain]] as const) {
        try { io.output.off(event, listener) } catch { removed = false }
      }
      // A failed owned cleanup keeps admission closed instead of growing guards.
      if (removed && pendingWrites.get(io.output) === writeLease) pendingWrites.delete(io.output)
    }
    const retire = () => {
      // Node invokes callback(error) BEFORE emitting error: that callback is not a
      // safe release boundary. Wait for the error event too. A successful callback
      // also needs the write return/backpressure outcome. Native closed=true plus
      // its close event and completed callback is another terminal boundary;
      // a generic port merely emitting close does not assert native completion.
      if (callbackDone && accepted !== undefined
        && (errorSeen || (closeSeen && io.output.closed === true) || (!callbackFailed && (accepted || drained)))) release()
    }
    const abort = () => done(true)
    const drain = () => { drained = true; retire(); done() }
    const writeError = () => { errorSeen = true; retire() }
    const writeClose = () => { closeSeen = true; retire() }
    signal.addEventListener('abort', abort, { once: true }); pending.signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted || pending.signal.aborted) { abort(); return }
    // These three listeners belong to the outstanding write, not the local UI.
    // close() removes UI listeners immediately but never strands this write.
    // Pending output admission excludes later sessions, so a noncooperative
    // write retains at most one guard for this output, even across UI closes.
    if (pendingWrites.has(io.output)) { abort(); return }
    pendingWrites.set(io.output, writeLease)
    protectedWrite = true
    try {
      io.output.on('error', writeError); io.output.on('close', writeClose); io.output.on('drain', drain)
      if (signal.aborted || pending.signal.aborted) { release(); abort(); return }
      accepted = io.output.write(text, failure => {
        if (callbackDone) return
        callbackDone = true; callbackFailed = !!failure
        retire(); done(callbackFailed)
      })
      retire(); done()
    } catch {
      // Listener setup or native synchronous validation did not enqueue a write.
      release(); done(true)
    }
  })
  return Object.freeze({
    async open(signal: AbortSignal) {
      if (opened || closed || signal.aborted) return 'NON_INTERACTIVE' as const
      if (outputOwners.has(io.output) || pendingWrites.has(io.output)) return 'NON_INTERACTIVE' as const
      outputOwners.set(io.output, outputLease)
      opened = true
      try {
        if (!interactive()) { close(); return 'NON_INTERACTIVE' as const }
        previousRaw = io.input.isRaw === true
        listen(io.input, 'data', data)
        listen(io.input, 'end', () => terminate('EOF'))
        listen(io.input, 'close', () => terminate())
        listen(io.input, 'error', () => terminate())
        listen(io.output, 'close', () => terminate())
        listen(io.output, 'error', () => terminate())
        const abort = () => terminate()
        signal.addEventListener('abort', abort, { once: true }); removers.push(() => signal.removeEventListener('abort', abort))
        rawChanged = true; io.input.setRawMode(true)
        if (!closed && !signal.aborted) io.input.resume()
        if (signal.aborted || closed) { terminate(); return 'NON_INTERACTIVE' as const }
        return 'INTERACTIVE' as const
      } catch { close(); return 'NON_INTERACTIVE' as const }
    },
    async present(text: string, signal: AbortSignal) {
      if (!opened || closed || presenting || presented || signal.aborted || /[^\x20-\x7e\n]/.test(text)) return { kind: 'FAILED' as const }
      presenting = true
      try {
        for (let offset = 0; offset < text.length; offset += 4096) await write(text.slice(offset, offset + 4096), signal)
        if (closed || signal.aborted || pending.signal.aborted || !interactive()) throw error()
        presented = true
        // This attests complete stream delivery, not screen retention or human identity.
        return Object.freeze({ kind: 'DISPLAYED' as const, digest: liveADisplayDigest(text), utf8Bytes: Buffer.byteLength(text, 'utf8') })
      } catch { terminate(); return { kind: 'FAILED' as const } }
    },
    read(signal: AbortSignal) {
      if (!presented || closed || readUsed || signal.aborted) return Promise.resolve({ kind: 'CANCEL' as const })
      try { if (!interactive()) { terminate(); return Promise.resolve({ kind: 'CANCEL' as const }) } }
      catch { terminate(); return Promise.resolve({ kind: 'CANCEL' as const }) }
      readUsed = true
      return new Promise<{ kind: 'LINE'; line: string } | { kind: 'EOF' | 'CANCEL' }>(resolve => {
        const abort = () => terminate()
        signal.addEventListener('abort', abort, { once: true })
        finishRead = event => { signal.removeEventListener('abort', abort); resolve(Object.freeze(event)) }
        if (signal.aborted) abort()
      })
    },
    close,
  })
}
