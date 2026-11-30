import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CommandExecutionRequest, CommandExecutionResult, CommandExecutor } from '../execution/types.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { codingSha256, type CodingBinding, type CodingEvidenceIntegration } from './coding-execution-evidence.js'
import { assertApprovedCandidateApplication, assertApprovedCandidateDispatch,
  type ApprovedCandidateApplication, type ApprovedCandidateDispatch } from './approved-candidate-application.js'
import type { TrialWorkerProcess } from './trial-worker-supervision.js'
import { createWindowsLinuxDockerTestExecutor, bridgeSha256, bridgeLogicalPath,
  assertWindowsLinuxDockerExecutionReceipt,
  readWindowsLinuxDockerExecutionReceipt,
  type DockerJointExecutionBinding,
  type WindowsLinuxDockerExecutionReceipt,
  type WindowsLinuxDockerWorkerDeployment, type WindowsLinuxDockerWorkerChannel } from '../execution/windows-linux-docker-bridge.js'
import { isCodingV2Admission, type CodingV2Admission } from './coding-authorization-v2.js'
import { readDailyControllerRunSession, type ControllerDailyRunSession } from './controller-reuse-readiness.js'
import { assertDockerExecutionAuthority, readDockerExecutionAuthority,
  type DockerExecutionAuthority } from './docker-execution-authority.js'
import { candidateContentSha } from './real-model-coding-trial-v1.js'

export type CandidateExecutionObservation = Readonly<{
  proof: 'OFFLINE_MOCK' | 'WINDOWS_EXTERNAL_TOKEN' | 'DOCKER_JOINT_AUTHORITY'
  requestDigest: string; bindingDigest: string
  pid: number; createdAt: string; sid: string; elevated: boolean; integrity: 'Medium'
  assetsVerified: boolean
}>
export type CandidateExecutionReceipt = CandidateExecutionObservation & Readonly<{
  executionId: string; exitCode: number; cleanup: 'CONFIRMED'; handlesClosed: true; descendantsRemaining: 0
  approvedCandidate?: ApprovedCandidateDispatch
  dockerJoint?: Readonly<{
    protocol: 'DOCKER_JOINT_E2E_V1'; scope: 'FORMAL' | 'TEST_ONLY'; taskId: string; runId: string; installationDigest: string; runGrantDigest: string
    admissionRequestDigest: string; candidateSha256: string; testManifestDigest: string; workerDeploymentDigest: string
    imageId: string; configurationDigest: string; bridgeReceiptDigest: string; linuxUid: number; linuxGid: number
    formalAcceptance: 'NOT_VERIFIED'
  }>
}>
export type CandidateExecutionLaunch = Readonly<{
  process: TrialWorkerProcess
  observation: CandidateExecutionObservation
  result: Promise<CommandExecutionResult>
  confirmCleanup: () => Promise<Readonly<{ handlesClosed: boolean; descendantsRemaining: number }>>
}>
export type CandidateExecutionDispatch = Readonly<{
  executionId: string; requestDigest: string; bindingDigest: string
  binding: CodingBinding
  command: string; args: readonly string[]; workingDirectory: string
  environment: Readonly<Record<string, string | undefined>>
  timeoutMs: number; maxOutputBytes: number
  approvedCandidate?: ApprovedCandidateDispatch
}>
export type TrustedCandidateExecution = Readonly<{
  bind: (binding: CodingBinding) => CommandExecutor
}>
const adapters = new WeakSet<object>()
const receipts = new WeakMap<object, CandidateExecutionReceipt>()
const issuedReceipts = new WeakMap<TrustedCandidateExecution, Set<string>>()
const dockerAdapterBindings = new WeakMap<TrustedCandidateExecution, Readonly<{ mode: 'TEST_ONLY' | 'FORMAL'; requestDigest: string;
  filePins?: readonly Readonly<{ path: string; sha256: string }>[] }>>()
export function inspectTrustedDockerCandidateExecution(value: TrustedCandidateExecution) {
  assertTrustedCandidateExecution(value)
  const binding = dockerAdapterBindings.get(value)
  if (!binding) throw new Error('CODING_DOCKER_EXECUTION_CAPABILITY_REQUIRED')
  return binding
}
const dockerCandidateReceipts = new WeakMap<CandidateExecutionReceipt, Readonly<{ digest: string; assertCurrent: () => void }>>()
export function isTrustedDockerCandidateReceipt(value: unknown): value is CandidateExecutionReceipt {
  return !!value && typeof value === 'object' && dockerCandidateReceipts.get(value as CandidateExecutionReceipt)?.digest === sha256Canonical(value)
}
export function assertTrustedDockerCandidateReceipt(receipt: CandidateExecutionReceipt, expected: Readonly<{
  taskId: string; runId: string; installationDigest: string; runGrantDigest: string; admissionRequestDigest: string
  candidateSha256: string; testManifestDigest: string; workerDeploymentDigest: string; imageId: string
}>): void {
  const docker = receipt.dockerJoint
  const source = dockerCandidateReceipts.get(receipt)
  if (source?.digest !== sha256Canonical(receipt) || !docker || receipt.proof !== 'DOCKER_JOINT_AUTHORITY'
    || docker.taskId !== expected.taskId || docker.runId !== expected.runId
    || Object.entries(expected).some(([key, value]) => docker[key as keyof typeof docker] !== value)) {
    throw new Error('CODING_DOCKER_PRIVATE_CANDIDATE_RECEIPT_REQUIRED')
  }
  source.assertCurrent()
}

