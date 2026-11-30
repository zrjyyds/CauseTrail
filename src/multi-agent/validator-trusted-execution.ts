import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { HostCommandExecutor } from '../execution/host-command-executor.js'
import type { CommandExecutionResult, CommandExecutor } from '../execution/types.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { CodingBinding } from './coding-execution-evidence.js'
import type { TrialValidatorFailureContext } from './trial-failure-telemetry.js'
import { assertWindowsLinuxDockerExecutionReceipt, readWindowsLinuxDockerExecutionReceipt, createWindowsLinuxDockerTestExecutor,
  type DockerJointExecutionBinding, type WindowsLinuxDockerExecutionReceipt } from '../execution/windows-linux-docker-bridge.js'
import { createDockerTTLBehaviorInput, evaluateDockerTTLBehaviorOutput, inspectDockerTTLCompileOutput,
  prepareDockerTTLValidatorAssets } from './ttl-validator-assets.js'
import { assertDockerExecutionAuthority, readDockerExecutionAuthority,
  type DockerExecutionAuthority } from './docker-execution-authority.js'

type ExecutionMode = 'OFFLINE_PROTOCOL' | 'LOCAL_PROCESS_TEST_ONLY' | 'FORMAL'
export type TrustedValidatorTestDefinition = Readonly<{
  program: string; programSha256?: string
  runner: string; runnerSha256: string; candidateLogicalPath: string
  dependencies: readonly Readonly<{ path: string; content: string; sha256: string }>[]
  timeoutMs: number; maxOutputBytes: number
  expectedStdoutSha256: string; expectedStderrSha256: string
  candidateIsolation?: 'SAME_PROCESS_TEST_ONLY' | 'SEPARATE_PROCESS_TEST_ONLY'
}>
export type TrustedValidatorExecutionChallenge = Readonly<{
  protocol: 'causetrail-validator-test-challenge-v1'
  executionId: string; nonce: string; taskId: string; runId: string; bindingDigest: string
  candidateSha256: string; testDefinitionDigest: string; runtimeSha256: string
  issuedAt: string; expiresAt: string
}>
export type ValidatorReadOnlyAssetManifest = Readonly<{
  protocol: 'causetrail-validator-readonly-assets-v1'
  installationDigest: string; directory: 'validator-assets'
  files: readonly Readonly<{ path: string; bytes: number; sha256: string }>[]
}>

/** An installation inventory can include a large sealed compiler without
 * transporting it through a Candidate workspace or the Bridge file channel.
 * Read-back of ordinary files is preparation; it does not prove protected ACLs. */
export function inspectValidatorReadOnlyAssets(installationRoot: string, manifest: ValidatorReadOnlyAssetManifest) {
  if (manifest?.protocol !== 'causetrail-validator-readonly-assets-v1' || !digest.test(manifest.installationDigest)
    || manifest.directory !== 'validator-assets' || !Array.isArray(manifest.files)
    || manifest.files.length < 1 || manifest.files.length > 128) throw new Error('VALIDATOR_ASSET_MANIFEST_REJECTED')
  const names = new Set<string>()
  for (const file of manifest.files) {
    if (!logicalPath(file.path) || names.has(file.path.toLowerCase()) || !digest.test(file.sha256)
      || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 128 * 1024 * 1024) {
      throw new Error('VALIDATOR_ASSET_MANIFEST_REJECTED')
    }
    names.add(file.path.toLowerCase())
    const bytes = regularFile(path.join(installationRoot, manifest.directory, file.path), 128 * 1024 * 1024)
    if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) throw new Error('VALIDATOR_ASSET_READBACK_REJECTED')
  }
  return Object.freeze({ manifestDigest: sha256Canonical(manifest), installationDigest: manifest.installationDigest,
    assetRoot: path.join(installationRoot, manifest.directory), source: 'FILE_READBACK_NOT_PROTECTED_AUTHORITY' as const,
    formalAcceptance: 'NOT_VERIFIED' as const })
}
export type TrustedValidatorExecutionReceipt = Readonly<{
  protocol: 'causetrail-validator-test-execution-v1'
  executionId: string; taskId: string; runId: string; bindingDigest: string
  candidateSha256: string; testDefinitionDigest: string; configurationDigest: string
  challenge: TrustedValidatorExecutionChallenge; runtimeSha256: string
  candidateIsolation: 'SAME_PROCESS_TEST_ONLY' | 'SEPARATE_PROCESS_TEST_ONLY' | 'SEPARATE_DOCKER_CONTAINERS'
  dockerJoint?: Readonly<{
    protocol: 'DOCKER_JOINT_E2E_V1'; imageId: string; testManifestDigest: string
    compile: WindowsLinuxDockerExecutionReceipt; candidate: WindowsLinuxDockerExecutionReceipt
    compiledSha256: string; behaviorDigest: string; checks: number
    controlRootCleanup: 'REMOVED'
    logs: Readonly<Record<'compile' | 'candidate', Readonly<{
      stdout: string; stderr: string; stdoutSha256: string; stderrSha256: string
    }>>>
  }>
  mode: ExecutionMode; backend: CommandExecutionResult['backend']; workspacePath: string
  exitCode: 0; stdoutSha256: string; stderrSha256: string
  cleanupStatus: CommandExecutionResult['cleanupStatus']; processTree: 'NOT_VERIFIED'
  formalAcceptance: 'NOT_VERIFIED'; liveEnabled: false
}>
export type TrustedValidatorExecution = Readonly<{
  prepare: (binding: CodingBinding, candidateSha256: string) => TrustedValidatorExecutionChallenge
  run: (binding: CodingBinding, candidateSha256: string) => Promise<TrustedValidatorExecutionReceipt>
  assertCurrent: (binding: CodingBinding, candidateSha256: string, receipt: TrustedValidatorExecutionReceipt) => void
  consume: (binding: CodingBinding, candidateSha256: string, receipt: TrustedValidatorExecutionReceipt) => void
  cancel?: (reason?: Error) => void
  closeAsync?: () => Promise<void>
}>

