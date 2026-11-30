import type { TrialWindowsValidatorChannel, TrialWindowsValidatorLaunchRequest } from './trial-windows-validator-gate.js'
import { startAuthenticatedWindowsPipe, type WindowsPipePrincipals } from './windows-coding-v2-native-transport.js'
import { JOINT_STAGE_LIMITS } from './trial-joint-readiness.js'
import type { PipeTelemetry } from './windows-pipe-telemetry.js'

export type TrialWorkerToken = Readonly<{ pid: number; sid: string; elevated: boolean }>
export type TrialWorkerExit = Readonly<{ pid: number; exitCode: number | null; terminated: boolean; cause: 'NATURAL' | 'CLEANUP' }>
export type TrialWorkerCleanup = Readonly<{ pid: number; terminated: boolean; forced: boolean }>
export type TrialWorkerProcess = Readonly<{
  token: TrialWorkerToken
  start: () => Promise<void>
  exited: Promise<TrialWorkerExit>
  cleanup: () => Promise<TrialWorkerCleanup>
}>
export type TrialWorkerIO = Readonly<{
  serve: (dispatch: (body: string, sid: string) => Promise<string>, lost: () => void) => Promise<{ close: () => Promise<void> }>
  launch: (signal: AbortSignal, request: TrialWindowsValidatorLaunchRequest) => Promise<TrialWorkerProcess>
  observe: (event: Readonly<{ kind: string; pid?: number; forced?: boolean }>) => void
}>

export function nativeTrialPipeServer(pipe: string, principals: WindowsPipePrincipals, telemetry?: PipeTelemetry): TrialWorkerIO['serve'] {
  return async (dispatch, lost) => {
    const server = await startAuthenticatedWindowsPipe(pipe, principals, dispatch, lost, telemetry)
    return { close: async () => {
      server.close()
      await bounded(server.terminated, JOINT_STAGE_LIMITS.workerCleanupMs, 'TRIAL_WORKER_NATIVE_PIPE_EXIT_UNCONFIRMED')
    } }
  }
}

async function bounded<Value>(work: Promise<Value>, timeoutMs: number, code: string): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(code)), timeoutMs)
    })])
  } finally { clearTimeout(timer) }
}

