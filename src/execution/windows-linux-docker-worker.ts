import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { DockerSandboxExecutor, runDockerCli } from './docker-sandbox-executor.js'
import { defaultDockerSandboxConfig } from './docker-command-builder.js'
import { assertLocalDockerContext } from './linux-docker-candidate.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { inspectWindowsLinuxDockerAccessContract, inspectWindowsLinuxDockerTestInput, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
  type WindowsLinuxDockerAccessContract, type WindowsLinuxDockerReady, type WindowsLinuxDockerTestInput,
  type WindowsLinuxDockerTestResult, type WindowsLinuxDockerValidatorAssets } from './windows-linux-docker-bridge.js'
import type { CommandExecutionResult, DockerCliResult, DockerCliRunner } from './types.js'
import { OutputLimiter } from './output-limiter.js'

type DockerAccess = 'USER_SOCKET' | 'SUDO_DOCKER_TEST_ONLY'
const prerequisiteImageId = 'sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413'
const safeSudoErrors = new Set(['sudo: a password is required', 'sudo: interactive authentication is required',
  'sudo: no tty present and no askpass program specified',
  'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock'])
export type WindowsLinuxDockerWorkerIdentity = Readonly<{
  uid: number | null; gid: number | null; groups: readonly number[]; pid: number; ppid: number; stdinIsTTY: boolean
}>
const observedIdentity = (): WindowsLinuxDockerWorkerIdentity => ({ uid: process.getuid?.() ?? null, gid: process.getgid?.() ?? null,
  groups: process.getgroups?.() ?? [], pid: process.pid, ppid: process.ppid, stdinIsTTY: process.stdin.isTTY === true })

export function assertWindowsLinuxDockerWorkerIdentity(contract: WindowsLinuxDockerAccessContract,
  identity: WindowsLinuxDockerWorkerIdentity): void {
  inspectWindowsLinuxDockerAccessContract(contract)
  if (identity.uid !== contract.uid || identity.gid !== contract.gid || identity.stdinIsTTY
    || !contract.requiredGroups.every(group => identity.groups.includes(group))) throw new Error('BRIDGE_WORKER_IDENTITY_REJECTED')
}
const cliObservation = (operation: string, response: DockerCliResult) => {
  const firstLine = response.stderr.split(/\r?\n/).find(line => line.length > 0)
  return { operation, exitCode: response.exitCode, timedOut: response.timedOut, signal: response.signal ?? null,
    stdoutBytes: response.stdoutBytes, stderrBytes: response.stderrBytes,
    stdoutTruncated: response.stdoutTruncated, stderrTruncated: response.stderrTruncated,
    stdoutTextSha256: createHash('sha256').update(response.stdout).digest('hex'),
    stderrTextSha256: createHash('sha256').update(response.stderr).digest('hex'),
    ...(firstLine && safeSudoErrors.has(firstLine) ? { observedFirstError: firstLine } : {}) }
}
const cliFailed = (response: DockerCliResult) => response.exitCode !== 0 || response.timedOut
  || !!response.signal || response.stdoutTruncated || response.stderrTruncated

/** Operator-only readback through the same fixed noninteractive Docker runner.
 * This mode never receives Executor input or creates a workspace/container. */
