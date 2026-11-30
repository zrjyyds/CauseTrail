import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { assertProtectedDockerJointTaskAuthority, readProtectedDockerJointTaskAuthority,
  type ProtectedDockerJointTaskAuthority } from './controller-installation.js'
import type { TrialHumanPreview } from './same-process-trial-launcher.js'
import type { IndependentCodingValidation } from './independent-coding-validator-v1.js'
import type { TrialRunMetrics } from './trial-token-budget.js'
import { CURRENT_USER_TOKEN_LIMITS } from './trial-token-contract.js'
import { runAutomationSchema, currentUserRunAutomationSchema, type CodingAutomationPolicy } from './docker-joint-run-policy.js'
import { assertCurrentUserRunClaim, type CurrentUserInstallationAuthority, type CurrentUserRunPlan } from './current-user-authority.js'
import { assertTrialCandidateContent, candidateContentSha, trialWriteSteps, type TrialTask } from './real-model-coding-trial-v1.js'
export { runAutomationSchema, type RunAutomationPolicy } from './docker-joint-run-policy.js'

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

function need(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(code) }

function inspectPolicy(policy: CodingAutomationPolicy) {
  return policy.schema === 'causetrail.fixed-run.automation.v1'
    ? runAutomationSchema.parse(policy) : currentUserRunAutomationSchema.parse(policy)
}

function assertBase(policy: CodingAutomationPolicy, task: TrialTask) {
  const generic = policy.schema === 'causetrail.current-user.project-automation.v1'
  need(generic === (task.manifest !== undefined) && task.taskId === policy.taskId && task.runId === policy.runId
    && candidateContentSha(task.initialSource, task.initialFiles) === policy.initialSha256 && task.runnerSha256 === policy.runnerSha256,
  'RUN_AUTO_TASK_OR_BASE_REJECTED')
  if (generic) need(task.project?.entry === policy.candidatePath && task.project.cases.length === policy.behaviorChecks
    && sha256Canonical(trialWriteSteps(task).map(file => file.path)) === sha256Canonical(policy.projectManifest),
  'RUN_AUTO_PROJECT_SCOPE_REJECTED')
}

function writeNew(filename: string, content: string) {
  const descriptor = openSync(filename, 'wx', 0o600), bytes = Buffer.from(content)
  try {
    let offset = 0
    while (offset < bytes.length) {
      const written = writeSync(descriptor, bytes, offset, bytes.length - offset)
      need(written > 0, 'RUN_AUTO_EVIDENCE_SHORT_WRITE'); offset += written
    }
    fsyncSync(descriptor)
  } finally { closeSync(descriptor) }
}

/** Inspection of an already trusted budget snapshot, never a budget issuer. */
export function inspectAutomaticBudget(policy: CodingAutomationPolicy, metrics: TrialRunMetrics) {
  const relaxed = metrics.limits.usageOverrunPolicy === 'WARN_AND_CONTINUE'
  const tokenLimit = relaxed ? CURRENT_USER_TOKEN_LIMITS.warnOnRequestOverrun : CURRENT_USER_TOKEN_LIMITS.strict
  need(metrics.taskId === policy.taskId && metrics.runId === policy.runId && metrics.budgetVerified
    && (!relaxed || policy.schema === 'causetrail.current-user.project-automation.v1')
    && metrics.status === 'RUNNING' && !metrics.firstError && !metrics.awaitingHuman
    && metrics.unknownReservedTokens === 0 && metrics.reservedTokens === 0
    && Number.isSafeInteger(metrics.actualTokens) && metrics.actualTokens >= 0 && metrics.actualTokens <= tokenLimit
    && metrics.activeExecutionDurationMs >= 0 && metrics.activeExecutionDurationMs < 2700000
    && metrics.limits.maxRunTokens === tokenLimit && metrics.limits.maxSupervisorRequests === 3
    && metrics.limits.maxExecutorRequests === 8 && metrics.limits.maxAutomaticRetries === 0
    && metrics.limits.maxRunDurationMs === 2700000 && metrics.resumeCount === 0 && metrics.approvals.length === 0
    && metrics.tools.failed === 0 && metrics.tools.timedOut === 0, 'RUN_AUTO_BUDGET_UNKNOWN_OR_EXCEEDED')
  for (const [role, model, provider, cap] of [
    ['SUPERVISOR', 'gpt-6.1-sol', 'trial-supervisor', 3], ['EXECUTOR', 'deepseek-v4-pro-0813', 'trial-executor', 8],
  ] as const) {
    const r = metrics.roles[role]
    need(r.model === model && r.provider === provider && Number.isSafeInteger(r.requests)
      && r.requests >= 1 && r.requests <= cap && r.physicalSends === r.requests
      && r.failures === 0 && r.pendingRequests === 0 && r.unknownRequests === 0
      && r.accounting === 'REPORTED_USAGE', 'RUN_AUTO_ROLE_ACCOUNTING_REJECTED')
  }
}

