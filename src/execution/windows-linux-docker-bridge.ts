import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { CommandExecutionRequest, CommandExecutionResult, CommandExecutor } from './types.js'

export const WINDOWS_LINUX_DOCKER_TEST_PROTOCOL = 'causetrail-windows-linux-docker-test-only-v1' as const
export const bridgeSha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')
const digest = /^[a-f0-9]{64}(?![\s\S])/
const identifier = /^[A-Za-z0-9_-]{1,100}(?![\s\S])/
function freezeBridgeValue<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeBridgeValue); Object.freeze(value) }
  return value
}
export const bridgeLogicalPath = (value: string): boolean => /^[A-Za-z0-9_./-]+(?![\s\S])/.test(value)
  && value.split('/').every(part => !!part && part !== '.' && part !== '..')
const linuxPath = (value: string): boolean => /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_+.-]+(?![\s\S])/.test(value)
  && value.split('/').every(part => part !== '.' && part !== '..') && !value.startsWith('/mnt/')

export type WindowsLinuxDockerAccessContract = Readonly<{
  protocol: 'causetrail-linux-docker-access-v1'
  linuxUser: string; uid: number; gid: number; requiredGroups: readonly number[]
  endpoint: 'unix:///var/run/docker.sock'; daemonId: string; daemonVersion: string; architecture: string
  imageId: string; dockerCliSha256: string
  runtimeDependencies: readonly Readonly<{ path: string; sha256: string }>[]
}>
export type WindowsLinuxDockerWorkerDeployment = Readonly<{
  distribution: string; nodePath: string; nodeSha256: string; workerPath: string; workerSha256: string
  dockerAccess?: 'USER_SOCKET' | 'SUDO_DOCKER_TEST_ONLY'
  accessContract?: WindowsLinuxDockerAccessContract
  validatorAssets?: WindowsLinuxDockerValidatorAssets
  independentObservation?: Readonly<{ scriptPath: string; scriptSha256: string }>
}>
export type WindowsLinuxDockerValidatorAssets = Readonly<{
  root: string; manifestDigest: string
  files: readonly Readonly<{ path: string; sha256: string; bytes: number }>[]
}>
/** Content binding from the control side. This object never grants FORMAL authority. */
export type DockerJointExecutionBinding = Readonly<{
  protocol: 'DOCKER_JOINT_E2E_V1'
  role: 'CANDIDATE' | 'VALIDATOR_COMPILE' | 'VALIDATOR_CANDIDATE'
  taskId: string; runId: string; attemptId: string
  installationDigest: string; runGrantDigest: string; admissionRequestDigest: string
  candidateSha256: string; testManifestDigest: string; workspaceDigest: string; nonce: string
}>
export type DockerJointApprovedOutput = Readonly<{ path: string; beforeSha256: string; maxBytes: number }>
export type DockerJointFileObservation = Readonly<{
  path: string; beforeSha256: string; afterSha256: string; content: string; bytes: number
}>
export type WindowsLinuxDockerCreateBinding = Readonly<{
  taskId: string; runId: string; workspacePath: string; requestDigest: string; deploymentDigest: string
  imageId: string; timeoutMs: number; maxOutputBytes: number
  executionBinding?: DockerJointExecutionBinding
  approvedOutputs?: readonly DockerJointApprovedOutput[]
}>
export type WindowsLinuxDockerTestInput = Readonly<{
  protocol: typeof WINDOWS_LINUX_DOCKER_TEST_PROTOCOL
  scope: 'TEST_ONLY'; deploymentDigest: string; requestId: string
  taskId: string; runId: string; imageId: string
  command: string; args: readonly string[]; timeoutMs: number; maxOutputBytes: number
  files: readonly Readonly<{ path: string; content: string; sha256: string }>[]
  environment: Readonly<Record<string, string>>
  executionBinding?: DockerJointExecutionBinding
  approvedOutputs?: readonly DockerJointApprovedOutput[]
}>
export type WindowsLinuxDockerReady = Readonly<{
  kind: 'READY'; requestDigest: string; deploymentDigest: string; taskId: string; runId: string
  imageId: string; containerId: string; workspacePath: string; createdReadbackDigest: string
  physicalTransport: 'WSL_REAL_TEST_ONLY' | 'INJECTED_TEST_ONLY'
  executionBindingDigest?: string
}>
export type WindowsLinuxDockerTestReceipt = Readonly<{
  protocol: typeof WINDOWS_LINUX_DOCKER_TEST_PROTOCOL; scope: 'TEST_ONLY'
  proof: 'OFFLINE_BRIDGE_PROTOCOL' | 'LINUX_DOCKER_RUNTIME_NOT_ACCEPTED'
  physicalTransport: 'WSL_REAL_TEST_ONLY' | 'INJECTED_TEST_ONLY'
  requestDigest: string; deploymentDigest: string; taskId: string; runId: string; imageId: string
  resultDigest: string
  readyDigest: string | null; configurationDigest: string | null
  privateWorkspace: string; workspaceCleanup: 'REMOVED' | 'PRESERVED' | 'FAILED'
  containerCleanup: CommandExecutionResult['cleanupStatus']
  executionBindingDigest?: string
  outputFiles?: readonly DockerJointFileObservation[]
  accessReadback?: Readonly<{ contractDigest: string; readbackDigest: string; uid: number | null; gid: number | null;
    groups: readonly number[]; stdinIsTTY: boolean; pid?: number; ppid?: number; observedAt?: string }>
  formalAcceptance: 'NOT_VERIFIED'; liveEnabled: false
  independentObservation?: Readonly<{ status: 'PASS_TEST_ONLY'; complete: true; requestDigest: string;
    taskId: string; runId: string; deploymentDigest: string; containerId: string; containerExitCode: number;
    cleanupConfirmed: true; readyProofSha256: string; dockerEventsSha256: string;
    linuxTrace: Readonly<{ complete: true; created: number; exited: number; rootExitCode: number;
      eventFileSha256: string; eventChainSha256: string }> }>
}>
export type WindowsLinuxDockerTestResult = CommandExecutionResult & Readonly<{ windowsLinuxBridge: WindowsLinuxDockerTestReceipt }>
export type WindowsLinuxDockerExecutionReceipt = Readonly<{
  protocol: 'causetrail-docker-joint-execution-receipt-v1'; scope: 'TEST_ONLY'
  role: DockerJointExecutionBinding['role']; bindingDigest: string; requestDigest: string; resultDigest: string
  deploymentDigest: string; imageId: string; containerId: string | null; configurationDigest: string | null
  workspacePath: string; cleanupConfirmed: boolean; channelExitCode: 0; stderrSource: 'ZERO_OBSERVED'
  physicalTransport: WindowsLinuxDockerTestReceipt['physicalTransport']; formalAcceptance: 'NOT_VERIFIED'
}>
const executionReceipts = new WeakMap<object, Readonly<{ receipt: WindowsLinuxDockerExecutionReceipt; digest: string }>>()
export function readWindowsLinuxDockerExecutionReceipt(result: CommandExecutionResult): WindowsLinuxDockerExecutionReceipt | undefined {
  const issued = executionReceipts.get(result)
  return issued && issued.digest === sha256Canonical(result) ? issued.receipt : undefined
}
export function assertWindowsLinuxDockerExecutionReceipt(result: CommandExecutionResult, binding: DockerJointExecutionBinding): void {
  const receipt = readWindowsLinuxDockerExecutionReceipt(result)
  if (!receipt || receipt.bindingDigest !== sha256Canonical(binding) || receipt.role !== binding.role) {
    throw new Error('BRIDGE_PRIVATE_EXECUTION_RECEIPT_REQUIRED')
  }
}
export type WindowsLinuxDockerWorkerChannel = Readonly<{
  send: (message: unknown) => void
  receive: () => Promise<unknown>
  exited: Promise<Readonly<{ exitCode: number | null; channelFailure?: Error }>>
  terminate: () => void
}>
export type WindowsLinuxDockerFailureContext = Readonly<{
  source: 'TRUSTED_DOCKER_BRIDGE'; taskId: string; runId: string; attemptId?: string
  executionBindingDigest?: string; candidateSha256?: string; testManifestDigest?: string
  requestDigest: string; deploymentDigest: string; role?: DockerJointExecutionBinding['role']
  phase: 'AWAIT_READY' | 'READY' | 'RUNNING' | 'RESULT' | 'EXIT' | 'CLEANUP'
  containerId?: string; cleanupStatus: 'NOT_VERIFIED' | 'CONFIRMED' | 'FAILED'
}>