export type TrustedDockerCandidateMutation = Readonly<{
  mutate: (binding: CodingBinding, input: Readonly<{ path: string; beforeSha256: string; content: string }>, signal?: AbortSignal) =>
    Promise<Readonly<{ content: string; afterSha256: string; bridgeReceipt: WindowsLinuxDockerExecutionReceipt }>>
}>
const dockerMutations = new WeakSet<TrustedDockerCandidateMutation>()
const dockerMutationBindings = new WeakMap<TrustedDockerCandidateMutation, Readonly<{ mode: 'TEST_ONLY' | 'FORMAL'; requestDigest: string }>>()
export function assertTrustedDockerCandidateMutation(value: unknown): asserts value is TrustedDockerCandidateMutation {
  if (!value || typeof value !== 'object' || !dockerMutations.has(value as TrustedDockerCandidateMutation)) {
    throw new Error('CODING_DOCKER_MUTATION_CAPABILITY_REQUIRED')
  }
}
export function inspectTrustedDockerCandidateMutation(value: TrustedDockerCandidateMutation) {
  assertTrustedDockerCandidateMutation(value)
  return dockerMutationBindings.get(value)!
}

/** Reuses the byte Bridge for the actual fixed-path write. The caller's existing
 * write_file admission owns consumption; this adapter never consumes it twice. */