type ExecutionInspection = Readonly<{
  mode: ExecutionMode; taskId: string; runId: string; testDefinitionDigest: string
  profile?: 'DOCKER_JOINT_E2E_V1'; imageId?: string
  formalAcceptance: 'NOT_VERIFIED'; liveEnabled: false
}>
const gates = new WeakMap<TrustedValidatorExecution, ExecutionInspection>()
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const digest = /^[a-f0-9]{64}$/
const identifier = /^[A-Za-z0-9_-]{1,100}$/
const logicalPath = (value: string) => /^[A-Za-z0-9_./-]+$/.test(value)
  && !path.isAbsolute(value) && value.split('/').every(part => !!part && part !== '.' && part !== '..')

export function assertTrustedValidatorExecution(value: unknown): asserts value is TrustedValidatorExecution {
  if (!value || typeof value !== 'object' || !gates.has(value as TrustedValidatorExecution)) {
    throw new Error('VALIDATOR_TEST_EXECUTION_CAPABILITY_REQUIRED')
  }
}

export type DockerJointValidatorExecutorPreparation = Readonly<{
  binding: DockerJointExecutionBinding
  workspacePath: string
  files: readonly Readonly<{ path: string; sha256: string }>[]
  /** Configure the existing Bridge beforeCreate hook with this guard. */
  beforeCreate: () => void
  /** Control-owned observer; never serialized into a candidate or Worker input. */
  observeFailure: (error: unknown) => void
}>

/** Compose the existing Bridge twice: a compiler that never evaluates candidate
 * code and enforces the TTL capability subset, then a separate collector
 * container whose child adapter alone calls that checked candidate. Only this
 * host judges the collector's step observations.
 * FORMAL additionally requires the existing installed authority; ordinary callers
 * and injected executors cannot mint that capability. */
