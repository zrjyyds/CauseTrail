import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { codingSha256 } from './coding-execution-evidence.js'
import { createTrustedCandidateExecution, type CandidateExecutionDispatch, type CandidateExecutionLaunch } from './trusted-candidate-execution.js'
import { JOINT_CONTROLLER_SID, JOINT_VALIDATOR_SID, nativeValidatorBootstrap, boundedNativeWait } from './trial-native-validator.js'
import type { CommandExecutionResult } from '../execution/types.js'
import type { TrialWorkerExit, TrialWorkerCleanup } from './trial-worker-supervision.js'
import { CANDIDATE_CODE_FILES, JOINT_CODE_FILES } from './trial-joint-assets.js'

export const JOINT_CANDIDATE_SID = 'S-1-5-21-4275230604-61085315-700931950-1036'
export const NATIVE_CANDIDATE_FILES = CANDIDATE_CODE_FILES
export type NativeCandidateDeployment = Readonly<{
  executionMode: 'APPROVED_SESSION_TEST_ONLY' | 'FORMAL_WINDOWS_JOINT_V1' | 'WINDOWS_JOINT_TEST_ONLY_V1'; versionRoot: string; taskId: string; runId: string; taskDigest: string
  layout?: 'JOINT_CODE_V1'
  sourceFile: string; runnerSha256: string; attempts: Readonly<{ A: string; B: string }>
  command: Readonly<{ program: string; args: readonly string[]; cwd: '.'; timeoutMs: number; maxOutputBytes: number }>
  budget: Readonly<Record<string, number>>
  files: readonly Readonly<{ path: string; length: number; sha256: string }>[]
}>
export type NativeCandidateLaunchMessage = ReturnType<typeof prepareNativeCandidateLaunch>
type Cleanup = TrialWorkerCleanup & { handlesClosed: boolean; descendantsRemaining: number }
export type NativeCandidatePreparation = Readonly<{
  mode: 'WINDOWS_NATIVE_CURRENT_CANDIDATE' | 'OFFLINE_PRE_PROCESSSTART'
  deployment: NativeCandidateDeployment
  execution: Readonly<{ mode: 'TEST_ONLY_ISOLATED' | 'WINDOWS_NATIVE'; adapter: ReturnType<typeof createTrustedCandidateExecution> }>
  close: () => Promise<void>
}>
const preparations = new WeakSet<object>()
export function assertNativeCandidatePreparation(value: NativeCandidatePreparation): void {
  if (!value || !preparations.has(value)) throw new Error('TRIAL_NATIVE_CANDIDATE_CAPABILITY_REQUIRED')
}