export function createSupervisedTrialTransport(expectedSid: string, io: TrialWorkerIO,
  cleanupMs: number = JOINT_STAGE_LIMITS.workerCleanupMs): (channel: TrialWindowsValidatorChannel) => Promise<void> {
  if (!/^S-1-(?:\d+-)+\d+$/.test(expectedSid) || !Number.isSafeInteger(cleanupMs)
    || cleanupMs < 1 || cleanupMs > JOINT_STAGE_LIMITS.workerCleanupMs) throw new Error('TRIAL_WORKER_CONFIGURATION_REJECTED')
  return async channel => {
    let worker: TrialWorkerProcess | undefined, closed = false, failed: Error | undefined
    let server: Awaited<ReturnType<TrialWorkerIO['serve']>> | undefined
    let pendingServer: Promise<Awaited<ReturnType<TrialWorkerIO['serve']>>> | undefined
    let pendingLaunch: Promise<TrialWorkerProcess> | undefined
    let resolveAbort!: () => void
    const aborted = new Promise<void>(resolve => { resolveAbort = resolve })
    const fail = (code: string) => {
      failed ??= new Error(code)
      if (!closed && !channel.signal.aborted) channel.fail(failed)
      resolveAbort()
    }
    const onAbort = () => { failed ??= new Error('TRIAL_WORKER_CANCELLED'); resolveAbort() }
    const observe: TrialWorkerIO['observe'] = event => {
      try { io.observe(event) } catch { fail('TRIAL_WORKER_OBSERVATION_NOT_PERSISTED') }
    }
    channel.signal.addEventListener('abort', onAbort, { once: true })
    let consumed = false, requested = false
    try {
      if (channel.signal.aborted) throw new Error('TRIAL_WORKER_CANCELLED')
      const launchRequest = channel.prepareLaunch()
      pendingServer = io.serve(async (body, sid) => {
        try {
          if (closed || failed || channel.signal.aborted || !worker || worker.token.sid !== expectedSid
            || worker.token.elevated !== false || !Number.isSafeInteger(worker.token.pid) || worker.token.pid <= 0
            || sid !== expectedSid || Buffer.byteLength(body) > 262144) throw new Error('TRIAL_WORKER_TOKEN_OR_PEER_REJECTED')
          const message = JSON.parse(body)
          if (message.operation === 'REQUEST') {
            if (requested) throw new Error('TRIAL_WORKER_REQUEST_REPLAY_REJECTED')
            requested = true
            observe({ kind: 'AUTHENTICATED_REQUEST', pid: worker.token.pid })
            return JSON.stringify(channel.request(sid))
          }
          if (message.operation !== 'RESULT' || !requested || consumed || message.tamperRejected !== true) {
            throw new Error('TRIAL_WORKER_RESULT_OR_REPLAY_REJECTED')
          }
          channel.consume(sid, message)
          consumed = true
          observe({ kind: 'RESULT_CONSUMED_ACK_RETURNED', pid: worker.token.pid })
          return JSON.stringify({ status: 'CONSUMED' })
        } catch {
          fail('TRIAL_WORKER_PROTOCOL_REJECTED')
          throw failed
        }
      }, () => { if (!closed) fail('TRIAL_WORKER_IPC_LOST') })
      server = await Promise.race([pendingServer, aborted.then(() => undefined)])
      if (!server) throw failed ?? new Error('TRIAL_WORKER_CANCELLED')
      if (failed || channel.signal.aborted) throw failed ?? new Error('TRIAL_WORKER_CANCELLED')
      pendingLaunch = io.launch(channel.signal, launchRequest)
      const launched = await Promise.race([pendingLaunch, aborted.then(() => undefined)])
      if (!launched) throw failed ?? new Error('TRIAL_WORKER_CANCELLED')
      worker = Object.freeze({ ...launched, token: Object.freeze({ ...launched.token }) })
      if (worker.token.sid !== expectedSid || worker.token.elevated !== false || !Number.isSafeInteger(worker.token.pid)
        || worker.token.pid <= 0) throw new Error('TRIAL_WORKER_OS_TOKEN_REJECTED')
      observe({ kind: 'WORKER_OBSERVED', pid: worker.token.pid })
      if (failed) throw failed
      await Promise.race([worker.start(), aborted.then(() => { throw failed ?? new Error('TRIAL_WORKER_CANCELLED') })])
      const exit = await Promise.race([worker.exited, aborted.then(() => undefined)])
      if (!exit) throw failed ?? new Error('TRIAL_WORKER_CANCELLED')
      if (exit.pid !== worker.token.pid || exit.terminated !== true || exit.cause !== 'NATURAL'
        || exit.exitCode !== 0 || !consumed) throw new Error('TRIAL_WORKER_NATURAL_EXIT_REQUIRED')
      observe({ kind: 'NATURAL_EXIT', pid: exit.pid, forced: false })
      channel.workerExited(exit.exitCode)
      if (failed) throw failed
    } catch (error) {
      fail('TRIAL_WORKER_SUPERVISION_REJECTED')
      throw error
    } finally {
      closed = true
      channel.signal.removeEventListener('abort', onAbort)
      const cleanup = async () => {
        if (!worker && pendingLaunch) worker = await pendingLaunch
        if (!worker) return
        observe({ kind: 'BEFORE_CLEANUP', pid: worker.token.pid })
        const record = await worker.cleanup()
        observe({ kind: 'AFTER_CLEANUP', pid: record.pid, forced: record.forced })
        if (record.pid !== worker.token.pid || record.terminated !== true || record.forced) {
          throw new Error('TRIAL_WORKER_CLEANUP_NOT_NATURAL')
        }
        if (failed) throw failed
      }
      try {
        await bounded(cleanup(), cleanupMs, 'TRIAL_WORKER_CLEANUP_UNCONFIRMED')
      } finally {
        await bounded((async () => {
          if (!server && pendingServer) server = await pendingServer
          await server?.close()
        })(), cleanupMs, 'TRIAL_WORKER_PIPE_CLEANUP_UNCONFIRMED')
      }
    }
  }
}
