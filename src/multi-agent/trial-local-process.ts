import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, realpath, lstat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { TrialWorkerCleanup, TrialWorkerExit, TrialWorkerIO, TrialWorkerProcess } from './trial-worker-supervision.js'

export const LOCAL_PROCESS_SCENARIOS = ['normal', 'nonzero', 'early', 'hang', 'disconnect', 'bad-ready', 'bad-pid',
  'replay', 'fake-exit', 'tree', 'orphan', 'cleanup-failure'] as const
export type LocalProcessScenario = typeof LOCAL_PROCESS_SCENARIOS[number]
export type LocalProcessEvent = Readonly<{ kind: string; pid?: number; ownerPid?: number; parentPid?: number;
  forced?: boolean; terminated?: boolean; exitCode?: number | null; cause?: string; startTicks?: string; remaining?: readonly number[] }>

function deferred<Value>() {
  let resolve!: (value: Value) => void, reject!: (error: Error) => void
  const promise = new Promise<Value>((accept, fail) => { resolve = accept; reject = fail })
  void promise.catch(() => undefined)
  return { promise, resolve, reject }
}

async function wait<Value>(promise: Promise<Value>, ms: number, code: string): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(code)), ms)
    })])
  } finally { clearTimeout(timer) }
}

export async function createLocalProcessWorkerIO(options: Readonly<{
  mode: 'LOCAL_PROCESS_TEST_ONLY'; tempRoot: string; nodePath: string; expectedFixtureSid: string
  scenario?: LocalProcessScenario; runtimeMs?: number; observe: (event: LocalProcessEvent) => void
}>) {
  const scenario = options.scenario ?? 'normal', runtimeMs = options.runtimeMs ?? 5000
  if (process.platform !== 'win32' || options.mode !== 'LOCAL_PROCESS_TEST_ONLY'
    || !LOCAL_PROCESS_SCENARIOS.includes(scenario) || options.nodePath !== process.execPath
    || !Number.isSafeInteger(runtimeMs) || runtimeMs < 100 || runtimeMs > 25000
    || !/^S-1-(?:\d+-)+\d+$/.test(options.expectedFixtureSid)) throw new Error('TRIAL_LOCAL_PROCESS_SCOPE_REJECTED')
  if (!path.isAbsolute(options.tempRoot) || await realpath(options.tempRoot) !== options.tempRoot
    || (await lstat(options.tempRoot)).isSymbolicLink()) throw new Error('TRIAL_LOCAL_PROCESS_WORKSPACE_REJECTED')
  const workspace = await mkdtemp(path.join(options.tempRoot, 'owned-worker-'))
  const helper = fileURLToPath(new URL('../../scripts/trial-owned-process-host.ps1', import.meta.url))
  const powershell = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')
  const nonce = randomBytes(16).toString('hex')
  let launched = false, dispatch: Parameters<TrialWorkerIO['serve']>[0] | undefined, lost: (() => void) | undefined
  let owner: ReturnType<typeof spawn> | undefined, pid: number | undefined, ready = false, consumed = false
  let failed: Error | undefined, cleanupPromise: Promise<TrialWorkerCleanup> | undefined, cleanupRequested = false
  let runtimeTimer: ReturnType<typeof setTimeout> | undefined, lastSignal: AbortSignal | undefined
  const readiness = deferred<void>(), exited = deferred<TrialWorkerExit>(), cleanupRecord = deferred<TrialWorkerCleanup>()
  const ownerClosed = deferred<void>()
  const record = (event: LocalProcessEvent) => {
    try { options.observe(Object.freeze(event)) }
    catch {
      failed ??= new Error('TRIAL_LOCAL_OBSERVATION_FAILED')
      readiness.reject(failed)
      requestCleanup()
      try { lost?.() } catch {}
    }
  }
  const send = (operation: 'SEND' | 'CLEANUP', body?: string) => {
    if (!owner?.stdin?.writable || owner.stdin.destroyed) throw new Error('TRIAL_LOCAL_OWNER_INPUT_CLOSED')
    owner.stdin.write(JSON.stringify({ operation, body, nonce }) + '\n')
  }
  const fail = (code: string) => {
    failed ??= new Error(code)
    readiness.reject(failed)
    try { lost?.() } catch {}
  }
  const requestCleanup = () => {
    clearTimeout(runtimeTimer)
    if (!owner || cleanupRequested) return
    cleanupRequested = true
    try { send('CLEANUP') } catch { owner.stdin?.end() }
  }
  const cancel = () => { record({ kind: 'CANCEL_REQUESTED', pid }); fail('TRIAL_LOCAL_PROCESS_CANCELLED'); requestCleanup() }
  const cleanup = (): Promise<TrialWorkerCleanup> => {
    cleanupPromise ??= (async () => {
      requestCleanup()
      if (!owner) return { pid: 0, terminated: true, forced: false }
      try {
        await wait(ownerClosed.promise, 15000, 'TRIAL_LOCAL_OWNER_EXIT_UNCONFIRMED')
        const result = await wait(cleanupRecord.promise, 15000, 'TRIAL_LOCAL_CLEANUP_UNCONFIRMED')
        return result
      } finally { lastSignal?.removeEventListener('abort', cancel) }
    })()
    return cleanupPromise
  }
  const io: TrialWorkerIO = {
    async serve(handler, unavailable) {
      if (dispatch) throw new Error('TRIAL_LOCAL_SERVER_ALREADY_BOUND')
      dispatch = handler; lost = unavailable
      return { async close() { if (owner) await cleanup() } }
    },
    async launch(signal): Promise<TrialWorkerProcess> {
      if (launched || !dispatch || signal.aborted) throw new Error('TRIAL_LOCAL_LAUNCH_REJECTED')
      launched = true; lastSignal = signal
      owner = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', helper,
        '-NodePath', options.nodePath, '-Workspace', workspace, '-Nonce', nonce, '-Scenario', scenario], {
        windowsHide: true, cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'], env: {
          SystemRoot: process.env.SystemRoot, TEMP: workspace, TMP: workspace,
          WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC, PATH: process.env.PATH, PSModulePath: process.env.PSModulePath,
        },
      })
      record({ kind: 'OWNER_SPAWNED', ownerPid: owner.pid })
      signal.addEventListener('abort', cancel, { once: true })
      const lines = createInterface({ input: owner.stdout! })
      owner.stderr!.on('data', () => undefined)
      owner.stdin!.on('error', () => { if (!cleanupRequested) fail('TRIAL_LOCAL_OWNER_DISCONNECTED') })
      owner.once('error', () => fail('TRIAL_LOCAL_OWNER_SPAWN_FAILED'))
      owner.once('close', code => {
        lines.close()
        record({ kind: 'OWNER_CLOSED', ownerPid: owner?.pid, exitCode: code })
        if (code !== 0) { fail('TRIAL_LOCAL_OWNER_EXIT_REJECTED'); cleanupRecord.reject(new Error('TRIAL_LOCAL_OWNER_EXIT_REJECTED')) }
        if (!ready) readiness.reject(new Error('TRIAL_LOCAL_EXIT_BEFORE_READY'))
        ownerClosed.resolve()
      })
      let sequence = Promise.resolve()
      lines.on('line', line => {
        sequence = sequence.then(async () => {
          if (Buffer.byteLength(line) > 400000) throw new Error('TRIAL_LOCAL_FRAME_REJECTED')
          const event = JSON.parse(line)
          if (event.nonce !== nonce) throw new Error('TRIAL_LOCAL_OWNER_BINDING_REJECTED')
          if (event.kind === 'STARTED') {
            if (pid || event.ownerPid !== owner?.pid || !Number.isSafeInteger(event.pid) || event.pid <= 0) throw new Error('TRIAL_LOCAL_PID_REJECTED')
            pid = event.pid
            record({ kind: 'OS_PROCESS_CREATED', pid, ownerPid: event.ownerPid, startTicks: String(event.startTicks) })
          } else if (event.kind === 'LINE') {
            const message = JSON.parse(event.body)
            if (message.operation === 'READY') {
              if (ready || !pid || message.nonce !== nonce || message.pid !== pid) throw new Error('TRIAL_LOCAL_READY_BINDING_REJECTED')
              ready = true; record({ kind: 'APPLICATION_READY', pid }); readiness.resolve(); return
            }
            if (!ready || cleanupRequested || !dispatch) throw new Error('TRIAL_LOCAL_MESSAGE_ORDER_REJECTED')
            const response = await dispatch(event.body, options.expectedFixtureSid)
            if (message.operation === 'RESULT') consumed = JSON.parse(response).status === 'CONSUMED'
            send('SEND', response)
          } else if (event.kind === 'EXIT') {
            if (event.pid !== pid || event.terminated !== true || !Number.isInteger(event.exitCode)
              || !['NATURAL', 'CLEANUP'].includes(event.cause)) throw new Error('TRIAL_LOCAL_EXIT_BINDING_REJECTED')
            clearTimeout(runtimeTimer)
            record({ kind: 'OS_PROCESS_EXIT', pid, exitCode: event.exitCode, cause: event.cause, terminated: true })
            exited.resolve({ pid: pid!, exitCode: event.exitCode, terminated: true, cause: event.cause })
            if (!ready) readiness.reject(new Error('TRIAL_LOCAL_EXIT_BEFORE_READY'))
          } else if (event.kind === 'OUTPUT_CLOSED') {
            record({ kind: 'OUTPUT_CLOSED', pid })
            if (!consumed && !cleanupRequested) { fail('TRIAL_LOCAL_OUTPUT_DISCONNECTED'); requestCleanup() }
          } else if (event.kind === 'CLEANUP') {
            if (event.pid !== pid || !Array.isArray(event.remaining)) throw new Error('TRIAL_LOCAL_CLEANUP_BINDING_REJECTED')
            record({ kind: 'OS_CLEANUP_OBSERVED', pid, forced: event.forced, terminated: event.terminated, remaining: event.remaining })
            if (event.terminated !== true || event.remaining.length || event.cleanupRequestFailed) {
              cleanupRecord.reject(new Error('TRIAL_LOCAL_CLEANUP_REJECTED'))
            } else cleanupRecord.resolve({ pid: pid!, terminated: true, forced: event.forced })
          } else if (event.kind === 'HOST_ERROR' || event.kind === 'CLEANUP_ERROR') {
            throw new Error('TRIAL_LOCAL_HOST_OR_CLEANUP_FAILED')
          } else if (event.kind === 'DESCENDANT_HANDLE') {
            record({ kind: event.kind, pid: event.pid, parentPid: event.parentPid, startTicks: String(event.startTicks) })
          } else if (event.kind === 'TREE_OBSERVED' || event.kind === 'BEFORE_CLEANUP') {
            record({ kind: event.kind, pid })
          } else throw new Error('TRIAL_LOCAL_EVENT_REJECTED')
        }).catch(() => { fail('TRIAL_LOCAL_PROTOCOL_REJECTED'); requestCleanup() })
      })
      try { await wait(readiness.promise, 12000, 'TRIAL_LOCAL_READY_TIMEOUT') }
      catch (error) { requestCleanup(); await cleanup(); throw error }
      return Object.freeze({ token: { pid: pid!, sid: options.expectedFixtureSid, elevated: false }, exited: exited.promise,
        async start() {
          if (failed || signal.aborted || runtimeTimer) throw new Error('TRIAL_LOCAL_START_REJECTED')
          record({ kind: 'APPLICATION_START_ALLOWED', pid })
          runtimeTimer = setTimeout(() => { record({ kind: 'RUNTIME_TIMEOUT', pid }); fail('TRIAL_LOCAL_RUNTIME_TIMEOUT'); requestCleanup() }, runtimeMs)
          send('SEND', JSON.stringify({ operation: 'START' }))
        }, cleanup })
    },
    observe(event) { record(event) },
  }
  return Object.freeze({ io, workspace, source: 'REAL_LOCAL_PROCESS_TEST_ONLY' as const,
    windowsIdentity: 'NOT_VERIFIED' as const, osSuspendedCreation: false as const,
    async close() { if (owner) await cleanup() },
    readState: () => Object.freeze({ pid, ownerPid: owner?.pid, ready, consumed, failed: failed?.message,
      cleanupRequested, actualSidVerified: false as const }) })
}
