import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { buildUnifiedDiff } from '../file-review.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { codingV2SigningBytes, validateCodingV2Request, verifyCodingExecutionAttestation, isWindowsCodingMode,
  type CodingExecutionAttestation, type CodingV2Request, type CodingV2SignedAuthorization } from './coding-authorization-v2.js'
import { assertCodingReparseBoundary } from './pinned-coding-files.js'
import type { CheckpointControlResult } from './checkpoint-control-decision-bridge.js'
import { assertTrustedValidatorExecution, inspectTrustedValidatorExecution, type TrustedValidatorExecution,
  type TrustedValidatorExecutionReceipt } from './validator-trusted-execution.js'
import { assertDockerExecutionAuthority, readDockerExecutionAuthority,
  type DockerExecutionAuthority } from './docker-execution-authority.js'
import { assertTrustedDockerCandidateReceipt } from './trusted-candidate-execution.js'
import { assertCodingSnapshotCurrent, assertCodingValidationCurrent, codingPolicyWrites, codingSha256, createCodingValidationIdentity, evaluateCodingCriterion,
  isCodingEvidenceAuthority, isTrustedCodingArtifact, type CodingArtifact, type CodingBinding,
  type CodingEvidenceIntegration, type CodingValidationIdentity } from './coding-execution-evidence.js'

export type IndependentCodingValidation = Readonly<{
  protocol: 'minicode-independent-coding-validator-v1'
  mode: 'OFFLINE_TEST_ONLY' | 'FORMAL_PROTOCOL_OFFLINE' | 'FORMAL_WINDOWS_JOINT_V1' | 'WINDOWS_JOINT_TEST_ONLY_V1' | 'DOCKER_JOINT_E2E_V1'
  evidenceDigest?: string
  execution: 'EXECUTION_COMPLETED' | 'NOT_CONFIRMED'
  test: 'TEST_COMMAND_PASSED' | 'NOT_CONFIRMED'
  acceptance: 'VALIDATOR_ACCEPTED' | 'VALIDATOR_REJECTED'
  reason: string
  requestDigest: string
  authorizationId: string
  trustedTestExecution?: TrustedValidatorExecutionReceipt
  acceptanceScope?: IndependentCodingAcceptanceScope
}>
export type IndependentCodingAcceptanceScope = 'LEGACY_EVIDENCE_REVIEW' | 'INDEPENDENT_TEST_EXECUTION_REQUIRED'
type HostState = Readonly<{ state: string; operations: number; mutations: number; executions: number; repairs: number; authorizationId?: string }>
export type IndependentCodingValidatorOptions = Readonly<{
  request: CodingV2Request
  authorization: CodingV2SignedAuthorization
  reviewerKeyId: string
  reviewerPublicKey: KeyObject
  binding: CodingBinding
  testBinding?: CodingBinding
  testOutputs?: readonly Readonly<{ path: string; beforeSha256: string; afterSha256: string }>[]
  integration: CodingEvidenceIntegration
  readState: () => HostState
  clock?: () => Date
  readExecutionAttestation?: () => CodingExecutionAttestation | undefined
  assertIndependentDelivery?: (validation: IndependentCodingValidation) => void
  trustedTestExecution?: TrustedValidatorExecution
  acceptanceScope?: IndependentCodingAcceptanceScope
  trustedTestDefinitionDigest?: string
  protectedDockerAuthority?: DockerExecutionAuthority
  observeFailure?: (error: unknown) => void
}>
const submissions = new WeakMap<CodingEvidenceIntegration['authority'], Set<string>>()

export function createIndependentCodingValidatorV1(options: IndependentCodingValidatorOptions) {
  if (!isCodingEvidenceAuthority(options.integration.authority)) throw new Error('VALIDATOR_TRUSTED_AUTHORITY_REQUIRED')
  return createValidatorCore(options, false)
}

