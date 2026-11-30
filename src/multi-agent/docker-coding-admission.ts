import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createCodingV2Admission, type CodingV2Scope } from './coding-authorization-v2.js'
import { TRIAL_TEST_COMMAND } from './trial-coding-application-session.js'
import { DOCKER_JOINT_CODING_BUDGET } from './docker-joint-time-limits.js'
import { assertTrialCandidateContent, candidateContentSha, trialWriteSteps, type TrialTask, type TrialCandidate } from './real-model-coding-trial-v1.js'

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

function regularFile(filename: string, maximum: number): Buffer {
  if (!path.isAbsolute(filename) || path.resolve(filename) !== filename) throw new Error('DOCKER_JOINT_CONTROLLER_FILE_PATH_REJECTED')
  let cursor = path.parse(filename).root
  for (const part of path.relative(cursor, filename).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    if (lstatSync(cursor).isSymbolicLink()) throw new Error('DOCKER_JOINT_CONTROLLER_FILE_LINK_REJECTED')
  }
  const before = lstatSync(filename)
  if (!before.isFile() || before.nlink !== 1 || before.size > maximum || realpathSync(filename) !== filename) {
    throw new Error('DOCKER_JOINT_CONTROLLER_FILE_REJECTED')
  }
  const bytes = readFileSync(filename), after = lstatSync(filename)
  if (bytes.length !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
    || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) {
    throw new Error('DOCKER_JOINT_CONTROLLER_FILE_CHANGED')
  }
  return bytes
}

export function prepareDockerJointControllerAdmission(options: Readonly<{
  task: TrialTask; candidate: TrialCandidate; planDigest: string; planRevision: number; approvalId: string
  reviewerKeyId: string; reviewerPublicKeySpki: string; nodeOptions: string; preloadSha256: string
  installationDigest: string; runGrantDigest: string; workerDeploymentDigest: string; imageId: string; testManifestDigest: string
  executionWindow?: Readonly<{ remainingActiveMs: number; absoluteExpiresAt: string }>
}>) {
  const { task, candidate } = options
  assertTrialCandidateContent(task, candidate)
  const multiFile = task.manifest !== undefined
  const candidateSha = candidateContentSha(candidate.source, candidate.files)
  if (candidate.taskDigest !== sha256Canonical(task) || candidate.planDigest !== options.planDigest
    || candidate.sha256 !== candidateSha) {
    throw new Error('DOCKER_JOINT_CONTROLLER_CANDIDATE_REJECTED')
  }
  const workspaceRoot = path.dirname(task.runnerPath), stat = lstatSync(workspaceRoot, { bigint: true })
  const runnerBytes = regularFile(task.runnerPath, 65536)
  const runnerDigest = sha256(runnerBytes)
  // WRITE manifest binds TRUSTED INITIAL content (not candidate content), matching the TTL contract
  const candidateFiles = multiFile
    ? trialWriteSteps(task).map(file => ({ path: file.path, access: 'WRITE' as const, sha256: sha256(file.initial) }))
    : [{ path: 'src/ttl-cache.ts', access: 'WRITE' as const, sha256: sha256(task.initialSource) }]
  const frozenSourcePath = path.join(workspaceRoot, 'src/ttl-cache.ts')
  if (multiFile) {
    // multi-file: runner byte digest verified + each manifest file must exist with pinned initial content
    if (runnerDigest !== task.runnerSha256) throw new Error('DOCKER_JOINT_CONTROLLER_FROZEN_TASK_REJECTED')
    for (const file of task.manifest!) {
      if (!regularFile(path.join(workspaceRoot, file), 65536).equals(Buffer.from(task.initialFiles![file]!, 'utf8'))) {
        throw new Error('DOCKER_JOINT_CONTROLLER_FROZEN_TASK_REJECTED')
      }
    }
  } else if (task.sourcePath !== frozenSourcePath || path.basename(task.runnerPath) !== 'check.mjs'
    || runnerDigest !== task.runnerSha256 || regularFile(task.sourcePath, 65536).toString('utf8') !== task.initialSource) {
    throw new Error('DOCKER_JOINT_CONTROLLER_FROZEN_TASK_REJECTED')
  }
  const remaining = options.executionWindow?.remainingActiveMs ?? DOCKER_JOINT_CODING_BUDGET.maxDurationMs
  if (!Number.isFinite(remaining) || remaining < TRIAL_TEST_COMMAND.timeoutMs) throw new Error('DOCKER_JOINT_PARENT_EXECUTION_TIME_INSUFFICIENT')
  const scope: CodingV2Scope = { taskId: task.taskId, runId: task.runId, planDigest: candidate.planDigest, planRevision: options.planRevision,
    workspace: { root: workspaceRoot, identity: sha256Canonical({ root: workspaceRoot, dev: stat.dev.toString(), ino: stat.ino.toString(), host: randomUUID() }) },
    files: [...candidateFiles, { path: path.basename(task.runnerPath), access: 'READ' as const, sha256: task.runnerSha256 }],
    tools: ['read_file', 'write_file', 'run_command'],
    command: { program: process.execPath, programSha256: sha256(regularFile(process.execPath, 128 * 1024 * 1024)),
      nodeOptionsSha256: sha256(options.nodeOptions), preloadSha256: options.preloadSha256, args: [path.basename(task.runnerPath)], cwd: '.',
      runnerSha256: task.runnerSha256, transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS', timeoutMs: TRIAL_TEST_COMMAND.timeoutMs,
      maxOutputBytes: TRIAL_TEST_COMMAND.maxOutputBytes },
    budget: { ...DOCKER_JOINT_CODING_BUDGET, maxOperations: candidateFiles.length + 1, maxMutations: candidateFiles.length,
      maxDurationMs: Math.floor(Math.min(DOCKER_JOINT_CODING_BUDGET.maxDurationMs, remaining)) } }
  return createCodingV2Admission(scope, options.reviewerKeyId, createPublicKey(options.reviewerPublicKeySpki), undefined, {
    version: 1, executionMode: 'DOCKER_JOINT_E2E_V1', taskId: task.taskId, runId: task.runId,
    attemptId: task.runId + '-attempt-B', approvalId: options.approvalId, candidateSha256: candidate.sha256,
    runnerSha256: task.runnerSha256, snapshotSha256: sha256Canonical({ ...(candidate.files ?? { 'src/ttl-cache.ts': candidate.source }),
      [path.basename(task.runnerPath)]: runnerBytes.toString('utf8') }),
    docker: { installationDigest: options.installationDigest, runGrantDigest: options.runGrantDigest,
      workerDeploymentDigest: options.workerDeploymentDigest, imageId: options.imageId, testManifestDigest: options.testManifestDigest } },
    options.executionWindow?.absoluteExpiresAt)
}
