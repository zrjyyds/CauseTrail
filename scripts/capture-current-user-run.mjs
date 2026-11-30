import { spawn } from 'node:child_process'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** File descriptors avoid asynchronous stdout/stderr copy races. No retry. */
export async function captureRunProcess({ node, args, directory, timeoutMs, stdin = 'inherit', confirmation = undefined, env = undefined }) {
  if (!path.isAbsolute(node) || !path.isAbsolute(directory) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error('USER_CAPTURE_ARGUMENTS_REJECTED')
  mkdirSync(directory, { recursive: true })
  const stdout = openSync(path.join(directory, 'stdout.raw.log'), 'wx')
  let stderr
  try { stderr = openSync(path.join(directory, 'stderr.raw.log'), 'wx') }
  catch (error) { closeSync(stdout); throw error }
  let timedOut = false, spawnError = false, captureComplete = false, child
  const startedAt = new Date().toISOString()
  let result
  try {
    child = spawn(node, args, { windowsHide: true, stdio: [confirmation === undefined ? stdin : 'pipe', stdout, stderr], ...(env ? { env } : {}) })
    let stdinError = false
    if (confirmation !== undefined) {
      child.stdin.on('error', () => { stdinError = true })
      child.stdin.end(confirmation + '\n')
    }
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    const closed = await new Promise(resolve => {
      child.once('error', () => { spawnError = true })
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    clearTimeout(timer)
    fsyncSync(stdout); fsyncSync(stderr)
    captureComplete = !spawnError && !timedOut
    result = { startedAt, endedAt: new Date().toISOString(), pid: child.pid ?? null,
      osExitCode: closed.code, signal: closed.signal, spawnError, timedOut, captureComplete, stdinError,
      descendantsExitConfirmation: timedOut ? 'NOT_VERIFIED' : 'CONTROLLER_OWNS_WORKER_AND_CONTAINER_CLEANUP', automaticRetries: 0,
      status: closed.code === 0 && !closed.signal && captureComplete && !stdinError ? 'CHILD_EXITED_ZERO' : 'BLOCKED' }
  } finally {
    closeSync(stdout); closeSync(stderr)
    if (!result) result = { startedAt, endedAt: new Date().toISOString(), pid: child?.pid ?? null,
      osExitCode: null, spawnError, timedOut, captureComplete: false, status: 'NOT_VERIFIED', automaticRetries: 0 }
    writeFileSync(path.join(directory, 'PROCESS_RESULT.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
  }
  return result
}

export function captureInvocation(argv) {
  const [node, entry, mode, inputPath, inputSha, packagePath, packageSha, directory, ...authority] = argv
  const versionMutation = mode === 'version-install' || mode === 'version-finalize'
  const guardian = mode === 'run-input-guardian'
  const runLaunch = mode === 'run-input-launch' || guardian
  const readonly = ['version-preflight', 'version-inspect', 'run-input-preflight'].includes(mode)
  const absolute = p => typeof p === 'string' && path.isAbsolute(p) && path.resolve(p) === p
  const digest = h => /^[a-f0-9]{64}$/.test(h ?? '')
  if ((!versionMutation && !runLaunch && !readonly) || ![node, entry, inputPath, packagePath, directory].every(absolute)
    || !digest(inputSha) || !digest(packageSha) || authority.length !== (runLaunch ? 3 : versionMutation ? 1 : 0)) {
    throw Error('USER_CAPTURE_ARGUMENTS_REJECTED')
  }
  if (versionMutation || runLaunch) {
    const [grantDirectory, bindingPath, bindingSha] = authority
    if (!absolute(grantDirectory) || !lstatSync(grantDirectory).isDirectory() || realpathSync(grantDirectory) !== grantDirectory) {
      throw Error('USER_CAPTURE_GRANT_DIRECTORY_REQUIRED')
    }
    const related = (a, b) => b.toLowerCase() === a.toLowerCase() || b.toLowerCase().startsWith(a.toLowerCase() + path.sep)
    if (related(directory, grantDirectory) || related(grantDirectory, directory)) throw Error('USER_CAPTURE_LOG_GRANT_OVERLAP')
    if (runLaunch && (!absolute(bindingPath) || !digest(bindingSha)
      || !lstatSync(bindingPath).isFile() || realpathSync(bindingPath) !== bindingPath)) {
      throw Error('USER_CAPTURE_BINDING_REQUIRED')
    }
  }
  const env = mode.startsWith('version-') ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    LOCALAPPDATA: process.env.LOCALAPPDATA } : undefined
  return { node, args: [entry, mode, inputPath, inputSha, packagePath, packageSha, ...authority], directory,
    timeoutMs: guardian ? 3660000 : runLaunch ? 2760000 : 120000, stdin: 'ignore', env }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const result = await captureRunProcess(captureInvocation(process.argv.slice(2)))
  console.log(JSON.stringify(result))
  process.exitCode = result.status === 'CHILD_EXITED_ZERO' ? 0 : Number.isInteger(result.osExitCode) && result.osExitCode > 0 && result.osExitCode <= 255 ? result.osExitCode : 1
}