export async function inspectWindowsLinuxDockerWorkerPrerequisites(options: Readonly<{
  dockerAccess: DockerAccess; runner?: DockerCliRunner
  accessContract?: WindowsLinuxDockerAccessContract
  /** An identity override is permitted only alongside a synthetic CLI runner. */
  testIdentity?: WindowsLinuxDockerWorkerIdentity
}>) {
  if (!options.runner && process.platform !== 'linux') throw new Error('BRIDGE_LINUX_WORKER_REQUIRED')
  if (options.testIdentity && !options.runner) throw new Error('BRIDGE_TEST_IDENTITY_REJECTED')
  const runner = options.runner ?? (options.dockerAccess === 'SUDO_DOCKER_TEST_ONLY' ? runSudoDockerTestOnly : runDockerCli)
  const checks: ReturnType<typeof cliObservation>[] = []
  let endpoint: string | undefined
  const report = { protocol: 'causetrail-windows-linux-docker-readonly-preflight-v1', scope: 'TEST_ONLY',
    dockerAccess: options.dockerAccess, physicalTransport: options.runner ? 'INJECTED_TEST_ONLY' : 'WSL_REAL_TEST_ONLY',
    imageId: options.accessContract?.imageId ?? prerequisiteImageId, formalAcceptance: 'NOT_VERIFIED', liveEnabled: false,
    processIdentity: options.testIdentity ?? observedIdentity(),
    accessContractDigest: options.accessContract ? sha256Canonical(options.accessContract) : null,
    nodeVersion: process.version, platform: process.platform,
    runtimeDependencyBinding: 'NOT_VERIFIED', matrixDaemonIdentity: 'NOT_VERIFIED' }
  const readback = async (operation: string, args: string[]) => {
    const response = await runner(endpoint ? ['--host', endpoint, ...args] : args,
      { timeoutMs: 5000, maxOutputBytes: 65536 })
    checks.push(cliObservation(operation, response))
    if (cliFailed(response) || response.stderrBytes !== 0) throw new Error('BRIDGE_READONLY_DOCKER_COMMAND_REJECTED')
    return JSON.parse(response.stdout) as unknown
  }
  try {
    if (options.accessContract) {
      if (options.dockerAccess !== 'USER_SOCKET') throw new Error('BRIDGE_USER_SOCKET_CONTRACT_REQUIRED')
      assertWindowsLinuxDockerWorkerIdentity(options.accessContract, report.processIdentity)
    }
    const context = await readback('context', ['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'])
    assertLocalDockerContext(context, {})
    if (options.accessContract && context !== options.accessContract.endpoint) throw new Error('BRIDGE_ACCESS_ENDPOINT_REJECTED')
    endpoint = context as string
    const version = await readback('version', ['version', '--format', '{{json .Server}}']) as { Os?: string; Version?: string; Arch?: string }
    if (version?.Os !== 'linux') throw new Error('BRIDGE_READONLY_LINUX_ENGINE_REQUIRED')
    if (options.accessContract && (version.Version !== options.accessContract.daemonVersion
      || version.Arch !== options.accessContract.architecture)) throw new Error('BRIDGE_ACCESS_ENGINE_REJECTED')
    const info = await readback('info', ['info', '--format', options.accessContract ? '{{json .}}' : '{{json .SecurityOptions}}'])
    if (options.accessContract && (!info || typeof info !== 'object'
      || (info as { ID?: string }).ID !== options.accessContract.daemonId)) throw new Error('BRIDGE_ACCESS_DAEMON_REJECTED')
    const security = options.accessContract ? (info as { SecurityOptions?: unknown }).SecurityOptions : info
    if (!Array.isArray(security) || !security.some(value => value === 'name=seccomp,profile=builtin'
      || value === 'name=seccomp,profile=default')) throw new Error('BRIDGE_READONLY_SECCOMP_REQUIRED')
    const image = await readback('image', ['image', 'inspect', report.imageId]) as { Id?: string; Os?: string; Config?: { Volumes?: unknown } }[]
    if (!Array.isArray(image) || image.length !== 1 || image[0]?.Id !== report.imageId || image[0]?.Os !== 'linux'
      || (image[0]?.Config?.Volumes && Object.keys(image[0].Config.Volumes).length > 0)) throw new Error('BRIDGE_READONLY_IMAGE_REJECTED')
    return { ...report, status: 'PASS_TEST_ONLY_READONLY_PREREQUISITES', endpoint, checks }
  } catch (error) {
    const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BRIDGE_READONLY_PREFLIGHT_FAILED'
    return { ...report, status: 'FAILED_TEST_ONLY_READONLY_PREREQUISITES', endpoint: endpoint ?? null,
      errorCode: code, checks, firstCliFailure: checks.find(check => check.exitCode !== 0 || check.timedOut
        || check.signal || check.stdoutTruncated || check.stderrTruncated || check.stderrBytes !== 0) ?? null }
  }
}

/** This worker has no formal capability. Its only writable host mount is a
 * fresh Linux copy of the exact parent-approved UTF-8 bytes. */