/** Content inspection only. Authority comes from the separate installed system
 * TaskGrant or current-user Owner claim; passing content cannot authorize. */
export function inspectAutomaticCandidate(policy: CodingAutomationPolicy, preview: TrialHumanPreview) {
  const p = inspectPolicy(policy), { provenance, task } = preview
  const generic = p.schema === 'causetrail.current-user.project-automation.v1'
  if (generic) assertTrialCandidateContent(task, { source: preview.after, files: preview.files })
  assertBase(p, task)
  need(task.taskId === p.taskId && task.runId === p.runId && preview.sourcePath === task.sourcePath
    && sha(preview.before) === preview.initialSha256 && preview.before === task.initialSource
    && task.runnerSha256 === p.runnerSha256 && preview.runnerSha256 === p.runnerSha256,
  'RUN_AUTO_TASK_OR_BASE_REJECTED')
  need(preview.codingAuthorization === 'NOT_ISSUED' && preview.purpose === 'DOCKER_JOINT_E2E_V1'
    && provenance.kind === 'LIVE' && provenance.successful === true && provenance.complete === true
    && provenance.providerId === 'trial-executor' && provenance.modelId === 'deepseek-v4-pro-0813'
    && preview.supervisorModel === 'gpt-6.1-sol' && preview.executorModel === provenance.modelId
    && provenance.taskId === p.taskId && provenance.runId === p.runId
    && provenance.taskDigest === sha256Canonical(task) && provenance.planDigest === sha256Canonical(preview.plan)
    && provenance.candidateSha256 === preview.candidateSha256
    && candidateContentSha(preview.after, preview.files) === preview.candidateSha256
    && generic === (preview.files !== undefined)
    && provenance.requestCount === 1 && provenance.physicalRequestIds.length === 1
    && !!provenance.logicalRequestId && !!provenance.responseId
    && /^[a-f0-9]{64}$/.test(provenance.responseSha256)
    && Buffer.byteLength(preview.after) > 0 && (generic || Buffer.byteLength(preview.after) <= 65536),
  'RUN_AUTO_CANDIDATE_PROVENANCE_REJECTED')
  const { modelAccounting: _accounting, supervisorModel: _supervisor, executorModel: _executor,
    codingAuthorization: _authorization, planSummary: _summary, reviewDigest, ...review } = preview
  need(reviewDigest === sha256Canonical(review), 'RUN_AUTO_REVIEW_DIGEST_REJECTED')
  const changedPaths = generic ? [...p.projectManifest] : [p.candidatePath]
  need(preview.budget.maxOperations === changedPaths.length + 1 && preview.budget.maxMutations === changedPaths.length && preview.budget.maxTestRuns === 1
    && preview.budget.maxExecutions === 1 && preview.budget.maxRepairs === 0 && preview.budget.maxProviderRequests === 0
    && preview.budget.maxFileBytes === 65536 && preview.budget.maxDurationMs === 1200000
    && preview.command.program === process.execPath && preview.command.args.length === 1 && preview.command.args[0] === 'check.mjs'
    && preview.command.cwd === '.' && preview.command.timeoutMs === 5000 && preview.command.maxOutputBytes === 32768,
  'RUN_AUTO_TOOLS_OR_BUDGET_REJECTED')
  return Object.freeze({ decision: 'APPROVE' as const, reviewDigest, candidateSha256: preview.candidateSha256,
    confirmedBy: 'TRUSTED_FIXED_RUN_SCOPE_GATE', baseHead: p.baseHead, changedPaths })
}

/** Additional strict inspection after the existing private validator consumed
 * its acceptance. A fabricated receipt alone never reaches that callback. */