export function inspectDockerJointExecutionBinding(value: DockerJointExecutionBinding): void {
  if (value.protocol !== 'DOCKER_JOINT_E2E_V1' || !['CANDIDATE', 'VALIDATOR_COMPILE', 'VALIDATOR_CANDIDATE'].includes(value.role)
    || !identifier.test(value.taskId) || !identifier.test(value.runId) || !identifier.test(value.attemptId)
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/.test(value.nonce)
    || [value.installationDigest, value.runGrantDigest, value.admissionRequestDigest, value.candidateSha256,
      value.testManifestDigest, value.workspaceDigest].some(value => !digest.test(value))) {
    throw new Error('BRIDGE_DOCKER_JOINT_BINDING_REJECTED')
  }
}

export function inspectWindowsLinuxDockerWorkerDeployment(value: WindowsLinuxDockerWorkerDeployment): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}(?![\s\S])/.test(value.distribution)
    || !linuxPath(value.nodePath) || !linuxPath(value.workerPath) || value.nodePath === value.workerPath
    || !digest.test(value.nodeSha256) || !digest.test(value.workerSha256)
    || (value.dockerAccess !== undefined && !['USER_SOCKET', 'SUDO_DOCKER_TEST_ONLY'].includes(value.dockerAccess))) throw new Error('BRIDGE_WORKER_DEPLOYMENT_REJECTED')
  if (value.accessContract) {
    inspectWindowsLinuxDockerAccessContract(value.accessContract)
    if (value.dockerAccess !== 'USER_SOCKET') throw new Error('BRIDGE_USER_SOCKET_CONTRACT_REQUIRED')
  }
  if (value.independentObservation) {
    const observation = value.independentObservation
    if (!value.accessContract || value.dockerAccess !== 'USER_SOCKET'
      || !/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(observation.scriptPath)
      || observation.scriptPath.split('/').some(part => part === '.' || part === '..')
      || !digest.test(observation.scriptSha256)) {
      throw new Error('BRIDGE_INDEPENDENT_OBSERVATION_CONTRACT_REJECTED')
    }
  }
  if (value.validatorAssets) {
    const assets = value.validatorAssets
    if (!linuxPath(assets.root) || !digest.test(assets.manifestDigest) || !Array.isArray(assets.files)
      || assets.files.length < 1 || assets.files.length > 16
      || new Set(assets.files.map(file => file.path.toLowerCase())).size !== assets.files.length
      || assets.files.some(file => !bridgeLogicalPath(file.path) || !digest.test(file.sha256)
        || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 32 * 1024 * 1024)
      || assets.files.reduce((sum, file) => sum + file.bytes, 0) > 32 * 1024 * 1024) throw new Error('BRIDGE_VALIDATOR_ASSET_DEPLOYMENT_REJECTED')
  }
}

