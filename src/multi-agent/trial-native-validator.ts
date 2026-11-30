import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createSupervisedTrialTransport, nativeTrialPipeServer, type TrialWorkerExit, type TrialWorkerIO,
  type TrialWorkerCleanup, type TrialWorkerProcess } from './trial-worker-supervision.js'
import type { TrialWindowsValidatorChannel, TrialWindowsValidatorLaunchRequest } from './trial-windows-validator-gate.js'
import type { PipeDiagnosticContext } from './windows-pipe-telemetry.js'
import { JOINT_CODE_FILES, jointCodePaths } from './trial-joint-assets.js'

export const JOINT_CONTROLLER_SID = 'S-1-5-21-4275230604-61085315-700931950-1035'
export const JOINT_VALIDATOR_SID = 'S-1-5-21-4275230604-61085315-700931950-1034'
export const NATIVE_VALIDATOR_FILES = Object.freeze(['controller/runtime/controller.mjs', 'worker/runtime/validator.mjs',
  'scripts/trial-windows-validator-host.ps1', 'scripts/t2-owned-process-native.cs',
  'scripts/windows-coding-v2-pipe-native.ps1', 'scripts/windows-coding-v2-pipe-native.cs', 'node/node.exe',
  'controller/coding-v2-network-guard.mjs'])
export type NativeValidatorDeployment = Readonly<{
  root: string; taskId: string; runId: string; taskDigest: string; attemptId: string
  layout?: 'JOINT_CODE_V1'
  executionMode?: 'FORMAL_WINDOWS_JOINT_V1' | 'WINDOWS_JOINT_TEST_ONLY_V1'
  assets: readonly Readonly<{ file: string; bytes: number; sha256: string }>[]
}>
export type NativeValidatorPreparation = Readonly<{
  mode: 'WINDOWS_SUPERVISED_TEST_ONLY' | 'WINDOWS_SUPERVISED_JOINT'; expectedSid: typeof JOINT_VALIDATOR_SID
  timeoutMs?: number
  transport: (channel: TrialWindowsValidatorChannel) => Promise<void>
}>
const preparations = new WeakSet<object>()
export function assertNativeValidatorPreparation(value: unknown): asserts value is NativeValidatorPreparation {
  if (!value || typeof value !== 'object' || !preparations.has(value)) throw new Error('TRIAL_NATIVE_VALIDATOR_CAPABILITY_REQUIRED')
}

export type NativeValidatorIdentity = Readonly<{ pid: number; sid: string; elevated: boolean; integrity: string;
  startTicks: string; jobMember: boolean; ownerPid: number }>
export function assertNativeValidatorIdentity(value: NativeValidatorIdentity, ownerPid: number): void {
  if (!value || value.sid !== JOINT_VALIDATOR_SID || value.elevated !== false || value.integrity !== 'S-1-16-8192'
    || !Number.isSafeInteger(ownerPid) || ownerPid <= 0 || !Number.isSafeInteger(value.pid)
    || value.pid <= 0 || value.pid === ownerPid || value.ownerPid !== ownerPid
    || !/^\d{17,19}$/.test(value.startTicks) || value.jobMember !== true) throw new Error('TRIAL_NATIVE_VALIDATOR_TOKEN_REJECTED')
}

export function assertNativeValidatorExit(value: TrialWorkerExit & { startTicks: string }, identity: NativeValidatorIdentity): void {
  if (!value || value.pid !== identity.pid || value.startTicks !== identity.startTicks || value.terminated !== true
    || value.cause !== 'NATURAL' || !Number.isSafeInteger(value.exitCode)) throw new Error('TRIAL_NATIVE_VALIDATOR_EXIT_REJECTED')
}