export function createTrustedDockerCandidateMutation(options: Readonly<{
  mode: 'TEST_ONLY' | 'FORMAL'; admission: CodingV2Admission; deployment: WindowsLinuxDockerWorkerDeployment
  imageId: string; containerProgram: string; installationDigest: string; runGrantDigest: string; testManifestDigest: string
  authority?: DockerExecutionAuthority
  launch?: (deployment: WindowsLinuxDockerWorkerDeployment) => WindowsLinuxDockerWorkerChannel
}>): TrustedDockerCandidateMutation {
  const fixed = structuredClone({ deployment: options.deployment, imageId: options.imageId, containerProgram: options.containerProgram,
    installationDigest: options.installationDigest, runGrantDigest: options.runGrantDigest, testManifestDigest: options.testManifestDigest })
  const { admission, authority, mode, launch } = options
  if (!isCodingV2Admission(admission) || !['TEST_ONLY', 'FORMAL'].includes(options.mode)
    || fixed.deployment.dockerAccess !== 'USER_SOCKET' || !fixed.deployment.accessContract) throw new Error('CODING_DOCKER_MUTATION_ADMISSION_REQUIRED')
  const assertAuthority = () => {
    if (mode !== 'FORMAL') return
    if (launch || !authority) throw new Error('CODING_DOCKER_PROTECTED_EXECUTION_SOURCE_REQUIRED')
    assertDockerExecutionAuthority(authority, { taskId: admission.request.scope.taskId,
      runId: admission.request.scope.runId, installationDigest: fixed.installationDigest,
      runGrantDigest: fixed.runGrantDigest, requestDigest: admission.request.digest })
    const state = readDockerExecutionAuthority(authority)
    if (state.workerDeploymentDigest !== sha256Canonical(fixed.deployment) || state.sandbox.imageDigest !== fixed.imageId
      || state.testManifestDigest !== fixed.testManifestDigest) throw new Error('CODING_DOCKER_PROTECTED_EXECUTION_BINDING_REJECTED')
    authority.assertCurrent()
  }
  assertAuthority()
  const mutation: TrustedDockerCandidateMutation = Object.freeze({ async mutate(binding, input, signal) {
    signal?.throwIfAborted(); admission.assertDispatchLease(); assertAuthority()
    const scope = admission.request.scope
    if (binding.taskId !== scope.taskId || binding.runId !== scope.runId || !bridgeLogicalPath(input.path)
      || !scope.files.some(file => file.path === input.path && file.access === 'WRITE')
      || typeof input.content !== 'string' || Buffer.byteLength(input.content) > Math.min(scope.budget.maxFileBytes, 131072)) {
      throw new Error('CODING_DOCKER_MUTATION_SCOPE_REJECTED')
    }
    let source = scope.workspace.root
    for (const part of input.path.split('/')) {
      source = path.join(source, part)
      if ((await lstat(source)).isSymbolicLink()) throw new Error('CODING_DOCKER_MUTATION_SOURCE_LINK_REJECTED')
    }
    const sourceStat = await lstat(source), previous = await readFile(source)
    if (!sourceStat.isFile() || sourceStat.nlink !== 1 || previous.length > 131072
      || bridgeSha256(previous) !== input.beforeSha256 || !previous.equals(Buffer.from(previous.toString('utf8')))) {
      throw new Error('CODING_DOCKER_MUTATION_BEFORE_REJECTED')
    }
    const afterSha256 = bridgeSha256(input.content), temp = await realpath(os.tmpdir())
    const workspace = await mkdtemp(path.join(temp, 'causetrail-docker-mutation-'))
    let accepted: Readonly<{ content: string; afterSha256: string; bridgeReceipt: WindowsLinuxDockerExecutionReceipt }> | undefined, failure: unknown
    try {
      const prefix = 'causetrail-control-' + randomUUID(), runnerPath = prefix + '/apply.mjs', payloadPath = prefix + '/payload.txt'
      const runner = "import{readFileSync,writeFileSync}from'node:fs';import{createHash}from'node:crypto';"
        + `const hash=b=>createHash('sha256').update(b).digest('hex'),target=${JSON.stringify(input.path)},payload=readFileSync(${JSON.stringify(payloadPath)});`
        + `if(hash(readFileSync(target))!==${JSON.stringify(input.beforeSha256)}||hash(payload)!==${JSON.stringify(afterSha256)})throw Error('FIXED_APPLY_PIN_REJECTED');writeFileSync(target,payload);`
      const contents = [{ path: input.path, content: previous.toString('utf8') }, { path: runnerPath, content: runner }, { path: payloadPath, content: input.content }]
      for (const file of contents) {
        const filename = path.join(workspace, file.path)
        await mkdir(path.dirname(filename), { recursive: true }); await writeFile(filename, file.content, { flag: 'wx', mode: 0o600 })
      }
      const executionBinding: DockerJointExecutionBinding = { protocol: 'DOCKER_JOINT_E2E_V1', role: 'CANDIDATE',
        taskId: scope.taskId, runId: scope.runId, attemptId: binding.attemptId, installationDigest: fixed.installationDigest,
        runGrantDigest: fixed.runGrantDigest, admissionRequestDigest: admission.request.digest, candidateSha256: input.beforeSha256,
        testManifestDigest: fixed.testManifestDigest, workspaceDigest: sha256Canonical(workspace), nonce: randomUUID() }
      const executor = createWindowsLinuxDockerTestExecutor({ deployment: fixed.deployment, imageId: fixed.imageId,
        commands: { [fixed.containerProgram]: fixed.containerProgram }, executionBinding,
        files: contents.map(file => ({ path: file.path, sha256: bridgeSha256(file.content) })),
        approvedOutputs: [{ path: input.path, beforeSha256: input.beforeSha256, maxBytes: Math.min(scope.budget.maxFileBytes, 131072) }],
        launch, beforeCreate() { signal?.throwIfAborted(); admission.assertDispatchLease(); assertAuthority() } })
      const result = await executor.execute({ command: fixed.containerProgram, args: [runnerPath], workingDirectory: workspace,
        taskId: scope.taskId, runId: scope.runId, timeoutMs: scope.command.timeoutMs, maxOutputBytes: scope.command.maxOutputBytes,
        signal, useShell: false, beforeDispatch() { signal?.throwIfAborted(); admission.assertDispatchLease(); assertAuthority() } })
      assertWindowsLinuxDockerExecutionReceipt(result, executionBinding)
      const outputs = result.windowsLinuxBridge.outputFiles
      if (result.exitCode !== 0 || result.timedOut || result.signal || result.errorCode || result.cleanupStatus !== 'success'
        || result.windowsLinuxBridge.workspaceCleanup !== 'REMOVED' || outputs?.length !== 1
        || outputs[0]?.path !== input.path || outputs[0].beforeSha256 !== input.beforeSha256
        || outputs[0].afterSha256 !== afterSha256 || outputs[0].content !== input.content) {
        throw new Error('CODING_DOCKER_MUTATION_RESULT_REJECTED', { cause: result })
      }
      signal?.throwIfAborted(); admission.assertDispatchLease(); assertAuthority()
      accepted = Object.freeze({ content: outputs[0].content, afterSha256,
        bridgeReceipt: readWindowsLinuxDockerExecutionReceipt(result)! })
    } catch (error) { failure = error }
    try {
      if (path.dirname(workspace) !== temp || await realpath(workspace) !== workspace) throw new Error('CODING_DOCKER_MUTATION_STAGING_CHANGED')
      await rm(workspace, { recursive: true, force: false })
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], 'CODING_DOCKER_MUTATION_AND_STAGING_CLEANUP_FAILED') : error
    }
    if (failure) throw failure
    if (!accepted) throw new Error('CODING_DOCKER_MUTATION_RESULT_REQUIRED')
    return accepted
  } })
  dockerMutations.add(mutation)
  dockerMutationBindings.set(mutation, Object.freeze({ mode, requestDigest: admission.request.digest }))
  return mutation
}