/** Content constraints only: this ordinary object cannot grant installation or Run authority. */
export function inspectWindowsLinuxDockerAccessContract(value: WindowsLinuxDockerAccessContract): void {
  const unsignedId = (id: number) => Number.isSafeInteger(id) && id > 0 && id < 2 ** 32
  if (value.protocol !== 'causetrail-linux-docker-access-v1' || !/^[a-z_][a-z0-9_-]{0,31}(?![\s\S])/.test(value.linuxUser)
    || !unsignedId(value.uid) || !unsignedId(value.gid) || !Array.isArray(value.requiredGroups)
    || value.requiredGroups.length < 1 || value.requiredGroups.length > 32 || !value.requiredGroups.every(unsignedId)
    || new Set(value.requiredGroups).size !== value.requiredGroups.length
    || value.endpoint !== 'unix:///var/run/docker.sock' || !/^[A-Za-z0-9:_-]{1,128}(?![\s\S])/.test(value.daemonId)
    || !/^[0-9]+\.[0-9]+\.[0-9]+(?![\s\S])/.test(value.daemonVersion) || !['amd64', 'arm64'].includes(value.architecture)
    || !/^sha256:[a-f0-9]{64}(?![\s\S])/.test(value.imageId) || !digest.test(value.dockerCliSha256)
    || !Array.isArray(value.runtimeDependencies) || value.runtimeDependencies.length > 32
    || value.runtimeDependencies.some(pin => !linuxPath(pin.path) || !digest.test(pin.sha256))
    || new Set(value.runtimeDependencies.map(pin => pin.path)).size !== value.runtimeDependencies.length) {
    throw new Error('BRIDGE_ACCESS_CONTRACT_REJECTED')
  }
}

export function inspectWindowsLinuxDockerTestInput(value: WindowsLinuxDockerTestInput): void {
  if (value.protocol !== WINDOWS_LINUX_DOCKER_TEST_PROTOCOL || value.scope !== 'TEST_ONLY'
    || !digest.test(value.deploymentDigest) || !identifier.test(value.requestId)
    || !identifier.test(value.taskId) || !identifier.test(value.runId)
    || !/^sha256:[a-f0-9]{64}(?![\s\S])/.test(value.imageId) || !linuxPath(value.command)
    || !Array.isArray(value.args) || value.args.length > 128
    || value.args.some(arg => typeof arg !== 'string' || arg.includes('\0') || Buffer.byteLength(arg) > 131072)
    || !Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 1 || value.timeoutMs > 60000
    || !Number.isSafeInteger(value.maxOutputBytes) || value.maxOutputBytes < 1 || value.maxOutputBytes > 1048576
    || !Array.isArray(value.files) || !value.files.length || value.files.length > 128) throw new Error('BRIDGE_INPUT_REJECTED')
  const names = new Set<string>(); let bytes = 0
  for (const file of value.files) {
    if (!bridgeLogicalPath(file.path) || /(?:^|\/)(?:\.env(?:\..*)?|\.git|\.ssh|\.docker)(?:\/|$)/i.test(file.path)
      || /\.(?:pem|key|p12|pfx)$/i.test(file.path) || names.has(file.path.toLowerCase())
      || !digest.test(file.sha256) || typeof file.content !== 'string' || bridgeSha256(file.content) !== file.sha256
      || Buffer.byteLength(file.content) > 131072) throw new Error('BRIDGE_INPUT_FILE_REJECTED')
    names.add(file.path.toLowerCase()); bytes += Buffer.byteLength(file.content)
  }
  if (bytes > 1048576 || !value.environment || typeof value.environment !== 'object'
    || Object.entries(value.environment).some(([key, entry]) => !['LANG', 'LC_ALL', 'TERM', 'MINICODE_CODING_FILES'].includes(key)
      || typeof entry !== 'string' || entry.includes('\0') || Buffer.byteLength(entry) > 120000)) throw new Error('BRIDGE_INPUT_ENVIRONMENT_REJECTED')
  if ('MINICODE_CODING_FILES' in value.environment
    && value.environment.MINICODE_CODING_FILES !== JSON.stringify(Object.fromEntries(value.files.map(file => [file.path, file.content])))) {
    throw new Error('BRIDGE_INPUT_SNAPSHOT_REJECTED')
  }
  if (value.executionBinding) {
    inspectDockerJointExecutionBinding(value.executionBinding)
    if (value.executionBinding.taskId !== value.taskId || value.executionBinding.runId !== value.runId) {
      throw new Error('BRIDGE_DOCKER_JOINT_INPUT_BINDING_REJECTED')
    }
  }
  if (value.approvedOutputs) {
    if (value.executionBinding?.role !== 'CANDIDATE' || value.approvedOutputs.length < 1 || value.approvedOutputs.length > 8
      || new Set(value.approvedOutputs.map(file => file.path.toLowerCase())).size !== value.approvedOutputs.length
      || value.approvedOutputs.some(file => !bridgeLogicalPath(file.path) || !digest.test(file.beforeSha256)
        || !Number.isSafeInteger(file.maxBytes) || file.maxBytes < 1 || file.maxBytes > 131072
        || !value.files.some(input => input.path === file.path && input.sha256 === file.beforeSha256))) {
      throw new Error('BRIDGE_APPROVED_OUTPUT_SCOPE_REJECTED')
    }
  }
}

