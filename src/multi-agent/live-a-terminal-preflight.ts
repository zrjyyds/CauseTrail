import type { LiveANodeTerminalIO } from './live-a-node-terminal.js'
import type { LiveATerminalPort } from './live-a-local-consent.js'

export type TerminalPreflightStatus = 'NOT_RUN' | 'BLOCKED' | 'FAIL' | 'PASS'
export type TerminalPreflightCase = 'CASE-01' | 'CASE-LONG'
export type TerminalPreflightMode = 'DESCRIBE_ONLY' | 'LOCAL_TTY_TEST'
type Checks = Readonly<Record<'handles' | 'display' | 'input' | 'cleanup', TerminalPreflightStatus>>
export type TerminalPreflightResult = Readonly<{
  status: TerminalPreflightStatus; code: string; scope: 'LOCAL_TEST_ONLY'; checks: Checks
  caseId?: TerminalPreflightCase
  display?: Readonly<{ utf8Bytes: number; digest: string; payloadDigest: string }>
  instructions: readonly string[]; limitations: readonly string[]
  realPreflight: Readonly<{ handles: 'NOT_RUN'; interaction: 'NOT_RUN'; cleanup: 'NOT_RUN' }>
}>
export type LocalTerminalPreflightDependencies = Readonly<{
  terminalIO: LiveANodeTerminalIO
  time: () => number
  setTimer: (callback: () => void, milliseconds: number) => unknown
  clearTimer: (handle: unknown) => void
  signal?: AbortSignal
}>

const LIMIT_MS = 120_000
const instructions = Object.freeze([
  'Explicit LOCAL_TTY_TEST only; run one fixed case in a fresh foreground terminal process.',
  'CASE-01: short disclosure. CASE-LONG: five 4096-byte payload blocks plus manifest.',
  'After the whole disclosure, enter PREFLIGHT CHECK ONLY followed by the displayed case ID.',
  'This checks local mechanisms only; it cannot approve any production request.',
])
const limitations = Object.freeze([
  'No production authorization or sending capability is created.',
  'Delivery does not prove human reading, identity, or terminal scrollback retention.',
  'Timers cannot preempt a blocking native write.',
  'An uncooperative pending write may retain one finite error/close/drain guard.',
  'Cleanup evidence covers local close and the tracked raw flag, not physical resource release.',
  'Environment certification and real user consent require separate review.',
])
const emptyChecks = (): Checks => ({ handles: 'NOT_RUN', display: 'NOT_RUN', input: 'NOT_RUN', cleanup: 'NOT_RUN' })
const result = (status: TerminalPreflightStatus, code: string, checks: Checks = emptyChecks(),
  caseId?: TerminalPreflightCase, display?: TerminalPreflightResult['display']): TerminalPreflightResult => Object.freeze({
  status, code, scope: 'LOCAL_TEST_ONLY', checks: Object.freeze({ ...checks }), caseId,
  display: display && Object.freeze({ ...display }), instructions, limitations,
  realPreflight: Object.freeze({ handles: 'NOT_RUN', interaction: 'NOT_RUN', cleanup: 'NOT_RUN' }),
})
const validCase = (value: unknown): value is TerminalPreflightCase => value === 'CASE-01' || value === 'CASE-LONG'
class LocalFailure extends Error {
  constructor(readonly status: 'BLOCKED' | 'FAIL', readonly code: string) { super(code) }
}

// Observe late settlement without waiting for it or reviving a cancelled session.
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (ok: boolean, value: unknown) => {
      if (settled) return
      settled = true; signal.removeEventListener('abort', abort)
      if (ok) resolve(value as T); else reject(value)
    }
    const abort = () => finish(false, new LocalFailure('BLOCKED', 'LOCAL_CANCELLED'))
    signal.addEventListener('abort', abort, { once: true })
    void work.then(value => finish(true, value), error => finish(false, error))
    if (signal.aborted) abort()
  })
}