export async function executeWindowsLinuxDockerTestRequest(input: WindowsLinuxDockerTestInput, options: Readonly<{
  onReady: (ready: WindowsLinuxDockerReady) => Promise<Readonly<{ kind: 'GO' | 'STOP'; requestDigest: string; readyDigest?: string }>>
  signal?: AbortSignal
  /** Supplying a runner explicitly limits the receipt to injected protocol evidence. */
  runner?: DockerCliRunner
  dockerAccess?: DockerAccess
  accessContract?: WindowsLinuxDockerAccessContract
  testIdentity?: WindowsLinuxDockerWorkerIdentity
  validatorAssets?: WindowsLinuxDockerValidatorAssets
}>): Promise<WindowsLinuxDockerTestResult> {
  inspectWindowsLinuxDockerTestInput(input)
  if (!options.runner && process.platform !== 'linux') throw new Error('BRIDGE_LINUX_WORKER_REQUIRED')
  let accessReadback: WindowsLinuxDockerTestResult['windowsLinuxBridge']['accessReadback']
  if (options.accessContract) {
    if (input.imageId !== options.accessContract.imageId) throw new Error('BRIDGE_ACCESS_IMAGE_REJECTED')
    const prerequisites = await inspectWindowsLinuxDockerWorkerPrerequisites({ dockerAccess: options.dockerAccess ?? 'USER_SOCKET',
      runner: options.runner, accessContract: options.accessContract, testIdentity: options.testIdentity })
    if (prerequisites.status !== 'PASS_TEST_ONLY_READONLY_PREREQUISITES') {
      throw new Error('BRIDGE_ACCESS_PREREQUISITES_REJECTED', { cause: prerequisites })
    }
    accessReadback = Object.freeze({ contractDigest: sha256Canonical(options.accessContract), readbackDigest: sha256Canonical(prerequisites),
      uid: prerequisites.processIdentity.uid, gid: prerequisites.processIdentity.gid,
      groups: [...prerequisites.processIdentity.groups], stdinIsTTY: prerequisites.processIdentity.stdinIsTTY,
      pid: prerequisites.processIdentity.pid, ppid: prerequisites.processIdentity.ppid, observedAt: new Date().toISOString() })
    options.signal?.throwIfAborted()
  }
  const physicalTransport = options.runner ? 'INJECTED_TEST_ONLY' as const : 'WSL_REAL_TEST_ONLY' as const
  const requestDigest = sha256Canonical(input), temp = await realpath(os.tmpdir())
  const privateRoot = await mkdtemp(path.join(temp, 'causetrail-bridge-'))
  let result: CommandExecutionResult | undefined, ready: WindowsLinuxDockerReady | undefined
  let workspaceCleanup: 'REMOVED' | 'PRESERVED' | 'FAILED' = 'PRESERVED'
  let endpoint: string | undefined, createArgs: string[] | undefined, created: unknown
  let firstCliFailure: ReturnType<typeof cliObservation> | undefined
  let outputFiles: WindowsLinuxDockerTestResult['windowsLinuxBridge']['outputFiles']
  const controller = new AbortController()
  const abort = () => controller.abort(new Error('BRIDGE_WORKER_CANCELLED'))
  if (options.signal?.aborted) abort()
  else options.signal?.addEventListener('abort', abort, { once: true })
  const runner = options.runner ?? (options.dockerAccess === 'SUDO_DOCKER_TEST_ONLY' ? runSudoDockerTestOnly : runDockerCli)
  const guardedRunner: DockerCliRunner = async (args, cliOptions) => {
    const command = args[0] === '--host' ? args.slice(2) : args
    if (args[0] === '--host') {
      assertLocalDockerContext(args[1], {})
      if (!endpoint || endpoint !== args[1]) throw new Error('BRIDGE_DOCKER_ENDPOINT_CHANGED')
    } else if (command[0] !== 'context') throw new Error('BRIDGE_DOCKER_ENDPOINT_REQUIRED')
    if (command[0] === 'start') {
      if (ready || !createArgs || !created || command.length !== 2 || !/^[a-f0-9]{64}(?![\s\S])/.test(command[1]!)) {
        throw new Error('BRIDGE_START_WITHOUT_READBACK')
      }
      const observed = created as { Id?: string; Mounts?: { Destination?: string; Source?: string }[] }
      const workspacePath = observed.Mounts?.find(mount => mount.Destination === '/workspace')?.Source
      if (observed.Id !== command[1] || !workspacePath) throw new Error('BRIDGE_CREATED_IDENTITY_REJECTED')
      ready = Object.freeze({ kind: 'READY', requestDigest, deploymentDigest: input.deploymentDigest,
        taskId: input.taskId, runId: input.runId, imageId: input.imageId, physicalTransport,
        ...(input.executionBinding ? { executionBindingDigest: sha256Canonical(input.executionBinding) } : {}),
        containerId: command[1]!, workspacePath, createdReadbackDigest: sha256Canonical({ endpoint, createArgs, created }) })
      let goTimer: ReturnType<typeof setTimeout> | undefined
      let rejectAbort: (() => void) | undefined
      const interrupted = new Promise<never>((_resolve, reject) => {
        rejectAbort = () => reject(new Error('BRIDGE_CONTROL_CHANNEL_CLOSED'))
        if (controller.signal.aborted) rejectAbort()
        else controller.signal.addEventListener('abort', rejectAbort, { once: true })
        goTimer = setTimeout(() => reject(new Error('BRIDGE_GO_TIMEOUT')), Math.min(cliOptions.timeoutMs, 10000))
      })
      const authorization = await Promise.race([options.onReady(ready), interrupted]).finally(() => {
        clearTimeout(goTimer)
        if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort)
      })
      if (authorization.kind !== 'GO' || authorization.requestDigest !== requestDigest
        || authorization.readyDigest !== sha256Canonical(ready)) throw new Error('BRIDGE_GO_REJECTED')
      controller.signal.throwIfAborted()
    }
    const response = await runner(args, cliOptions)
    if (!firstCliFailure && cliFailed(response)) firstCliFailure = cliObservation(command[0] ?? 'UNKNOWN', response)
    if (response.exitCode === 0 && !response.timedOut && !response.signal && !response.stdoutTruncated && !response.stderrTruncated) {
      if (command[0] === 'context' && command[1] === 'inspect') {
        endpoint = JSON.parse(response.stdout) as string
        assertLocalDockerContext(endpoint, {})
      }
      if (command[0] === 'create') createArgs = [...args]
      if (command[0] === 'container' && command[1] === 'inspect' && !ready) {
        const value = JSON.parse(response.stdout) as unknown[]
        if (!Array.isArray(value) || value.length !== 1) throw new Error('BRIDGE_CREATED_READBACK_REJECTED')
        created = value[0]
      }
    }
    return response
  }
  try {
    const source = path.join(privateRoot, 'input'), runtimeRoot = path.join(privateRoot, 'runtime')
    await mkdir(source); await mkdir(runtimeRoot)
    for (const file of input.files) {
      const target = path.join(source, ...file.path.split('/'))
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, file.content, { flag: 'wx', mode: 0o600 })
    }
    let assetBytes = 0, assetFiles = 0
    if (input.executionBinding?.role === 'VALIDATOR_COMPILE') {
      const assets = options.validatorAssets
      // Inventory and behavior-contract digests are distinct. The fixed Worker
      // deployment binds the inventory; each file is verified before copying.
      if (!assets || input.files.some(file => file.path === 'causetrail-trusted-validator' || file.path.startsWith('causetrail-trusted-validator/'))) {
        throw new Error('BRIDGE_VALIDATOR_ASSET_SOURCE_REQUIRED')
      }
      if (await realpath(assets.root) !== assets.root || (await lstat(assets.root)).isSymbolicLink()) throw new Error('BRIDGE_VALIDATOR_ASSET_ROOT_REJECTED')
      for (const pin of assets.files) {
        let filename = assets.root
        for (const part of pin.path.split('/')) {
          filename = path.join(filename, part)
          if ((await lstat(filename)).isSymbolicLink()) throw new Error('BRIDGE_VALIDATOR_ASSET_LINK_REJECTED')
        }
        const before = await lstat(filename)
        if (!before.isFile() || before.nlink !== 1 || before.size !== pin.bytes) throw new Error('BRIDGE_VALIDATOR_ASSET_FILE_REJECTED')
        const bytes = await readFile(filename), after = await lstat(filename)
        if (bytes.length !== pin.bytes || createHash('sha256').update(bytes).digest('hex') !== pin.sha256
          || before.ino !== after.ino || before.dev !== after.dev || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
          || after.nlink !== 1 || after.size !== pin.bytes) throw new Error('BRIDGE_VALIDATOR_ASSET_BYTES_REJECTED')
        const destination = path.join(source, 'causetrail-trusted-validator', pin.path)
        await mkdir(path.dirname(destination), { recursive: true }); await writeFile(destination, bytes, { flag: 'wx', mode: 0o400 })
        assetBytes += bytes.length; assetFiles++
      }
    }
    // No Windows path is mounted. The existing Docker profile makes its own
    // independent snapshot from this newly reconstructed Linux input directory.
    const config = { ...defaultDockerSandboxConfig(runtimeRoot), image: input.imageId,
      linuxProfile: { protocol: 'causetrail-linux-docker-candidate-v1' as const, imageId: input.imageId },
      maxTimeoutMs: 60000, maxOutputBytes: 1048576, snapshotMaxBytes: 1048576 + assetBytes, snapshotMaxFiles: 128 + assetFiles }
    // The guarded runner deliberately retains OFFLINE_DOCKER_PROTOCOL in the
    // existing profile. Physical transport is recorded separately, never S1.
    const executor = new DockerSandboxExecutor(config, guardedRunner)
    result = await executor.execute({ command: input.command, args: [...input.args], workingDirectory: source,
      taskId: input.taskId, runId: input.runId, timeoutMs: input.timeoutMs, maxOutputBytes: input.maxOutputBytes,
      environment: { ...input.environment }, signal: controller.signal, useShell: false })
    if (input.approvedOutputs && !result.errorCode && result.exitCode === 0 && result.cleanupStatus === 'success') {
      const workspace = result.workspacePath
      if (!workspace || !workspace.startsWith(path.join(privateRoot, 'runtime') + path.sep)
        || await realpath(workspace) !== workspace) throw new Error('BRIDGE_OUTPUT_WORKSPACE_REJECTED')
      const observed = []
      for (const expected of input.approvedOutputs) {
        let filename = workspace
        for (const part of expected.path.split('/')) {
          filename = path.join(filename, part)
          if ((await lstat(filename)).isSymbolicLink()) throw new Error('BRIDGE_OUTPUT_LINK_REJECTED')
        }
        const before = await lstat(filename)
        if (!before.isFile() || before.nlink !== 1 || before.size > expected.maxBytes) throw new Error('BRIDGE_OUTPUT_FILE_REJECTED')
        const bytes = await readFile(filename), after = await lstat(filename), content = bytes.toString('utf8')
        if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size
          || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1
          || bytes.length !== before.size || !bytes.equals(Buffer.from(content))) throw new Error('BRIDGE_OUTPUT_CHANGED_OR_ENCODING_REJECTED')
        observed.push({ path: expected.path, beforeSha256: expected.beforeSha256,
          afterSha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, content })
      }
      outputFiles = Object.freeze(observed.map(file => Object.freeze(file)))
    }
  } catch (error) {
    const firstError = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'BRIDGE_WORKER_PREPARATION_FAILED'
    const previous = result
    result = { backend: 'docker', exitCode: null, stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0,
      stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 0,
      ...(previous ?? {}), errorCode: 'CONTAINER_START_FAILED', cleanupStatus: previous?.cleanupStatus ?? 'not_required',
      diagnostic: JSON.stringify({ firstError, source: 'LINUX_WORKER_CONTROL', previousDiagnostic: previous?.diagnostic ?? null }) }
  } finally {
    options.signal?.removeEventListener('abort', abort)
  }
  if (result && ['success', 'not_required'].includes(result.cleanupStatus)) {
    try {
      // Resolve and verify the one directory created by this invocation before
      // recursive deletion. Keep input evidence if container cleanup is unknown.
      if (await realpath(privateRoot) !== privateRoot || path.dirname(privateRoot) !== temp
        || !path.basename(privateRoot).startsWith('causetrail-bridge-') || (await lstat(privateRoot)).isSymbolicLink()) {
        throw new Error('BRIDGE_PRIVATE_ROOT_REDIRECTED')
      }
      await chmod(privateRoot, 0o700)
      await rm(privateRoot, { recursive: true, force: false })
      try { await lstat(privateRoot); throw new Error('BRIDGE_PRIVATE_ROOT_REMAINING') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      workspaceCleanup = 'REMOVED'
    } catch { workspaceCleanup = 'FAILED' }
  }
  if (!result) throw new Error('BRIDGE_WORKER_RESULT_REQUIRED')
  if (firstCliFailure) result = { ...result, diagnostic: JSON.stringify({
    primaryDiagnostic: result.diagnostic ?? null, firstDockerCliFailure: firstCliFailure }) }
  const containerCleanup = result.cleanupStatus
  if (workspaceCleanup === 'FAILED') result = { ...result, cleanupStatus: 'failed', errorCode: 'CLEANUP_FAILED',
    diagnostic: JSON.stringify({ stage: 'BRIDGE_PRIVATE_WORKSPACE_CLEANUP', primaryErrorCode: result.errorCode ?? null,
      primaryDiagnostic: result.diagnostic ?? null, cleanupErrorCode: 'CLEANUP_FAILED' }) }
  return { ...result, windowsLinuxBridge: Object.freeze({ protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
    scope: 'TEST_ONLY', proof: options.runner ? 'OFFLINE_BRIDGE_PROTOCOL' : 'LINUX_DOCKER_RUNTIME_NOT_ACCEPTED', physicalTransport,
    requestDigest, deploymentDigest: input.deploymentDigest, taskId: input.taskId, runId: input.runId, imageId: input.imageId,
    resultDigest: sha256Canonical(result),
    readyDigest: ready ? sha256Canonical(ready) : null, configurationDigest: result.sandbox?.configurationDigest || null,
    privateWorkspace: privateRoot, workspaceCleanup, containerCleanup,
    ...(input.executionBinding ? { executionBindingDigest: sha256Canonical(input.executionBinding) } : {}),
    ...(outputFiles ? { outputFiles } : {}),
    ...(accessReadback ? { accessReadback } : {}),
    formalAcceptance: 'NOT_VERIFIED', liveEnabled: false }) }
}