export function createDockerJointValidatorExecution(options: Readonly<{
  mode: 'OFFLINE_PROTOCOL' | 'FORMAL'; taskId: string; runId: string
  candidatePath: string; candidateSha256: string
  candidateRoot?: string
  installationDigest: string; runGrantDigest: string; admissionRequestDigest: string
  imageId: string; runtimeSha256: string; containerProgram: string
  assets: Pick<ReturnType<typeof prepareDockerTTLValidatorAssets>, 'contract' | 'candidateWorker' | 'candidateAdapter' | 'testManifestDigest'>
    | Pick<ReturnType<typeof prepareDockerGenericTSValidatorAssets>, 'contract' | 'candidateWorker' | 'candidateAdapter' | 'testManifestDigest'>
  createExecutor?: (preparation: DockerJointValidatorExecutorPreparation) => CommandExecutor
  protectedAuthority?: DockerExecutionAuthority
  assertAuthorized?: () => void
  observeFailure?: (error: unknown, context?: TrialValidatorFailureContext) => void
  observeFailureSettlement?: (error: unknown, context: TrialValidatorFailureContext) => void
  clock?: () => Date; validForMs?: number; signal?: AbortSignal
}>): TrustedValidatorExecution {
  const mode = options.mode, candidatePath = options.candidatePath, containerProgram = options.containerProgram
  const createExecutor = options.createExecutor, protectedAuthority = options.protectedAuthority
  const assertAuthorized = options.assertAuthorized ?? (() => {}), customClock = options.clock
  const lifetime = new AbortController()
  // Parent cancellation is forwarded only after the first control-side failure
  // has been synchronously observed. AbortSignal.any would notify the Bridge first.
  const signal = lifetime.signal
  const fixed = structuredClone({ taskId: options.taskId, runId: options.runId,
    candidateSha256: options.candidateSha256, installationDigest: options.installationDigest,
    runGrantDigest: options.runGrantDigest, admissionRequestDigest: options.admissionRequestDigest,
    imageId: options.imageId, runtimeSha256: options.runtimeSha256, assets: options.assets })
  const clock = customClock ?? (() => new Date()), validity = options.validForMs ?? 60000
  const definition = prepareDockerTTLValidatorAssets('export default {}; export const libraries={};')
  const generic = fixed.assets.contract.protocol === 'causetrail-docker-generic-ts-validator-assets-v1'
    ? fixed.assets.contract : undefined
  const ttl = fixed.assets.contract.protocol === 'causetrail-docker-ttl-validator-assets-v1'
    ? fixed.assets.contract : undefined
  const genericDefinition = generic && prepareDockerGenericTSValidatorAssets('sealed', generic.candidateFiles, generic.project)
  const compilerPin = fixed.assets.contract.files.find(file => file.path === 'trusted/ttl-compiler.mjs')
  const compareGeneric = generic && genericDefinition && compilerPin
    && sha256Canonical(generic) === sha256Canonical({ ...genericDefinition.contract,
      files: genericDefinition.contract.files.map(file => file.path === compilerPin.path ? compilerPin : file) })
    && fixed.assets.candidateWorker === genericDefinition.candidateWorker && fixed.assets.candidateAdapter === genericDefinition.candidateAdapter
  if (!['OFFLINE_PROTOCOL', 'FORMAL'].includes(mode) || !identifier.test(fixed.taskId) || !identifier.test(fixed.runId)
    || [fixed.candidateSha256, fixed.installationDigest, fixed.runGrantDigest, fixed.admissionRequestDigest,
      fixed.runtimeSha256, fixed.assets.testManifestDigest].some(value => !digest.test(value))
    || !/^sha256:[a-f0-9]{64}$/.test(fixed.imageId) || containerProgram !== '/usr/local/bin/node'
    || fixed.assets.testManifestDigest !== sha256Canonical(fixed.assets.contract)
    || fixed.assets.contract.candidateIsolation !== 'SEPARATE_DOCKER_CONTAINERS'
    || (generic ? !compareGeneric : (!ttl || ttl.compilerInvocation !== '/workspace/causetrail-trusted-validator/ttl-compile.mjs'
    || ttl.candidateInvocation !== 'ttl-candidate-worker.mjs'
    || ttl.behaviorDefinitionDigest !== definition.contract.behaviorDefinitionDigest
    || ttl.observationIsolation !== definition.contract.observationIsolation
    || ttl.capabilityGuardSha256 !== definition.contract.capabilityGuardSha256
    || sha256Canonical(ttl.capabilityRequirements) !== sha256Canonical(definition.contract.capabilityRequirements)
    || fixed.assets.candidateWorker !== definition.candidateWorker
    || fixed.assets.candidateAdapter !== definition.candidateAdapter
    || fixed.assets.contract.files.length !== 4
    || !fixed.assets.contract.files.some(file => file.path === 'ttl-compile.mjs'
      && file.sha256 === sha256(definition.compileRunner) && file.bytes === Buffer.byteLength(definition.compileRunner))
    || !fixed.assets.contract.files.some(file => file.path === 'ttl-candidate-worker.mjs'
      && file.sha256 === sha256(fixed.assets.candidateWorker) && file.bytes === Buffer.byteLength(fixed.assets.candidateWorker))
    || !fixed.assets.contract.files.some(file => file.path === 'ttl-candidate-adapter.mjs'
      && file.sha256 === sha256(fixed.assets.candidateAdapter) && file.bytes === Buffer.byteLength(fixed.assets.candidateAdapter))))
    || !compilerPin || !digest.test(compilerPin.sha256) || !Number.isSafeInteger(compilerPin.bytes)
    || compilerPin.bytes <= 0 || compilerPin.bytes > 16 * 1024 * 1024
    || !Number.isSafeInteger(validity) || validity < 1 || validity > 600000) {
    throw new Error('VALIDATOR_DOCKER_JOINT_DEFINITION_REJECTED')
  }
  const assertProtectedSource = () => {
    if (mode !== 'FORMAL') return undefined
    if (!protectedAuthority || createExecutor || customClock) throw new Error('VALIDATOR_DOCKER_PROTECTED_EXECUTION_SOURCE_REQUIRED')
    assertDockerExecutionAuthority(protectedAuthority, { taskId: fixed.taskId, runId: fixed.runId,
      installationDigest: fixed.installationDigest, runGrantDigest: fixed.runGrantDigest, requestDigest: fixed.admissionRequestDigest })
    const source = readDockerExecutionAuthority(protectedAuthority)
    const assets = source.workerDeployment.validatorAssets
    // A reused Linux asset inventory and a new user installation manifest have
    // different identities. Bind both explicitly; keep the protected rule intact.
    const inventoryBound = 'trustModel' in source
      ? assets?.manifestDigest === source.workerAssetInventoryDigest
        && source.validatorAssetManifestDigest === sha256Canonical(source.validatorAssetManifest)
      : assets?.manifestDigest === source.validatorAssetManifestDigest
    if (source.workerDeployment.dockerAccess !== 'USER_SOCKET' || source.sandbox.imageDigest !== fixed.imageId
      || source.testManifestDigest !== fixed.assets.testManifestDigest
      || source.workerDeployment.accessContract?.imageId !== fixed.imageId
      || source.workerDeployment.nodeSha256 !== fixed.runtimeSha256
      || !assets || !inventoryBound
      || sha256Canonical(assets.files) !== sha256Canonical(fixed.assets.contract.files)
      || sha256Canonical(source.validatorAssetManifest.files) !== sha256Canonical(fixed.assets.contract.files)) {
      throw new Error('VALIDATOR_DOCKER_PROTECTED_ASSET_BINDING_REJECTED')
    }
    return source
  }
  assertProtectedSource()
  if (mode === 'OFFLINE_PROTOCOL' && !createExecutor) throw new Error('VALIDATOR_DOCKER_OFFLINE_EXECUTOR_REQUIRED')
  let challenge: TrustedValidatorExecutionChallenge | undefined, attempted = false
  let activeRun: Promise<TrustedValidatorExecutionReceipt> | undefined, closing: Promise<void> | undefined
  let controlRoot: string | undefined, controlParent: string | undefined
  let controlIdentity: { dev: number; ino: number } | undefined
  let controlRootCleanup: 'NOT_CREATED' | 'PENDING' | 'REMOVED' | 'FAILED' = 'NOT_CREATED'
  let phaseCleanupUnknown = false
  let activeBinding: CodingBinding | undefined, runSettled = false, phaseStarted = false
  let failurePhase: TrialValidatorFailureContext['phase'] = 'PREPARE'
  let firstFailure: unknown, failureLatched = false
  const failureContext = (): TrialValidatorFailureContext | undefined => challenge && activeBinding ? Object.freeze({
    source: 'TRUSTED_DOCKER_VALIDATOR', taskId: fixed.taskId, runId: fixed.runId, attemptId: activeBinding.attemptId,
    executionId: challenge.executionId, bindingDigest: challenge.bindingDigest, candidateSha256: fixed.candidateSha256,
    testManifestDigest: fixed.assets.testManifestDigest, runtimeSha256: fixed.runtimeSha256,
    installationDigest: fixed.installationDigest, phase: failurePhase, controlRootCleanup,
    phaseCleanup: !phaseStarted ? 'NOT_STARTED' : phaseCleanupUnknown ? 'NOT_CONFIRMED' : 'CONFIRMED',
  }) : undefined
  const observeFirstFailure = (error: unknown) => {
    if (!failureLatched) {
      failureLatched = true; firstFailure = error
      try { options.observeFailure?.(error, failureContext()) }
      catch (evidenceError) { firstFailure = new AggregateError([error, evidenceError], 'VALIDATOR_DOCKER_FAILURE_EVIDENCE_FAILED') }
    }
    return firstFailure
  }
  const cancel = (reason: unknown) => {
    // Latch before abort: even synchronous STOP listeners may destroy remote evidence.
    const failure = attempted && !runSettled ? observeFirstFailure(reason) : reason
    lifetime.abort(failure)
  }
  const parentCancelled = () => cancel(options.signal!.reason)
  options.signal?.addEventListener('abort', parentCancelled, { once: true })
  if (options.signal?.aborted) parentCancelled()
  const removeControlRoot = async () => {
    if (!controlRoot || controlRootCleanup === 'REMOVED') return
    if (!controlParent || !controlIdentity || controlRootCleanup === 'FAILED') throw new Error('VALIDATOR_DOCKER_CONTROL_ROOT_CLEANUP_NOT_CONFIRMED')
    try {
      const current = await lstat(controlRoot)
      if (path.resolve(controlRoot) !== controlRoot || path.dirname(controlRoot) !== controlParent
        || !path.basename(controlRoot).startsWith('causetrail-docker-validator-') || current.isSymbolicLink()
        || !current.isDirectory() || current.dev !== controlIdentity.dev || current.ino !== controlIdentity.ino
        || await realpath(controlRoot) !== controlRoot || await realpath(controlParent) !== controlParent) {
        throw new Error('VALIDATOR_DOCKER_CONTROL_ROOT_CHANGED')
      }
      await rm(controlRoot, { recursive: true, force: false })
      try { await lstat(controlRoot) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { controlRootCleanup = 'REMOVED'; return }
        throw error
      }
      throw new Error('VALIDATOR_DOCKER_CONTROL_ROOT_REMAINS')
    } catch (error) { controlRootCleanup = 'FAILED'; throw error }
  }
  const issued = new WeakMap<TrustedValidatorExecutionReceipt, string>(), consumed = new WeakSet<object>()
  const candidateRoot = options.candidateRoot
  if (generic && (!candidateRoot || !path.isAbsolute(candidateRoot) || path.resolve(candidateRoot) !== candidateRoot
    || candidatePath !== path.join(candidateRoot, generic.project.entry))) throw new Error('GENERIC_TS_CANDIDATE_ROOT_REJECTED')
  const readCandidate = () => generic
    ? Object.fromEntries(generic.candidateFiles.map(file => {
      const bytes = regularFile(path.join(candidateRoot!, file), 65536), source = bytes.toString('utf8')
      if (!bytes.equals(Buffer.from(source))) throw new Error('GENERIC_TS_CANDIDATE_ENCODING_REJECTED')
      return [file, source]
    }))
    : regularFile(candidatePath, 131072)
  const assertCandidate = (binding: CodingBinding, expected: string) => {
    const source = readCandidate()
    if (binding.taskId !== fixed.taskId || binding.runId !== fixed.runId || expected !== fixed.candidateSha256
      || (Buffer.isBuffer(source) ? sha256(source) : candidateContentSha('', source)) !== expected) {
      throw new Error('VALIDATOR_TEST_CANDIDATE_BINDING_REJECTED')
    }
  }
  const assertLease = (binding: CodingBinding, expected: string) => {
    signal?.throwIfAborted()
    assertProtectedSource()
    assertAuthorized()
    const now = clock().getTime()
    if (!challenge || challenge.bindingDigest !== sha256Canonical(binding) || !Number.isFinite(now)
      || now < Date.parse(challenge.issuedAt) || now >= Date.parse(challenge.expiresAt)) {
      throw new Error('VALIDATOR_TEST_CHALLENGE_EXPIRED_OR_BINDING_REJECTED')
    }
    assertCandidate(binding, expected)
  }
  const prepare = (binding: CodingBinding, expected: string) => {
    if (challenge || attempted) throw new Error('VALIDATOR_TEST_CHALLENGE_REPLAY_REJECTED')
    signal?.throwIfAborted(); const protectedSource = assertProtectedSource(); assertAuthorized(); assertCandidate(binding, expected)
    const now = clock().getTime()
    const expiresAt = Math.min(now + validity, protectedSource ? Date.parse(protectedSource.expiresAt) : Infinity)
    if (!Number.isFinite(now) || !Number.isFinite(expiresAt) || expiresAt <= now) throw new Error('VALIDATOR_TEST_LEASE_REJECTED')
    challenge = Object.freeze({ protocol: 'causetrail-validator-test-challenge-v1', executionId: randomUUID(), nonce: randomUUID(),
      taskId: fixed.taskId, runId: fixed.runId, bindingDigest: sha256Canonical(binding), candidateSha256: expected,
      testDefinitionDigest: fixed.assets.testManifestDigest, runtimeSha256: fixed.runtimeSha256,
      issuedAt: new Date(now).toISOString(), expiresAt: new Date(expiresAt).toISOString() })
    return challenge
  }
  const assertCurrent = (binding: CodingBinding, expected: string, receipt: TrustedValidatorExecutionReceipt) => {
    if (!challenge || !issued.has(receipt) || issued.get(receipt) !== sha256Canonical(receipt) || receipt.challenge !== challenge
      || receipt.bindingDigest !== sha256Canonical(binding) || receipt.testDefinitionDigest !== fixed.assets.testManifestDigest
      || receipt.mode !== mode || receipt.dockerJoint?.protocol !== 'DOCKER_JOINT_E2E_V1') throw new Error('VALIDATOR_TEST_PRIVATE_RECEIPT_REQUIRED')
    assertLease(binding, expected)
  }
  const runOnce = async (binding: CodingBinding, expected: string): Promise<TrustedValidatorExecutionReceipt> => {
    let challengeTimer: ReturnType<typeof setTimeout> | undefined
    try {
      if (attempted) throw new Error('VALIDATOR_TEST_EXECUTION_REPLAY_REJECTED')
      activeBinding = binding
      if (!challenge) prepare(binding, expected)
      attempted = true; assertLease(binding, expected)
      challengeTimer = setTimeout(() => cancel(Object.assign(new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED'),
        { code: 'VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED', timedOut: true })),
        Math.max(1, Date.parse(challenge!.expiresAt) - clock().getTime()))
      const source = readCandidate()
      controlParent = await realpath(os.tmpdir())
      controlRoot = await mkdtemp(path.join(controlParent, 'causetrail-docker-validator-'))
      controlIdentity = lstatSync(controlRoot)
      controlRootCleanup = 'PENDING'
      const workspaceRoot = controlRoot
      const phase = async (role: 'VALIDATOR_COMPILE' | 'VALIDATOR_CANDIDATE', contents: Readonly<Record<string, string>>, args: string[]) => {
        failurePhase = role
        assertLease(binding, expected)
        const workspacePath = path.join(workspaceRoot, role === 'VALIDATOR_COMPILE' ? 'compiler' : 'candidate')
        await mkdir(workspacePath)
        const files = []
        for (const [filename, content] of Object.entries(contents)) {
          if (!logicalPath(filename) || Buffer.byteLength(content) > 131072) throw new Error('VALIDATOR_DOCKER_INPUT_LIMIT')
          const target = path.join(workspacePath, filename); await mkdir(path.dirname(target), { recursive: true })
          await writeFile(target, content, { flag: 'wx' }); files.push({ path: filename, sha256: sha256(content) })
        }
        const executionBinding: DockerJointExecutionBinding = Object.freeze({ protocol: 'DOCKER_JOINT_E2E_V1', role,
          taskId: fixed.taskId, runId: fixed.runId, attemptId: binding.attemptId,
          installationDigest: fixed.installationDigest, runGrantDigest: fixed.runGrantDigest,
          admissionRequestDigest: fixed.admissionRequestDigest, candidateSha256: fixed.candidateSha256,
          testManifestDigest: fixed.assets.testManifestDigest, workspaceDigest: sha256Canonical(workspacePath), nonce: challenge!.nonce })
        let beforeCreateVerified = false
        const beforeCreate = () => { assertLease(binding, expected); beforeCreateVerified = true }
        const protectedSource = assertProtectedSource()
        const executor = protectedSource ? createWindowsLinuxDockerTestExecutor({ deployment: protectedSource.workerDeployment,
          files, imageId: fixed.imageId, commands: { [containerProgram]: containerProgram },
          executionBinding, beforeCreate, observeFailure: observeFirstFailure }) : createExecutor!(Object.freeze({ binding: executionBinding, workspacePath,
          files: Object.freeze(files), beforeCreate, observeFailure: observeFirstFailure }))
        assertLease(binding, expected)
        const phaseTimeoutMs = Math.min(15000, Math.floor(Date.parse(challenge!.expiresAt) - clock().getTime()))
        if (phaseTimeoutMs < 1) throw new Error('VALIDATOR_TEST_CHALLENGE_EXPIRED_OR_BINDING_REJECTED')
        let result: CommandExecutionResult
        phaseStarted = true; phaseCleanupUnknown = true
        try { result = await executor.execute({ command: containerProgram, args, workingDirectory: workspacePath,
          taskId: fixed.taskId, runId: fixed.runId, timeoutMs: phaseTimeoutMs, maxOutputBytes: 262144,
          environment: {}, useShell: false, signal,
          beforeDispatch: () => { assertLease(binding, expected)
            if (!beforeCreateVerified) throw new Error('VALIDATOR_DOCKER_ADMISSION_BEFORE_CREATE_REQUIRED') } }) }
        catch (error) {
          let cause: unknown = error, confirmed = false
          for (let depth = 0; cause && typeof cause === 'object' && depth < 8; depth++) {
            if (readWindowsLinuxDockerExecutionReceipt(cause as CommandExecutionResult)?.cleanupConfirmed) { confirmed = true; break }
            cause = cause instanceof Error ? cause.cause : undefined
          }
          phaseCleanupUnknown = beforeCreateVerified && !confirmed
          throw error
        }
        const privateReceipt = readWindowsLinuxDockerExecutionReceipt(result)
        phaseCleanupUnknown = beforeCreateVerified && !privateReceipt?.cleanupConfirmed
        assertWindowsLinuxDockerExecutionReceipt(result, executionBinding)
        const receipt = privateReceipt!
        if (!beforeCreateVerified || executor.backend !== 'docker' || result.backend !== 'docker' || result.exitCode !== 0
          || result.signal || result.timedOut || result.errorCode || result.stdoutTruncated || result.stderrTruncated
          || result.stderr !== '' || result.stdoutBytes !== Buffer.byteLength(result.stdout)
          || result.stderrBytes !== 0 || result.cleanupStatus !== 'success' || !receipt.cleanupConfirmed
          || receipt.imageId !== fixed.imageId || !receipt.containerId || !receipt.configurationDigest
          || !digest.test(receipt.configurationDigest) || receipt.channelExitCode !== 0 || receipt.stderrSource !== 'ZERO_OBSERVED') {
          throw new Error('VALIDATOR_DOCKER_PHASE_REJECTED', { cause: result })
        }
        if (mode === 'FORMAL' && (receipt.physicalTransport !== 'WSL_REAL_TEST_ONLY'
          || receipt.deploymentDigest !== protectedSource!.workerDeploymentDigest)) throw new Error('VALIDATOR_DOCKER_REAL_PROTECTED_TRANSPORT_REQUIRED')
        for (const file of files) if (sha256(regularFile(path.join(workspacePath, file.path), 131072)) !== file.sha256) {
          throw new Error('VALIDATOR_DOCKER_FROZEN_INPUT_CHANGED')
        }
        assertLease(binding, expected)
        return { result, receipt }
      }
      if ((Buffer.isBuffer(source) ? sha256(source) : candidateContentSha('', source)) !== expected) {
        throw new Error('VALIDATOR_TEST_CANDIDATE_BINDING_REJECTED')
      }
      const nonce = challenge!.nonce
      const compilation = await phase('VALIDATOR_COMPILE', {
        ...(Buffer.isBuffer(source) ? { 'src/ttl-cache.ts': source.toString('utf8') } : source),
        'validator-challenge.json': JSON.stringify({ protocol: generic ? 'causetrail-generic-ts-compile-v1' : 'causetrail-ttl-compile-challenge-v1',
          nonce, candidateSha256: expected, ...(generic ? { files: generic.candidateFiles } : {}) }),
      }, [fixed.assets.contract.compilerInvocation])
      const compiled = generic ? inspectDockerGenericTSCompileOutput(compilation.result.stdout, nonce, expected)
        : inspectDockerTTLCompileOutput(compilation.result.stdout, nonce, expected)
      const input = generic ? { nonce, compiled: compiled.compiled, entry: generic.project.entry, exportName: generic.project.exportName,
        cases: generic.project.cases.map(({ name, args }) => ({ name, args })) } : createDockerTTLBehaviorInput(compiled.compiled, nonce)
      const candidate = await phase('VALIDATOR_CANDIDATE', {
        [fixed.assets.contract.candidateInvocation]: fixed.assets.candidateWorker,
        [generic ? 'generic-candidate-adapter.mjs' : 'ttl-candidate-adapter.mjs']: fixed.assets.candidateAdapter,
        'validator-candidate-input.json': JSON.stringify(input),
      }, [fixed.assets.contract.candidateInvocation])
      if (compilation.receipt.containerId === candidate.receipt.containerId
        || compilation.receipt.workspacePath === candidate.receipt.workspacePath) {
        throw new Error('VALIDATOR_DOCKER_CONTAINER_SEPARATION_REQUIRED')
      }
      failurePhase = 'JUDGE'
      const behavior = generic ? evaluateDockerGenericTSBehaviorOutput(candidate.result.stdout, nonce, generic.project)
        : evaluateDockerTTLBehaviorOutput(candidate.result.stdout, nonce)
      assertLease(binding, expected)
      const log = (result: CommandExecutionResult) => Object.freeze({ stdout: result.stdout, stderr: result.stderr,
        stdoutSha256: sha256(result.stdout), stderrSha256: sha256(result.stderr) })
      const logs = Object.freeze({ compile: log(compilation.result), candidate: log(candidate.result) })
      failurePhase = 'CONTROL_CLEANUP'
      await removeControlRoot()
      assertLease(binding, expected)
      const receipt: TrustedValidatorExecutionReceipt = Object.freeze({ protocol: 'causetrail-validator-test-execution-v1',
        executionId: challenge!.executionId, taskId: fixed.taskId, runId: fixed.runId, bindingDigest: sha256Canonical(binding),
        candidateSha256: expected, testDefinitionDigest: fixed.assets.testManifestDigest, challenge: challenge!, runtimeSha256: fixed.runtimeSha256,
        candidateIsolation: 'SEPARATE_DOCKER_CONTAINERS', configurationDigest: sha256Canonical([compilation.receipt, candidate.receipt]),
        mode, backend: 'docker', workspacePath: workspaceRoot, exitCode: 0,
        stdoutSha256: sha256(candidate.result.stdout), stderrSha256: sha256(''), cleanupStatus: 'success',
        processTree: 'NOT_VERIFIED', formalAcceptance: 'NOT_VERIFIED', liveEnabled: false,
        dockerJoint: Object.freeze({ protocol: 'DOCKER_JOINT_E2E_V1', imageId: fixed.imageId,
          testManifestDigest: fixed.assets.testManifestDigest, compile: compilation.receipt, candidate: candidate.receipt,
          compiledSha256: compiled.compiledSha256, behaviorDigest: behavior.observationsSha256, checks: behavior.checks,
          logs, controlRootCleanup: 'REMOVED' }) })
      issued.set(receipt, sha256Canonical(receipt)); return receipt
    } catch (error) {
      let firstError = observeFirstFailure(error)
      if (error !== firstError) firstError = new AggregateError([firstError, error], 'VALIDATOR_DOCKER_EXECUTION_FAILED')
      try { await removeControlRoot() } catch (cleanupError) {
        firstError = new AggregateError([firstError, cleanupError], 'VALIDATOR_DOCKER_EXECUTION_AND_CONTROL_CLEANUP_FAILED')
      }
      if (phaseCleanupUnknown) firstError = new AggregateError([firstError,
        new Error('VALIDATOR_DOCKER_CLEANUP_NOT_CONFIRMED')], 'VALIDATOR_DOCKER_EXECUTION_AND_CLEANUP_FAILED')
      const context = failureContext()
      if (context) {
        try { options.observeFailureSettlement?.(firstError, context) }
        catch (evidenceError) { firstError = new AggregateError([firstError, evidenceError], 'VALIDATOR_DOCKER_FAILURE_SETTLEMENT_EVIDENCE_FAILED') }
      }
      throw firstError
    } finally { runSettled = true; clearTimeout(challengeTimer); options.signal?.removeEventListener('abort', parentCancelled) }
  }
  const gate: TrustedValidatorExecution = Object.freeze({ prepare, assertCurrent,
    run(binding, expected) {
      if (activeRun) return Promise.reject(new Error('VALIDATOR_TEST_EXECUTION_REPLAY_REJECTED'))
      activeRun = runOnce(binding, expected)
      void activeRun.catch(() => {})
      return activeRun
    },
    cancel(reason = new Error('VALIDATOR_DOCKER_CANCELLED')) { cancel(reason) },
    closeAsync() {
      if (closing) return closing
      cancel(new Error('VALIDATOR_DOCKER_CLOSED'))
      options.signal?.removeEventListener('abort', parentCancelled)
      closing = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([activeRun?.catch(() => {}), new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('VALIDATOR_DOCKER_CLEANUP_NOT_CONFIRMED')), 10000)
          })])
        } finally { clearTimeout(timer) }
        if (phaseCleanupUnknown || !['NOT_CREATED', 'REMOVED'].includes(controlRootCleanup)) {
          throw new Error('VALIDATOR_DOCKER_CLEANUP_NOT_CONFIRMED')
        }
      })()
      return closing
    },
    consume(binding, expected, receipt) {
      assertCurrent(binding, expected, receipt)
      if (consumed.has(receipt)) throw new Error('VALIDATOR_TEST_RECEIPT_REPLAY_REJECTED')
      consumed.add(receipt)
    },
  })
  gates.set(gate, Object.freeze({ mode, taskId: fixed.taskId, runId: fixed.runId,
    profile: 'DOCKER_JOINT_E2E_V1', imageId: fixed.imageId, testDefinitionDigest: fixed.assets.testManifestDigest,
    formalAcceptance: 'NOT_VERIFIED', liveEnabled: false }))
  return gate
}