function disclosure(caseId: TerminalPreflightCase, digest: (text: string) => string) {
  const label = 'PREFLIGHT TEST ONLY \\u2014 NOT LIVE-A AUTHORIZATION\n'
  let payload = label + 'BEGIN LOCAL PREFLIGHT\n'
  if (caseId === 'CASE-LONG') {
    payload = ''
    let line = 1
    for (let block = 1; block <= 5; block++) {
      let text = (block === 1 ? label + 'BEGIN LOCAL PREFLIGHT\n' : '')
        + `BLOCK ${block} OF 5 OFFSET ${(block - 1) * 4096}\n`
      for (let row = 0; row < 30; row++) text += `LINE ${String(line++).padStart(4, '0')} | ${'0123456789abcdef'.repeat(6)}\n`
      payload += text + '.'.repeat(4096 - text.length - 1) + '\n'
    }
  } else payload += 'BLOCK 1 OF 1\nLINE 0001 | Fixed local input/output check.\n'
  const payloadDigest = digest(payload)
  const footer = `END LOCAL PREFLIGHT\nPAYLOAD_SHA256 ${payloadDigest}\n`
    + `TOTAL_UTF8_BYTES 00000000\nEnter once: PREFLIGHT CHECK ONLY ${caseId}\n`
  const utf8Bytes = Buffer.byteLength(payload + footer)
  const text = payload + footer.replace('00000000', String(utf8Bytes).padStart(8, '0'))
  return { text, utf8Bytes, digest: digest(text), payloadDigest }
}