export function inspectAutomaticFinalCheckpoint(policy: CodingAutomationPolicy, candidateSha256: string,
  validation: IndependentCodingValidation) {
  const p = inspectPolicy(policy), receipt = validation.trustedTestExecution, docker = receipt?.dockerJoint
  need(validation.mode === 'DOCKER_JOINT_E2E_V1' && validation.acceptance === 'VALIDATOR_ACCEPTED'
    && validation.acceptanceScope === 'INDEPENDENT_TEST_EXECUTION_REQUIRED'
    && validation.execution === 'EXECUTION_COMPLETED' && validation.test === 'TEST_COMMAND_PASSED'
    && !!receipt && receipt.mode === 'FORMAL' && receipt.taskId === p.taskId && receipt.runId === p.runId
    && receipt.backend === 'docker' && receipt.exitCode === 0 && receipt.cleanupStatus === 'success'
    && receipt.candidateSha256 === candidateSha256 && receipt.testDefinitionDigest === p.testManifestDigest
    && receipt.candidateIsolation === 'SEPARATE_DOCKER_CONTAINERS'
    && !!docker && docker.imageId === p.imageId && docker.testManifestDigest === p.testManifestDigest
    && docker.controlRootCleanup === 'REMOVED' && docker.checks === (p.schema === 'causetrail.current-user.project-automation.v1' ? p.behaviorChecks : 10)
    && docker.compile.containerId !== docker.candidate.containerId
    && docker.compile.workspacePath !== docker.candidate.workspacePath,
  'RUN_AUTO_INDEPENDENT_VALIDATOR_REQUIRED')
  for (const [phase, role] of [['compile', 'VALIDATOR_COMPILE'], ['candidate', 'VALIDATOR_CANDIDATE']] as const) {
    const execution = docker[phase], log = docker.logs[phase]
    need(execution.role === role && execution.physicalTransport === 'WSL_REAL_TEST_ONLY'
      && execution.imageId === p.imageId && execution.cleanupConfirmed === true && execution.channelExitCode === 0
      && execution.stderrSource === 'ZERO_OBSERVED' && /^[a-f0-9]{64}$/.test(execution.containerId ?? '')
      && /^[a-f0-9]{64}$/.test(execution.configurationDigest ?? '')
      && log && typeof log.stdout === 'string' && typeof log.stderr === 'string'
      && log.stderr === '' && sha(log.stdout) === log.stdoutSha256 && sha(log.stderr) === log.stderrSha256,
    'RUN_AUTO_DOCKER_LOG_OR_RECEIPT_REJECTED')
  }
  need(receipt.stdoutSha256 === docker.logs.candidate.stdoutSha256
    && receipt.stderrSha256 === docker.logs.candidate.stderrSha256, 'RUN_AUTO_FINAL_LOG_BINDING_REJECTED')
  return Object.freeze({ decision: 'APPROVE_CONTINUE' as const, validationDigest: sha256Canonical(validation),
    candidateSha256, testManifestDigest: p.testManifestDigest, imageId: p.imageId })
}

/** Read-only identity inspection; it never issues a Coding capability. */
export function readFixedRunCandidateFile(filename: string, limit: number) {
  need(path.isAbsolute(filename) && path.resolve(filename) === filename, 'RUN_AUTO_PATH_CANONICAL_REQUIRED')
  let cursor = path.parse(filename).root
  for (const part of path.relative(cursor, filename).split(path.sep)) {
    cursor = path.join(cursor, part)
    need(!lstatSync(cursor).isSymbolicLink(), 'RUN_AUTO_PATH_LINK_REJECTED')
  }
  const a = lstatSync(filename), bytes = readFileSync(filename), b = lstatSync(filename)
  need(a.isFile() && a.nlink === 1 && a.size <= limit && realpathSync(filename) === filename
    && b.nlink === 1 && a.dev === b.dev && a.ino === b.ino && a.size === bytes.length && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs, 'RUN_AUTO_FILE_IDENTITY_REJECTED')
  return bytes
}

const issued = new WeakSet<object>()
export type DockerJointAutomation = Readonly<{
  reviewCandidate: (preview: TrialHumanPreview) => Promise<ReturnType<typeof inspectAutomaticCandidate>>
  assertCurrent: (metrics: TrialRunMetrics) => void
  finalCheckpoint: (candidateSha256: string, validation: IndependentCodingValidation, metrics: TrialRunMetrics) => void
}>
export function assertDockerJointAutomation(value: DockerJointAutomation): void {
  need(issued.has(value), 'RUN_AUTO_PROTECTED_TASK_CAPABILITY_REQUIRED')
}
export function createDockerJointAutomation(authority: ProtectedDockerJointTaskAuthority): DockerJointAutomation {
  assertProtectedDockerJointTaskAuthority(authority)
  const state = readProtectedDockerJointTaskAuthority(authority), policy = runAutomationSchema.parse(state.taskGrant.automation)
  need(policy.taskId === state.task.taskId && policy.runId === state.task.runId
    && policy.initialSha256 === sha(state.task.initialSource) && policy.runnerSha256 === state.task.runnerSha256
    && policy.testManifestDigest === state.testManifestDigest
    && policy.imageId === state.workerDeployment.accessContract?.imageId, 'RUN_AUTO_SIGNED_POLICY_BINDING_REJECTED')
  return createAutomation(policy, state, () => assertProtectedDockerJointTaskAuthority(authority))
}

