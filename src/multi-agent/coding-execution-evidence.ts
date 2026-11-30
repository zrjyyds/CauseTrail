import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { buildUnifiedDiff } from '../file-review.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { isCodingV2Admission, type CodingV2Admission } from './coding-authorization-v2.js'
import { isTrustedDockerCandidateReceipt, type CandidateExecutionReceipt } from './trusted-candidate-execution.js'
import type { WindowsLinuxDockerExecutionReceipt } from '../execution/windows-linux-docker-bridge.js'

export type CodingBinding = Readonly<{
  taskId: string; runId: string; domainAttemptId: string; planDigest: string; planRevision: number
  handoffDigest: string; stepId: string; attemptId: string; approvalRef: string
}>
export type CodingFileSnapshot = Readonly<{ sha256: string; content: string }>
type CodingArtifactBase = Readonly<{
  authorization?: Readonly<{ protocol: 'coding-authorization-v2'; requestDigest: string; authorizationId: string }>
  evidenceId: string; binding: CodingBinding; workspaceRoot: string
  startedAt: string; endedAt: string; executionOutcome: 'RETURNED' | 'UNKNOWN'
}>
export type CodingFileEvidence = CodingArtifactBase & Readonly<{
  kind: 'FILE_CHANGE'; path: string; before: CodingFileSnapshot; after?: CodingFileSnapshot; diff?: string
  dockerMutationReceipt?: WindowsLinuxDockerExecutionReceipt
}>
export type CodingTestEvidence = CodingArtifactBase & Readonly<{
  kind: 'TEST_COMMAND'; command: string; args: readonly string[]; cwd: string; exitCode: number | null
  candidateExecution?: CandidateExecutionReceipt
  snapshotInvocation?: Readonly<{ args: readonly string[]; runnerSha256: string; fileSnapshotsSha256: string }>
  inputFileSnapshots?: readonly Readonly<{ path: string; content: string; sha256: string }>[]
  stdout: string; stderr: string; stdoutSha256: string; stderrSha256: string
  stdoutTruncated: boolean; stderrTruncated: boolean; timedOut: boolean; signal?: string | null
  diagnostic?: string
  filesBefore: readonly Readonly<{ path: string; sha256: string }>[]
  filesAfter: readonly Readonly<{ path: string; sha256: string }>[]
}>
export type CodingArtifact = CodingFileEvidence | CodingTestEvidence
type UnissuedArtifact = Omit<CodingFileEvidence, 'evidenceId'> | Omit<CodingTestEvidence, 'evidenceId'>
export type CodingEvidenceAuthority = Readonly<{ issue(record: UnissuedArtifact): CodingArtifact }>
export type CodingEvidencePolicy = Readonly<{
  workspaceRoot: string; targetPath: string; expectedBeforeSha256: string; expectedAfterSha256: string
  writes?: readonly Readonly<{ path: string; stepId: string; beforeSha256: string; afterSha256: string }>[]
  candidateSha256?: string
  testCommand: Readonly<{ command: string; args: readonly string[]; cwd: string }>
  testFiles?: readonly Readonly<{ path: string; sha256: string }>[]
}>
export function codingPolicyWrites(policy: CodingEvidencePolicy) {
  return policy.writes ?? [{ path: policy.targetPath, stepId: '', beforeSha256: policy.expectedBeforeSha256, afterSha256: policy.expectedAfterSha256 }]
}
export type CodingEvidenceIntegration = Readonly<{ authority: CodingEvidenceAuthority; policy: CodingEvidencePolicy }>
export type CodingValidationIdentity = Readonly<{
  policyDigest: string; artifactDigest: string
  files: readonly Readonly<{ path: string; sha256: string }>[]
}>

export class CodingArtifactVersionError extends Error {
  readonly code = 'CODING_ARTIFACT_VERSION_STALE'
  constructor() { super('CODING_ARTIFACT_VERSION_STALE') }
}

