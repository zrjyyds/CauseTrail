import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { TTL_REQUIREMENTS, TTL_STARTER, TTL_DEFECTIVE_STARTER, createTTLRunner } from './real-model-coding-trial-task.js'
import { TRIAL_LIMITS } from './trial-limits.js'
import type { TrialTask } from './real-model-coding-trial-v1.js'
import type { FormalTrialGrant } from './trial-live-consent.js'
import { FORMAL_TOKEN_LIMITS, isTokenTrialGrant, tokenLimitsSchema, type TokenTrialGrant } from './trial-token-contract.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { DOCKER_JOINT_E2E_PURPOSE } from './coding-authorization-v2.js'
import { CONFIRMED_TRIAL_PROVIDERS } from './trial-provider-endpoints.js'
import { TTL_DOCKER_CAPABILITY_REQUIREMENTS } from './ttl-docker-capability-contract.js'

export const FORMAL_FEE_AUTHORITY = 'S-1-5-21-4275230604-61085315-700931950-1032'
export const HISTORICAL_TEST_RUN = '7c9a2d4e8b1f4c6a9d3e5f7081b2c4d6'

/** A frozen task proposal, not a Run grant, installation proof or live entry. */
export function prepareDockerJointTTLTask(options: Readonly<{
  runId: string; runRoot: string; testManifestDigest: string; runnerSha256: string
  limits?: TokenTrialGrant['limits']
}>) {
  if (!/^[a-f0-9]{32}$/.test(options.runId) || options.runId === HISTORICAL_TEST_RUN
    || !path.isAbsolute(options.runRoot) || path.resolve(options.runRoot) !== options.runRoot
    || !/^[a-f0-9]{64}$/.test(options.testManifestDigest) || !/^[a-f0-9]{64}$/.test(options.runnerSha256)) {
    throw new Error('DOCKER_JOINT_TTL_TASK_SCOPE_REJECTED')
  }
  const limits = Object.freeze(tokenLimitsSchema.parse(options.limits ?? { maxRunTokens: 40192, maxSupervisorRequests: 1, maxExecutorRequests: 1,
    maxOutputTokensPerRequest: 4096, maxAutomaticRetries: 0 as const, maxModelRequestDurationMs: 150000,
    maxRunDurationMs: 900000, maxToolExecutionDurationMs: 30000, maxValidatorDurationMs: 300000, warningThreshold: 0.8 }))
  if (limits.maxOutputTokensPerRequest !== TRIAL_LIMITS.maxOutputTokens) throw new Error('DOCKER_JOINT_TTL_OUTPUT_LIMIT_REJECTED')
  const task: TrialTask = Object.freeze({ taskId: 'CAUSETRAIL_DOCKER_JOINT_' + options.runId, runId: options.runId,
    objective: 'Repair TTLCache exact-expiry behavior while preserving all existing behavior; independent Docker validation and Checkpoint acceptance are required.',
    requirements: [...TTL_REQUIREMENTS, ...TTL_DOCKER_CAPABILITY_REQUIREMENTS], initialSource: TTL_DEFECTIVE_STARTER,
    sourcePath: path.join(options.runRoot, 'workspace/src/ttl-cache.ts'),
    runnerPath: path.join(options.runRoot, 'workspace/check.mjs'), runnerSha256: options.runnerSha256,
    modelTimeoutMs: limits.maxModelRequestDurationMs, network: { mode: 'DIRECT' as const }, runBudgetMode: 'TOKEN_V2' })
  const roles = Object.freeze(Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => {
    const provider = CONFIRMED_TRIAL_PROVIDERS[role]
    return [role, Object.freeze({ providerId: provider.providerId, model: provider.model,
      endpoint: provider.allowedEndpoint, protocol: provider.protocol, credentialRef: provider.credentialRef,
      maxRequests: role === 'SUPERVISOR' ? limits.maxSupervisorRequests : limits.maxExecutorRequests,
      maxInputTokens: 16000, maxOutputTokens: limits.maxOutputTokensPerRequest,
      minimumContextWindowTokens: 20096, usageFormat: 'REQUIRES_CURRENT_ROLE_CAPABILITY_REVIEW',
      remoteCapability: 'NOT_VERIFIED', credentialReadiness: 'NOT_CHECKED', paidCallsAuthorized: false })]
  })))
  return Object.freeze({ protocol: DOCKER_JOINT_E2E_PURPOSE, task, taskDigest: sha256Canonical(task),
    initialSourceSha256: createHash('sha256').update(TTL_DEFECTIVE_STARTER).digest('hex'),
    testManifestDigest: options.testManifestDigest,
    attempts: Object.freeze({ A: options.runId + '-attempt-A', B: options.runId + '-attempt-B' }),
    limits, roles, baselineEvidence: 'REQUIRED_ACTUAL_TRUSTED_DOCKER_FAILURE_NOT_YET_EXECUTED' as const,
    installationAuthority: 'REQUIRED' as const, protectedClaim: 'REQUIRED' as const,
    signature: null, issuedAt: null, expiresAt: null, status: 'TASK_PROPOSAL_NOT_AUTHORIZED' as const,
    formalAcceptance: 'NOT_VERIFIED' as const })
}
export function formalLiveIdentity(runId: string) {
  if (!/^[a-f0-9]{32}$/.test(runId) || runId === HISTORICAL_TEST_RUN) throw new Error('TRIAL_FORMAL_NEW_RUN_REQUIRED')
  const versionRoot = path.win32.join('C:/Program Files/MiniCodeJointController/versions', 'joint-live-' + runId)
  return { runId, taskId: 'CAUSETRAIL_JOINT_LIVE_' + runId, versionRoot,
    sessionRoot: path.win32.join(versionRoot, 'control', runId, 'session') }
}