export type IndependentCodingSnapshot = Omit<IndependentCodingValidatorOptions, 'integration' | 'readState' | 'reviewerPublicKey' | 'clock' | 'readExecutionAttestation' | 'assertIndependentDelivery' | 'trustedTestExecution' | 'protectedDockerAuthority' | 'observeFailure'> & Readonly<{
  executionAttestation?: CodingExecutionAttestation
  policy: CodingEvidenceIntegration['policy']
  hostState: HostState
  reviewerPublicKeySpki: string
  artifacts: readonly CodingArtifact[]
}>

export async function inspectIndependentCodingSnapshotV1(snapshot: IndependentCodingSnapshot,
  runtime?: Readonly<{ trustedTestExecution: TrustedValidatorExecution }>) {
  // Runtime-only capability: never deserialize an execution source from the
  // controller's snapshot or from a candidate-produced receipt.
  if (runtime) assertTrustedValidatorExecution(runtime.trustedTestExecution)
  const validator = createValidatorCore({ ...snapshot, reviewerPublicKey: createPublicKey(snapshot.reviewerPublicKeySpki),
    integration: { policy: snapshot.policy }, readState: () => snapshot.hostState,
    readExecutionAttestation: () => snapshot.executionAttestation,
    trustedTestExecution: runtime?.trustedTestExecution }, true)
  return validator.validate(snapshot.artifacts)
}