/** Shared process handler. The pinned Linux CLI calls this after self-checks;
 * tests reuse the same STDIO/signal handlers with a strictly injected runner. */
export async function serveWindowsLinuxDockerTestWorker(options: Readonly<{
  deploymentDigest: string; runner?: DockerCliRunner; dockerAccess?: 'USER_SOCKET' | 'SUDO_DOCKER_TEST_ONLY'
  accessContract?: WindowsLinuxDockerAccessContract
  validatorAssets?: WindowsLinuxDockerValidatorAssets
}>) {
  const lines = createInterface({ input: process.stdin }), abort = new AbortController()
  let request: WindowsLinuxDockerTestInput | undefined, settled = false, outputFailed = false
  let resolveInput!: (value: WindowsLinuxDockerTestInput) => void, rejectInput!: (error: Error) => void
  let resolveGo: ((value: { kind: 'GO' | 'STOP'; requestDigest: string; readyDigest?: string }) => void) | undefined
  let rejectGo: ((error: Error) => void) | undefined, readyDigest: string | undefined
  const input = new Promise<WindowsLinuxDockerTestInput>((resolve, reject) => { resolveInput = resolve; rejectInput = reject })
  const fail = () => { const error = new Error('BRIDGE_CONTROL_CHANNEL_CLOSED'); abort.abort(error); rejectInput(error); rejectGo?.(error) }
  const failOutput = () => { outputFailed = true; fail() }
  const timer = setTimeout(fail, 120000)
  const emit = (frame: unknown) => new Promise<void>((resolve, reject) => {
    if (outputFailed || process.stdout.destroyed) { reject(new Error('BRIDGE_STDOUT_CLOSED')); return }
    process.stdout.write(JSON.stringify(frame) + '\n', error => {
      if (error) { failOutput(); reject(new Error('BRIDGE_STDOUT_CLOSED')) } else resolve()
    })
  })
  const lineReceived = (line: string) => {
    try {
      if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error('BRIDGE_FRAME_LIMIT')
      const frame = JSON.parse(line) as { kind: string; request?: WindowsLinuxDockerTestInput; requestDigest: string; readyDigest?: string }
      if (!request) {
        if (frame.kind !== 'INPUT' || !frame.request || frame.request.deploymentDigest !== options.deploymentDigest
          || sha256Canonical(frame.request) !== frame.requestDigest) throw new Error('BRIDGE_INPUT_BINDING_REJECTED')
        request = frame.request; resolveInput(request); return
      }
      if (frame.requestDigest !== sha256Canonical(request)) throw new Error('BRIDGE_CONTROL_BINDING_REJECTED')
      if (frame.kind === 'STOP') { fail(); return }
      if (frame.kind !== 'GO' || !resolveGo || !readyDigest || frame.readyDigest !== readyDigest) throw new Error('BRIDGE_GO_REJECTED')
      const accept = resolveGo; resolveGo = undefined; rejectGo = undefined
      accept({ kind: 'GO', requestDigest: frame.requestDigest, readyDigest: frame.readyDigest })
    } catch { fail() }
  }
  const closed = () => { if (!settled) fail() }
  lines.on('line', lineReceived); lines.once('close', closed)
  process.stdin.on('error', fail); process.stdout.on('error', failOutput)
  process.on('SIGTERM', fail); process.on('SIGINT', fail)
  try {
    const selected = await input
    const result = await executeWindowsLinuxDockerTestRequest(selected, { runner: options.runner, dockerAccess: options.dockerAccess,
      accessContract: options.accessContract,
      validatorAssets: options.validatorAssets,
      signal: abort.signal, onReady: async ready => {
        abort.signal.throwIfAborted(); readyDigest = sha256Canonical(ready)
        const authorization = new Promise<{ kind: 'GO' | 'STOP'; requestDigest: string; readyDigest?: string }>((resolve, reject) => { resolveGo = resolve; rejectGo = reject })
        void authorization.catch(() => undefined)
        await emit(ready)
        return authorization
      } })
    // Container and private workspace cleanup precede this output. An EPIPE
    // cannot bypass cleanup, and a broken stdout never receives a RESULT retry.
    if (outputFailed) throw new Error('BRIDGE_STDOUT_CLOSED_AFTER_CLEANUP')
    await emit({ kind: 'RESULT', result })
    settled = true
  } finally {
    clearTimeout(timer); lines.removeListener('line', lineReceived); lines.removeListener('close', closed); lines.close()
    process.stdin.removeListener('error', fail)
    process.removeListener('SIGTERM', fail); process.removeListener('SIGINT', fail)
    // Keep a harmless stdout error listener until process exit: an asynchronous
    // EPIPE after the final write must not become an unhandled stream exception.
  }
}