/** Produces the existing opaque candidate adapter only after the Bridge has
 * closed and cleanup is confirmed. OS access and Run authority remain separate. */
export function createTrustedDockerCandidateExecution(options: Readonly<{
  mode: 'TEST_ONLY' | 'FORMAL'; admission: CodingV2Admission; deployment: WindowsLinuxDockerWorkerDeployment
  imageId: string; containerProgram: string; installationDigest: string; runGrantDigest: string; testManifestDigest: string
  candidateSha256?: string; files?: readonly Readonly<{ path: string; sha256: string }>[]
  authority?: DockerExecutionAuthority
  launch?: (deployment: WindowsLinuxDockerWorkerDeployment) => WindowsLinuxDockerWorkerChannel
}>): TrustedCandidateExecution {
  const fixed = structuredClone({ deployment: options.deployment, imageId: options.imageId, containerProgram: options.containerProgram,
    installationDigest: options.installationDigest, runGrantDigest: options.runGrantDigest, testManifestDigest: options.testManifestDigest,
    candidateSha256: options.candidateSha256, files: options.files })
  const { admission, authority, mode, launch } = options
  if (!isCodingV2Admission(admission) || !['TEST_ONLY', 'FORMAL'].includes(options.mode)
    || fixed.deployment.dockerAccess !== 'USER_SOCKET' || !fixed.deployment.accessContract) throw new Error('CODING_DOCKER_ADMISSION_REQUIRED')
  const scope = admission.request.scope
  const assertAuthority = () => {
    admission.assertDispatchLease()
    if (mode !== 'FORMAL') return
    if (!authority || launch) throw new Error('CODING_DOCKER_PROTECTED_EXECUTION_SOURCE_REQUIRED')
    assertDockerExecutionAuthority(authority, { taskId: scope.taskId, runId: scope.runId,
      installationDigest: fixed.installationDigest, runGrantDigest: fixed.runGrantDigest, requestDigest: admission.request.digest })
    const state = readDockerExecutionAuthority(authority)
    if (state.workerDeploymentDigest !== sha256Canonical(fixed.deployment) || state.sandbox.imageDigest !== fixed.imageId
      || state.testManifestDigest !== fixed.testManifestDigest) throw new Error('CODING_DOCKER_PROTECTED_EXECUTION_BINDING_REJECTED')
    authority.assertCurrent()
  }
  // Validate the actual protected source before returning a FORMAL adapter.
  if (mode === 'FORMAL') assertAuthority()
  const used = new Set<string>()
  const adapter: TrustedCandidateExecution = Object.freeze({ bind(binding) {
    const fixedBinding = Object.freeze({ ...binding }), bindingDigest = sha256Canonical(fixedBinding)
    return Object.freeze({ backend: 'docker' as const, supportsDispatchGuard: true as const, async execute(request) {
      if (used.has(bindingDigest)) throw new Error('CODING_EXECUTION_REPLAY_REJECTED')
      used.add(bindingDigest); assertAuthority()
      if (fixedBinding.taskId !== scope.taskId || fixedBinding.runId !== scope.runId || request.taskId !== scope.taskId
        || request.runId !== scope.runId || request.command !== scope.command.program || request.workingDirectory !== scope.workspace.root
        || request.useShell || !request.beforeDispatch || request.timeoutMs !== scope.command.timeoutMs
        || request.maxOutputBytes !== scope.command.maxOutputBytes || request.args.length !== 3
        || request.args[0] !== '--input-type=module' || request.args[1] !== '--eval'
        || bridgeSha256(request.args[2]!) !== scope.command.runnerSha256) throw new Error('CODING_DOCKER_REQUEST_SCOPE_REJECTED')
      const encoded = request.environment?.MINICODE_CODING_FILES
      let snapshot: Record<string, string>
      try { snapshot = JSON.parse(encoded ?? '') as Record<string, string> } catch { throw new Error('CODING_DOCKER_SNAPSHOT_REQUIRED') }
      if (!snapshot || Array.isArray(snapshot) || Object.keys(snapshot).length !== scope.files.length
        || scope.files.some(file => typeof snapshot[file.path] !== 'string'
          || (file.access === 'READ' && bridgeSha256(snapshot[file.path]!) !== file.sha256))
        || (mode === 'FORMAL' && sha256Canonical(snapshot) !== admission.request.formal?.snapshotSha256)) {
        throw new Error('CODING_DOCKER_SNAPSHOT_BINDING_REJECTED')
      }
      const payload = { executionId: randomUUID(), binding: fixedBinding, bindingDigest, command: request.command,
        args: Object.freeze([...request.args]), workingDirectory: request.workingDirectory,
        environment: Object.freeze({ MINICODE_CODING_FILES: encoded }), timeoutMs: request.timeoutMs!, maxOutputBytes: request.maxOutputBytes! }
      const application = applications.get(adapter)
      if (mode === 'FORMAL' && !application) throw new Error('CODING_EXECUTION_APPROVED_APPLICATION_REQUIRED')
      const unsignedDispatch = Object.freeze({ ...payload, requestDigest: sha256Canonical(payload) })
      const approvedCandidate = application && assertApprovedCandidateDispatch(application.application, application.coding, unsignedDispatch)
      const approvedPayload = { ...payload, ...(approvedCandidate ? { approvedCandidate } : {}) }
      const dispatch = Object.freeze({ ...approvedPayload, requestDigest: sha256Canonical(approvedPayload) })
      const candidateSha256 = approvedCandidate?.candidateSha256 ?? fixed.candidateSha256
      const candidateFiles = scope.files.filter(file => file.access === 'WRITE')
      const snapshotCandidate = Object.fromEntries(candidateFiles.map(file => [file.path, snapshot[file.path]]))
      const candidateMatches = candidateContentSha('', snapshotCandidate) === candidateSha256
        || (candidateFiles.length === 1 && bridgeSha256(snapshot[candidateFiles[0].path]) === candidateSha256)
      if (!candidateSha256 || (fixed.candidateSha256 && fixed.candidateSha256 !== candidateSha256)
        || !candidateFiles.length || !candidateMatches) {
        throw new Error('CODING_DOCKER_CANDIDATE_PIN_REQUIRED')
      }
      const pins = Object.keys(snapshot).map(filename => ({ path: filename, sha256: bridgeSha256(snapshot[filename]!) }))
      if (fixed.files && sha256Canonical([...fixed.files].sort((a, b) => a.path.localeCompare(b.path)))
        !== sha256Canonical([...pins].sort((a, b) => a.path.localeCompare(b.path)))) throw new Error('CODING_DOCKER_FILE_SCOPE_REJECTED')
      const executionBinding: DockerJointExecutionBinding = { protocol: 'DOCKER_JOINT_E2E_V1', role: 'CANDIDATE',
        taskId: scope.taskId, runId: scope.runId, attemptId: fixedBinding.attemptId, installationDigest: fixed.installationDigest,
        runGrantDigest: fixed.runGrantDigest, admissionRequestDigest: admission.request.digest, candidateSha256,
        testManifestDigest: fixed.testManifestDigest, workspaceDigest: sha256Canonical(scope.workspace.root), nonce: randomUUID() }
      const assertReceiptCurrent = () => {
        assertAuthority()
        if (application) assertApprovedCandidateDispatch(application.application, application.coding, dispatch) }
      const guard = () => { request.signal?.throwIfAborted(); assertReceiptCurrent() }
      const executor = createWindowsLinuxDockerTestExecutor({ deployment: fixed.deployment, imageId: fixed.imageId,
        commands: { [scope.command.program]: fixed.containerProgram }, executionBinding, files: pins, launch,
        beforeCreate() { guard() } })
      const result = await executor.execute({ ...request, environment: { MINICODE_CODING_FILES: encoded }, beforeDispatch() { guard(); request.beforeDispatch!(); guard() } })
      assertWindowsLinuxDockerExecutionReceipt(result, executionBinding)
      const bridge = readWindowsLinuxDockerExecutionReceipt(result)!, access = result.windowsLinuxBridge.accessReadback
      if (!access || !Number.isSafeInteger(access.pid) || access.pid! < 1 || !access.observedAt
        || !Number.isFinite(Date.parse(access.observedAt)) || access.uid === null || access.gid === null
        || !bridge.cleanupConfirmed || !bridge.configurationDigest || result.exitCode === null
        || result.signal || result.stdoutTruncated || result.stderrTruncated) {
        throw new Error('CODING_DOCKER_EXECUTION_REJECTED', { cause: result })
      }
      if (result.timedOut && result.errorCode === 'COMMAND_TIMEOUT') {
        guard()
        return result
      }
      if (result.timedOut || result.errorCode) throw new Error('CODING_DOCKER_EXECUTION_REJECTED', { cause: result })
      guard()
      const receipt: CandidateExecutionReceipt = Object.freeze({ proof: 'DOCKER_JOINT_AUTHORITY', requestDigest: dispatch.requestDigest,
        bindingDigest, pid: access.pid!, createdAt: access.observedAt, sid: 'LINUX_UID_' + access.uid, elevated: false, integrity: 'Medium',
        assetsVerified: true, executionId: dispatch.executionId, exitCode: result.exitCode, cleanup: 'CONFIRMED', handlesClosed: true,
        descendantsRemaining: 0, ...(approvedCandidate ? { approvedCandidate } : {}), dockerJoint: Object.freeze({
          protocol: 'DOCKER_JOINT_E2E_V1', scope: mode, taskId: scope.taskId, runId: scope.runId,
          installationDigest: fixed.installationDigest, runGrantDigest: fixed.runGrantDigest,
          admissionRequestDigest: admission.request.digest, candidateSha256, testManifestDigest: fixed.testManifestDigest,
          workerDeploymentDigest: sha256Canonical(fixed.deployment), imageId: fixed.imageId, configurationDigest: bridge.configurationDigest,
          bridgeReceiptDigest: sha256Canonical(bridge), linuxUid: access.uid, linuxGid: access.gid, formalAcceptance: 'NOT_VERIFIED' }) })
      receipts.set(result, receipt)
      // The completed tool's signal is closed before the independent Validator reads the receipt.
      dockerCandidateReceipts.set(receipt, Object.freeze({ digest: sha256Canonical(receipt), assertCurrent: assertReceiptCurrent }))
      const issued = issuedReceipts.get(adapter) ?? new Set<string>(); issued.add(sha256Canonical(receipt)); issuedReceipts.set(adapter, issued)
      return result
    } })
  } })
  adapters.add(adapter)
  dockerAdapterBindings.set(adapter, Object.freeze({ mode, requestDigest: admission.request.digest,
    ...(fixed.files && { filePins: Object.freeze(fixed.files.map(file => Object.freeze({ ...file }))) }) }))
  return adapter
}