function createValidatorCore(options: Omit<IndependentCodingValidatorOptions, 'integration'> & {
  integration: Pick<CodingEvidenceIntegration, 'policy'> & Partial<Pick<CodingEvidenceIntegration, 'authority'>>
}, snapshotOnly: boolean) {
  const request = structuredClone(options.request), authorization = structuredClone(options.authorization)
  const binding = structuredClone(options.binding), policy = structuredClone(options.integration.policy)
  const testBinding = structuredClone(options.testBinding ?? options.binding)
  const writes = codingPolicyWrites(policy)
  const candidateSha256 = policy.candidateSha256 ?? policy.expectedAfterSha256
  const writeBinding = (stepId: string): CodingBinding => stepId && stepId !== binding.stepId
    ? { ...binding, stepId, attemptId: binding.runId + '-attempt-' + stepId } : binding
  const testOutputs = structuredClone(options.testOutputs ?? [])
  const dockerJoint = request.formal?.executionMode === 'DOCKER_JOINT_E2E_V1'
  const protectedDockerAuthority = options.protectedDockerAuthority
  const assertDockerAuthority = () => {
    if (!dockerJoint) return undefined
    const pins = request.formal?.docker
    if (!protectedDockerAuthority || !pins) throw new Error('VALIDATOR_DOCKER_PROTECTED_AUTHORITY_REQUIRED')
    assertDockerExecutionAuthority(protectedDockerAuthority, { taskId: binding.taskId, runId: binding.runId,
      installationDigest: pins.installationDigest, runGrantDigest: pins.runGrantDigest, requestDigest: request.digest })
    const source = readDockerExecutionAuthority(protectedDockerAuthority)
    if (source.workerDeploymentDigest !== pins.workerDeploymentDigest || source.sandbox.imageDigest !== pins.imageId
      || source.testManifestDigest !== pins.testManifestDigest) throw new Error('VALIDATOR_DOCKER_AUTHORITY_BINDING_REJECTED')
    return source
  }
  const acceptanceScope = request.formal?.executionMode === 'WINDOWS_NATIVE' || dockerJoint
    ? 'INDEPENDENT_TEST_EXECUTION_REQUIRED' : options.acceptanceScope ?? 'LEGACY_EVIDENCE_REVIEW'
  if (options.acceptanceScope !== undefined
    && !['LEGACY_EVIDENCE_REVIEW', 'INDEPENDENT_TEST_EXECUTION_REQUIRED'].includes(options.acceptanceScope)) {
    throw new Error('VALIDATOR_ACCEPTANCE_SCOPE_REJECTED')
  }
  const trustedTestExecution = options.trustedTestExecution
  if (trustedTestExecution) assertTrustedValidatorExecution(trustedTestExecution)
  const testDefinitionDigest = options.trustedTestDefinitionDigest
  const assertTrustedTestSource = () => {
    if (acceptanceScope !== 'INDEPENDENT_TEST_EXECUTION_REQUIRED') return
    if (!trustedTestExecution) throw new Error('VALIDATOR_INDEPENDENT_TEST_EXECUTION_REQUIRED')
    const source = inspectTrustedValidatorExecution(trustedTestExecution)
    if (source.taskId !== testBinding.taskId || source.runId !== testBinding.runId
      || !testDefinitionDigest || !/^[a-f0-9]{64}$/.test(testDefinitionDigest)
      || source.testDefinitionDigest !== testDefinitionDigest) throw new Error('VALIDATOR_TEST_EXECUTION_SOURCE_BINDING_REJECTED')
    if (dockerJoint && (source.profile !== 'DOCKER_JOINT_E2E_V1'
      || source.imageId !== request.formal?.docker?.imageId
      || source.testDefinitionDigest !== request.formal?.docker?.testManifestDigest)) {
      throw new Error('VALIDATOR_DOCKER_TEST_EXECUTION_SOURCE_REQUIRED')
    }
    if (request.formal && source.mode !== 'FORMAL') throw new Error('VALIDATOR_FORMAL_TEST_EXECUTION_REQUIRED')
  }
  let trustedTestReceipt: TrustedValidatorExecutionReceipt | undefined
  let dockerEvidenceDigest: string | undefined
  const assertTrustedTestCurrent = () => {
    assertTrustedTestSource()
    if (trustedTestExecution) {
      if (!trustedTestReceipt) throw new Error('VALIDATOR_TEST_EXECUTION_REQUIRED')
      trustedTestExecution.assertCurrent(testBinding, candidateSha256, trustedTestReceipt)
    }
  }
  const integration = Object.freeze({ authority: options.integration.authority, policy })
  const trustedIntegration = (): CodingEvidenceIntegration => {
    if (snapshotOnly || !integration.authority || !isCodingEvidenceAuthority(integration.authority)) throw new Error('VALIDATOR_TRUSTED_AUTHORITY_REQUIRED')
    return { authority: integration.authority, policy }
  }
  const readState = options.readState, reviewerKeyId = options.reviewerKeyId
  const clock = options.clock ?? (() => new Date())
  const publicKey = createPublicKey({ key: options.reviewerPublicKey.export({ type: 'spki', format: 'der' }), type: 'spki', format: 'der' })
  const receipts = new WeakMap<IndependentCodingValidation, { artifacts: readonly CodingArtifact[]; identity: CodingValidationIdentity; stateDigest: string }>()
  const consumed = new WeakMap<IndependentCodingValidation, { artifacts: readonly CodingArtifact[]; identity: CodingValidationIdentity; stateDigest: string }>()
  let submitted = false
  const check = (condition: unknown, code: string): void => { if (!condition) throw new Error(code) }
  const verifyFileSet = () => {
    const root = policy.workspaceRoot, files = new Set(request.scope.files.map(file => file.path))
    if (isWindowsCodingMode(request.formal?.executionMode)) {
      files.add('fixed-input.json'); files.add('data/candidate-result.json')
      const snapshot = path.join(root, 'fixed-input.json'), result = path.join(root, 'data/candidate-result.json')
      assertCodingReparseBoundary(root, ['fixed-input.json', 'data/candidate-result.json'])
      check(lstatSync(snapshot).size <= request.scope.budget.maxFileBytes * request.scope.files.length
        && codingSha256(readFileSync(snapshot)) === request.formal!.snapshotSha256, 'VALIDATOR_NATIVE_SNAPSHOT_REJECTED')
      check(lstatSync(result).size <= 4096, 'VALIDATOR_NATIVE_DATA_LIMIT')
    }
    const directories = new Set(request.scope.files.flatMap(file => file.path.split('/').slice(0, -1).map((_, index) => file.path.split('/').slice(0, index + 1).join('/'))))
    if (isWindowsCodingMode(request.formal?.executionMode)) directories.add('data')
    check(realpathSync(root) === path.resolve(root) && !lstatSync(root).isSymbolicLink(), 'VALIDATOR_WORKSPACE_REDIRECTED')
    assertCodingReparseBoundary(root, [...files])
    const visit = (directory: string) => {
      for (const name of readdirSync(path.join(root, directory))) {
        const relative = directory ? directory + '/' + name : name, target = path.join(root, relative), stat = lstatSync(target)
        check(!stat.isSymbolicLink() && realpathSync(target) === target, 'VALIDATOR_PATH_REDIRECTED')
        if (stat.isDirectory()) {
          check(directories.has(relative), 'VALIDATOR_UNAPPROVED_DIRECTORY'); visit(relative)
        } else check(stat.isFile() && stat.nlink === 1 && files.delete(relative), 'VALIDATOR_UNAPPROVED_FILE')
      }
    }
    visit('')
    check(files.size === 0, 'VALIDATOR_FILE_MISSING')
  }
  const verifyAuthorization = () => {
    assertDockerAuthority()
    validateCodingV2Request(request, clock())
    const payload = authorization.payload, scope = request.scope, state = readState()
    const common = ({ stepId: _step, attemptId: _attempt, ...identity }: CodingBinding) => identity
    check(sha256Canonical(common(binding)) === sha256Canonical(common(testBinding)), 'VALIDATOR_ATTEMPT_CONTRACT_MISMATCH')
    check(new Set(testOutputs.map(file => file.path.toLowerCase())).size === testOutputs.length
      && testOutputs.every(output => !writes.some(write => write.path === output.path) && /^[a-f0-9]{64}$/.test(output.afterSha256)
        && scope.files.some(file => file.path === output.path && file.access === 'WRITE' && file.sha256 === output.beforeSha256)), 'VALIDATOR_TEST_OUTPUT_CONTRACT_MISMATCH')
    check(publicKey.asymmetricKeyType === 'ed25519' && payload.reviewerKeyId === reviewerKeyId
      && payload.protocol === request.protocol && payload.purpose === request.purpose && payload.state === 'APPROVED'
      && payload.requestDigest === request.digest && payload.hostId === request.hostId && payload.nonce === request.nonce
      && payload.taskId === binding.taskId && payload.planDigest === binding.planDigest
      && payload.workspaceIdentity === scope.workspace.identity && payload.expiresAt === request.expiresAt
      && Date.parse(payload.issuedAt) >= Date.parse(request.createdAt) && Date.parse(payload.issuedAt) <= clock().getTime()
      && verify(null, codingV2SigningBytes(payload), publicKey, Buffer.from(authorization.signature, 'base64url')), 'VALIDATOR_AUTHORIZATION_REJECTED')
    check(scope.taskId === binding.taskId && scope.runId === binding.runId && scope.planDigest === binding.planDigest
      && scope.planRevision === binding.planRevision && scope.workspace.root === policy.workspaceRoot
      && writes.every(write => scope.files.some(file => file.path === write.path && file.access === 'WRITE' && file.sha256 === write.beforeSha256))
      && (!policy.writes || (writes.length > 0 && new Set(writes.map(write => write.path)).size === writes.length
        && new Set(writes.map(write => write.stepId)).size === writes.length && writes[0].stepId === binding.stepId
        && writes.every(write => write.stepId && write.stepId !== testBinding.stepId)
        && scope.files.filter(file => file.access === 'WRITE').length === writes.length
        && (!request.formal || request.formal.candidateSha256 === candidateSha256)))
      && scope.command.program === policy.testCommand.command
      && sha256Canonical(scope.command.args) === sha256Canonical(policy.testCommand.args)
      && policy.testCommand.cwd === '.', 'VALIDATOR_CONTRACT_MISMATCH')
    check(state.state === 'ACTIVE' && state.authorizationId === payload.authorizationId
      && state.operations === writes.length + 1 && state.mutations === writes.length && state.executions === 1 && state.repairs === 0
      && state.operations <= scope.budget.maxOperations && state.mutations <= scope.budget.maxMutations
      && state.executions <= scope.budget.maxExecutions && state.executions <= scope.budget.maxTestRuns, 'VALIDATOR_BUDGET_OR_STATE_REJECTED')
    return state
  }
  const result = (execution: boolean, test: boolean, accepted: boolean, reason: string): IndependentCodingValidation => Object.freeze({
    protocol: 'minicode-independent-coding-validator-v1', mode: request.formal
      ? dockerJoint ? 'DOCKER_JOINT_E2E_V1' : request.formal.executionMode === 'WINDOWS_NATIVE_TEST_ONLY' ? 'WINDOWS_JOINT_TEST_ONLY_V1'
        : request.formal.executionMode === 'WINDOWS_NATIVE' ? 'FORMAL_WINDOWS_JOINT_V1' : 'FORMAL_PROTOCOL_OFFLINE' : 'OFFLINE_TEST_ONLY',
    ...(request.formal ? { evidenceDigest: dockerJoint ? dockerEvidenceDigest : options.readExecutionAttestation?.()?.payload.evidenceDigest } : {}),
    execution: execution ? 'EXECUTION_COMPLETED' : 'NOT_CONFIRMED', test: test ? 'TEST_COMMAND_PASSED' : 'NOT_CONFIRMED',
    acceptance: accepted ? 'VALIDATOR_ACCEPTED' : 'VALIDATOR_REJECTED', reason,
    requestDigest: request.digest, authorizationId: authorization.payload.authorizationId, acceptanceScope,
    ...(trustedTestReceipt ? { trustedTestExecution: trustedTestReceipt } : {}),
  })
  return Object.freeze({
    async validate(artifacts: readonly CodingArtifact[]): Promise<IndependentCodingValidation> {
      let execution = false, testPassed = false
      try {
        const used = integration.authority ? submissions.get(integration.authority) ?? new Set<string>() : new Set<string>()
        check(!submitted && !used.has(authorization.payload.authorizationId), 'VALIDATOR_REPLAY_REJECTED')
        submitted = true
        used.add(authorization.payload.authorizationId)
        if (!snapshotOnly && integration.authority) submissions.set(integration.authority, used)
        assertTrustedTestSource()
        verifyAuthorization()
        if (request.formal && trustedTestExecution) {
          check(inspectTrustedValidatorExecution(trustedTestExecution).mode === 'FORMAL', 'VALIDATOR_FORMAL_TEST_EXECUTION_REQUIRED')
        }
        verifyFileSet()
        const observed = Object.freeze([...artifacts])
        if (request.formal && !dockerJoint) verifyCodingExecutionAttestation(options.readExecutionAttestation?.(), request, authorization,
          sha256Canonical(observed), publicKey)
        check(observed.length === writes.length + 1 && new Set(observed.map(item => item.evidenceId)).size === observed.length
          && observed.every(item => (snapshotOnly || isTrustedCodingArtifact(item, trustedIntegration().authority))
            && sha256Canonical(item.binding) === sha256Canonical(item.kind === 'FILE_CHANGE'
              ? writeBinding(writes.find(write => write.path === item.path)?.stepId ?? '') : testBinding)
            && item.workspaceRoot === policy.workspaceRoot && item.executionOutcome === 'RETURNED'
            && Date.parse(item.startedAt) >= Date.parse(authorization.payload.issuedAt)
            && Date.parse(item.endedAt) < Date.parse(request.expiresAt)
            && Date.parse(item.endedAt) <= clock().getTime()
            && Date.parse(item.endedAt) >= Date.parse(item.startedAt)
            && item.authorization?.requestDigest === request.digest
            && item.authorization.authorizationId === authorization.payload.authorizationId), 'VALIDATOR_EVIDENCE_IDENTITY_REJECTED')
        const changes = observed.filter(item => item.kind === 'FILE_CHANGE'), test = observed.find(item => item.kind === 'TEST_COMMAND')
        if (changes.length !== writes.length || !test) throw new Error('VALIDATOR_EVIDENCE_MISSING')
        check(writes.every(write => changes.some(change => change.after && change.path === write.path
          && change.before.sha256 === write.beforeSha256 && change.before.sha256 === codingSha256(change.before.content)
          && change.after.sha256 === write.afterSha256 && change.after.sha256 === codingSha256(change.after.content)
          && change.diff === buildUnifiedDiff(change.path, change.before.content, change.after.content))), 'VALIDATOR_DIFF_REJECTED')
        const expectedHash = (file: CodingV2Request['scope']['files'][number], afterTest: boolean) =>
          writes.find(write => write.path === file.path)?.afterSha256 ??
            (afterTest ? testOutputs.find(output => output.path === file.path)?.afterSha256 ?? file.sha256 : file.sha256)
        check(test.filesBefore.length === request.scope.files.length && test.filesAfter.length === request.scope.files.length
          && request.scope.files.every(file => [test.filesBefore, test.filesAfter].every((files, index) =>
            files.filter(snapshot => snapshot.path === file.path).length === 1
            && files.some(snapshot => snapshot.path === file.path && snapshot.sha256 === expectedHash(file, index === 1)))), 'VALIDATOR_SNAPSHOTS_REJECTED')
        execution = true
        const inputs = test.inputFileSnapshots
        check(inputs && inputs.length === request.scope.files.length
          && new Set(inputs.map(file => file.path)).size === inputs.length
          && inputs.every(file => file.sha256 === codingSha256(file.content)
            && test.filesBefore.some(before => before.path === file.path && before.sha256 === file.sha256))
          && test.snapshotInvocation?.fileSnapshotsSha256 === sha256Canonical(Object.fromEntries(inputs.map(file => [file.path, file.content]))), 'VALIDATOR_INPUT_SNAPSHOT_DIGEST_REJECTED')
        const approved = test.candidateExecution?.approvedCandidate
        if (request.formal) {
          const formal = request.formal, receipt = test.candidateExecution
          check(approved && approved.approvalId === formal.approvalId && approved.candidateSha256 === formal.candidateSha256
            && approved.runnerSha256 === formal.runnerSha256 && approved.snapshotSha256 === formal.snapshotSha256
            && test.binding.attemptId === formal.attemptId && test.binding.taskId === formal.taskId && test.binding.runId === formal.runId,
          'VALIDATOR_FORMAL_APPROVAL_REJECTED')
          if (dockerJoint) {
            const source = assertDockerAuthority()!, pins = formal.docker!
            check(receipt, 'VALIDATOR_DOCKER_PROTECTED_CANDIDATE_RECEIPT_REQUIRED')
            if (!receipt) throw new Error('VALIDATOR_DOCKER_PROTECTED_CANDIDATE_RECEIPT_REQUIRED')
            assertTrustedDockerCandidateReceipt(receipt, { taskId: binding.taskId, runId: binding.runId,
              installationDigest: pins.installationDigest, runGrantDigest: pins.runGrantDigest, admissionRequestDigest: request.digest,
              candidateSha256, testManifestDigest: pins.testManifestDigest,
              workerDeploymentDigest: pins.workerDeploymentDigest, imageId: pins.imageId })
            check(receipt.dockerJoint?.scope === 'FORMAL' && receipt.dockerJoint.linuxUid === source.workerDeployment.accessContract!.uid
              && receipt.dockerJoint.linuxGid === source.workerDeployment.accessContract!.gid && receipt.exitCode === 0
              && receipt.cleanup === 'CONFIRMED' && receipt.handlesClosed && receipt.descendantsRemaining === 0,
            'VALIDATOR_DOCKER_FORMAL_EXECUTION_REJECTED')
          } else check(receipt?.proof === (isWindowsCodingMode(formal.executionMode) ? 'WINDOWS_EXTERNAL_TOKEN' : 'OFFLINE_MOCK')
            && receipt.cleanup === 'CONFIRMED' && receipt.handlesClosed && receipt.descendantsRemaining === 0 && receipt.exitCode === 0
            && receipt.sid === (isWindowsCodingMode(formal.executionMode) ? 'S-1-5-21-4275230604-61085315-700931950-1036' : receipt.sid)
            && receipt.elevated === false && receipt.integrity === 'Medium' && receipt.assetsVerified
            && Number.isSafeInteger(receipt.pid) && receipt.pid > 0 && Number.isFinite(Date.parse(receipt.createdAt)), 'VALIDATOR_FORMAL_EXECUTION_REJECTED')
        }
        if (approved) check(approved.hostRequestDigest === request.digest && approved.purpose === request.purpose
          && approved.candidateSha256 === candidateSha256
          && approved.runnerSha256 === request.scope.command.runnerSha256
          && approved.snapshotSha256 === test.snapshotInvocation?.fileSnapshotsSha256,
        'VALIDATOR_APPROVED_DISPATCH_MISMATCH')
        testPassed = test.command === request.scope.command.program
          && sha256Canonical(test.args) === sha256Canonical(request.scope.command.args) && test.cwd === policy.workspaceRoot
          && test.exitCode === 0 && !test.timedOut && !test.signal && !test.stdoutTruncated && !test.stderrTruncated
          && test.stdoutSha256 === codingSha256(test.stdout) && test.stderrSha256 === codingSha256(test.stderr)
          && test.snapshotInvocation?.runnerSha256 === request.scope.command.runnerSha256
          && sha256Canonical(test.snapshotInvocation.args.slice(0, 2)) === sha256Canonical(['--input-type=module', '--eval'])
          && test.snapshotInvocation.args.length === 3 && codingSha256(test.snapshotInvocation.args[2]) === request.scope.command.runnerSha256
          && /^[a-f0-9]{64}$/.test(test.snapshotInvocation.fileSnapshotsSha256)
          && changes.every(change => Date.parse(test.startedAt) >= Date.parse(change.endedAt))
        check(testPassed, 'VALIDATOR_TEST_REJECTED')
        if (!snapshotOnly) check(await evaluateCodingCriterion('coding:file-changed', observed, trustedIntegration(), binding, true) === true, 'VALIDATOR_FINAL_REJECTED')
        else check(changes.some(change => change.before.sha256 !== change.after?.sha256), 'VALIDATOR_FINAL_REJECTED')
        const identity = createCodingValidationIdentity(observed, integration)
        if (trustedTestExecution) trustedTestReceipt = await trustedTestExecution.run(testBinding, candidateSha256)
        assertTrustedTestCurrent()
        verifyAuthorization()
        if (snapshotOnly) assertCodingSnapshotCurrent(observed, integration, identity)
        else assertCodingValidationCurrent(observed, trustedIntegration(), identity)
        if (dockerJoint) dockerEvidenceDigest = sha256Canonical(observed)
        const accepted = result(execution, testPassed, true, 'FIXED_CRITERIA_AND_CURRENT_FILES_VERIFIED')
        if (request.formal && !snapshotOnly && !dockerJoint) {
          check(typeof options.assertIndependentDelivery === 'function', 'VALIDATOR_INDEPENDENT_DELIVERY_REQUIRED')
          options.assertIndependentDelivery!(accepted)
        }
        if (!snapshotOnly) receipts.set(accepted, { artifacts: observed, identity, stateDigest: sha256Canonical(readState()) })
        return accepted
      } catch (error) {
        options.observeFailure?.(error)
        return result(execution, testPassed, false, error instanceof Error ? error.message : 'VALIDATOR_UNTRUSTED_INPUT')
      }
    },
    consumeAcceptance(accepted: IndependentCodingValidation): void {
      const receipt = receipts.get(accepted)
      if (!receipt) throw new Error('VALIDATOR_ACCEPTANCE_REQUIRED_OR_CONSUMED')
      receipts.delete(accepted)
      assertTrustedTestCurrent()
      verifyAuthorization()
      if (request.formal && !dockerJoint) options.assertIndependentDelivery!(accepted)
      verifyFileSet()
      check(sha256Canonical(readState()) === receipt.stateDigest, 'VALIDATOR_STATE_CHANGED')
      assertCodingValidationCurrent(receipt.artifacts, trustedIntegration(), receipt.identity)
      if (trustedTestExecution && trustedTestReceipt) {
        trustedTestExecution.consume(testBinding, candidateSha256, trustedTestReceipt)
      }
      consumed.set(accepted, receipt)
    },
    assertAcceptanceCurrent(accepted: IndependentCodingValidation): void {
      const receipt = consumed.get(accepted)
      if (!receipt) throw new Error('VALIDATOR_CONSUMED_ACCEPTANCE_REQUIRED')
      try {
        assertTrustedTestCurrent()
        verifyAuthorization()
        if (request.formal && !dockerJoint) options.assertIndependentDelivery!(accepted)
        verifyFileSet()
        check(sha256Canonical(readState()) === receipt.stateDigest, 'VALIDATOR_STATE_CHANGED')
        assertCodingValidationCurrent(receipt.artifacts, trustedIntegration(), receipt.identity)
      } catch (error) { consumed.delete(accepted); throw error }
    },
  })
}