export function createCurrentUserAutomation(installation: CurrentUserInstallationAuthority, plan: CurrentUserRunPlan,
  task: TrialTask, value: unknown): DockerJointAutomation {
  const policy = currentUserRunAutomationSchema.parse(value)
  const assertAuthority = () => assertCurrentUserRunClaim(installation, plan, sha256Canonical(task))
  assertAuthority()
  need(policy.taskId === plan.taskId && policy.runId === plan.runId, 'USER_AUTOMATION_SCOPE_REJECTED')
  assertBase(policy, task)
  return createAutomation(policy, { task, runRoot: path.join(plan.dataRoot, 'runs', plan.runId),
    taskGrantDigest: sha256Canonical(plan), taskGrant: { pins: { 'task.json': sha256Canonical(task) } } }, assertAuthority)
}

function createAutomation(policy: CodingAutomationPolicy, state: Readonly<{ task: TrialTask; runRoot: string;
  taskGrantDigest: string; taskGrant: { pins: Readonly<Record<string, string>> } }>, assertAuthority: () => void): DockerJointAutomation {
  let reviewed = false
  const assertCurrent = (metrics: TrialRunMetrics) => {
    assertAuthority()
    inspectAutomaticBudget(policy, metrics)
  }
  const result: DockerJointAutomation = Object.freeze({ assertCurrent,
    async reviewCandidate(preview) {
      need(!reviewed, 'RUN_AUTO_CANDIDATE_REPLAY_REJECTED'); reviewed = true
      const metrics = preview.modelAccounting.runMetrics
      need(metrics, 'RUN_AUTO_BUDGET_EVIDENCE_REQUIRED'); assertCurrent(metrics)
      const decision = inspectAutomaticCandidate(policy, preview)
      need(sha256Canonical(preview.task) === state.taskGrant.pins['task.json']
        && state.task.sourcePath === path.join(state.runRoot, 'workspace', policy.candidatePath)
        && state.task.runnerPath === path.join(state.runRoot, 'workspace/check.mjs')
        && trialWriteSteps(state.task).every(file => sha(readFixedRunCandidateFile(path.join(state.runRoot, 'workspace', file.path), 65536)) === sha(file.initial))
        && sha(readFixedRunCandidateFile(state.task.runnerPath, 65536)) === policy.runnerSha256,
      'RUN_AUTO_WORKSPACE_ESCAPE_OR_BASE_CHANGED')
      const root = path.join(state.runRoot, 'evidence')
      // Persist immutable candidate bytes before any Coding authorization.
      writeNew(path.join(root, preview.files ? 'automatic-candidate.json' : 'automatic-candidate.ts'),
        preview.files ? JSON.stringify(preview.files) : preview.after)
      writeNew(path.join(root, 'automatic-candidate-review.json'), JSON.stringify({ ...decision,
        policy, taskGrantDigest: state.taskGrantDigest, provenance: preview.provenance,
        snapshotSha256: sha256Canonical({ ...(preview.files ?? { 'src/ttl-cache.ts': preview.after }),
          'check.mjs': readFixedRunCandidateFile(state.task.runnerPath, 65536).toString('utf8') }) }, null, 2) + '\n')
      return decision
    },
    finalCheckpoint(candidateSha256, validation, metrics) {
      assertCurrent(metrics)
      const decision = inspectAutomaticFinalCheckpoint(policy, candidateSha256, validation)
      writeNew(path.join(state.runRoot, 'evidence/automatic-final-checkpoint.json'), JSON.stringify({ ...decision,
        taskId: policy.taskId, runId: policy.runId, baseHead: policy.baseHead, receipt: validation.trustedTestExecution,
        budgetDigest: sha256Canonical(metrics) }, null, 2) + '\n')
    },
  })
  issued.add(result)
  return result
}
