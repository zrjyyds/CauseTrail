/**
 * CauseTrail unified user-facing entry (P1-2B).
 *
 * Binds a validated user coding request + trusted single-file task spec into the
 * existing generic TrialTask contract, then reports the identity that the formal Run
 * Input Launch path would execute. PREPARE is deterministic (no network, no credential
 * read, no execution). START never falls back to the fixed E2E launcher and never
 * bypasses the existing authorization chain.
 */
import { existsSync, statSync, readdirSync, realpathSync } from 'node:fs'
import path, { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { queryLiveAProduction, cancelLiveAProduction } from './live-a-production-entry.js'
import { trialWriteSteps, validateTrialProjectPaths, type TrialTask } from './real-model-coding-trial-v1.js'
import { regularBytes, sha, need } from './current-user-authority.js'

export type UserRequestInput = Readonly<{
  /** Local workspace directory (absolute or relative). */
  workspace?: string
  /** GitHub repository URL; clone is not yet supported by the formal chain. */
  githubUrl?: string
  /** Natural-language development task. */
  task: string
  /** Supervisor model id. */
  supervisorModel: string
  /** Executor model id. */
  executorModel: string
  /** Credential reference (env-style name), never the secret value itself. */
  credentialRef: string
  /** Optional run budget shape. */
  budget?: Readonly<{ tokens?: number; durationMs?: number }>
}>

/** Trusted single-file task spec fixed by the control plane (never self-expanded by the model). */
export type UserCodingTaskSpec = Readonly<{
  sourcePath: string
  runnerPath: string
  runnerSha256: string
  /** Optional multi-file manifest (authorized source files, relative forward-slash). */
  manifest?: readonly string[]
  /** Optional multi-file initial contents keyed by manifest path. */
  initialFiles?: Readonly<Record<string, string>>
}>
export type UserRunLaunch = Readonly<{
  manifestPath: string; manifestSha256: string
  packagePath: string; packageSha256: string
  grantDirectory: string; bindingPath: string; bindingSha256: string
}>

export type PrepareResult = Readonly<{
  status: 'PREPARED' | 'BLOCKED'
  code: string
  issues: ReadonlyArray<string>
  missingAuthorization: ReadonlyArray<string>
  unsupported: ReadonlyArray<string>
  preflight: Readonly<{
    workspaceResolved?: string
    githubUrl?: string
    task: string
    supervisorModel: string
    executorModel: string
    budget?: Readonly<{ tokens?: number; durationMs?: number }>
  }>
}>

export type StartResult = Readonly<{
  status: 'STARTED' | 'BLOCKED'
  code: string
  taskId?: string
  runId?: string
  attemptId?: string
  evidenceLocation?: string
  executionStatus?: string
}>

const GITHUB_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/
const TASK_MAX = 4000
const BUDGET_MAX_TOKENS = 1_000_000
const BUDGET_MAX_DURATION_MS = 3_600_000
const TRIAL_MODELS = Object.freeze({ SUPERVISOR: 'gpt-6.1-sol', EXECUTOR: 'deepseek-v4-pro-0813' })

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Deterministic PREPARE preflight. No network, no credential value read, no execution. */
export function prepareUserRequest(input: UserRequestInput): PrepareResult {
  const issues: string[] = []
  const missingAuthorization: string[] = []
  const unsupported: string[] = []
  if (!isNonEmptyString(input.task)) issues.push('TASK_EMPTY')
  else if (input.task.length > TASK_MAX) issues.push('TASK_TOO_LONG')
  if (!isNonEmptyString(input.supervisorModel) || input.supervisorModel !== TRIAL_MODELS.SUPERVISOR) {
    unsupported.push(`SUPERVISOR_MODEL_UNSUPPORTED: only ${TRIAL_MODELS.SUPERVISOR} is supported`)
  }
  if (!isNonEmptyString(input.executorModel) || input.executorModel !== TRIAL_MODELS.EXECUTOR) {
    unsupported.push(`EXECUTOR_MODEL_UNSUPPORTED: only ${TRIAL_MODELS.EXECUTOR} is supported`)
  }
  if (!isNonEmptyString(input.credentialRef)) issues.push('CREDENTIAL_REF_EMPTY')
  else if (!/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(input.credentialRef)) issues.push('CREDENTIAL_REF_INVALID')

  let workspaceResolved: string | undefined
  const hasWorkspace = input.workspace !== undefined
  const hasGithub = input.githubUrl !== undefined
  if (hasWorkspace && hasGithub) issues.push('WORKSPACE_AND_GITHUB_MUTUALLY_EXCLUSIVE')
  else if (hasWorkspace) {
    if (!isNonEmptyString(input.workspace)) issues.push('WORKSPACE_EMPTY')
    else {
      try {
        workspaceResolved = resolve(input.workspace)
        if (!existsSync(workspaceResolved) || !statSync(workspaceResolved).isDirectory()) issues.push('WORKSPACE_NOT_A_DIRECTORY')
      } catch { issues.push('WORKSPACE_UNRESOLVABLE') }
    }
  } else if (hasGithub) {
    if (!isNonEmptyString(input.githubUrl) || !GITHUB_RE.test(input.githubUrl)) issues.push('GITHUB_URL_INVALID')
    else unsupported.push('GITHUB_CLONE_UNSUPPORTED')
  } else {
    issues.push('WORKSPACE_OR_REPO_REQUIRED')
  }

  if (input.budget !== undefined) {
    if (input.budget.tokens !== undefined && (!Number.isInteger(input.budget.tokens) || input.budget.tokens <= 0 || input.budget.tokens > BUDGET_MAX_TOKENS)) issues.push('BUDGET_TOKENS_OUT_OF_BOUNDS')
    if (input.budget.durationMs !== undefined && (!Number.isInteger(input.budget.durationMs) || input.budget.durationMs <= 0 || input.budget.durationMs > BUDGET_MAX_DURATION_MS)) issues.push('BUDGET_DURATION_OUT_OF_BOUNDS')
  }

  missingAuthorization.push('OWNER_GRANT_REQUIRED_FOR_START')

  return Object.freeze({
    status: issues.length === 0 && unsupported.length === 0 ? 'PREPARED' : 'BLOCKED',
    code: unsupported.length > 0 ? 'UNSUPPORTED' : (issues.length === 0 ? 'PREPARED' : 'PREPARE_VALIDATION_FAILED'),
    issues: Object.freeze([...issues]),
    missingAuthorization: Object.freeze([...missingAuthorization]),
    unsupported: Object.freeze([...unsupported]),
    preflight: Object.freeze({
      workspaceResolved,
      githubUrl: input.githubUrl,
      task: input.task,
      supervisorModel: input.supervisorModel,
      executorModel: input.executorModel,
      budget: input.budget ? Object.freeze({ ...input.budget }) : undefined,
    }),
  })
}

/** Map a validated user request + trusted task spec into the existing generic TrialTask. */
export function buildTrialTask(input: UserRequestInput, spec: UserCodingTaskSpec, workspaceDir: string): TrialTask {
  const manifest = spec.manifest === undefined ? undefined : validateTrialProjectPaths(spec.manifest, [spec.runnerPath])
  if (manifest !== undefined) need(manifest.length > 0 && manifest.includes(spec.sourcePath), 'USER_PROJECT_SOURCE_REQUIRED')
  const initialFiles = manifest !== undefined
    ? Object.freeze(Object.fromEntries(manifest.map(f => [f, regularBytes(resolve(workspaceDir, f), 65536).toString('utf8')])))
    : undefined
  const initialSource = initialFiles?.[spec.sourcePath] ?? regularBytes(resolve(workspaceDir, spec.sourcePath), 65536).toString('utf8')
  const taskId = `causetrail-user-${createHash('sha256').update(workspaceDir + '|' + input.task).digest('hex').slice(0, 24)}`
  const runId = `${taskId}-r1`
  return Object.freeze({
    taskId, runId, objective: input.task, requirements: [],
    initialSource, sourcePath: spec.sourcePath, runnerPath: spec.runnerPath, runnerSha256: spec.runnerSha256,
    runBudgetMode: 'TOKEN_V2', manifest, initialFiles,
  } satisfies TrialTask)
}

/** START delegates to the installed Guardian entry after matching the reviewed inputs. */
export async function startUserRequest(input: UserRequestInput, spec?: UserCodingTaskSpec, launch?: UserRunLaunch): Promise<StartResult> {
  const prepared = prepareUserRequest(input)
  if (prepared.status !== 'PREPARED') return Object.freeze({ status: 'BLOCKED', code: prepared.code })
  if (!launch) return Object.freeze({ status: 'BLOCKED', code: spec ? 'FORMAL_LAUNCH_AUTHORIZATION_REQUIRED' : 'TASK_SPEC_REQUIRED',
    executionStatus: 'BLOCKED' })
  let started: { taskId: string; runId: string; attemptId: string; evidenceLocation: string } | undefined
  try {
    const localAppData = process.env.LOCALAPPDATA, workspace = prepared.preflight.workspaceResolved
    need(localAppData && workspace && realpathSync(workspace) === workspace && process.platform === 'win32'
      && !process.env.NODE_OPTIONS && !process.env.NODE_PATH && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
    'USER_NATIVE_RUNTIME_REQUIRED')
    const { currentUserIdentity } = await import('./current-user-controller-entry.js')
    const { loadRunInput, loadRunAuthorizationBinding } = await import('./current-user-run-input.js')
    const loaded = loadRunInput({ localAppData, identity: currentUserIdentity, manifestPath: launch.manifestPath,
      manifestSha256: launch.manifestSha256, controllerPackagePath: launch.packagePath, controllerPackageSha256: launch.packageSha256 })
    try {
      const { task, plan } = loaded
      const authorized = loadRunAuthorizationBinding(loaded, launch.bindingPath, launch.bindingSha256)
      const binding = authorized.binding
      loaded.assertGrantFinalized()
      need(task.objective === input.task.trim() && path.isAbsolute(launch.grantDirectory)
        && (input.budget?.tokens === undefined || input.budget.tokens === plan.limits.tokens)
        && (input.budget?.durationMs === undefined || input.budget.durationMs === plan.limits.durationMs)
        && trialWriteSteps(task).every(file => regularBytes(path.join(workspace, file.path), 65536).equals(Buffer.from(file.initial))),
      'USER_LAUNCH_REQUEST_BINDING_REJECTED')
      const { verifyUserGrant, assertUserGrantUnused } = await import('./current-user-grant.js')
      for (const role of ['TASK_START', 'PAID_MODEL_CALL', 'DOCKER_ENVIRONMENT'] as const) {
        assertUserGrantUnused(verifyUserGrant(launch.grantDirectory, role, authorized.scopes[role],
          { dataRoot: plan.dataRoot, identity: currentUserIdentity }), role)
      }
      loaded.assertUnused(); authorized.assertCurrent()
      const child = spawn(path.join(plan.installationRoot, 'node.exe'), [path.join(plan.installationRoot, 'controller.mjs'),
        'run-input-guardian', launch.manifestPath, launch.manifestSha256, launch.packagePath, launch.packageSha256,
        launch.grantDirectory, launch.bindingPath, launch.bindingSha256], { shell: false, stdio: 'inherit', cwd: plan.installationRoot })
      const exit = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject)
        child.once('spawn', () => { started = { taskId: task.taskId, runId: task.runId, attemptId: binding.attemptId,
          evidenceLocation: path.join(binding.sessionDirectory, 'CROSS_DOMAIN_RESULT.json') } })
        child.once('exit', resolve)
      })
      return Object.freeze({ status: 'STARTED', code: exit === 0 ? 'FORMAL_GUARDIAN_EXITED' : 'FORMAL_GUARDIAN_NOT_COMPLETED',
        ...started, executionStatus: exit === 0 ? 'PENDING_INDEPENDENT_E2E_ACCEPTANCE' : 'NOT_COMPLETED' })
    } finally { loaded.close() }
  } catch (error) {
    const code = error instanceof Error && /^USER_[A-Z0-9_]+$/.test(error.message) ? error.message : 'FORMAL_LAUNCH_PREFLIGHT_REJECTED'
    return Object.freeze({ status: started ? 'STARTED' : 'BLOCKED', ...started, code,
      executionStatus: started ? 'SEND_OR_EXECUTION_OUTCOME_UNKNOWN' : 'BLOCKED' })
  }
}