/** Ordinary migration seam, deliberately outside the formal receipt issuer.
 * The existing admission owns budget consumption; do not wrap this in a second
 * admission.execute. Production installation/ReadBack authority is still absent. */
export function prepareDockerCandidateExecution(options: Readonly<{
  admission: CodingV2Admission
  deployment: WindowsLinuxDockerWorkerDeployment
  imageId: string; containerProgram: string
  files: readonly Readonly<{ path: string; sha256: string }>[]
  mode: 'TEST_ONLY' | 'FORMAL'
  controllerSession?: ControllerDailyRunSession
  launch?: (deployment: WindowsLinuxDockerWorkerDeployment) => WindowsLinuxDockerWorkerChannel
}>) {
  if (options.mode === 'FORMAL') throw new Error('CODING_DOCKER_PROTECTED_EXECUTION_SOURCE_REQUIRED')
  if (options.mode !== 'TEST_ONLY' || !isCodingV2Admission(options.admission)) {
    throw new Error('CODING_DOCKER_ADMISSION_REQUIRED')
  }
  const admission = options.admission, scope = admission.request.scope
  if (admission.request.purpose !== 'OFFLINE_TEST_ONLY' || options.deployment.dockerAccess !== 'USER_SOCKET'
    || !options.deployment.accessContract) throw new Error('CODING_DOCKER_ACCESS_CONTRACT_REQUIRED')
  const pins = structuredClone(options.files)
  if (pins.length !== scope.files.length || new Set(pins.map(file => file.path)).size !== pins.length
    || !scope.files.every(file => pins.some(pin => pin.path === file.path
      && (file.access === 'WRITE' || pin.sha256 === file.sha256)))) {
    throw new Error('CODING_DOCKER_FILE_SCOPE_REJECTED')
  }
  const candidateFilesDigest = sha256Canonical(pins)
  const imageId = options.imageId, deployment = structuredClone(options.deployment)
  const controllerSession = options.controllerSession
  const assertRun = () => {
    if (!controllerSession) return
    const state = readDailyControllerRunSession(controllerSession)
    if (state.taskId !== scope.taskId || state.runId !== scope.runId || state.requestDigest !== admission.request.digest
      || state.workerDeploymentDigest !== sha256Canonical(deployment)) {
      throw new Error('CODING_DOCKER_CONTROLLER_SESSION_REJECTED')
    }
  }
  assertRun()
  const executor = createWindowsLinuxDockerTestExecutor({ deployment,
    files: pins, imageId, commands: { [scope.command.program]: options.containerProgram },
    launch: options.launch,
    async beforeCreate(observation) {
      if (controllerSession) await controllerSession.beforeCreate()
      assertRun()
      admission.assertDispatchLease()
      if (observation.taskId !== scope.taskId || observation.runId !== scope.runId
        || observation.workspacePath !== scope.workspace.root || observation.imageId !== imageId
        || observation.timeoutMs !== scope.command.timeoutMs || observation.maxOutputBytes !== scope.command.maxOutputBytes) {
        throw new Error('CODING_DOCKER_CREATE_BINDING_REJECTED')
      }
    },
  })
  return Object.freeze({ scope: 'TEST_ONLY' as const, formalAcceptance: 'NOT_VERIFIED' as const,
    liveEnabled: false as const, candidateFilesDigest,
    async execute(binding: CodingBinding, request: CommandExecutionRequest) {
      if (request.taskId !== scope.taskId || request.runId !== scope.runId
        || request.workingDirectory !== scope.workspace.root || request.useShell
        || request.command !== scope.command.program || sha256Canonical(request.args) !== sha256Canonical(scope.command.args)
        || request.timeoutMs !== scope.command.timeoutMs || request.maxOutputBytes !== scope.command.maxOutputBytes) {
        admission.invalidate()
        throw new Error('CODING_DOCKER_REQUEST_SCOPE_REJECTED')
      }
      request.signal?.throwIfAborted()
      return admission.execute(binding, 'run_command', { command: scope.command.program, args: scope.command.args, cwd: '.' }, async () => {
        const result = await executor.execute({ ...request, beforeDispatch() {
          controllerSession?.beforeDispatch()
          assertRun()
          admission.assertDispatchLease()
          request.beforeDispatch?.()
          admission.assertDispatchLease()
        } })
        if (!result.sandbox || result.sandbox.imageId !== imageId || !result.sandbox.configurationDigest
          || result.sandbox.taskId !== scope.taskId || result.sandbox.runId !== scope.runId
          || result.exitCode !== 0 || result.timedOut || result.signal || result.errorCode
          || result.stdoutTruncated || result.stderrTruncated || result.cleanupStatus !== 'success'
          || result.windowsLinuxBridge.workspaceCleanup !== 'REMOVED') {
          throw new Error('CODING_DOCKER_EXECUTION_REJECTED', { cause: result })
        }
        return Object.freeze({ ...result, candidateFilesDigest,
          outputDigest: bridgeSha256(Buffer.from(result.stdout)), formalAcceptance: 'NOT_VERIFIED' as const })
      })
    },
  })
}
export function assertCandidateReceiptIssuedBy(adapter: TrustedCandidateExecution, receipt: CandidateExecutionReceipt): void {
  if (!issuedReceipts.get(adapter)?.has(sha256Canonical(receipt))) throw new Error('CODING_NATIVE_RECEIPT_AUTHORITY_REQUIRED')
}
const applications = new WeakMap<TrustedCandidateExecution, Readonly<{
  application: ApprovedCandidateApplication; coding: CodingEvidenceIntegration
}>>()