/** Public TEST_ONLY seam. Neither injected transports nor these JSON receipts grant S1. */
export function createWindowsLinuxDockerTestExecutor(options: Readonly<{
  deployment: WindowsLinuxDockerWorkerDeployment
  files: readonly Readonly<{ path: string; sha256: string }>[]
  imageId: string; commands: Readonly<Record<string, string>>
  executionBinding?: DockerJointExecutionBinding
  approvedOutputs?: readonly DockerJointApprovedOutput[]
  beforeCreate?: (binding: WindowsLinuxDockerCreateBinding) => void | Promise<void>
  observeFailure?: (error: unknown, context: WindowsLinuxDockerFailureContext) => void
  launch?: (deployment: WindowsLinuxDockerWorkerDeployment) => WindowsLinuxDockerWorkerChannel
}>): Omit<CommandExecutor, 'execute'> & { execute(request: CommandExecutionRequest): Promise<WindowsLinuxDockerTestResult> } {
  const fixed = freezeBridgeValue(structuredClone({ deployment: options.deployment, files: options.files, imageId: options.imageId,
    commands: options.commands, executionBinding: options.executionBinding, approvedOutputs: options.approvedOutputs }))
  const launch = options.launch, beforeCreate = options.beforeCreate
  inspectWindowsLinuxDockerWorkerDeployment(fixed.deployment)
  if (fixed.executionBinding) {
    inspectDockerJointExecutionBinding(fixed.executionBinding)
    if (!beforeCreate) throw new Error('BRIDGE_DOCKER_JOINT_ADMISSION_REQUIRED')
  }
  const deploymentDigest = sha256Canonical(fixed.deployment)
  let jointAttempted = false
  return Object.freeze({ backend: 'docker' as const, supportsDispatchGuard: true as const,
    async execute(request: CommandExecutionRequest): Promise<WindowsLinuxDockerTestResult> {
      request.signal?.throwIfAborted()
      if (fixed.executionBinding) {
        if (jointAttempted || !request.beforeDispatch || request.taskId !== fixed.executionBinding.taskId
          || request.runId !== fixed.executionBinding.runId
          || fixed.executionBinding.workspaceDigest !== sha256Canonical(request.workingDirectory)) {
          throw new Error('BRIDGE_DOCKER_JOINT_REQUEST_REJECTED')
        }
        jointAttempted = true
      }
      const command = fixed.commands[request.command]
      if (!command || request.useShell || !path.isAbsolute(request.workingDirectory)
        || realpathSync(request.workingDirectory) !== request.workingDirectory) throw new Error('BRIDGE_COMMAND_OR_WORKSPACE_REJECTED')
      const files = fixed.files.map(pin => {
        if (!bridgeLogicalPath(pin.path)) throw new Error('BRIDGE_INPUT_FILE_REJECTED')
        let current = request.workingDirectory
        for (const part of pin.path.split('/')) {
          current = path.join(current, part)
          if (lstatSync(current).isSymbolicLink()) throw new Error('BRIDGE_INPUT_LINK_REJECTED')
        }
        const before = lstatSync(current)
        if (!before.isFile() || before.nlink !== 1 || before.size > 131072) throw new Error('BRIDGE_INPUT_FILE_REJECTED')
        const data = readFileSync(current), after = lstatSync(current)
        if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs
          || before.ctimeMs !== after.ctimeMs || after.isSymbolicLink() || after.nlink !== 1
          || bridgeSha256(data) !== pin.sha256) throw new Error('BRIDGE_INPUT_FILE_CHANGED')
        const content = data.toString('utf8')
        if (!data.equals(Buffer.from(content))) throw new Error('BRIDGE_UTF8_INPUT_REQUIRED')
        return { path: pin.path, sha256: pin.sha256, content }
      })
      const environment: Record<string, string> = {}
      for (const key of ['LANG', 'LC_ALL', 'TERM', 'MINICODE_CODING_FILES']) if (request.environment?.[key] !== undefined) environment[key] = request.environment[key]!
      const input: WindowsLinuxDockerTestInput = { protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, scope: 'TEST_ONLY', deploymentDigest,
        requestId: randomUUID(), taskId: request.taskId ?? '', runId: request.runId ?? '', imageId: fixed.imageId,
        command, args: [...request.args], timeoutMs: request.timeoutMs ?? 30000, maxOutputBytes: request.maxOutputBytes ?? 1048576, files, environment,
        ...(fixed.executionBinding ? { executionBinding: fixed.executionBinding } : {}),
        ...(fixed.approvedOutputs ? { approvedOutputs: fixed.approvedOutputs } : {}) }
      inspectWindowsLinuxDockerTestInput(input)
      if (Buffer.byteLength(JSON.stringify(input)) > 2 * 1024 * 1024) throw new Error('BRIDGE_FRAME_LIMIT')
      const requestDigest = sha256Canonical(input)
      const physicalTransport = launch ? 'INJECTED_TEST_ONLY' : 'WSL_REAL_TEST_ONLY'
      if (fixed.deployment.accessContract && fixed.deployment.accessContract.imageId !== input.imageId) {
        throw new Error('BRIDGE_ACCESS_IMAGE_REJECTED')
      }
      // This callback is control-owned, never a field in Executor INPUT. It runs
      // before even launching the Worker, so denied requests cannot create resources.
      await beforeCreate?.(Object.freeze({ taskId: input.taskId, runId: input.runId,
        workspacePath: request.workingDirectory, requestDigest, deploymentDigest, imageId: input.imageId,
        timeoutMs: input.timeoutMs, maxOutputBytes: input.maxOutputBytes,
        ...(fixed.executionBinding ? { executionBinding: fixed.executionBinding } : {}) }))
      request.signal?.throwIfAborted()
      const channel = launch ? launch(fixed.deployment) : launchWindowsLinuxDockerTestWorker(fixed.deployment, input)
      let ready: WindowsLinuxDockerReady | undefined, rejected = false, stopped = false, resultReceived = false, resultValidated = false
      let phase: WindowsLinuxDockerFailureContext['phase'] = 'AWAIT_READY', cleanupStatus: WindowsLinuxDockerFailureContext['cleanupStatus'] = 'NOT_VERIFIED'
      let failureRecorded = false, firstFailure: unknown
      const secondaryFailures: unknown[] = []
      const context = (): WindowsLinuxDockerFailureContext => Object.freeze({ source: 'TRUSTED_DOCKER_BRIDGE',
        taskId: input.taskId, runId: input.runId, requestDigest, deploymentDigest, phase, cleanupStatus,
        ...(ready ? { containerId: ready.containerId } : {}),
        ...(fixed.executionBinding ? { attemptId: fixed.executionBinding.attemptId, role: fixed.executionBinding.role,
          executionBindingDigest: sha256Canonical(fixed.executionBinding), candidateSha256: fixed.executionBinding.candidateSha256,
          testManifestDigest: fixed.executionBinding.testManifestDigest } : {}) })
      const recordFailure = (error: unknown) => {
        if (failureRecorded) { if (error !== firstFailure && !secondaryFailures.includes(error)) secondaryFailures.push(error); return }
        failureRecorded = true; firstFailure = error
        try { options.observeFailure?.(error, context()) }
        catch (evidenceError) { secondaryFailures.push(evidenceError) }
      }
      const stop = () => { stopped = true; try { channel.send({ kind: 'STOP', requestDigest }) }
        catch (stopError) { recordFailure(stopError) } }
      const abort = () => {
        const reason: unknown = request.signal?.reason
        recordFailure(reason instanceof Error ? reason : new Error('BRIDGE_CALLER_CANCELLED'))
        stop()
      }
      const failure = (code: string) => new AggregateError([firstFailure, ...secondaryFailures], code, { cause: context() })
      request.signal?.addEventListener('abort', abort, { once: true })
      let hardTimer: ReturnType<typeof setTimeout> | undefined
      const timer = setTimeout(() => {
        recordFailure(new Error('BRIDGE_EXECUTION_DEADLINE_EXCEEDED')); stop()
        hardTimer = setTimeout(() => { try { channel.terminate() } catch (error) { recordFailure(error) } }, 10000)
      }, input.timeoutMs + 30000)
      const run = async (): Promise<WindowsLinuxDockerTestResult> => {
      try {
        channel.send({ kind: 'INPUT', request: input, requestDigest })
        if (request.signal?.aborted) abort()
        for (;;) {
          const frame = await channel.receive() as { kind?: string; result?: WindowsLinuxDockerTestResult }
          if (frame.kind === 'READY') {
            const next = frame as WindowsLinuxDockerReady
            if (ready || next.requestDigest !== requestDigest || next.deploymentDigest !== deploymentDigest
              || next.taskId !== input.taskId || next.runId !== input.runId || next.imageId !== input.imageId
              || next.executionBindingDigest !== (fixed.executionBinding ? sha256Canonical(fixed.executionBinding) : undefined)
              || !digest.test(next.createdReadbackDigest) || !digest.test(next.containerId)
              || next.physicalTransport !== physicalTransport
              || !(physicalTransport === 'INJECTED_TEST_ONLY' ? path.isAbsolute(next.workspacePath) : linuxPath(next.workspacePath))) throw new Error('BRIDGE_READY_BINDING_REJECTED')
            ready = Object.freeze({ ...next })
            phase = 'READY'
            try {
              request.signal?.throwIfAborted(); if (stopped) throw new Error('BRIDGE_STOPPED')
              request.beforeDispatch?.()
              request.signal?.throwIfAborted(); if (stopped) throw new Error('BRIDGE_STOPPED')
            }
            catch (error) { recordFailure(error); rejected = true; stop(); continue }
            channel.send({ kind: 'GO', requestDigest, readyDigest: sha256Canonical(ready) })
            phase = 'RUNNING'
            continue
          }
          if (frame.kind !== 'RESULT' || !frame.result) throw new Error('BRIDGE_FRAME_REJECTED')
          resultReceived = true
          phase = 'RESULT'
          const result = frame.result, receipt = result.windowsLinuxBridge
          const { windowsLinuxBridge: _receipt, ...commandResult } = result
          if (!receipt || receipt.protocol !== WINDOWS_LINUX_DOCKER_TEST_PROTOCOL || receipt.scope !== 'TEST_ONLY'
            || receipt.formalAcceptance !== 'NOT_VERIFIED' || receipt.liveEnabled !== false
            || receipt.physicalTransport !== physicalTransport
            || receipt.proof !== (physicalTransport === 'INJECTED_TEST_ONLY' ? 'OFFLINE_BRIDGE_PROTOCOL' : 'LINUX_DOCKER_RUNTIME_NOT_ACCEPTED')
            || receipt.requestDigest !== requestDigest || receipt.deploymentDigest !== deploymentDigest
            || receipt.taskId !== input.taskId || receipt.runId !== input.runId || receipt.imageId !== input.imageId
            || receipt.executionBindingDigest !== (fixed.executionBinding ? sha256Canonical(fixed.executionBinding) : undefined)
            || receipt.resultDigest !== sha256Canonical(commandResult)
            || receipt.readyDigest !== (ready ? sha256Canonical(ready) : null)
            || receipt.configurationDigest !== (result.sandbox?.configurationDigest || null)
            || (result.sandbox && (result.sandbox.taskId !== input.taskId || result.sandbox.runId !== input.runId
              || result.sandbox.imageId !== input.imageId || (result.sandbox.configurationDigest && !digest.test(result.sandbox.configurationDigest))))
            || (ready && (result.containerId !== ready.containerId || result.workspacePath !== ready.workspacePath))
            || !['REMOVED', 'PRESERVED', 'FAILED'].includes(receipt.workspaceCleanup)
            || result.backend !== 'docker' || (receipt.workspaceCleanup === 'FAILED'
              ? result.cleanupStatus !== 'failed' : receipt.containerCleanup !== result.cleanupStatus)
            || Buffer.byteLength(result.stdout) > input.maxOutputBytes || Buffer.byteLength(result.stderr) > input.maxOutputBytes
            || (!result.errorCode && (!ready || stopped || receipt.workspaceCleanup !== 'REMOVED'
              || result.cleanupStatus !== 'success'))) throw new Error('BRIDGE_RESULT_BINDING_REJECTED')
          if (fixed.deployment.accessContract) {
            const access = receipt.accessReadback, contract = fixed.deployment.accessContract
            if (!access || access.contractDigest !== sha256Canonical(contract) || !digest.test(access.readbackDigest)
              || access.uid !== contract.uid || access.gid !== contract.gid || access.stdinIsTTY
              || !Array.isArray(access.groups) || !contract.requiredGroups.every(group => access.groups.includes(group))) {
              throw new Error('BRIDGE_ACCESS_RESULT_REJECTED')
            }
          }
          if (fixed.deployment.independentObservation) {
            const proof = receipt.independentObservation
            if (!proof || proof.status !== 'PASS_TEST_ONLY' || proof.complete !== true || proof.cleanupConfirmed !== true
              || proof.requestDigest !== requestDigest || proof.taskId !== input.taskId || proof.runId !== input.runId
              || proof.deploymentDigest !== deploymentDigest || proof.containerId !== result.containerId
              || proof.containerExitCode !== result.exitCode || !digest.test(proof.readyProofSha256)
              || !digest.test(proof.dockerEventsSha256) || proof.linuxTrace?.complete !== true
              || proof.linuxTrace.created < 1 || proof.linuxTrace.created !== proof.linuxTrace.exited
              || proof.linuxTrace.rootExitCode !== 0 || !digest.test(proof.linuxTrace.eventFileSha256)
              || !digest.test(proof.linuxTrace.eventChainSha256)) throw new Error('BRIDGE_INDEPENDENT_EVIDENCE_REQUIRED')
          }
          const outputFiles = receipt.outputFiles ?? []
          if (fixed.approvedOutputs && !result.errorCode) {
            if (outputFiles.length !== fixed.approvedOutputs.length || fixed.approvedOutputs.some(expected => {
              const observed = outputFiles.filter(file => file.path === expected.path)
              return observed.length !== 1 || observed[0]!.beforeSha256 !== expected.beforeSha256
                || observed[0]!.bytes !== Buffer.byteLength(observed[0]!.content) || observed[0]!.bytes > expected.maxBytes
                || bridgeSha256(observed[0]!.content) !== observed[0]!.afterSha256
            })) throw new Error('BRIDGE_APPROVED_OUTPUT_RESULT_REJECTED')
          } else if (outputFiles.length) throw new Error('BRIDGE_UNAPPROVED_OUTPUT_REJECTED')
          const exit = await channel.exited
          phase = 'EXIT'
          if (exit.channelFailure) throw exit.channelFailure
          if (exit.exitCode !== 0) throw new Error('BRIDGE_WORKER_EXIT_REJECTED')
          resultValidated = true
          cleanupStatus = receipt.workspaceCleanup === 'REMOVED' && result.cleanupStatus === 'success' ? 'CONFIRMED' : 'FAILED'
          if (rejected || stopped) throw new Error('BRIDGE_DISPATCH_STOPPED', { cause: result })
          if (fixed.executionBinding) executionReceipts.set(result, Object.freeze({ digest: sha256Canonical(result),
            receipt: Object.freeze({ protocol: 'causetrail-docker-joint-execution-receipt-v1', scope: 'TEST_ONLY',
              role: fixed.executionBinding.role, bindingDigest: sha256Canonical(fixed.executionBinding), requestDigest,
              resultDigest: sha256Canonical(result), deploymentDigest, imageId: input.imageId,
              containerId: result.containerId ?? null, configurationDigest: receipt.configurationDigest,
              workspacePath: receipt.privateWorkspace, cleanupConfirmed: receipt.workspaceCleanup === 'REMOVED'
                && result.cleanupStatus === 'success', channelExitCode: 0, stderrSource: 'ZERO_OBSERVED',
              physicalTransport, formalAcceptance: 'NOT_VERIFIED' }) }))
          return result
        }
      } catch (error) {
        recordFailure(error)
        // STOP is cooperative: allow the Linux finally/remove/readback path to
        // finish before terminating the transport. A lost channel proves no cleanup.
        phase = 'CLEANUP'
        stop()
        let cleanupTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([(async () => {
            if (!resultReceived) {
              try { for (;;) { const trailing = await channel.receive() as { kind?: string }; if (trailing.kind === 'RESULT') break } }
              catch (channelError) { recordFailure(channelError) }
            }
            const exit = await channel.exited
            if (exit.channelFailure) recordFailure(exit.channelFailure)
            if (exit.exitCode !== 0) recordFailure(new Error('BRIDGE_WORKER_EXIT_REJECTED'))
          })(), new Promise<never>((_resolve, reject) => { cleanupTimer = setTimeout(() => reject(new Error('BRIDGE_CLEANUP_NOT_CONFIRMED')), 10000) })])
        } catch (cleanupError) { recordFailure(cleanupError); cleanupStatus = 'FAILED' }
        finally { clearTimeout(cleanupTimer) }
        if (!resultValidated) {
          secondaryFailures.push(new Error('BRIDGE_CLEANUP_NOT_CONFIRMED', { cause: context() }))
          throw failure('BRIDGE_CLEANUP_NOT_CONFIRMED')
        }
        throw failure('BRIDGE_EXECUTION_FAILED')
      }
      }
      let completed: WindowsLinuxDockerTestResult | undefined
      try { completed = await run() }
      catch (error) { if (!failureRecorded) recordFailure(error) }
      finally {
        clearTimeout(timer); clearTimeout(hardTimer); request.signal?.removeEventListener('abort', abort)
        try { channel.terminate() }
        catch (terminationError) { cleanupStatus = 'FAILED'; recordFailure(terminationError) }
      }
      if (failureRecorded) throw failure(!resultValidated || cleanupStatus === 'FAILED' ? 'BRIDGE_CLEANUP_NOT_CONFIRMED' : 'BRIDGE_EXECUTION_FAILED')
      if (!completed) throw new Error('BRIDGE_RESULT_NOT_COMPLETED')
      return completed
    },
  })
}