export function inspectTrustedValidatorExecution(value: TrustedValidatorExecution): ExecutionInspection {
  assertTrustedValidatorExecution(value)
  return gates.get(value)!
}

function regularFile(filename: string, maxBytes: number): Buffer {
  if (!path.isAbsolute(filename) || path.resolve(filename) !== filename) throw new Error('VALIDATOR_TEST_ABSOLUTE_PATH_REQUIRED')
  let current = path.parse(filename).root
  for (const part of path.relative(current, filename).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if (lstatSync(current).isSymbolicLink()) throw new Error('VALIDATOR_TEST_LINK_REJECTED')
  }
  const before = lstatSync(filename)
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes || realpathSync(filename) !== filename) {
    throw new Error('VALIDATOR_TEST_REGULAR_FILE_REQUIRED')
  }
  const bytes = readFileSync(filename), after = lstatSync(filename)
  if (bytes.length !== before.size || before.ino !== after.ino || before.dev !== after.dev
    || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('VALIDATOR_TEST_FILE_CHANGED')
  return bytes
}

/** The definition and dependency bytes are control-owned inputs, never discovered
 * from the Executor workspace. No production S1 capability exists yet. */
export function createTrustedValidatorExecution(options: Readonly<{
  mode: ExecutionMode; taskId: string; runId: string
  candidatePath: string; candidateSha256: string; definition: TrustedValidatorTestDefinition
  executor?: CommandExecutor
  clock?: () => Date; validForMs?: number; signal?: AbortSignal
}>): TrustedValidatorExecution {
  const { mode, taskId, runId, candidatePath, candidateSha256 } = options
  if (!['OFFLINE_PROTOCOL', 'LOCAL_PROCESS_TEST_ONLY', 'FORMAL'].includes(mode)
    || !identifier.test(taskId) || !identifier.test(runId) || !digest.test(candidateSha256)) {
    throw new Error('VALIDATOR_TEST_SCOPE_REJECTED')
  }
  const definition = structuredClone(options.definition)
  const clock = options.clock ?? (() => new Date()), validForMs = options.validForMs ?? 60000
  if (!Number.isSafeInteger(validForMs) || validForMs < 1 || validForMs > 60000
    || !Number.isFinite(clock().getTime()) || (definition.candidateIsolation !== undefined
      && !['SAME_PROCESS_TEST_ONLY', 'SEPARATE_PROCESS_TEST_ONLY'].includes(definition.candidateIsolation))) {
    throw new Error('VALIDATOR_TEST_LEASE_REJECTED')
  }
  if (!definition.program || !logicalPath(definition.candidateLogicalPath)
    || definition.candidateLogicalPath.startsWith('trusted/')
    || !digest.test(definition.runnerSha256) || sha256(definition.runner) !== definition.runnerSha256
    || !digest.test(definition.expectedStdoutSha256) || !digest.test(definition.expectedStderrSha256)
    || definition.expectedStdoutSha256 === sha256('')
    || Buffer.byteLength(definition.runner) > 131072 || definition.dependencies.length > 128
    || !Number.isSafeInteger(definition.timeoutMs) || definition.timeoutMs < 1 || definition.timeoutMs > 60000
    || !Number.isSafeInteger(definition.maxOutputBytes) || definition.maxOutputBytes < 1 || definition.maxOutputBytes > 1048576) {
    throw new Error('VALIDATOR_TEST_DEFINITION_REJECTED')
  }
  let dependencyBytes = 0
  const names = new Set<string>()
  for (const dependency of definition.dependencies) {
    if (!logicalPath(dependency.path) || !dependency.path.startsWith('trusted/')
      || names.has(dependency.path.toLowerCase()) || !digest.test(dependency.sha256)
      || sha256(dependency.content) !== dependency.sha256) throw new Error('VALIDATOR_TEST_DEPENDENCY_REJECTED')
    names.add(dependency.path.toLowerCase()); dependencyBytes += Buffer.byteLength(dependency.content)
  }
  if (dependencyBytes > 1048576) throw new Error('VALIDATOR_TEST_DEPENDENCY_LIMIT')
  if (mode === 'LOCAL_PROCESS_TEST_ONLY' && (options.executor || definition.program !== process.execPath
    || definition.programSha256 !== sha256(regularFile(process.execPath, 128 * 1024 * 1024)))) {
    throw new Error('VALIDATOR_LOCAL_TEST_PROGRAM_REJECTED')
  }
  if (mode === 'OFFLINE_PROTOCOL' && !options.executor) throw new Error('VALIDATOR_OFFLINE_EXECUTOR_REQUIRED')
  const executor = mode === 'LOCAL_PROCESS_TEST_ONLY' ? new HostCommandExecutor() : options.executor
  const testDefinitionDigest = sha256Canonical(definition)
  const issued = new WeakMap<TrustedValidatorExecutionReceipt, string>()
  const consumed = new WeakSet<TrustedValidatorExecutionReceipt>()
  let challenge: TrustedValidatorExecutionChallenge | undefined
  let attempted = false
  const assertSource = (binding: CodingBinding, expected: string) => {
    if (binding.taskId !== taskId || binding.runId !== runId || expected !== candidateSha256
      || sha256(regularFile(candidatePath, 131072)) !== candidateSha256) throw new Error('VALIDATOR_TEST_CANDIDATE_BINDING_REJECTED')
    if (mode === 'LOCAL_PROCESS_TEST_ONLY' && sha256(regularFile(process.execPath, 128 * 1024 * 1024)) !== definition.programSha256) {
      throw new Error('VALIDATOR_TEST_PROGRAM_CHANGED')
    }
  }
  const assertLease = (binding: CodingBinding, expected: string) => {
    options.signal?.throwIfAborted()
    const now = clock().getTime()
    if (!challenge || challenge.bindingDigest !== sha256Canonical(binding) || expected !== challenge.candidateSha256
      || challenge.taskId !== binding.taskId || challenge.runId !== binding.runId
      || challenge.testDefinitionDigest !== testDefinitionDigest
      || !Number.isFinite(now) || now < Date.parse(challenge.issuedAt) || now >= Date.parse(challenge.expiresAt)) {
      throw new Error('VALIDATOR_TEST_CHALLENGE_EXPIRED_OR_BINDING_REJECTED')
    }
    assertSource(binding, expected)
  }
  const prepare = (binding: CodingBinding, expected: string): TrustedValidatorExecutionChallenge => {
    if (challenge || attempted) throw new Error('VALIDATOR_TEST_CHALLENGE_REPLAY_REJECTED')
    options.signal?.throwIfAborted()
    assertSource(binding, expected)
    const issuedAt = clock().getTime()
    challenge = Object.freeze({ protocol: 'causetrail-validator-test-challenge-v1', executionId: randomUUID(),
      nonce: randomUUID(), taskId, runId, bindingDigest: sha256Canonical(binding), candidateSha256,
      testDefinitionDigest, runtimeSha256: definition.programSha256 ?? sha256(definition.program),
      issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(issuedAt + validForMs).toISOString() })
    return challenge
  }
  const assertCurrent = (binding: CodingBinding, expected: string, receipt: TrustedValidatorExecutionReceipt) => {
    if (!challenge || !issued.has(receipt) || issued.get(receipt) !== sha256Canonical(receipt)
      || receipt.bindingDigest !== sha256Canonical(binding) || receipt.testDefinitionDigest !== testDefinitionDigest
      || receipt.challenge !== challenge || receipt.executionId !== challenge.executionId
      || receipt.runtimeSha256 !== challenge.runtimeSha256 || receipt.exitCode !== 0
      || !['success', 'not_required'].includes(receipt.cleanupStatus)) {
      throw new Error('VALIDATOR_TEST_PRIVATE_RECEIPT_REQUIRED')
    }
    assertLease(binding, expected)
  }
  const gate: TrustedValidatorExecution = Object.freeze({
    prepare,
    async run(binding, expected) {
      if (attempted) throw new Error('VALIDATOR_TEST_EXECUTION_REPLAY_REJECTED')
      // A mode string or injected executor must never manufacture OS acceptance.
      if (mode === 'FORMAL') throw new Error('VALIDATOR_STRICT_S1_BACKEND_NOT_ACCEPTED')
      if (!challenge) prepare(binding, expected)
      attempted = true
      assertLease(binding, expected)
      const source = regularFile(candidatePath, 131072)
      const workspacePath = await mkdtemp(path.join(await realpath(os.tmpdir()), 'causetrail-validator-'))
      const target = path.join(workspacePath, definition.candidateLogicalPath)
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, source, { flag: 'wx' })
      for (const dependency of definition.dependencies) {
        const filename = path.join(workspacePath, dependency.path)
        await mkdir(path.dirname(filename), { recursive: true })
        await writeFile(filename, dependency.content, { flag: 'wx' })
      }
      const configuration = { taskId, runId, bindingDigest: sha256Canonical(binding), candidateSha256,
        testDefinitionDigest, backend: executor!.backend, mode, workspacePath }
      const executionRunId = `${runId}-validator-${randomUUID()}`
      const result = await executor!.execute({ command: definition.program,
        args: ['--input-type=module', '--eval', definition.runner], workingDirectory: workspacePath,
        taskId, runId: executionRunId, timeoutMs: definition.timeoutMs,
        maxOutputBytes: definition.maxOutputBytes, useShell: false, signal: options.signal,
        environment: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
          TEMP: workspacePath, TMP: workspacePath, HOME: workspacePath,
          MINICODE_CODING_FILES: JSON.stringify({ [definition.candidateLogicalPath]: source.toString('utf8') }) },
        beforeDispatch: () => assertLease(binding, expected) })
      if (result.exitCode !== 0 || result.signal || result.timedOut || result.errorCode
        || result.stdoutTruncated || result.stderrTruncated || !['success', 'not_required'].includes(result.cleanupStatus)
        || sha256(result.stdout) !== definition.expectedStdoutSha256 || sha256(result.stderr) !== definition.expectedStderrSha256) {
        throw new Error('VALIDATOR_TEST_EXECUTION_REJECTED', { cause: result })
      }
      if (mode === 'OFFLINE_PROTOCOL' && (result.backend !== 'docker'
        || result.cleanupStatus !== 'success'
        || result.sandbox?.proof !== 'OFFLINE_DOCKER_PROTOCOL' || result.sandbox.taskId !== taskId
        || result.sandbox.runId !== executionRunId || !digest.test(result.sandbox.configurationDigest)
        || result.sandbox.formalAcceptance !== 'NOT_VERIFIED')) {
        throw new Error('VALIDATOR_OFFLINE_SANDBOX_RECEIPT_REQUIRED')
      }
      if (sha256(regularFile(target, 131072)) !== candidateSha256 || definition.dependencies.some(dependency =>
        sha256(regularFile(path.join(workspacePath, dependency.path), 1048576)) !== dependency.sha256)) {
        throw new Error('VALIDATOR_TEST_COPIED_INPUT_CHANGED')
      }
      assertLease(binding, expected)
      const receipt: TrustedValidatorExecutionReceipt = Object.freeze({ protocol: 'causetrail-validator-test-execution-v1',
        executionId: challenge!.executionId, taskId, runId, bindingDigest: sha256Canonical(binding), candidateSha256,
        challenge: challenge!, runtimeSha256: challenge!.runtimeSha256,
        candidateIsolation: definition.candidateIsolation ?? 'SAME_PROCESS_TEST_ONLY',
        testDefinitionDigest, configurationDigest: sha256Canonical({ ...configuration, sandbox: result.sandbox ?? null }),
        mode, backend: result.backend, workspacePath, exitCode: 0,
        stdoutSha256: sha256(result.stdout), stderrSha256: sha256(result.stderr), cleanupStatus: result.cleanupStatus,
        processTree: 'NOT_VERIFIED', formalAcceptance: 'NOT_VERIFIED', liveEnabled: false })
      issued.set(receipt, sha256Canonical(receipt))
      return receipt
    },
    assertCurrent,
    consume(binding, expected, receipt) {
      assertCurrent(binding, expected, receipt)
      if (consumed.has(receipt)) throw new Error('VALIDATOR_TEST_RECEIPT_REPLAY_REJECTED')
      consumed.add(receipt)
    },
  })
  gates.set(gate, Object.freeze({ mode, taskId, runId, testDefinitionDigest, formalAcceptance: 'NOT_VERIFIED', liveEnabled: false }))
  return gate
}
import { evaluateDockerGenericTSBehaviorOutput, inspectDockerGenericTSCompileOutput, prepareDockerGenericTSValidatorAssets } from './generic-ts-validator.js'
import { candidateContentSha } from './real-model-coding-trial-v1.js'