export function bindTrustedCandidateApplication(adapter: TrustedCandidateExecution,
  application: ApprovedCandidateApplication, coding: CodingEvidenceIntegration): void {
  assertTrustedCandidateExecution(adapter)
  if (applications.has(adapter)) throw new Error('CODING_EXECUTION_APPLICATION_ALREADY_BOUND')
  assertApprovedCandidateApplication(application, coding)
  applications.set(adapter, Object.freeze({ application, coding: Object.freeze({ ...coding }) }))
}

export function assertTrustedCandidateExecution(value: unknown): asserts value is TrustedCandidateExecution {
  if (!value || typeof value !== 'object' || !adapters.has(value)) throw new Error('CODING_TRUSTED_EXECUTION_ADAPTER_REQUIRED')
}

export function candidateExecutionReceipt(result: Readonly<CommandExecutionResult>): CandidateExecutionReceipt | undefined {
  return receipts.get(result)
}

function bounded<Value>(promise: Promise<Value>, signal: AbortSignal): Promise<Value> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) { reject(signal.reason); return }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function createTrustedCandidateExecution(options: Readonly<{
  program: string; programSha256: string; workspaceRoot: string
  expectedSid: string; forbiddenSids: readonly string[]
  proof: CandidateExecutionObservation['proof']
  signal?: AbortSignal
  launch: (dispatch: CandidateExecutionDispatch, signal: AbortSignal) => Promise<CandidateExecutionLaunch>
}>): TrustedCandidateExecution {
  const { program, programSha256, workspaceRoot, expectedSid, proof, signal, launch } = options
  if (!/^S-1-5-21-(\d+-){3}\d+$/.test(expectedSid) || options.forbiddenSids.includes(expectedSid)) {
    throw new Error('CODING_CANDIDATE_SID_REJECTED')
  }
  if (proof !== 'OFFLINE_MOCK' && proof !== 'WINDOWS_EXTERNAL_TOKEN') throw new Error('CODING_EXECUTION_PROOF_REJECTED')
  const used = new Set<string>()
  const adapter: TrustedCandidateExecution = Object.freeze({ bind(binding: CodingBinding): CommandExecutor {
    const fixedBinding = Object.freeze({ ...binding }), bindingDigest = sha256Canonical(fixedBinding)
    return Object.freeze({ backend: 'host' as const, async execute(request: CommandExecutionRequest) {
      if (used.has(bindingDigest)) throw new Error('CODING_EXECUTION_REPLAY_REJECTED')
      used.add(bindingDigest)
      if (request.command !== program || request.workingDirectory !== workspaceRoot || request.useShell
        || !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs! < 1 || request.timeoutMs! > 60000
        || !Number.isSafeInteger(request.maxOutputBytes) || request.maxOutputBytes! < 1
        || request.maxOutputBytes! > 1048576 || !request.beforeDispatch
        || codingSha256(readFileSync(program)) !== programSha256) throw new Error('CODING_EXECUTION_ASSET_OR_REQUEST_REJECTED')
      const payload = { executionId: randomUUID(), binding: fixedBinding, bindingDigest, command: program,
        args: Object.freeze([...request.args]), workingDirectory: workspaceRoot,
        environment: Object.freeze({ ...request.environment }), timeoutMs: request.timeoutMs!, maxOutputBytes: request.maxOutputBytes! }
      const application = applications.get(adapter)
      if (proof === 'WINDOWS_EXTERNAL_TOKEN' && !application) throw new Error('CODING_EXECUTION_APPROVED_APPLICATION_REQUIRED')
      const unsignedDispatch = Object.freeze({ ...payload, requestDigest: sha256Canonical(payload) })
      const approvedCandidate = application && assertApprovedCandidateDispatch(application.application, application.coding, unsignedDispatch)
      const approvedPayload = { ...payload, ...(approvedCandidate ? { approvedCandidate } : {}) }
      const dispatch: CandidateExecutionDispatch = Object.freeze({ ...approvedPayload, requestDigest: sha256Canonical(approvedPayload) })
      const assertApproval = () => {
        if (application) assertApprovedCandidateDispatch(application.application, application.coding, dispatch)
      }
      const controller = new AbortController()
      const cancel = () => controller.abort(new Error('CODING_EXECUTION_CANCELLED'))
      if (signal?.aborted) cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      const timer = setTimeout(() => controller.abort(new Error('CODING_EXECUTION_TIMEOUT')), dispatch.timeoutMs)
      let launched: CandidateExecutionLaunch | undefined
      let pending: Promise<CandidateExecutionLaunch> | undefined
      let result: CommandExecutionResult | undefined
      let receipt: CandidateExecutionReceipt | undefined
      let failure: unknown
      try {
        controller.signal.throwIfAborted()
        request.beforeDispatch()
        assertApproval()
        pending = launch(dispatch, controller.signal)
        launched = await bounded(pending, controller.signal)
        const observation = Object.freeze({ ...launched.observation }), worker = launched.process
        if (observation.proof !== proof || observation.requestDigest !== dispatch.requestDigest
          || observation.bindingDigest !== bindingDigest || observation.sid !== expectedSid || observation.elevated
          || observation.integrity !== 'Medium' || !observation.assetsVerified
          || !Number.isSafeInteger(observation.pid) || observation.pid < 1 || !Number.isFinite(Date.parse(observation.createdAt))
          || worker.token.pid !== observation.pid || worker.token.sid !== expectedSid || worker.token.elevated) {
          throw new Error('CODING_EXTERNAL_IDENTITY_OR_ASSET_REJECTED')
        }
        request.beforeDispatch()
        assertApproval()
        controller.signal.throwIfAborted()
        await bounded(worker.start(), controller.signal)
        const [captured, exit] = await bounded(Promise.all([launched.result, worker.exited]), controller.signal)
        if (exit.pid !== observation.pid || exit.exitCode === null || exit.terminated !== true || exit.cause !== 'NATURAL'
          || captured.exitCode !== exit.exitCode || captured.backend !== 'host' || captured.timedOut
          || captured.signal || captured.errorCode || captured.stdoutTruncated || captured.stderrTruncated
          || Buffer.byteLength(captured.stdout) > dispatch.maxOutputBytes || Buffer.byteLength(captured.stderr) > dispatch.maxOutputBytes) {
          throw new Error('CODING_EXECUTION_RESULT_REJECTED')
        }
        result = { ...captured }
        receipt = Object.freeze({ ...observation, executionId: dispatch.executionId, exitCode: exit.exitCode,
          ...(dispatch.approvedCandidate ? { approvedCandidate: dispatch.approvedCandidate } : {}),
          cleanup: 'CONFIRMED', handlesClosed: true, descendantsRemaining: 0 })
      } catch (error) {
        failure = error
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
      }
      const cleanupController = new AbortController()
      const cleanupTimer = setTimeout(() => cleanupController.abort(new Error('CODING_EXECUTION_CLEANUP_UNCONFIRMED')), 5000)
      try {
        if (!launched && pending) launched = await bounded(pending, cleanupController.signal)
        if (launched) {
          const cleanup = await bounded(launched.process.cleanup(), cleanupController.signal)
          const confirmed = await bounded(launched.confirmCleanup(), cleanupController.signal)
          if (cleanup.pid !== launched.observation.pid || !cleanup.terminated || cleanup.forced || !confirmed.handlesClosed || confirmed.descendantsRemaining !== 0) {
            throw new Error('CODING_EXECUTION_CLEANUP_REJECTED')
          }
        }
      } catch (error) {
        if (failure) throw new AggregateError([failure, error], 'CODING_EXECUTION_AND_CLEANUP_FAILED')
        throw error
      } finally { clearTimeout(cleanupTimer) }
      if (failure) throw failure
      if (!result || !receipt) throw new Error('CODING_TRUSTED_RESULT_REQUIRED')
      receipts.set(result, receipt)
      const issued = issuedReceipts.get(adapter) ?? new Set<string>()
      issued.add(sha256Canonical(receipt)); issuedReceipts.set(adapter, issued)
      return result
    } })
  } })
  adapters.add(adapter)
  return adapter
}