export function getIndependentObserverSocket(taskId: string, runId: string): string {
  if (!identifier.test(taskId) || !identifier.test(runId)) throw new Error('BRIDGE_OBSERVER_RUN_REQUIRED')
  return '/tmp/ctob-' + bridgeSha256(taskId + '|' + runId).slice(0, 32) + '.sock'
}

export function getWindowsLinuxDockerWorkerArguments(deployment: WindowsLinuxDockerWorkerDeployment, readonlyPreflight = false,
  run?: Readonly<{ taskId: string; runId: string }>): string[] {
  inspectWindowsLinuxDockerWorkerDeployment(deployment)
  const observation = readonlyPreflight ? undefined : deployment.independentObservation
  return ['--distribution', deployment.distribution,
    ...(deployment.accessContract ? ['--user', deployment.accessContract.linuxUser] : []), '--exec', '/usr/bin/env', '-i',
    'PATH=/usr/bin:/bin', 'LANG=C.UTF-8', 'HOME=' + path.posix.dirname(deployment.workerPath),
    ...(observation ? ['/usr/bin/python3', observation.scriptPath, 'connect', observation.scriptSha256,
      getIndependentObserverSocket(run?.taskId ?? '', run?.runId ?? '')] : []),
    deployment.nodePath, deployment.workerPath, deployment.nodeSha256, deployment.workerSha256, sha256Canonical(deployment), deployment.dockerAccess ?? 'USER_SOCKET',
    ...(deployment.accessContract ? ['--deployment-contract', Buffer.from(JSON.stringify(deployment)).toString('base64url')] : []),
    ...(readonlyPreflight ? ['--readonly-preflight'] : [])]
}