export function prepareNativeCandidateLaunch(deployment: NativeCandidateDeployment, dispatch: CandidateExecutionDispatch) {
  const approved = dispatch.approvedCandidate, request = approved?.hostRequest
  if (!approved || !request || approved.hostRequestDigest !== request.digest
    || request.purpose !== (deployment.executionMode === 'APPROVED_SESSION_TEST_ONLY' ? 'OFFLINE_TEST_ONLY' : deployment.executionMode)
    || (deployment.executionMode !== 'APPROVED_SESSION_TEST_ONLY' && (request.formal?.executionMode !== (deployment.executionMode === 'WINDOWS_JOINT_TEST_ONLY_V1' ? 'WINDOWS_NATIVE_TEST_ONLY' : 'WINDOWS_NATIVE')
      || request.formal.approvalId !== approved.approvalId || request.formal.candidateSha256 !== approved.candidateSha256
      || request.formal.snapshotSha256 !== approved.snapshotSha256 || request.formal.attemptId !== dispatch.binding.attemptId))
    || request.scope.taskId !== deployment.taskId || request.scope.runId !== deployment.runId
    || dispatch.binding.taskId !== deployment.taskId || dispatch.binding.runId !== deployment.runId
    || dispatch.binding.attemptId !== deployment.attempts.B || approved.sourceFile !== deployment.sourceFile
    || approved.candidateVersion !== approved.applicationId || approved.runnerSha256 !== deployment.runnerSha256
    || request.scope.command.runnerSha256 !== deployment.runnerSha256
    || dispatch.command !== deployment.command.program || dispatch.workingDirectory !== request.scope.workspace.root
    || dispatch.timeoutMs !== deployment.command.timeoutMs || dispatch.maxOutputBytes !== deployment.command.maxOutputBytes
    || dispatch.environment.NODE_OPTIONS !== `--import=${pathToFileURL(path.join(deployment.versionRoot, 'code/coding-v2-network-guard.mjs')).href}`
    || sha256Canonical(request.scope.budget) !== sha256Canonical(deployment.budget)
    || request.scope.command.program !== deployment.command.program
    || sha256Canonical(request.scope.command.args) !== sha256Canonical(deployment.command.args)
    || request.scope.command.cwd !== deployment.command.cwd || Date.now() + dispatch.timeoutMs >= Date.parse(request.expiresAt)
    || codingSha256(dispatch.environment.MINICODE_CODING_FILES ?? '') !== approved.snapshotSha256) {
    throw new Error('TRIAL_NATIVE_CANDIDATE_LAUNCH_BINDING_REJECTED')
  }
  const { digest, ...requestFields } = request
  const { requestDigest, ...dispatchFields } = dispatch
  if (digest !== sha256Canonical(requestFields) || requestDigest !== sha256Canonical(dispatchFields)) {
    throw new Error('TRIAL_NATIVE_CANDIDATE_DIGEST_REJECTED')
  }
  return Object.freeze({ kind: 'LAUNCH' as const, dispatch, dispatchCanonical: canonicalJson(dispatchFields),
    hostRequestCanonical: canonicalJson(requestFields), scope: request.scope, authorizationId: approved.authorizationId,
    candidateSha256: approved.candidateSha256, brokerPipe: `\\\\.\\pipe\\minicode-t2-${deployment.runId}` })
}

function createPreparation(deployment: NativeCandidateDeployment, workspaceRoot: string,
  mode: NativeCandidatePreparation['mode'], launch: (message: NativeCandidateLaunchMessage) => Promise<CandidateExecutionLaunch>,
  close: () => Promise<void>): NativeCandidatePreparation {
  const copied = structuredClone(deployment)
  const pinned = Object.freeze({ ...copied, attempts: Object.freeze(copied.attempts), command: Object.freeze({ ...copied.command,
    args: Object.freeze([...copied.command.args]) }), budget: Object.freeze(copied.budget), files: Object.freeze(copied.files.map(file => Object.freeze(file))) })
  const adapter = createTrustedCandidateExecution({ program: process.execPath,
    programSha256: codingSha256(readFileSync(process.execPath)), workspaceRoot,
    expectedSid: mode === 'WINDOWS_NATIVE_CURRENT_CANDIDATE' ? JOINT_CANDIDATE_SID : 'S-1-5-21-1-2-3-9999',
    forbiddenSids: [JOINT_CONTROLLER_SID, JOINT_VALIDATOR_SID],
    proof: mode === 'WINDOWS_NATIVE_CURRENT_CANDIDATE' ? 'WINDOWS_EXTERNAL_TOKEN' : 'OFFLINE_MOCK',
    launch: dispatch => launch(prepareNativeCandidateLaunch(pinned, dispatch)) })
  const executionMode = pinned.executionMode !== 'APPROVED_SESSION_TEST_ONLY' && mode === 'WINDOWS_NATIVE_CURRENT_CANDIDATE' ? 'WINDOWS_NATIVE' : 'TEST_ONLY_ISOLATED'
  const preparation = Object.freeze({ mode, deployment: pinned, execution: Object.freeze({ mode: executionMode, adapter }), close })
  preparations.add(preparation)
  return preparation
}