const bindingStorage = new AsyncLocalStorage<CodingBinding>()
const owners = new WeakMap<CodingArtifact, CodingEvidenceAuthority>()
const authorities = new WeakSet<CodingEvidenceAuthority>()
const v2Admissions = new WeakMap<CodingEvidenceAuthority, CodingV2Admission>()
export function assertCodingV2EvidenceAuthorityCurrent(authority: CodingEvidenceAuthority, requestDigest: string): void {
  const admission = v2Admissions.get(authority)
  if (!admission || admission.request.digest !== requestDigest) throw new Error('CODING_V2_EVIDENCE_AUTHORITY_REQUIRED')
  admission.assertCurrent()
}
export function readCodingV2EvidenceAuthorization(authority: CodingEvidenceAuthority, requestDigest: string): string {
  assertCodingV2EvidenceAuthorityCurrent(authority, requestDigest)
  const authorizationId = v2Admissions.get(authority)!.readState().authorizationId
  if (!authorizationId) throw new Error('CODING_V2_EVIDENCE_AUTHORITY_REQUIRED')
  return authorizationId
}
export function bindCodingV2EvidenceAuthority(authority: CodingEvidenceAuthority, admission: CodingV2Admission): void {
  if (!authorities.has(authority) || !isCodingV2Admission(admission) || v2Admissions.has(authority)) throw new Error('CODING_V2_EVIDENCE_BINDING_INVALID')
  v2Admissions.set(authority, admission)
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
export function createCodingEvidenceAuthority(): CodingEvidenceAuthority {
  const authority: CodingEvidenceAuthority = Object.freeze({ issue(record: UnissuedArtifact) {
    const admission = v2Admissions.get(authority)
    if (admission) admission.assertCurrent()
    const privateCandidate = record.kind === 'TEST_COMMAND' && isTrustedDockerCandidateReceipt(record.candidateExecution)
      ? record.candidateExecution : undefined
    const artifact = freeze({ ...structuredClone(record), ...(privateCandidate ? { candidateExecution: privateCandidate } : {}), evidenceId: `coding-${randomUUID()}`,
      ...(admission ? { authorization: { protocol: 'coding-authorization-v2', requestDigest: admission.request.digest,
        authorizationId: admission.readState().authorizationId! } } : {}) }) as CodingArtifact
    owners.set(artifact, authority)
    return artifact
  } })
  authorities.add(authority)
  return authority
}
export function isCodingEvidenceAuthority(authority: CodingEvidenceAuthority): boolean { return authorities.has(authority) }
export function isTrustedCodingArtifact(artifact: CodingArtifact, authority: CodingEvidenceAuthority): boolean {
  return owners.get(artifact) === authority && authorities.has(authority)
}
export function currentCodingBinding(): CodingBinding | undefined { return bindingStorage.getStore() }
export function withCodingBinding<T>(binding: CodingBinding, callback: () => Promise<T>): Promise<T> {
  return bindingStorage.run(freeze(structuredClone(binding)), callback)
}
export function codingSha256(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex') }

function logicalPath(value: string): boolean {
  return !!value && !path.isAbsolute(value) && !/[\\:\u0000-\u001f\u007f]/.test(value)
    && !value.split('/').some(part => !part || part === '.' || part === '..')
}
async function currentIdentity(root: string, file: string): Promise<string> {
  if (!logicalPath(file) || await realpath(root) !== path.resolve(root) || (await lstat(root)).isSymbolicLink()) {
    throw new Error('CODING_PATH_IDENTITY_INVALID')
  }
  let target = root
  for (const [index, component] of file.split('/').entries()) {
    target = path.join(target, component)
    const stat = await lstat(target)
    if (stat.isSymbolicLink() || (index === file.split('/').length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw new Error('CODING_PATH_IDENTITY_INVALID')
    }
  }
  return codingSha256(await readFile(target))
}

/** Retains the tested snapshots as the approval object, including the fixed runner.
 * The issuer capability and its frozen policy remain owner-held by the Bridge. */
export function createCodingValidationIdentity(artifacts: readonly CodingArtifact[],
  integration: Pick<CodingEvidenceIntegration, 'policy'>): CodingValidationIdentity {
  const files = new Map<string, string>()
  const add = (file: Readonly<{ path: string; sha256: string }>) => {
    if (!logicalPath(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || (files.has(file.path) && files.get(file.path) !== file.sha256)) throw new CodingArtifactVersionError()
    files.set(file.path, file.sha256)
  }
  const localChange = artifacts.length === 1 && artifacts[0].kind === 'FILE_CHANGE' ? artifacts[0] : undefined
  for (const write of codingPolicyWrites(integration.policy)) {
    if (!integration.policy.writes || !localChange || write.path === localChange.path) add({ path: write.path, sha256: write.afterSha256 })
  }
  for (const file of integration.policy.testFiles ?? []) add(file)
  for (const artifact of artifacts) if (artifact.kind === 'TEST_COMMAND') for (const file of artifact.filesAfter) add(file)
  return freeze({ policyDigest: sha256Canonical(integration.policy), artifactDigest: sha256Canonical(artifacts),
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })) })
}

/** Runs inside the synchronous approval/completion transition, after all awaits
 * and preparation callbacks. This is not an OS lock against external writers. */
export function assertCodingValidationCurrent(artifacts: readonly CodingArtifact[], integration: CodingEvidenceIntegration,
  identity: CodingValidationIdentity): void {
  if (!artifacts.every(artifact => isTrustedCodingArtifact(artifact, integration.authority))) throw new CodingArtifactVersionError()
  assertCodingSnapshotCurrent(artifacts, integration, identity)
}

export function assertCodingSnapshotCurrent(artifacts: readonly CodingArtifact[], integration: Pick<CodingEvidenceIntegration, 'policy'>,
  identity: CodingValidationIdentity): void {
  try {
    if (!artifacts.length
      || sha256Canonical(createCodingValidationIdentity(artifacts, integration)) !== sha256Canonical(identity)) {
      throw new CodingArtifactVersionError()
    }
    const root = integration.policy.workspaceRoot
    if (realpathSync(root) !== path.resolve(root) || lstatSync(root).isSymbolicLink()) throw new CodingArtifactVersionError()
    for (const file of identity.files) {
      let target = root
      for (const [index, component] of file.path.split('/').entries()) {
        target = path.join(target, component)
        const stat = lstatSync(target)
        if (stat.isSymbolicLink() || (index === file.path.split('/').length - 1
          ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) throw new CodingArtifactVersionError()
      }
      if (codingSha256(readFileSync(target)) !== file.sha256) throw new CodingArtifactVersionError()
    }
  } catch { throw new CodingArtifactVersionError() }
}

/** Trusted controller criteria, independently recomputed from issued observations.
 * Model text and JSON copies of an artifact have no authority here. */
export async function evaluateCodingCriterion(target: string, artifacts: readonly CodingArtifact[],
  integration: CodingEvidenceIntegration, expected: CodingBinding, final = false): Promise<boolean | undefined> {
  if (!['coding:file-changed', 'coding:test-passed', 'coding:task-final'].includes(target)) return undefined
  const { policy, authority } = integration
  if (!artifacts.length) return false
  const bound = (artifact: CodingArtifact) => {
    const { stepId: _step, attemptId: _attempt, ...identity } = artifact.binding
    const { stepId: _expectedStep, attemptId: _expectedAttempt, ...expectedIdentity } = expected
    return isTrustedCodingArtifact(artifact, authority) && artifact.workspaceRoot === policy.workspaceRoot
      && sha256Canonical(final ? identity : artifact.binding) === sha256Canonical(final ? expectedIdentity : expected)
      && Number.isFinite(Date.parse(artifact.startedAt)) && Date.parse(artifact.endedAt) >= Date.parse(artifact.startedAt)
  }
  if (!artifacts.every(bound)) return false
  if (artifacts.some(artifact => artifact.executionOutcome === 'UNKNOWN')) return undefined
  const changes = artifacts.filter((artifact): artifact is CodingFileEvidence => artifact.kind === 'FILE_CHANGE')
  const tests = artifacts.filter((artifact): artifact is CodingTestEvidence => artifact.kind === 'TEST_COMMAND')
  const admission = v2Admissions.get(authority)
  if (admission) {
    try { admission.assertCurrent() } catch { return false }
    const { request } = admission, { scope } = request, state = admission.readState()
    if (scope.taskId !== expected.taskId || scope.runId !== expected.runId || scope.planDigest !== expected.planDigest
      || scope.workspace.root !== policy.workspaceRoot || state.operations > scope.budget.maxOperations
      || state.mutations > scope.budget.maxMutations || state.executions > scope.budget.maxExecutions
      || state.executions > scope.budget.maxTestRuns || state.repairs !== 0
      || (final && (changes.length !== state.mutations || tests.length !== state.executions))
      || artifacts.some(artifact => artifact.authorization?.protocol !== 'coding-authorization-v2'
        || artifact.authorization.requestDigest !== request.digest || artifact.authorization.authorizationId !== state.authorizationId)
      || changes.some(change => !scope.files.some(file => file.path === change.path && file.access === 'WRITE'))
      || tests.some(test => test.command !== scope.command.program || sha256Canonical(test.args) !== sha256Canonical(scope.command.args)
        || test.snapshotInvocation?.runnerSha256 !== scope.command.runnerSha256)) return false
  }
  const writes = codingPolicyWrites(policy)
  const selectedWrites = policy.writes && !final && target === 'coding:file-changed'
    ? writes.filter(write => write.stepId === expected.stepId) : writes
  const fileValid = changes.length === selectedWrites.length && selectedWrites.length > 0 && selectedWrites.every(write =>
    changes.some(change => change.path === write.path && (!write.stepId || change.binding.stepId === write.stepId)
      && !!change.after && change.before.sha256 === codingSha256(change.before.content)
      && change.after.sha256 === codingSha256(change.after.content)
      && change.before.sha256 === write.beforeSha256 && change.after.sha256 === write.afterSha256
      && (policy.writes !== undefined || change.before.sha256 !== change.after.sha256)
      && change.diff === buildUnifiedDiff(change.path, change.before.content, change.after.content)))
  const requiredFiles = [...writes.map(write => ({ path: write.path, sha256: write.afterSha256 })), ...(policy.testFiles ?? [])]
  const testValid = tests.length === 1 && tests.every(test => test.command === policy.testCommand.command
    && sha256Canonical(test.args) === sha256Canonical(policy.testCommand.args)
    && path.resolve(test.cwd) === path.resolve(policy.workspaceRoot, policy.testCommand.cwd)
    && test.exitCode === 0 && !test.timedOut && !test.signal && !test.stdoutTruncated && !test.stderrTruncated
    && test.stdoutSha256 === codingSha256(test.stdout) && test.stderrSha256 === codingSha256(test.stderr)
    && requiredFiles.every(file => [test.filesBefore, test.filesAfter].every(files =>
      files.filter(item => item.path === file.path).length === 1 && files.some(item => item.path === file.path && item.sha256 === file.sha256)))
    && sha256Canonical(test.filesBefore) === sha256Canonical(test.filesAfter))
  try {
    for (const write of selectedWrites) if (await currentIdentity(policy.workspaceRoot, write.path) !== write.afterSha256) return false
    for (const file of policy.testFiles ?? []) if (await currentIdentity(policy.workspaceRoot, file.path) !== file.sha256) return false
  } catch { return undefined }
  if (target === 'coding:file-changed') return fileValid
  if (target === 'coding:test-passed') return testValid
  return fileValid && testValid && changes.some(change => change.before.sha256 !== change.after?.sha256)
    && changes.every(change => Date.parse(tests[0].startedAt) >= Date.parse(change.endedAt))
}
