import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { ProtectedDockerJointControllerAuthorityState } from './controller-installation.js'
import type { ControllerInstallation } from './controller-installation.js'
import { assertConsumedUserGrant, type VerifiedUserGrant } from './current-user-grant.js'
import type { CURRENT_USER_TOKEN_LIMITS } from './trial-token-contract.js'

export const CURRENT_USER_TRUST = 'OWNER_CONTROLLED_USER_INSTALL_NOT_SAME_SID_TAMPER_RESISTANT' as const
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
export const currentUserPlanSchema = z.object({
  schema: z.literal('causetrail.current-user.run-plan.v1'), trustModel: z.literal(CURRENT_USER_TRUST),
  taskId: id, runId: z.string().regex(/^[a-f0-9]{32}$/), ownerSid: z.string().regex(/^S-1-5-21-\d+-\d+-\d+-1002$/),
  installationRoot: z.string(), dataRoot: z.string(), versionId: id,
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), maximumUses: z.literal(1), automaticRetries: z.literal(0),
  purposes: z.tuple([z.literal('USER_INSTALL_ACCEPT'), z.literal('USER_ADMISSION_FINALIZE'), z.literal('USER_TASK_GRANT_START'),
    z.literal('PAID_SUPERVISOR'), z.literal('PAID_EXECUTOR'), z.literal('INDEPENDENT_VALIDATION_CHECKPOINT_COORDINATOR')]),
  limits: z.object({ tokens: z.literal(221056), supervisorRequests: z.literal(3), executorRequests: z.literal(8), durationMs: z.literal(2700000) }).strict(),
  packageSha256: digest,
}).strict()
export type CurrentUserPlan = z.infer<typeof currentUserPlanSchema>
export type CurrentUserRunPlan = Omit<CurrentUserPlan, 'schema' | 'purposes' | 'limits'> & Readonly<{
  schema: CurrentUserPlan['schema'] | 'causetrail.current-user.run-plan.v2'; purposes: readonly string[]
  limits: Omit<CurrentUserPlan['limits'], 'tokens'> & { tokens: typeof CURRENT_USER_TOKEN_LIMITS[keyof typeof CURRENT_USER_TOKEN_LIMITS] }
}>
export function sha(bytes: string | Buffer) { return createHash('sha256').update(bytes).digest('hex') }
export function need(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
export function regularBytes(filename: string, maximum = 256 * 1024 * 1024): Buffer {
  need(path.isAbsolute(filename) && path.resolve(filename) === filename, 'USER_ABSOLUTE_PATH_REQUIRED')
  let cursor = path.parse(filename).root
  for (const part of path.relative(cursor, filename).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    need(!lstatSync(cursor).isSymbolicLink(), 'USER_REPARSE_PATH_REJECTED')
  }
  const before = lstatSync(filename)
  need(before.isFile() && before.nlink === 1 && before.size <= maximum && realpathSync(filename) === filename, 'USER_REGULAR_FILE_REQUIRED')
  const bytes = readFileSync(filename), after = lstatSync(filename)
  need(bytes.length === before.size && before.ino === after.ino && before.dev === after.dev && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs && after.nlink === 1, 'USER_FILE_CHANGED_STOP')
  return bytes
}
export function writeNew(filename: string, value: string | Buffer) {
  const handle = openSync(filename, 'wx')
  try { writeFileSync(handle, value); fsyncSync(handle) } finally { closeSync(handle) }
}
export function parseCurrentUserPlan(value: unknown, localAppData: string, sid: string, now = Date.now()) {
  const plan = currentUserPlanSchema.parse(value)
  need(plan.ownerSid === sid && Date.parse(plan.issuedAt) <= now && now < Date.parse(plan.expiresAt)
    && Date.parse(plan.expiresAt) - Date.parse(plan.issuedAt) <= 8 * 3600000, 'USER_PLAN_IDENTITY_OR_WINDOW_REJECTED')
  need(plan.installationRoot === path.join(localAppData, 'Programs', 'CauseTrail', 'versions', plan.versionId)
    && plan.dataRoot === path.join(localAppData, 'CauseTrail'), 'USER_INSTALLATION_PATH_REJECTED')
  return plan
}
type InstallationState = Readonly<{ installationDigest: string; installationRoot: string; inventory: ControllerInstallation;
  runInputBinding?: Readonly<{ manifestSha256: string; planSha256: string; packageSha256: string; attemptId: string;
    launchBindingSha256: string; grantIds: Readonly<{ task: string; docker: string; paid: string }> }> }>
export type CurrentUserInstallationAuthority = Readonly<{ kind: 'CURRENT_USER_INSTALLATION_AUTHORITY'; assertCurrent: () => void }>
const installations = new WeakMap<CurrentUserInstallationAuthority, InstallationState>()
export function createCurrentUserInstallationAuthority(state: InstallationState, assertCurrent: () => void): CurrentUserInstallationAuthority {
  assertCurrent()
  need(state.inventory.root === state.installationRoot && sha256Canonical(state.inventory) === state.installationDigest, 'USER_INSTALLATION_DIGEST_REJECTED')
  const capability = Object.freeze({ kind: 'CURRENT_USER_INSTALLATION_AUTHORITY' as const, assertCurrent })
  installations.set(capability, structuredClone(state)); return capability
}
export function readCurrentUserInstallation(value: CurrentUserInstallationAuthority) {
  need(installations.has(value), 'USER_INSTALLATION_CAPABILITY_REQUIRED'); value.assertCurrent()
  return structuredClone(installations.get(value)!)
}
export function assertCurrentUserRunClaim(installation: CurrentUserInstallationAuthority, plan: CurrentUserRunPlan, taskDigest: string) {
  const installed = readCurrentUserInstallation(installation)
  need(installed.installationRoot === plan.installationRoot && Date.parse(plan.expiresAt) > Date.now(), 'USER_RUN_INSTALLATION_OR_WINDOW_REJECTED')
  const claim = JSON.parse(regularBytes(path.join(plan.dataRoot, 'config', 'claims', plan.runId + '.json'), 16384).toString('utf8'))
  if (plan.schema === 'causetrail.current-user.run-plan.v2') {
    const binding = installed.runInputBinding
    need(binding && claim.schema === 'causetrail.current-user.run-input-claim.v2' && claim.state === 'ATTEMPTED_NO_RETRY'
      && claim.manifestSha256 === binding.manifestSha256 && claim.planSha256 === binding.planSha256
      && claim.packageSha256 === binding.packageSha256 && claim.packageSha256 === plan.packageSha256
      && claim.planDigest === sha256Canonical(plan) && claim.taskDigest === taskDigest && claim.ownerSid === plan.ownerSid
      && claim.pid === process.pid && claim.attemptId === binding.attemptId && claim.launchBindingSha256 === binding.launchBindingSha256
      && claim.task?.grantId === binding.grantIds.task && claim.docker?.grantId === binding.grantIds.docker
      && claim.paid?.grantId === binding.grantIds.paid,
    'USER_RUN_INPUT_CLAIM_REQUIRED')
    return
  }
  need(claim.schema === 'causetrail.current-user.owner-claim.v1' && claim.state === 'ATTEMPTED_NO_RETRY'
    && claim.planDigest === sha256Canonical(plan) && claim.taskDigest === taskDigest && claim.ownerSid === plan.ownerSid
    && claim.packageSha256 === plan.packageSha256 && claim.confirmation === `AUTHORIZE_USER_E2E ${claim.planSha256} ${plan.packageSha256}`,
  'USER_OWNER_CLAIM_REQUIRED')
}
export type CurrentUserExecutionState = Readonly<Pick<ProtectedDockerJointControllerAuthorityState,
  'taskId' | 'runId' | 'authorizationId' | 'requestDigest' | 'installationDigest' | 'installationRoot' | 'runGrantDigest'
  | 'workerDeployment' | 'workerDeploymentDigest' | 'sandbox' | 'testManifestDigest' | 'validatorAssetManifest'
  | 'validatorAssetManifestDigest' | 'expiresAt'>> & Readonly<{ trustModel: typeof CURRENT_USER_TRUST; workerAssetInventoryDigest: string }>
export type CurrentUserExecutionAuthority = Readonly<{ kind: 'CURRENT_USER_EXECUTION_AUTHORITY'; assertCurrent: () => void }>
const executions = new WeakMap<CurrentUserExecutionAuthority, CurrentUserExecutionState>()
/** Control-plane only. Same-SID host code is explicitly trusted in this mode.
 * Never pass this capability, its factory or private signing material to a Worker. */
export function createCurrentUserExecutionAuthority(state: CurrentUserExecutionState, assertCurrent: () => void,
  docker: VerifiedUserGrant): CurrentUserExecutionAuthority {
  const assertDocker = () => {
    assertCurrent()
    assertConsumedUserGrant(docker, 'DOCKER_ENVIRONMENT', { taskId: state.taskId, runId: state.runId,
      installationDigest: state.installationDigest, installationRoot: state.installationRoot, workerDeploymentDigest: state.workerDeploymentDigest })
  }
  assertDocker()
  need(state.trustModel === CURRENT_USER_TRUST && Date.parse(state.expiresAt) > Date.now(), 'USER_EXECUTION_TRUST_REJECTED')
  need(state.validatorAssetManifestDigest === sha256Canonical(state.validatorAssetManifest)
    && state.workerAssetInventoryDigest === state.workerDeployment.validatorAssets?.manifestDigest
    && sha256Canonical(state.validatorAssetManifest.files) === sha256Canonical(state.workerDeployment.validatorAssets.files),
  'USER_ASSET_INVENTORY_BINDING_REJECTED')
  const capability = Object.freeze({ kind: 'CURRENT_USER_EXECUTION_AUTHORITY' as const, assertCurrent: assertDocker })
  executions.set(capability, structuredClone(state)); return capability
}
export function readCurrentUserExecution(value: CurrentUserExecutionAuthority) {
  need(executions.has(value), 'USER_EXECUTION_CAPABILITY_REQUIRED'); value.assertCurrent()
  return structuredClone(executions.get(value)!)
}