/** Local-only test factory. No system ports are acquired here and no terminal is reimplemented. */
export function createLiveATerminalPreflight(dependencies: LocalTerminalPreflightDependencies) {
  const keys = ['terminalIO', 'time', 'setTimer', 'clearTimer']
  if (!dependencies || !keys.every(key => Object.hasOwn(dependencies, key))
    || Object.keys(dependencies).some(key => ![...keys, 'signal'].includes(key))
    || !dependencies.terminalIO || !['time', 'setTimer', 'clearTimer'].every(
      key => typeof dependencies[key as keyof LocalTerminalPreflightDependencies] === 'function')
    || (dependencies.signal !== undefined && !(dependencies.signal instanceof AbortSignal))) {
    throw new Error('LOCAL_PREFLIGHT_DEPENDENCIES_REQUIRED')
  }
  const { terminalIO: io, time, setTimer, clearTimer, signal } = dependencies
  const controller = new AbortController()
  let started = false, finished = false, timedOut = false
  let latest = result('NOT_RUN', 'DESCRIBE_ONLY')
  const cancel = () => {
    if (finished) return
    controller.abort()
    if (!started) latest = result('BLOCKED', 'LOCAL_CANCELLED')
  }
  return Object.freeze({
    async run(mode: TerminalPreflightMode = 'DESCRIBE_ONLY', caseId: TerminalPreflightCase = 'CASE-01') {
      if (started || controller.signal.aborted) return result('BLOCKED', 'SESSION_UNAVAILABLE')
      started = true
      if (mode === 'DESCRIBE_ONLY') { finished = true; return latest = result('NOT_RUN', 'DESCRIBE_ONLY') }
      if (mode !== 'LOCAL_TTY_TEST' || !validCase(caseId)) { finished = true; return latest = result('BLOCKED', 'MODE_OR_CASE_REJECTED') }
      latest = result('NOT_RUN', 'LOCAL_IN_PROGRESS')
      const checks = { ...emptyChecks() }
      let terminal: LiveATerminalPort | undefined
      let terminalTerminated = false
      let timer: unknown, timerSet = false, attached = false, initialRaw = false
      let status: TerminalPreflightStatus = 'FAIL', code = 'LOCAL_UNAVAILABLE'
      let proof: TerminalPreflightResult['display']
      let lastTime: number, deadline: number
      const check = () => {
        if (controller.signal.aborted) throw new LocalFailure(timedOut ? 'FAIL' : 'BLOCKED', timedOut ? 'LOCAL_TIMEOUT' : 'LOCAL_CANCELLED')
        const now = time()
        if (!Number.isFinite(now) || now < lastTime) throw new LocalFailure('FAIL', 'LOCAL_CLOCK_INVALID')
        lastTime = now
        if (now >= deadline) { timedOut = true; controller.abort(); throw new LocalFailure('FAIL', 'LOCAL_TIMEOUT') }
        if (controller.signal.aborted) throw new LocalFailure('BLOCKED', 'LOCAL_CANCELLED')
      }
      try {
        signal?.addEventListener('abort', cancel, { once: true }); attached = !!signal
        if (signal?.aborted) cancel()
        if (controller.signal.aborted) throw new LocalFailure('BLOCKED', 'LOCAL_CANCELLED')
        lastTime = time(); deadline = lastTime + LIMIT_MS
        if (!Number.isFinite(lastTime) || !Number.isFinite(deadline)) throw new LocalFailure('FAIL', 'LOCAL_CLOCK_INVALID')
        timer = setTimer(() => { timedOut = true; controller.abort() }, LIMIT_MS); timerSet = true
        check()
        if (!io.input || !io.output || io.output.closed === true || typeof io.isatty !== 'function'
          || !['on', 'off', 'setRawMode', 'pause', 'resume'].every(key => typeof io.input[key as keyof typeof io.input] === 'function')
          || !['on', 'off', 'write'].every(key => typeof io.output[key as keyof typeof io.output] === 'function')) {
          checks.handles = 'BLOCKED'; throw new LocalFailure('BLOCKED', 'LOCAL_CAPABILITY_UNAVAILABLE')
        }
        const [{ createLiveANodeTerminal }, { createHash }] = await bounded(Promise.all([
          import('./live-a-node-terminal.js'), import('node:crypto'),
        ]), controller.signal)
        check()
        const fixture = disclosure(caseId, text => createHash('sha256').update(text, 'utf8').digest('hex'))
        initialRaw = io.input.isRaw === true
        terminal = createLiveANodeTerminal(io, () => {
          // The adapter may terminate after resolving LINE but before our continuation.
          if (!finished) terminalTerminated = true
        })
        if (await bounded(terminal.open(controller.signal), controller.signal) !== 'INTERACTIVE') {
          checks.handles = 'BLOCKED'; throw new LocalFailure('BLOCKED', 'LOCAL_NON_INTERACTIVE')
        }
        check(); checks.handles = 'PASS'
        const receipt = await bounded(terminal.present(fixture.text, controller.signal), controller.signal)
        check()
        if (receipt.kind !== 'DISPLAYED' || receipt.digest !== fixture.digest || receipt.utf8Bytes !== fixture.utf8Bytes) {
          checks.display = 'FAIL'; throw new LocalFailure('FAIL', 'LOCAL_DISPLAY_INCOMPLETE')
        }
        checks.display = 'PASS'
        proof = { utf8Bytes: fixture.utf8Bytes, digest: fixture.digest, payloadDigest: fixture.payloadDigest }
        const input = await bounded(terminal.read(controller.signal), controller.signal)
        check()
        if (input.kind !== 'LINE') { checks.input = 'BLOCKED'; throw new LocalFailure('BLOCKED', 'LOCAL_INPUT_ENDED') }
        if (input.line !== `PREFLIGHT CHECK ONLY ${caseId}`) {
          checks.input = 'FAIL'; throw new LocalFailure('FAIL', 'LOCAL_INPUT_MISMATCH')
        }
        // No await or injected callback between this latch check and the success commit.
        if (terminalTerminated) {
          checks.input = 'BLOCKED'; throw new LocalFailure('BLOCKED', 'LOCAL_TERMINAL_ENDED')
        }
        checks.input = 'PASS'; status = 'PASS'; code = 'LOCAL_CASE_VERIFIED'
      } catch (failure) {
        if (controller.signal.aborted) { status = timedOut ? 'FAIL' : 'BLOCKED'; code = timedOut ? 'LOCAL_TIMEOUT' : 'LOCAL_CANCELLED' }
        else if (failure instanceof LocalFailure) { status = failure.status; code = failure.code }
      } finally {
        // End local eligibility first; only the existing adapter owns pending-write protection.
        finished = true; controller.abort()
        try { if (timerSet) clearTimer(timer) } catch { status = 'FAIL'; code = 'LOCAL_CLEANUP_FAILED'; checks.cleanup = 'FAIL' }
        try { if (attached) signal!.removeEventListener('abort', cancel) } catch { status = 'FAIL'; code = 'LOCAL_CLEANUP_FAILED'; checks.cleanup = 'FAIL' }
        if (terminal) {
          try {
            await terminal.close()
            if ((io.input.isRaw === true) !== initialRaw) {
              status = 'FAIL'; code = 'LOCAL_CLEANUP_FAILED'; checks.cleanup = 'FAIL'
            } else if (checks.cleanup !== 'FAIL') checks.cleanup = 'PASS'
          } catch { status = 'FAIL'; code = 'LOCAL_CLEANUP_FAILED'; checks.cleanup = 'FAIL' }
        }
      }
      latest = result(status, code, checks, caseId, proof)
      return latest
    },
    cancel,
    dispose: cancel,
    query: () => latest,
  })
}