/** Ordinary migration preparation. Installation identity is stable across Runs;
 * this function does not approve an installation or authorize any execution. */
export function reusableControllerRunIdentity(options: Readonly<{
  versionId: string; installationRoot: string; installationDigest: string; runId: string; runRoot: string
}>) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(options.versionId) || !/^[a-f0-9]{64}$/.test(options.installationDigest)
    || !/^[a-f0-9]{32}$/.test(options.runId) || options.runId === HISTORICAL_TEST_RUN
    || !path.win32.isAbsolute(options.installationRoot) || path.win32.normalize(options.installationRoot) !== options.installationRoot
    || !path.win32.isAbsolute(options.runRoot) || path.win32.normalize(options.runRoot) !== options.runRoot) {
    throw new Error('TRIAL_DAILY_IDENTITY_REJECTED')
  }
  const expectedRoot = path.win32.join('C:/Program Files/MiniCodeJointController/versions', 'controller-' + options.versionId)
  const overlaps = (left: string, right: string) => {
    const relative = path.win32.relative(left, right)
    return !relative || (!path.win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\'))
  }
  if (options.installationRoot !== expectedRoot || overlaps(options.installationRoot, options.runRoot)
    || overlaps(options.runRoot, options.installationRoot)) throw new Error('TRIAL_DAILY_INSTALLATION_RUN_OVERLAP')
  return Object.freeze({ runId: options.runId, taskId: 'CAUSETRAIL_DAILY_' + options.runId,
    versionId: options.versionId, installationDigest: options.installationDigest,
    versionRoot: options.installationRoot, sessionRoot: options.runRoot, maximumRuns: 1 as const,
    installationTrust: 'NOT_VERIFIED' as const, formalAcceptance: 'NOT_VERIFIED' as const })
}