export function assertNativeValidatorScope(deployment: NativeValidatorDeployment, digest: string): void {
  const required = deployment?.layout === 'JOINT_CODE_V1' ? JOINT_CODE_FILES.map(file => 'code/' + file) : NATIVE_VALIDATOR_FILES
  if (!deployment || sha256Canonical(deployment) !== digest
    || !/^C:\\Program Files\\MiniCodeJointController\\versions\\[A-Za-z0-9-]{1,80}$/.test(deployment.root)
    || ![deployment.taskId, deployment.runId].every(value => /^[A-Za-z0-9_-]{1,100}$/.test(value))
    || deployment.attemptId !== `${deployment.runId}-attempt-B`
    || (deployment.layout !== undefined && deployment.layout !== 'JOINT_CODE_V1')
    || (deployment.executionMode !== undefined && (deployment.layout !== 'JOINT_CODE_V1'
      || !['FORMAL_WINDOWS_JOINT_V1', 'WINDOWS_JOINT_TEST_ONLY_V1'].includes(deployment.executionMode)))
    || !/^[a-f0-9]{64}$/.test(deployment.taskDigest) || !Array.isArray(deployment.assets) || deployment.assets.length !== required.length
    || new Set(deployment.assets.map(item => item.file)).size !== required.length
    || deployment.assets.some(item => !item || !required.includes(item.file) || !/^[a-f0-9]{64}$/.test(item.sha256)
      || !Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > 128 * 1024 * 1024)) {
    throw new Error('TRIAL_NATIVE_VALIDATOR_DEPLOYMENT_REJECTED')
  }
}

export function assertNativeValidatorLaunch(deployment: NativeValidatorDeployment, request: TrialWindowsValidatorLaunchRequest): void {
  const expectedMode = deployment.executionMode === 'WINDOWS_JOINT_TEST_ONLY_V1' ? 'WINDOWS_NATIVE_TEST_ONLY' : 'WINDOWS_NATIVE'
  if ((deployment.layout === 'JOINT_CODE_V1' && (request.snapshot.request.formal?.executionMode !== expectedMode
      || request.snapshot.request.purpose !== (deployment.executionMode ?? 'FORMAL_WINDOWS_JOINT_V1')))
    || request.binding.taskId !== deployment.taskId || request.binding.runId !== deployment.runId
    || request.snapshot.binding.taskId !== deployment.taskId || request.snapshot.binding.runId !== deployment.runId
    || request.snapshot.testBinding?.attemptId !== deployment.attemptId
    || request.binding.snapshotDigest !== sha256Canonical(request.snapshot)
    || request.binding.evidenceDigest !== sha256Canonical(request.snapshot.artifacts)
    || request.binding.planDigest !== request.snapshot.binding.planDigest) throw new Error('TRIAL_NATIVE_VALIDATOR_LAUNCH_SCOPE_REJECTED')
}

function deferred<Value>() {
  let resolve!: (value: Value) => void, reject!: (error: Error) => void
  const promise = new Promise<Value>((accept, fail) => { resolve = accept; reject = fail })
  void promise.catch(() => undefined)
  return { promise, resolve, reject }
}
export async function boundedNativeWait<Value>(promise: Promise<Value>, ms: number,
  reason = 'TRIAL_NATIVE_VALIDATOR_WAIT_TIMEOUT'): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(reason)), ms)
  })]) } finally { clearTimeout(timer) }
}
const bounded = boundedNativeWait

export function nativeValidatorBootstrap(file: string, sha256: string, nonce: string, controllerPid: number, candidateOwner = false, jointCode = false): string {
  const fixedPath = candidateOwner
    ? /^C:\\Program Files\\MiniCodeJointController\\versions\\[A-Za-z0-9-]{1,80}\\code\\scripts\\t2-trusted-execution-supervisor\.ps1$/
    : jointCode ? /^C:\\Program Files\\MiniCodeJointController\\versions\\[A-Za-z0-9-]{1,80}\\code\\scripts\\trial-windows-validator-host\.ps1$/
      : /^C:\\Program Files\\MiniCodeJointController\\versions\\[A-Za-z0-9-]{1,80}\\scripts\\trial-windows-validator-host\.ps1$/
  if ((candidateOwner && jointCode) || !fixedPath.test(file)
    || !/^[a-f0-9]{64}$/.test(sha256) || !/^[a-f0-9]{32}$/.test(nonce)
    || !Number.isSafeInteger(controllerPid) || controllerPid <= 0) throw new Error('TRIAL_NATIVE_BOOTSTRAP_REJECTED')
  return Buffer.from(`$ErrorActionPreference='Stop'
try {
  $file='${file}'
  $trusted=@('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
  $cursor=$file
  while($cursor) {
    if((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'BOOTSTRAP_REPARSE_REJECTED'}
    if($cursor -eq 'C:\\Program Files' -or $cursor.StartsWith('C:\\Program Files\\',[StringComparison]::OrdinalIgnoreCase)) {
      $acl=Get-Acl -LiteralPath $cursor
      if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted){throw 'BOOTSTRAP_OWNER_REJECTED'}
      foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if($rule.AccessControlType -eq 'Allow' -and -not($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and ([int]$rule.FileSystemRights -band 0x000D0156) -ne 0 -and $rule.IdentityReference.Value -notin $trusted){throw 'BOOTSTRAP_WRITER_REJECTED'}
      }
    }
    $cursor=[IO.Path]::GetDirectoryName($cursor)
  }
  if((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ine '${sha256}'){throw 'BOOTSTRAP_DIGEST_REJECTED'}
  & $file -Nonce '${nonce}' -ControllerPid ${controllerPid}${candidateOwner ? ' -NativeCandidateOwner' : ''}
} catch {
  $code=$_.Exception.Message
  if($code -notin @('BOOTSTRAP_REPARSE_REJECTED','BOOTSTRAP_OWNER_REJECTED','BOOTSTRAP_WRITER_REJECTED','BOOTSTRAP_DIGEST_REJECTED')){$code='BOOTSTRAP_REJECTED'}
  [Console]::Out.WriteLine((@{kind='FAILED';stage='PRELAUNCH_FIXED_SCRIPT';code=$code;hresult=$_.Exception.HResult;nonce='${nonce}';ownerPid=$PID}|ConvertTo-Json -Compress))
  exit 1
}`, 'utf16le').toString('base64')
}