export function createOfflineNativeCandidatePreflight(options: Readonly<{
  deployment: NativeCandidateDeployment; workspaceRoot: string
  beforeProcessStart: (message: NativeCandidateLaunchMessage) => Promise<never>
}>): NativeCandidatePreparation {
  return createPreparation(options.deployment, options.workspaceRoot, 'OFFLINE_PRE_PROCESSSTART', async message => {
    await options.beforeProcessStart(message)
    throw new Error('TRIAL_NATIVE_CANDIDATE_OFFLINE_BOUNDARY_MUST_STOP')
  }, async () => undefined)
}

export async function createNativeCandidatePreparation(options: Readonly<{
  deployment: NativeCandidateDeployment; deploymentDigest: string; workspaceRoot: string; signal?: AbortSignal
}>): Promise<NativeCandidatePreparation> {
  const deployment = structuredClone(options.deployment), root = deployment.versionRoot, code = path.join(root, 'code')
  const required = deployment.layout === 'JOINT_CODE_V1' ? JOINT_CODE_FILES : NATIVE_CANDIDATE_FILES
  if (process.platform !== 'win32' || !['APPROVED_SESSION_TEST_ONLY', 'FORMAL_WINDOWS_JOINT_V1', 'WINDOWS_JOINT_TEST_ONLY_V1'].includes(deployment.executionMode)
    || (deployment.executionMode !== 'APPROVED_SESSION_TEST_ONLY' && deployment.layout !== 'JOINT_CODE_V1')
    || (deployment.layout !== undefined && deployment.layout !== 'JOINT_CODE_V1')
    || !/^C:\\Program Files\\MiniCodeJointController\\versions\\[A-Za-z0-9-]{1,80}$/.test(root)
    || sha256Canonical(deployment) !== options.deploymentDigest || process.execPath !== path.join(code, 'node.exe')
    || fileURLToPath(import.meta.url) !== path.join(code, 'src/multi-agent/controller.mjs')
    || deployment.attempts.A !== `${deployment.runId}-attempt-A` || deployment.attempts.B !== `${deployment.runId}-attempt-B`
    || deployment.files.length !== required.length
    || ![deployment.taskId, deployment.runId].every(value => /^[A-Za-z0-9_-]{1,100}$/.test(value))
    || ![deployment.taskDigest, deployment.runnerSha256].every(value => /^[a-f0-9]{64}$/.test(value))
    || deployment.command.program !== path.join(code, 'node.exe') || deployment.command.cwd !== '.'
    || sha256Canonical(deployment.command.args) !== sha256Canonical(['check.mjs'])
    || !Number.isSafeInteger(deployment.command.timeoutMs) || deployment.command.timeoutMs < 1 || deployment.command.timeoutMs > 60000
    || !Number.isSafeInteger(deployment.command.maxOutputBytes) || deployment.command.maxOutputBytes < 1 || deployment.command.maxOutputBytes > 1048576
    || new Set(deployment.files.map(file => file.path)).size !== required.length
    || deployment.files.some(file => !required.includes(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !Number.isSafeInteger(file.length) || file.length < 1 || file.length > 128 * 1024 * 1024)) {
    throw new Error('TRIAL_NATIVE_CANDIDATE_FIXED_CONTROLLER_REQUIRED')
  }
  if (deployment.layout === 'JOINT_CODE_V1' && deployment.files.find(file => file.path === 'runtime/ttl-runner.mjs')?.sha256 !== deployment.runnerSha256) {
    throw new Error('TRIAL_NATIVE_CANDIDATE_FIXED_RUNNER_REQUIRED')
  }
  if (sha256Canonical(JSON.parse(readFileSync(path.join(code, 'assets.json'), 'utf8'))) !== options.deploymentDigest) {
    throw new Error('TRIAL_NATIVE_CANDIDATE_MANIFEST_REJECTED')
  }
  for (const asset of deployment.files) {
    const file = path.join(code, asset.path), stat = lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink() || realpathSync.native(file) !== file || stat.size !== asset.length
      || codingSha256(readFileSync(file)) !== asset.sha256) throw new Error('TRIAL_NATIVE_CANDIDATE_ASSET_REJECTED')
  }
  const formal = deployment.executionMode !== 'APPROVED_SESSION_TEST_ONLY'
  const temp = realpathSync.native(tmpdir())
  if (!options.workspaceRoot.startsWith(temp + path.sep)
    || (formal && (temp !== path.join(root, 'control', deployment.runId, 'session')
      || options.workspaceRoot !== path.join(temp, 'workspace')))) throw new Error('TRIAL_NATIVE_CANDIDATE_TEMP_BOUNDARY_REJECTED')
  const nonce = randomBytes(16).toString('hex'), script = deployment.files.find(file => file.path === 'scripts/t2-trusted-execution-supervisor.ps1')!
  options.signal?.throwIfAborted()
  const child = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-EncodedCommand', nativeValidatorBootstrap(path.join(code, script.path), script.sha256, nonce, process.pid, true)],
    { windowsHide: true, cwd: root, env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32',
      TEMP: temp, TMP: temp }, stdio: ['pipe', 'pipe', 'pipe'] })
  const pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  let failed: Error | undefined, closing = false, closePromise: Promise<void> | undefined
  const receive = <Value>(key: string) => {
    const promise = new Promise<Value>((resolve, reject) => pending.set(key, { resolve, reject }))
    void promise.catch(() => undefined)
    return promise
  }
  const ready = receive<void>('READY')
  const credentialsReady = receive<void>('CREDENTIALS_READY')
  const fail = (error: Error) => {
    failed ??= error
    for (const waiter of pending.values()) waiter.reject(failed)
    pending.clear()
    if (!child.stdin.destroyed) child.stdin.end()
  }
  const send = (value: object) => {
    if (failed || child.stdin.destroyed) throw failed ?? new Error('TRIAL_NATIVE_CANDIDATE_OWNER_CLOSED')
    child.stdin.write(JSON.stringify({ ...value, nonce }) + '\n')
  }
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    try {
      if (!line.startsWith('T2OWNER\t') && !line.startsWith('{')) return
      if (line.length > 262144) throw new Error('TRIAL_NATIVE_CANDIDATE_FRAME_TOO_LARGE')
      const frame = JSON.parse(line.startsWith('T2OWNER\t') ? line.slice(8) : line)
      if (!line.startsWith('T2OWNER\t') && frame.kind !== 'FAILED') return
      if (frame.nonce !== nonce || frame.ownerPid !== child.pid) throw new Error('TRIAL_NATIVE_CANDIDATE_OWNER_REJECTED')
      if (frame.kind === 'FIRST_ERROR' || frame.kind === 'ERROR' || frame.kind === 'FAILED') {
        const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(frame.code) ? frame.code : 'NATIVE_FAILURE'
        const category = /^[A-Za-z.]{1,100}$/.test(frame.exceptionType) ? frame.exceptionType : 'Unknown'
        throw new Error(`TRIAL_NATIVE_CANDIDATE_OWNER_FAILED:${code}:${category}:${Number.isSafeInteger(frame.nativeError) ? frame.nativeError : 'NOT_RECORDED'}`)
      }
      if (frame.kind === 'OWNER_READY') {
        for (const token of [frame.controller, frame.owner]) {
          if (token.sid !== JOINT_CONTROLLER_SID || token.elevated !== false || token.integritySid !== 'S-1-16-8192'
            || !Number.isFinite(Date.parse(token.createdAt))) throw new Error('TRIAL_NATIVE_CANDIDATE_CONTROLLER_TOKEN_REJECTED')
        }
        if (frame.controller.pid !== process.pid || frame.owner.pid !== child.pid) throw new Error('TRIAL_NATIVE_CANDIDATE_CONTROLLER_PID_REJECTED')
        const waiter = pending.get('READY')
        if (!waiter) throw new Error('TRIAL_NATIVE_CANDIDATE_READY_REPLAY')
        pending.delete('READY'); waiter.resolve(undefined)
      } else if (frame.kind === 'OWNER_CREDENTIALS_READY') {
        const waiter = pending.get('CREDENTIALS_READY')
        if (pending.has('READY') || !waiter) throw new Error('TRIAL_NATIVE_CANDIDATE_CREDENTIAL_PHASE_REJECTED')
        pending.delete('CREDENTIALS_READY'); waiter.resolve(undefined)
      } else if (frame.kind === 'REPLY') {
        const key = frame.executionId + ':' + frame.replyKind, waiter = pending.get(key)
        if (!waiter) throw new Error('TRIAL_NATIVE_CANDIDATE_REPLY_REPLAY')
        pending.delete(key); waiter.resolve(frame.value)
      }
    } catch (error) { fail(error instanceof Error ? error : new Error('TRIAL_NATIVE_CANDIDATE_FRAME_REJECTED')) }
  })
  child.stderr.resume()
  child.on('error', fail)
  child.stdin.on('error', fail)
  const closed = new Promise<void>((resolve, reject) => child.once('close', code => {
    lines.close()
    if (code !== 0 || !closing || pending.size) { const error = failed ?? new Error('TRIAL_NATIVE_CANDIDATE_OWNER_EXIT_REJECTED'); fail(error); reject(error) }
    else resolve()
  }))
  void closed.catch(() => undefined)
  const close = () => closePromise ??= (async () => {
    options.signal?.removeEventListener('abort', abort)
    closing = true
    if (!failed) send({ kind: 'OWNER_CLOSE' })
    const timer = setTimeout(() => { fail(new Error('TRIAL_NATIVE_CANDIDATE_OWNER_CLOSE_TIMEOUT')); child.kill() }, 5000)
    try { await closed } finally { clearTimeout(timer) }
  })()
  const abort = () => { fail(new Error('TRIAL_NATIVE_CANDIDATE_CANCELLED')); void close().catch(() => undefined) }
  if (options.signal?.aborted) abort()
  else options.signal?.addEventListener('abort', abort, { once: true })
  const startupTimer = setTimeout(() => fail(new Error('TRIAL_NATIVE_CANDIDATE_OWNER_READY_TIMEOUT')), 10000)
  try { await ready } catch (error) { try { await close() } catch {} throw error } finally { clearTimeout(startupTimer) }
  try { await boundedNativeWait(credentialsReady, 30 * 60 * 1000, 'TRIAL_NATIVE_CANDIDATE_CREDENTIAL_TIMEOUT') }
  catch (error) { try { await close() } catch {} throw error }
  options.signal?.removeEventListener('abort', abort)
  return createPreparation(deployment, options.workspaceRoot, 'WINDOWS_NATIVE_CURRENT_CANDIDATE', async message => {
    const id = message.dispatch.executionId
    const observed = receive<CandidateExecutionLaunch['observation']>(id + ':OBSERVED')
    const result = receive<CommandExecutionResult>(id + ':RESULT'), exited = receive<TrialWorkerExit>(id + ':EXIT')
    const cleaned = receive<Cleanup>(id + ':CLEANUP')
    send({ kind: 'CANDIDATE_APPROVED', taskId: deployment.taskId, runId: deployment.runId,
      attemptId: deployment.attempts.B, approvedCandidate: message.dispatch.approvedCandidate })
    send(message)
    const observation = await observed
    let cleanupRequested = false
    return { observation, result, process: { token: { pid: observation.pid, sid: observation.sid, elevated: observation.elevated }, exited,
      start: async () => { send({ kind: 'START', executionId: id }) },
      cleanup: async () => { if (!cleanupRequested) { cleanupRequested = true; send({ kind: 'CLEANUP', executionId: id }) }; return cleaned } },
    confirmCleanup: async () => cleaned }
  }, close)
}