export function reusableControllerTask(options: Parameters<typeof reusableControllerRunIdentity>[0],
  limits: TokenTrialGrant['limits'] = FORMAL_TOKEN_LIMITS) {
  const identity = reusableControllerRunIdentity(options)
  const runner = createTTLRunner(pathToFileURL(path.win32.join(identity.versionRoot, 'code/runtime/ttl-compiler.mjs')).href, true)
  const task: TrialTask = { taskId: identity.taskId, runId: identity.runId,
    objective: 'Implement TTLCache; independent trusted tests and acceptance are required.',
    requirements: [...TTL_REQUIREMENTS], initialSource: TTL_STARTER,
    sourcePath: path.win32.join(identity.sessionRoot, 'workspace/src/ttl-cache.ts'),
    runnerPath: path.win32.join(identity.sessionRoot, 'workspace/check.mjs'),
    runnerSha256: createHash('sha256').update(runner).digest('hex'),
    modelTimeoutMs: limits.maxModelRequestDurationMs, network: { mode: 'DIRECT' }, runBudgetMode: 'TOKEN_V2' }
  return Object.freeze({ identity, task: Object.freeze(task), runner,
    target: 'WINDOWS_VALIDATOR_TEST_DEFINITION_ONLY' as const,
    dockerRunnerCompatibility: 'NOT_VERIFIED' as const,
    blockers: Object.freeze(['TRUSTED_LINUX_TEST_RUNTIME_NOT_DEPLOYED'] as const),
    evidenceType: 'ORDINARY_SOURCE_OFFLINE_CONTRACT_ONLY' as const })
}

// A new task, not a relabelled TEST_ONLY candidate. No expected model answer.
export function formalLiveTask(runId: string, limits: TokenTrialGrant['limits'] | null = FORMAL_TOKEN_LIMITS): TrialTask {
  const identity = formalLiveIdentity(runId)
  const runner = createTTLRunner(pathToFileURL(path.win32.join(identity.versionRoot, 'code/runtime/ttl-compiler.mjs')).href, true)
  return { taskId: identity.taskId, runId, objective: 'Implement TTLCache with the specified interface; independently validate the approved code in Windows.',
    requirements: [...TTL_REQUIREMENTS], initialSource: TTL_STARTER,
    sourcePath: path.win32.join(identity.sessionRoot, 'workspace/src/ttl-cache.ts'),
    runnerPath: path.win32.join(identity.sessionRoot, 'workspace/check.mjs'),
    runnerSha256: createHash('sha256').update(runner).digest('hex'),
    modelTimeoutMs: limits?.maxModelRequestDurationMs ?? TRIAL_LIMITS.timeoutMs, network: { mode: 'DIRECT' },
    ...(limits ? { runBudgetMode: 'TOKEN_V2' as const } : {}) }
}

export function assertFormalLiveBindings(task: TrialTask, root: string, grant: FormalTrialGrant) {
  const identity = formalLiveIdentity(task.runId)
  const tokenMode = isTokenTrialGrant(grant)
  if (root !== identity.versionRoot || sha256Canonical(task) !== sha256Canonical(formalLiveTask(task.runId, tokenMode ? grant.limits : null))
    || grant.authorityId !== FORMAL_FEE_AUTHORITY) throw new Error('TRIAL_FORMAL_SCOPE_REJECTED')
  if (tokenMode) return
  if (grant.maxRequests !== 2 || grant.maxTokens !== 40192) throw new Error('TRIAL_FORMAL_SCOPE_REJECTED')
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const entry = grant.roles[role], billing = entry.billing
    // Current adapters request this exact output limit. A smaller quote must
    // fail before native preparation or either model request.
    if (billing.reviewedBy !== FORMAL_FEE_AUTHORITY || billing.outputTokenCeiling !== TRIAL_LIMITS.maxOutputTokens
      || billing.inputTokenCeiling !== 16000 || entry.maxWireBytes !== 32000 || entry.maxInputTokens !== 16000
      || entry.maxOutputTokens !== TRIAL_LIMITS.maxOutputTokens) throw new Error('TRIAL_FORMAL_BILLING_REVIEW_REQUIRED')
  }
}