/** Offline tests replace spawn. Deployment and any real WSL/Docker invocation need separate authorization. */
export function launchWindowsLinuxDockerTestWorker(deployment: WindowsLinuxDockerWorkerDeployment,
  run?: Readonly<{ taskId: string; runId: string }>): WindowsLinuxDockerWorkerChannel {
  if (process.platform !== 'win32') throw new Error('BRIDGE_WINDOWS_LAUNCHER_REQUIRED')
  const child = spawn('C:\\Windows\\System32\\wsl.exe', getWindowsLinuxDockerWorkerArguments(deployment, false, run),
  { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, WSLENV: '' } })
  const queued: unknown[] = [], waiters: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  let pending = '', failure: Error | undefined, total = 0
  const stderrHash = createHash('sha256')
  const stderrDiagnostic = { streamSource: 'MIXED_WSL_PROCESS_STDERR_NOT_ATTRIBUTED', bytes: 0,
    sha256: bridgeSha256(''), exitCode: null as number | null, streamClosed: false }
  let frameStage: 'INITIAL' | 'READY' | 'RESULT' = 'INITIAL'
  const fail = (code = 'BRIDGE_WORKER_CHANNEL_FAILED', diagnostic?: object) => {
    failure ??= new Error(code, diagnostic ? { cause: diagnostic } : undefined)
    for (const waiter of waiters.splice(0)) waiter.reject(failure)
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    total += Buffer.byteLength(chunk)
    if (total > 4 * 1024 * 1024) { fail('BRIDGE_WORKER_OUTPUT_LIMIT'); child.stdout.pause(); return }
    pending += chunk
    for (;;) {
      const index = pending.indexOf('\n'); if (index < 0) break
      const line = pending.slice(0, index); pending = pending.slice(index + 1)
      try {
        const frame = JSON.parse(line) as { kind?: string }
        if (!frame || !['READY', 'RESULT'].includes(frame.kind ?? '') || frameStage === 'RESULT'
          || (frame.kind === 'READY' && frameStage !== 'INITIAL')) throw new Error('BRIDGE_WORKER_FRAME_ORDER_REJECTED')
        frameStage = frame.kind as 'READY' | 'RESULT'
        const waiter = waiters.shift(); if (waiter) waiter.resolve(frame); else queued.push(frame)
      }
      catch { fail('BRIDGE_WORKER_FRAME_REJECTED'); return }
    }
  })
  // Preserve the first safe diagnostic, without accepting WSL warnings or
  // copying arbitrary stderr (which may contain environment/host information).
  child.stderr.on('data', (chunk: Buffer) => {
    stderrHash.update(chunk); stderrDiagnostic.bytes += chunk.length
    stderrDiagnostic.sha256 = stderrHash.copy().digest('hex')
    fail('BRIDGE_WORKER_STDERR_REJECTED', stderrDiagnostic)
  })
  child.on('error', () => fail('BRIDGE_WORKER_SPAWN_FAILED'))
  child.stdin.on('error', () => fail('BRIDGE_WORKER_STDIN_FAILED'))
  const exited = new Promise<{ exitCode: number | null; channelFailure?: Error }>(resolve => child.once('close', exitCode => {
    stderrDiagnostic.exitCode = exitCode; stderrDiagnostic.streamClosed = true
    if (pending.length) fail('BRIDGE_WORKER_TRAILING_STDOUT_REJECTED')
    const channelFailure = failure
    fail()
    resolve({ exitCode, ...(channelFailure ? { channelFailure } : {}) })
  }))
  return Object.freeze({
    send(message) { if (failure && (message as { kind?: string })?.kind !== 'STOP') throw failure; child.stdin.write(JSON.stringify(message) + '\n') },
    receive() { if (queued.length) return Promise.resolve(queued.shift()); if (failure) return Promise.reject(failure); return new Promise((resolve, reject) => waiters.push({ resolve, reject })) },
    exited, terminate: () => { child.stdin.end(); if (child.exitCode === null) child.kill() },
  })
}