/** Query existing Task/Run/Attempt + Evidence. Only the current unique run is queryable. */
export async function queryUserTask(taskId?: string, runId?: string, attemptId?: string): Promise<Record<string, unknown> | undefined> {
  if (runId && /^[a-f0-9]{32}$/.test(runId) && process.env.LOCALAPPDATA) {
    const data = path.join(process.env.LOCALAPPDATA, 'CauseTrail')
    const run = path.join(data, 'runs', runId), taskFile = path.join(run, 'task.json')
    const attempts = path.join(data, 'config', 'execution-attempts', runId)
    try {
      const files = existsSync(attempts) && realpathSync(attempts) === attempts ? readdirSync(attempts) : []
      const records = files.filter(file => /^[A-Za-z0-9_-]{1,100}\.json$/.test(file)).map(file => {
        const filename = path.join(attempts, file), bytes = regularBytes(filename, 16384), record = JSON.parse(bytes.toString('utf8'))
        return { record, filename, digest: sha(bytes) }
      }).filter(({ record }) => record.schema === 'causetrail.current-user.execution-attempt.v1'
        && record.runId === runId && (!attemptId || attemptId === record.attemptId))
      const task = existsSync(taskFile) ? JSON.parse(regularBytes(taskFile, 1048576).toString('utf8')) : undefined
      if ((!task && records.length === 0) || (task && task.runId !== runId)) return { status: 'NOT_FOUND', runId }
      const actualTask = task?.taskId ?? records[0].record.taskId
      if ((taskId && taskId !== actualTask) || (attemptId && !records.some(({ record }) => record.taskId === actualTask))) {
        return { status: 'NOT_FOUND', taskId, runId, attemptId }
      }
      const filename = path.join(run, 'controller-result.json')
      const result = existsSync(filename) ? JSON.parse(regularBytes(filename, 16777216).toString('utf8')) : undefined
      return { status: 'OBSERVED', taskId: actualTask, runId,
        attempts: records.filter(({ record }) => record.taskId === actualTask).map(({ record, filename, digest }) =>
          ({ attemptId: record.attemptId, attemptRecord: filename, sha256: digest })),
        controllerStatus: result?.result?.status ?? (result?.failure ? 'NOT_COMPLETED' : 'NOT_OBSERVED'),
        ...(result ? { controllerEvidence: filename } : {}) }
    } catch { return { status: 'NOT_VERIFIED', runId } }
  }
  const observation = await queryLiveAProduction()
  if (observation === undefined) return undefined
  const obs = observation as Record<string, unknown>
  if (taskId !== undefined && obs.taskId !== taskId) return { status: 'NOT_FOUND', requestedTaskId: taskId }
  if (runId !== undefined && obs.runId !== runId) return { status: 'NOT_FOUND', requestedRunId: runId }
  return obs
}

export { cancelLiveAProduction as cancelUserRequest }