export async function createNativeValidatorPreparation(input: Readonly<{
  deployment: NativeValidatorDeployment; deploymentDigest: string; signal?: AbortSignal
}>) {
  const deployment = structuredClone(input.deployment)
  assertNativeValidatorScope(deployment, input.deploymentDigest)
  const filename = (file: string) => path.join(deployment.root, file)
  const joint = deployment.layout === 'JOINT_CODE_V1', paths = joint ? jointCodePaths(deployment.root) : undefined
  if (process.platform !== 'win32' || process.execPath !== (paths?.node ?? filename('node/node.exe'))
    || fileURLToPath(import.meta.url) !== (paths?.controller ?? filename('controller/runtime/controller.mjs'))) {
    throw new Error('TRIAL_NATIVE_VALIDATOR_FIXED_CONTROLLER_REQUIRED')
  }
  for (const asset of deployment.assets) {
    const file = filename(asset.file), stat = await lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || await realpath(file) !== file || stat.size !== asset.bytes
      || createHash('sha256').update(await readFile(file)).digest('hex') !== asset.sha256) {
      throw new Error('TRIAL_NATIVE_VALIDATOR_ASSET_REJECTED')
    }
  }
  const nonce = randomBytes(16).toString('hex'), pipe = `\\\\.\\pipe\\minicode-validator-${nonce}`
  const directory = filename(`control/${deployment.runId}`)
  const log = path.join(directory, 'native-supervision.jsonl')
  const readiness = deferred<void>(), started = deferred<NativeValidatorIdentity>(), exited = deferred<TrialWorkerExit>()
  const cleaned = deferred<TrialWorkerCleanup>(), closed = deferred<void>()
  let identity: NativeValidatorIdentity | undefined, launched = false, startSent = false, disposed = false
  let created: { pid: number; startTicks: string } | undefined
  let readySeen = false, exitSeen = false, cleanupSeen = false, logCreated = false
  let failure: Error | undefined, closePromise: Promise<void> | undefined
  const supervisor = (joint ? 'code/' : '') + 'scripts/trial-windows-validator-host.ps1'
  input.signal?.throwIfAborted()
  const child = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-EncodedCommand', nativeValidatorBootstrap(filename(supervisor),
      deployment.assets.find(item => item.file === supervisor)!.sha256, nonce, process.pid, false, joint)],
    { windowsHide: true, cwd: deployment.root,
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32',
        TEMP: path.join(directory, 'controller-temp'), TMP: path.join(directory, 'controller-temp') }, stdio: ['pipe', 'pipe', 'pipe'] })
  const send = (value: object) => {
    if (disposed || !child.stdin.writable) throw new Error('TRIAL_NATIVE_VALIDATOR_OWNER_CLOSED')
    child.stdin.write(JSON.stringify({ ...value, nonce }) + '\n')
  }
  const fail = (error: Error) => {
    const first = !failure
    failure ??= error
    if (first) record({ kind: 'FIRST_ERROR', code: /^TRIAL_NATIVE_VALIDATOR_[A-Z_]+$/.test(error.message)
      ? error.message : 'TRIAL_NATIVE_VALIDATOR_FAILURE' })
    readiness.reject(failure); started.reject(failure); exited.reject(failure); cleaned.reject(failure)
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end()
  }
  const lines = createInterface({ input: child.stdout })
  let journal = Promise.resolve()
  const record = (event: object) => {
    if (!readySeen) return
    journal = journal.then(async () => {
      await writeFile(log, JSON.stringify({ ...event, taskId: deployment.taskId, runId: deployment.runId,
        timestamp: new Date().toISOString() }) + '\n', { flag: logCreated ? 'a' : 'wx' })
      logCreated = true
    })
    void journal.catch(error => fail(error))
  }
  lines.on('line', line => {
    try {
      if (Buffer.byteLength(line) > 16384) throw new Error('TRIAL_NATIVE_VALIDATOR_FRAME_TOO_LARGE')
      const frame = JSON.parse(line)
      if (frame.nonce !== nonce || frame.ownerPid !== child.pid) throw new Error('TRIAL_NATIVE_VALIDATOR_OWNER_REJECTED')
      if (frame.kind === 'SUPERVISOR_READY') {
        if (readySeen || frame.controllerPid !== process.pid || frame.controllerSid !== JOINT_CONTROLLER_SID || frame.elevated !== false
          || frame.integrity !== 'S-1-16-8192' || frame.supervisorSid !== JOINT_CONTROLLER_SID
          || !/^\d{17,19}$/.test(frame.controllerStartTicks) || !/^\d{17,19}$/.test(frame.supervisorStartTicks)) {
          throw new Error('TRIAL_NATIVE_CONTROLLER_TOKEN_REJECTED')
        }
        readySeen = true; record(frame); readiness.resolve(); return
      }
      if (frame.kind === 'WORKER_DIAGNOSTIC') { record(frame); return }
      if (frame.kind === 'WORKER_CREATED') {
        if (!readySeen || !launched || created || identity || !Number.isSafeInteger(frame.pid) || frame.pid <= 0
          || !/^\d{17,19}$/.test(frame.startTicks) || frame.gateReleased !== false) throw new Error('TRIAL_NATIVE_VALIDATOR_CREATION_REJECTED')
        created = { pid: frame.pid, startTicks: frame.startTicks }
        record(frame); return
      }
      if (frame.kind === 'WORKER_TOKEN') {
        if (!created || !launched || identity || frame.pid !== created.pid || frame.startTicks !== created.startTicks) {
          throw new Error('TRIAL_NATIVE_VALIDATOR_TOKEN_REPLAY')
        }
        assertNativeValidatorIdentity(frame, child.pid!)
        const observed: NativeValidatorIdentity = Object.freeze(frame)
        identity = observed; record(frame); started.resolve(observed); return
      }
      if (frame.kind === 'EXIT' || frame.kind === 'CLEANUP') {
        const observed = identity ?? created
        if (!observed || frame.pid !== observed.pid || frame.startTicks !== observed.startTicks || frame.terminated !== true
          || (frame.kind === 'EXIT' && (!identity || exitSeen || !startSent || frame.cause !== 'NATURAL' || !Number.isSafeInteger(frame.exitCode)))
          || (frame.kind === 'CLEANUP' && (cleanupSeen || typeof frame.forced !== 'boolean'
            || (identity && (frame.jobOwned !== true || frame.jobActive !== 0))))) throw new Error('TRIAL_NATIVE_VALIDATOR_EXIT_REJECTED')
        record(frame)
        if (frame.kind === 'EXIT') { assertNativeValidatorExit(frame, identity!); exitSeen = true; exited.resolve(frame) }
        else { cleanupSeen = true; cleaned.resolve(frame) }
        return
      }
      if (frame.kind === 'FAILED') {
        record(frame)
        throw new Error(`TRIAL_NATIVE_VALIDATOR_FAILED:${frame.stage}:${frame.code}:${frame.nativeCode ?? frame.hresult ?? 'UNKNOWN'}`)
      }
      throw new Error('TRIAL_NATIVE_VALIDATOR_FRAME_REJECTED')
    } catch (error) { fail(error instanceof Error ? error : new Error('TRIAL_NATIVE_VALIDATOR_PROTOCOL_FAILED')) }
  })
  const stderr = createInterface({ input: child.stderr })
  stderr.on('line', line => record({ kind: 'SUPERVISOR_STDERR_REDACTED', bytes: Buffer.byteLength(line) }))
  for (const stream of [child.stdin, child.stdout, child.stderr, lines, stderr]) stream.on('error', fail)
  child.once('error', fail)
  child.once('close', code => {
    record({ kind: 'SUPERVISOR_EXIT', pid: child.pid, exitCode: code })
    disposed = true; lines.close(); stderr.close(); closed.resolve()
    if (!closePromise || code !== 0) fail(new Error('TRIAL_NATIVE_VALIDATOR_SUPERVISOR_EXIT'))
  })
  const close = (): Promise<void> => {
    input.signal?.removeEventListener('abort', abort)
    closePromise ??= (async () => {
      if (!disposed && child.stdin.writable && !child.stdin.writableEnded) {
        try { send({ operation: 'CLEANUP' }) } finally { child.stdin.end() }
      }
      await bounded(closed.promise, 10000)
      await journal
      if (created) await bounded(cleaned.promise, 1000)
      if (failure) throw failure
    })()
    return closePromise
  }
  const abort = () => { fail(new Error('TRIAL_NATIVE_VALIDATOR_CANCELLED')); void close().catch(() => undefined) }
  if (input.signal?.aborted) abort()
  else input.signal?.addEventListener('abort', abort, { once: true })
  try {
    send({ operation: 'CONFIGURE', deployment, pipe })
    await bounded(readiness.promise, 30 * 60 * 1000)
    await journal
    if (failure) throw failure
  } catch (error) {
    fail(error instanceof Error ? error : new Error('TRIAL_NATIVE_VALIDATOR_PREPARATION_FAILED'))
    try { await close() } catch {}
    throw error
  }
  let pipeContext: PipeDiagnosticContext | undefined
  const io: TrialWorkerIO = {
    serve: (dispatch, lost) => {
      if (!pipeContext) throw new Error('TRIAL_NATIVE_VALIDATOR_LAUNCH_SCOPE_REJECTED')
      return nativeTrialPipeServer(pipe, { reviewerSid: JOINT_CONTROLLER_SID, executorSid: JOINT_VALIDATOR_SID },
        { context: pipeContext, emit: event => record({ kind: 'PIPE_DIAGNOSTIC', event }) })(dispatch, lost)
    },
    observe: event => { if (failure) throw failure; record(event) },
    async launch(signal, request): Promise<TrialWorkerProcess> {
      if (launched || signal.aborted) {
        throw new Error('TRIAL_NATIVE_VALIDATOR_LAUNCH_SCOPE_REJECTED')
      }
      assertNativeValidatorLaunch(deployment, request)
      launched = true
      const snapshot = JSON.stringify(request.snapshot), snapshotPath = path.join(directory, 'input', 'snapshot.json')
      const abort = () => { child.stdin.end() }
      signal.addEventListener('abort', abort, { once: true })
      try {
        await writeFile(snapshotPath, snapshot, { flag: 'wx' })
        send({ operation: 'LAUNCH', binding: request.binding, snapshotSha256: createHash('sha256').update(snapshot).digest('hex') })
        const token = await bounded(started.promise, 25000)
        return { token, exited: exited.promise,
          async start() {
            if (startSent || signal.aborted) throw new Error('TRIAL_NATIVE_VALIDATOR_START_REJECTED')
            startSent = true; send({ operation: 'START' })
          },
          async cleanup() { try { await close(); return await cleaned.promise } finally { signal.removeEventListener('abort', abort) } } }
      } catch (error) {
        signal.removeEventListener('abort', abort)
        try { await close() } catch {}
        throw error
      }
    },
  }
  const transfer = createSupervisedTrialTransport(JOINT_VALIDATOR_SID, io)
  const preparation: NativeValidatorPreparation = Object.freeze({ mode: joint ? 'WINDOWS_SUPERVISED_JOINT' : 'WINDOWS_SUPERVISED_TEST_ONLY', expectedSid: JOINT_VALIDATOR_SID,
    transport: async channel => {
      try {
        await transfer({ ...channel, prepareLaunch: () => {
          const request = channel.prepareLaunch()
          assertNativeValidatorLaunch(deployment, request)
          pipeContext = request.binding
          record({ kind: 'VALIDATOR_LAUNCH_BINDING', binding: request.binding })
          return request
        } })
        await journal
      }
      catch (error) { try { await close() } catch {} throw error }
      await close()
    } })
  preparations.add(preparation)
  input.signal?.removeEventListener('abort', abort)
  return Object.freeze({ preparation, close, taskDigest: deployment.taskDigest })
}
