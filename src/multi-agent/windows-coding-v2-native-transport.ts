import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { emitPipeDiagnostic, nativePipeDiagnostic, pipeOperation, safePipeError, type PipeTelemetry } from './windows-pipe-telemetry.js'

export const WINDOWS_REVIEWER_SID = 'S-1-5-21-4275230604-61085315-700931950-1032'
export const WINDOWS_EXECUTOR_SID = 'S-1-5-21-4275230604-61085315-700931950-1033'
export type WindowsPipePrincipals = Readonly<{ reviewerSid: string; executorSid: string }>
const launcher = fileURLToPath(new URL('../../scripts/windows-coding-v2-pipe-native.ps1', import.meta.url))

function helper(mode: 'server' | 'client' | 'inspect', pipe: string, principals: WindowsPipePrincipals) {
  if (process.platform !== 'win32' || !/^\\\\[.?]\\pipe\\minicode-[A-Za-z0-9_.-]{1,90}$/.test(pipe)) throw new Error('WINDOWS_NAMED_PIPE_REQUIRED')
  if (![principals.reviewerSid, principals.executorSid].every(sid => /^S-1-5-(\d+-)*\d+$/.test(sid))) throw new Error('PIPE_PRINCIPALS_REQUIRED')
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', launcher, '-Mode', mode, '-PipeName', pipe,
    '-ReviewerSid', principals.reviewerSid, '-ExecutorSid', principals.executorSid, '-OwnerProcessId', String(process.pid)],
  { windowsHide: true, env: { SystemRoot: systemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: path.join(systemRoot, 'System32') }, stdio: ['pipe', 'pipe', 'pipe'] })
}

export async function startAuthenticatedWindowsPipe(pipe: string, principals: WindowsPipePrincipals,
  dispatch: (body: string, authenticatedSid: string) => Promise<string>, unavailable: (error?: Error) => void, telemetry?: PipeTelemetry) {
  const child = helper('server', pipe, principals)
  const terminated = new Promise<void>(resolve => child.once('close', () => resolve()))
  emitPipeDiagnostic(telemetry, 'SERVER_HELPER_CREATED', { helperPid: child.pid })
  child.once('spawn', () => emitPipeDiagnostic(telemetry, 'SERVER_HELPER_SPAWNED', { helperPid: child.pid }))
  const stderr = createInterface({ input: child.stderr })
  stderr.on('line', line => nativePipeDiagnostic(telemetry, line, child.pid))
  child.once('close', () => stderr.close())
  let closed = false, ready = false, active = false, failure = '', securityDescriptor = ''
  const lines = createInterface({ input: child.stdout })
  child.stderr.on('data', data => { failure = (failure + data.toString()).slice(-4096) })
  const close = () => { if (!closed) { closed = true; lines.close(); stderr.close(); child.kill() } }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { emitPipeDiagnostic(telemetry, 'SERVER_STARTUP_TIMEOUT', { helperPid: child.pid }); fail(new Error('PIPE_NATIVE_STARTUP_TIMEOUT')) }, 15000)
    const fail = (error: Error) => {
      if (closed) return
      emitPipeDiagnostic(telemetry, ready ? 'SERVER_TRANSPORT_ERROR' : 'SERVER_STARTUP_ERROR', { helperPid: child.pid, ...safePipeError(error) })
      clearTimeout(timer); close(); unavailable(error); reject(error)
    }
    child.once('error', error => { emitPipeDiagnostic(telemetry, 'SERVER_PROCESS_ERROR', { helperPid: child.pid, ...safePipeError(error) }); fail(error) })
    child.stdin.on('error', error => { emitPipeDiagnostic(telemetry, 'SERVER_STDIN_ERROR', { helperPid: child.pid, ...safePipeError(error) }); fail(error) })
    child.stdout.on('error', fail)
    child.stderr.on('error', fail)
    lines.on('error', fail)
    stderr.on('error', fail)
    lines.on('close', () => { if (!closed) fail(new Error('EPIPE')) })
    child.once('exit', (exitCode, signal) => { emitPipeDiagnostic(telemetry, 'SERVER_HELPER_EXIT', { helperPid: child.pid, exitCode, signal }); if (!closed) fail(new Error('PIPE_NATIVE_FAILED:' + failure)) })
    lines.on('line', line => {
      const fields = line.split('\t')
      if (!ready && fields[0] === 'READY' && fields.length === 2) {
        securityDescriptor = Buffer.from(fields[1], 'base64').toString('utf8')
        emitPipeDiagnostic(telemetry, 'SERVER_READY', { helperPid: child.pid })
        ready = true; clearTimeout(timer); resolve(); return
      }
      if (!ready || fields[0] !== 'AUTH' || fields.length !== 3 || fields[1] !== principals.executorSid || active) { emitPipeDiagnostic(telemetry, 'FRAME_REJECTED', { helperPid: child.pid }); fail(new Error('IPC_FRAME_REJECTED')); return }
      active = true
      const body = Buffer.from(fields[2], 'base64').toString('utf8')
      if (Buffer.byteLength(body) > 262144) { emitPipeDiagnostic(telemetry, 'FRAME_SIZE_REJECTED', { helperPid: child.pid }); fail(new Error('IPC_FRAME_TOO_LARGE')); return }
      const operation = pipeOperation(body)
      emitPipeDiagnostic(telemetry, 'AUTHENTICATED_DISPATCH_BEGIN', { helperPid: child.pid, operation })
      void Promise.resolve().then(() => dispatch(body, fields[1])).then(response => {
        emitPipeDiagnostic(telemetry, 'DISPATCH_RETURNED', { helperPid: child.pid, operation, bytes: Buffer.byteLength(response) })
        if (!closed) child.stdin.write(Buffer.from(response, 'utf8').toString('base64') + '\n')
      }).catch(error => {
        const safe = safePipeError(error)
        emitPipeDiagnostic(telemetry, 'DISPATCH_ERROR', { helperPid: child.pid, operation, ...safe })
        fail(new Error(safe.errorCode))
      }).finally(() => { active = false })
    })
  })
  return Object.freeze({ close, terminated, securityDescriptor })
}

