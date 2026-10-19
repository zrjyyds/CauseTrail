import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { buildUnifiedDiff } from '../file-review.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'

export type CodingBinding = Readonly<{
  taskId: string; runId: string; domainAttemptId: string; planDigest: string; planRevision: number
  handoffDigest: string; stepId: string; attemptId: string; approvalRef: string
}>
export type CodingFileSnapshot = Readonly<{ sha256: string; content: string }>
type CodingArtifactBase = Readonly<{
  evidenceId: string; binding: CodingBinding; workspaceRoot: string
  startedAt: string; endedAt: string; executionOutcome: 'RETURNED' | 'UNKNOWN'
}>
export type CodingFileEvidence = CodingArtifactBase & Readonly<{
  kind: 'FILE_CHANGE'; path: string; before: CodingFileSnapshot; after?: CodingFileSnapshot; diff?: string
}>
export type CodingTestEvidence = CodingArtifactBase & Readonly<{
  kind: 'TEST_COMMAND'; command: string; args: readonly string[]; cwd: string; exitCode: number | null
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
  testCommand: Readonly<{ command: string; args: readonly string[]; cwd: string }>
  testFiles?: readonly Readonly<{ path: string; sha256: string }>[]
}>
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
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
export function createCodingEvidenceAuthority(): CodingEvidenceAuthority {
  const authority: CodingEvidenceAuthority = Object.freeze({ issue(record: UnissuedArtifact) {
    const artifact = freeze({ ...structuredClone(record), evidenceId: `coding-${randomUUID()}` }) as CodingArtifact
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
  integration: CodingEvidenceIntegration): CodingValidationIdentity {
  const files = new Map<string, string>()
  const add = (file: Readonly<{ path: string; sha256: string }>) => {
    if (!logicalPath(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || (files.has(file.path) && files.get(file.path) !== file.sha256)) throw new CodingArtifactVersionError()
    files.set(file.path, file.sha256)
  }
  add({ path: integration.policy.targetPath, sha256: integration.policy.expectedAfterSha256 })
  for (const file of integration.policy.testFiles ?? []) add(file)
  for (const artifact of artifacts) if (artifact.kind === 'TEST_COMMAND') for (const file of artifact.filesAfter) add(file)
  return freeze({ policyDigest: sha256Canonical(integration.policy), artifactDigest: sha256Canonical(artifacts),
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 })) })
}

/** Runs inside the synchronous approval/completion transition, after all awaits
 * and preparation callbacks. This is not an OS lock against external writers. */
export function assertCodingValidationCurrent(artifacts: readonly CodingArtifact[], integration: CodingEvidenceIntegration,
  identity: CodingValidationIdentity): void {
  try {
    if (!artifacts.length || !artifacts.every(artifact => isTrustedCodingArtifact(artifact, integration.authority))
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
  const fileValid = changes.length === 1 && changes.every(change => change.path === policy.targetPath
    && !!change.after && change.before.sha256 === codingSha256(change.before.content)
    && change.after.sha256 === codingSha256(change.after.content)
    && change.before.sha256 === policy.expectedBeforeSha256 && change.after.sha256 === policy.expectedAfterSha256
    && change.before.sha256 !== change.after.sha256
    && change.diff === buildUnifiedDiff(change.path, change.before.content, change.after.content))
  const requiredFiles = [{ path: policy.targetPath, sha256: policy.expectedAfterSha256 }, ...(policy.testFiles ?? [])]
  const testValid = tests.length === 1 && tests.every(test => test.command === policy.testCommand.command
    && sha256Canonical(test.args) === sha256Canonical(policy.testCommand.args)
    && path.resolve(test.cwd) === path.resolve(policy.workspaceRoot, policy.testCommand.cwd)
    && test.exitCode === 0 && !test.timedOut && !test.signal && !test.stdoutTruncated && !test.stderrTruncated
    && test.stdoutSha256 === codingSha256(test.stdout) && test.stderrSha256 === codingSha256(test.stderr)
    && requiredFiles.every(file => [test.filesBefore, test.filesAfter].every(files =>
      files.filter(item => item.path === file.path).length === 1 && files.some(item => item.path === file.path && item.sha256 === file.sha256)))
    && sha256Canonical(test.filesBefore) === sha256Canonical(test.filesAfter))
  try {
    if (await currentIdentity(policy.workspaceRoot, policy.targetPath) !== policy.expectedAfterSha256) return false
    for (const file of policy.testFiles ?? []) if (await currentIdentity(policy.workspaceRoot, file.path) !== file.sha256) return false
  } catch { return undefined }
  if (target === 'coding:file-changed') return fileValid
  if (target === 'coding:test-passed') return testValid
  return fileValid && testValid && Date.parse(tests[0].startedAt) >= Date.parse(changes[0].endedAt)
}