let entryStarted = false, entryCancelled = false
let entryController: AbortController | undefined
let entrySession: ReturnType<typeof createLiveATerminalPreflight> | undefined
let entryResult = result('NOT_RUN', 'DESCRIBE_ONLY')

/** Foreground, explicit local invocation only. Default/import never acquires native handles. */
export async function startLiveATerminalPreflight(mode: TerminalPreflightMode = 'DESCRIBE_ONLY',
  caseId: TerminalPreflightCase = 'CASE-01'): Promise<TerminalPreflightResult> {
  if (mode === 'DESCRIBE_ONLY') return result('NOT_RUN', 'DESCRIBE_ONLY')
  if (mode !== 'LOCAL_TTY_TEST' || !validCase(caseId)) return result('BLOCKED', 'MODE_OR_CASE_REJECTED')
  if (entryStarted) return result('BLOCKED', 'SESSION_UNAVAILABLE')
  entryStarted = true; entryController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; cancelLiveATerminalPreflight() }, LIMIT_MS)
  let removeSignals: (() => void) | undefined
  try {
    const [{ default: process }, { isatty }] = await bounded(Promise.all([
      import('node:process'), import('node:tty'),
    ]), entryController.signal)
    if (entryCancelled) throw new LocalFailure('BLOCKED', 'LOCAL_CANCELLED')
    const input = process.stdin, output = process.stdout
    if (entryCancelled) throw new LocalFailure('BLOCKED', 'LOCAL_CANCELLED')
    entrySession = createLiveATerminalPreflight({ terminalIO: { input, output, isatty },
      time: () => Number(process.hrtime.bigint() / 1_000_000n),
      setTimer: (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>), signal: entryController.signal })
    const installed: string[] = []
    removeSignals = () => { for (const event of installed) process.off(event, cancelLiveATerminalPreflight) }
    for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) { process.on(event, cancelLiveATerminalPreflight); installed.push(event) }
    entryResult = await entrySession.run(mode, caseId)
    if (timedOut) entryResult = result('FAIL', 'LOCAL_TIMEOUT', entryResult.checks, entryResult.caseId, entryResult.display)
  } catch { entryResult = result(timedOut ? 'FAIL' : 'BLOCKED', timedOut ? 'LOCAL_TIMEOUT' : 'LOCAL_START_BLOCKED') }
  finally {
    clearTimeout(timer); entrySession?.dispose()
    try { removeSignals?.() } catch { entryResult = result('FAIL', 'LOCAL_CLEANUP_FAILED') }
  }
  return entryResult
}

export function cancelLiveATerminalPreflight(): void {
  if (!entryStarted) return
  entryCancelled = true; entryController?.abort(); entrySession?.cancel()
}
export function queryLiveATerminalPreflight(): TerminalPreflightResult { return entryResult }