export async function authenticatedWindowsPipeClient(pipe: string, principals: WindowsPipePrincipals, body: string, inspect = false, telemetry?: PipeTelemetry): Promise<string> {
  if (Buffer.byteLength(body) > 262144) throw new Error('IPC_FRAME_TOO_LARGE')
  const child = helper(inspect ? 'inspect' : 'client', pipe, principals)
  const operation = pipeOperation(body)
  emitPipeDiagnostic(telemetry, 'CLIENT_HELPER_CREATED', { helperPid: child.pid, operation })
  child.once('spawn', () => emitPipeDiagnostic(telemetry, 'CLIENT_HELPER_SPAWNED', { helperPid: child.pid, operation }))
  const stderr = createInterface({ input: child.stderr })
  stderr.on('line', line => nativePipeDiagnostic(telemetry, line, child.pid))
  child.once('close', () => stderr.close())
  return new Promise((resolve, reject) => {
    let output = '', error = '', settled = false
    const fail = (value: Error) => {
      if (settled) return
      settled = true
      emitPipeDiagnostic(telemetry, 'CLIENT_PROCESS_ERROR', { helperPid: child.pid, operation, ...safePipeError(value) })
      clearTimeout(timer); stderr.close(); child.kill(); reject(value)
    }
    const timer = setTimeout(() => { emitPipeDiagnostic(telemetry, 'CLIENT_TIMEOUT', { helperPid: child.pid, operation }); fail(new Error('IPC_TIMEOUT')) }, 40000)
    child.once('error', error => { emitPipeDiagnostic(telemetry, 'CLIENT_HELPER_PROCESS_ERROR', { helperPid: child.pid, operation, ...safePipeError(error) }); fail(error) })
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stderr.on('error', fail)
    stderr.on('error', fail)
    child.stdout.on('data', data => { output += data.toString(); if (output.length > 400000) child.kill() })
    child.stderr.on('data', data => { error = (error + data.toString()).slice(-4096) })
    child.once('exit', (code, signal) => {
      emitPipeDiagnostic(telemetry, 'CLIENT_HELPER_EXIT', { helperPid: child.pid, operation, exitCode: code, signal })
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      if (code !== 0 || !/^RESULT\t[^\r\n]+\r?\n?$/.test(output)) reject(new Error('PIPE_NATIVE_CLIENT_REJECTED:' + (telemetry ? 'SEE_SAFE_NATIVE_DIAGNOSTICS' : error)))
      else { emitPipeDiagnostic(telemetry, 'CLIENT_RESULT_READ', { helperPid: child.pid, operation }); resolve(Buffer.from(output.trim().slice(7), 'base64').toString('utf8')) }
    })
    child.stdin.end(body + '\n')
  })
}