export type IndependentCodingCheckpointResult = Readonly<{
  validation: IndependentCodingValidation
  checkpoint: 'CHECKPOINT_APPROVED' | 'NOT_CONFIRMED'
  reason: string
  controlResult?: CheckpointControlResult
}>

export async function validateAndApproveCodingV1(validator: ReturnType<typeof createIndependentCodingValidatorV1>,
  artifacts: readonly CodingArtifact[], approveFinalCheckpoint: (validation: IndependentCodingValidation) => Promise<CheckpointControlResult>,
  observeFailure?: (error: unknown) => void): Promise<IndependentCodingCheckpointResult> {
  const validation = await validator.validate(artifacts)
  const rejected = (reason: string): IndependentCodingCheckpointResult => Object.freeze({ validation, checkpoint: 'NOT_CONFIRMED', reason })
  if (validation.acceptance !== 'VALIDATOR_ACCEPTED') return rejected(validation.reason)
  try {
    validator.consumeAcceptance(validation)
    const controlResult = await approveFinalCheckpoint(validation)
    if (!controlResult || controlResult.ok !== true || controlResult.controlDecisionAccepted !== true
      || controlResult.checkpointApproved !== true || controlResult.checkpointStatus !== 'APPROVED'
      || controlResult.validationStatus !== 'PASS' || controlResult.code !== 'CONTROL_DECISION_ACCEPTED'
      || typeof controlResult.decisionId !== 'string' || !controlResult.decisionId
      || typeof controlResult.bindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(controlResult.bindingDigest)) return rejected('CHECKPOINT_APPROVAL_NOT_CONFIRMED')
    validator.assertAcceptanceCurrent(validation)
    return Object.freeze({ validation, checkpoint: 'CHECKPOINT_APPROVED', reason: 'VALIDATOR_AND_CHECKPOINT_APPROVED', controlResult })
  } catch (error) {
    observeFailure?.(error)
    return rejected(error instanceof Error ? error.message : 'CHECKPOINT_APPROVAL_FAILED')
  }
}