/** Fixed, noninteractive optional TEST_ONLY access. It never prompts for a
 * password or changes socket permissions/sudo configuration. An existing sudo
 * timestamp may be used or refreshed; this helper makes no cache guarantee. */
const runSudoDockerTestOnly: DockerCliRunner = (args, options) => new Promise((resolve, reject) => {
  options.signal?.throwIfAborted()
  const started = Date.now(), stdout = new OutputLimiter(options.maxOutputBytes), stderr = new OutputLimiter(options.maxOutputBytes)
  const child = spawn('/usr/bin/sudo', ['-n', '--', '/usr/bin/docker', ...args], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, LANG: 'C.UTF-8' } })
  let timedOut = false, killTimer: ReturnType<typeof setTimeout> | undefined
  const terminate = () => { child.kill('SIGTERM'); killTimer ??= setTimeout(() => child.kill('SIGKILL'), 2000) }
  const abort = () => terminate()
  options.signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => { timedOut = true; terminate() }, options.timeoutMs)
  const clear = () => { clearTimeout(timer); clearTimeout(killTimer); options.signal?.removeEventListener('abort', abort) }
  child.stdout.on('data', chunk => stdout.push(chunk)); child.stderr.on('data', chunk => stderr.push(chunk))
  child.once('error', () => { clear(); reject(new Error('BRIDGE_SUDO_DOCKER_SPAWN_FAILED')) })
  child.once('close', (exitCode, signal) => {
    clear(); const out = stdout.result(), err = stderr.result()
    resolve({ exitCode: exitCode ?? (timedOut ? 124 : 1), signal, timedOut, stdout: out.text, stderr: err.text,
      stdoutBytes: out.totalObservedBytes, stderrBytes: err.totalObservedBytes, stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated, durationMs: Date.now() - started })
  })
})
