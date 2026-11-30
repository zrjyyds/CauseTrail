import { lstat, realpath, writeFile } from 'node:fs/promises'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { z } from 'zod'
import { singleUserPowerShellProcessArgs } from './single-user-authority-v2.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { inspectControllerInstallation, inspectControllerRunBinding, inspectControllerRunContract,
  prepareControllerProtectedRunStateRequest,
  type ControllerInstallation, type ControllerRunBinding, type ControllerRunContract } from './controller-installation.js'
import { parseTokenTrialGrant, type TokenTrialGrant } from './trial-token-contract.js'
import { readJointDeploymentProof, type JointDeploymentProof } from './trial-joint-readiness.js'
import type { TrialConfiguration, TrialTask } from './real-model-coding-trial-v1.js'
import { isCodingV2Admission, type CodingV2Admission } from './coding-authorization-v2.js'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const name = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
const evidenceSchema = z.object({ reviewApprovalDigest: digest, maintenanceGrantDigest: digest,
  dispatchDigest: digest, independentReadbackDigest: digest, accessPolicyDigest: digest,
  integrityDigest: digest, moduleGraphDigest: digest }).strict()
const recordSchema = z.object({ protocol: z.literal('causetrail-controller-installation-record-v1'),
  versionId: name, root: z.string(), installationDigest: digest, filesDigest: digest,
  evidence: evidenceSchema }).strict()
const roleSchema = z.object({ agentId: name, providerId: z.string().min(1), model: z.string().min(1),
  endpoint: z.string().url() }).strict()
const sandboxSchema = z.object({ backend: z.literal('linux-docker'), imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  configurationDigest: digest }).strict()
const validatorSchema = z.object({ testDefinitionDigest: digest, executionPolicyDigest: digest,
  acceptanceRuleDigest: digest }).strict()
const pathsSchema = z.object({ workspaceRoot: z.string(), evidenceRoot: z.string(), logsRoot: z.string(),
  stateRoot: z.string() }).strict()
const securitySchema = z.object({ protocol: z.literal('causetrail-controller-run-security-v1'),
  bindingDigest: digest, providerConfigurationDigest: digest,
  agents: z.object({ SUPERVISOR: roleSchema, EXECUTOR: roleSchema }).strict(),
  tokenGrantDigest: digest, budgetDigest: digest, issuedAt: z.string().datetime(), expiresAt: z.string().datetime(),
  toolPolicyDigest: digest, sandbox: sandboxSchema, validator: validatorSchema, paths: pathsSchema }).strict()

export type ControllerInstallationRecord = Readonly<z.infer<typeof recordSchema>>
export type ControllerRunSecurityScope = Readonly<z.infer<typeof securitySchema>>
type RunScopeInputs = Readonly<{
  binding: ControllerRunBinding; task: TrialTask; tokenGrant: TokenTrialGrant; providerConfiguration: TrialConfiguration
  agents: Readonly<Record<'SUPERVISOR' | 'EXECUTOR', string>>; toolPolicy: unknown
  sandbox: ControllerRunSecurityScope['sandbox']; validator: ControllerRunSecurityScope['validator']
  paths: ControllerRunSecurityScope['paths']; now?: number
}>
export type ControllerRunSecurityInputs = Pick<RunScopeInputs, 'agents' | 'sandbox' | 'validator' | 'paths'>

export const DAILY_CONTROLLER_SID = 'S-1-5-21-4275230604-61085315-700931950-1001' as const
const legacyDailyWindowsIdentitySchema = z.object({ sid: z.literal(DAILY_CONTROLLER_SID), elevated: z.literal(false),
  integrity: z.literal('S-1-16-8192') }).strict()
const singleUserDailyIdentitySchema = z.object({ sid: z.string().regex(/^S-1-5-21-(\d+-){3}\d+$/), elevated: z.literal(false),
  integrity: z.literal('S-1-16-8192'), identityProfile: z.literal('SINGLE_USER_PROTECTED_AUTHORITY_V2'),
  identityDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
const dailyWindowsIdentitySchema = z.union([legacyDailyWindowsIdentitySchema, singleUserDailyIdentitySchema])
const dailyRuntimeSchema = z.object({ protocol: z.literal('causetrail-daily-controller-runtime-v1'),
  windows: dailyWindowsIdentitySchema,
  dockerAccess: z.literal('USER_SOCKET'), workerDeploymentDigest: digest, claimsRoot: z.string(),
  validatorAcceptanceScope: z.literal('INDEPENDENT_TEST_EXECUTION_REQUIRED') }).strict()
export type ControllerDailyRuntime = Readonly<z.infer<typeof dailyRuntimeSchema>>
export type ControllerDailyRunPreparation = Readonly<{ kind: 'DAILY_CONTROLLER_RUN_PREPARATION' }>
export type ControllerDailyRunSession = Readonly<{
  kind: 'DAILY_CONTROLLER_RUN_SESSION'; assertCurrent: () => void; beforeCreate: () => Promise<void>; beforeDispatch: () => void
}>
type RunPreparation = Parameters<typeof inspectControllerRunPreparation>[0]
type DailyPreparationState = { options: RunPreparation; runtime: ControllerDailyRuntime; runtimeDigest: string }
const dailyPreparations = new WeakMap<ControllerDailyRunPreparation, DailyPreparationState>()
const dailySessions = new WeakMap<ControllerDailyRunSession, Readonly<{
  taskId: string; runId: string; installationDigest: string; securityScopeDigest: string; runtimeDigest: string
  authorizationId: string; requestDigest: string; tokenGrantDigest: string; grantId: string; claimPath: string; workerDeploymentDigest: string
  maximumUses: 1; evidenceType: 'ORDINARY_SOURCE_OFFLINE_CONTRACT_ONLY'; formalAcceptance: 'NOT_VERIFIED'; liveEnabled: false
}>>()

/** The child inherits this Windows process token. This is an actual local
 * identity check, not installation authority or Task/Run authorization. */
export function readDailyControllerProcessIdentity(): ControllerDailyRuntime['windows'] {
  if (process.platform !== 'win32') throw new Error('CONTROLLER_DAILY_WINDOWS_PROCESS_REQUIRED')
  const probe = `$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$principal=[Security.Principal.WindowsPrincipal]::new($identity)
$groups=& 'C:\\Windows\\System32\\whoami.exe' /groups /fo csv /nh
if($LASTEXITCODE -ne 0){throw 'DAILY_CONTROLLER_TOKEN_GROUPS_REJECTED'}
$labels=@([regex]::Matches(($groups -join '\\n'),'S-1-16-[0-9]+')|ForEach-Object Value|Select-Object -Unique)
if($labels.Count -ne 1){throw 'DAILY_CONTROLLER_INTEGRITY_REQUIRED'}
$value=@{sid=$identity.User.Value;elevated=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);integrity=$labels[0]}
if(Test-Path -LiteralPath 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1\\single-user-v2-plan.json'){
Import-Module -Name 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1\\CauseTrail.Maintenance.psm1'
$profile=Get-CauseTrailSingleUserIdentityV2
if($profile.profile.dailySid -cne $value.sid){throw 'V2_DAILY_TOKEN_PROFILE_MISMATCH'}
$value.identityProfile='SINGLE_USER_PROTECTED_AUTHORITY_V2';$value.identityDigest=$profile.digest
}
[Console]::Out.Write(($value|ConvertTo-Json -Compress))`
  const raw = execFileSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    [...singleUserPowerShellProcessArgs(), '-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(probe, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'pipe'],
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' } })
  return freeze(dailyWindowsIdentitySchema.parse(JSON.parse(raw)))
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}

/** Evidence references are inventory data. Only the protected maintenance path can establish their authority. */
export async function createControllerInstallationRecord(options: Readonly<{
  installation: ControllerInstallation; installationDigest: string; evidence: ControllerInstallationRecord['evidence']
}>): Promise<ControllerInstallationRecord> {
  await inspectControllerInstallation(options.installation, options.installationDigest)
  return freeze(recordSchema.parse({ protocol: 'causetrail-controller-installation-record-v1',
    versionId: options.installation.versionId, root: options.installation.root, installationDigest: options.installationDigest,
    filesDigest: sha256Canonical(options.installation.files), evidence: options.evidence }))
}

export function createControllerRunSecurityScope(options: RunScopeInputs): ControllerRunSecurityScope {
  const grant = parseTokenTrialGrant(options.tokenGrant, options.task, options.now)
  if (options.binding.taskId !== options.task.taskId || options.binding.runId !== options.task.runId
    || options.binding.taskDigest !== sha256Canonical(options.task)) throw new Error('CONTROLLER_SECURITY_TASK_REJECTED')
  const roles = {} as ControllerRunSecurityScope['agents']
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const provider = options.providerConfiguration[role], granted = grant.roles[role]
    if (provider.providerId !== granted.providerId || provider.model !== granted.model
      || provider.allowedEndpoint !== granted.endpoint) throw new Error('CONTROLLER_SECURITY_PROVIDER_REJECTED')
    roles[role] = { agentId: options.agents[role], providerId: granted.providerId,
      model: granted.model, endpoint: granted.endpoint }
  }
  return freeze(securitySchema.parse({ protocol: 'causetrail-controller-run-security-v1',
    bindingDigest: sha256Canonical(options.binding), providerConfigurationDigest: sha256Canonical(options.providerConfiguration),
    agents: roles, tokenGrantDigest: sha256Canonical(grant), budgetDigest: sha256Canonical(grant.limits),
    issuedAt: grant.issuedAt, expiresAt: grant.expiresAt, toolPolicyDigest: sha256Canonical(options.toolPolicy),
    sandbox: options.sandbox, validator: options.validator, paths: options.paths }))
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

async function inspectDirectory(directory: string): Promise<void> {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw new Error('CONTROLLER_SECURITY_ABSOLUTE_PATH_REQUIRED')
  let cursor = path.parse(directory).root
  for (const part of path.relative(cursor, directory).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    const stat = await lstat(cursor)
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(cursor) !== cursor) {
      throw new Error('CONTROLLER_SECURITY_DIRECTORY_REJECTED')
    }
  }
}

async function inspectRunDirectories(scope: ControllerRunSecurityScope, binding: ControllerRunBinding,
  installation: ControllerInstallation, existingRuns: readonly ControllerRunBinding[]): Promise<void> {
  const directories = Object.values(scope.paths)
  for (const run of existingRuns) await inspectDirectory(run.runRoot)
  for (const directory of directories) {
    await inspectDirectory(directory)
    if (directory === binding.runRoot || !inside(binding.runRoot, directory)
      || inside(installation.root, directory) || inside(directory, installation.root)
      || existingRuns.some(run => inside(run.runRoot, directory) || inside(directory, run.runRoot))) {
      throw new Error('CONTROLLER_SECURITY_PATH_SCOPE_REJECTED')
    }
  }
  for (let index = 0; index < directories.length; index++) {
    if (directories.slice(index + 1).some(other => inside(directories[index], other) || inside(other, directories[index]))) {
      throw new Error('CONTROLLER_SECURITY_PATH_OVERLAP')
    }
  }
}

export const CONTROLLER_REUSE_MIGRATION_REQUIREMENTS = freeze([
  { source: 'trial-joint-readiness.ts; trial-formal-live.ts',
    fields: 'assets Task/Run/taskDigest/runner pins; joint-authorization sessionRoot/feeGrant/maximumRuns; runId-derived versionRoot',
    required: 'Separate stable installation pins and protected independent ReadBack from each new Run authorization.' },
  { source: 'CauseTrail.Maintenance.psm1; invoke-causetrail-maintenance.ps1',
    fields: 'Policy taskId/runId/target; RSA request scope; review/build/manifest/jointAuthorization digests; claim/dispatch/readback',
    required: 'New independently reviewed installation maintenance contract and per-Run grant scope; preserve old signed requests and consumed claims.' },
  { source: 'controller-reuse-readiness.ts; protected Controller launcher',
    fields: 'installation record evidence provenance; current permission/integrity/module graph; Sandbox/Validator/Evidence readiness',
    required: 'Protected current authority adapter and fresh effective-access ReadBack; ordinary JSON or caller booleans cannot mint LIVE capability.' },
] as const)

/** Validates ordinary preparation only. This result never constitutes installation trust or Sandbox acceptance. */
export async function inspectControllerRunPreparation(options: Readonly<{
  installation: ControllerInstallation; installationDigest: string; record: ControllerInstallationRecord; recordDigest: string
  binding: ControllerRunBinding; contract: ControllerRunContract; task: TrialTask; existingRuns: readonly ControllerRunBinding[]
  authorization: unknown; tokenGrant: TokenTrialGrant; policy: unknown; securityScope: ControllerRunSecurityScope
  securityScopeDigest: string; providerConfiguration: TrialConfiguration; observedSecurity: ControllerRunSecurityInputs; now?: number
}>) {
  const record = recordSchema.parse(options.record), scope = securitySchema.parse(options.securityScope)
  if (sha256Canonical(record) !== digest.parse(options.recordDigest)
    || record.installationDigest !== options.installationDigest || record.root !== options.installation.root
    || record.versionId !== options.installation.versionId || record.filesDigest !== sha256Canonical(options.installation.files)) {
    throw new Error('CONTROLLER_INSTALLATION_RECORD_REJECTED')
  }
  await inspectControllerRunBinding(options)
  inspectControllerRunContract(options.contract, options.binding, { authorization: options.authorization,
    tokenGrant: options.tokenGrant, policy: options.policy })
  const observed = createControllerRunSecurityScope({ ...options, ...options.observedSecurity,
    toolPolicy: options.policy })
  if (sha256Canonical(scope) !== digest.parse(options.securityScopeDigest) || sha256Canonical(scope) !== sha256Canonical(observed)) {
    throw new Error('CONTROLLER_RUN_SECURITY_SCOPE_REJECTED')
  }
  for (const file of [options.task.sourcePath, options.task.runnerPath]) {
    if (!path.isAbsolute(file) || path.resolve(file) !== file || file === scope.paths.workspaceRoot
      || !inside(scope.paths.workspaceRoot, file)) throw new Error('CONTROLLER_SECURITY_WORKSPACE_REJECTED')
  }
  await inspectRunDirectories(scope, options.binding, options.installation, options.existingRuns)
  return freeze({ status: 'CONTROLLER_PREPARATION_CONTENT_VERIFIED' as const,
    evidenceType: 'ORDINARY_SOURCE_OFFLINE_CONTRACT_ONLY' as const, installationDigest: options.installationDigest,
    securityScopeDigest: options.securityScopeDigest, installationTrust: 'NOT_VERIFIED' as const,
    currentPermissions: 'NOT_VERIFIED' as const, sandboxAcceptance: 'NOT_VERIFIED' as const,
    validatorExecution: 'NOT_VERIFIED' as const, formalAcceptance: 'NOT_VERIFIED' as const, liveEnabled: false as const,
    migration: 'REQUIRES_APPROVAL' as const })
}

/** New daily identity contract, separate from the legacy SID1035 deployment.
 * Runtime observations here are ordinary preparation data, never OS attestation. */
export async function prepareDailyControllerRun(options: RunPreparation & Readonly<{
  runtime: ControllerDailyRuntime
}>): Promise<ControllerDailyRunPreparation> {
  const snapshot = structuredClone(options)
  const runtime = dailyRuntimeSchema.parse(snapshot.runtime)
  await inspectControllerRunPreparation(snapshot)
  await inspectDirectory(runtime.claimsRoot)
  if (inside(snapshot.installation.root, runtime.claimsRoot) || inside(runtime.claimsRoot, snapshot.installation.root)
    || [snapshot.binding, ...snapshot.existingRuns].some(run =>
      inside(run.runRoot, runtime.claimsRoot) || inside(runtime.claimsRoot, run.runRoot))) {
    throw new Error('CONTROLLER_DAILY_CLAIMS_SCOPE_REJECTED')
  }
  const preparation = Object.freeze({ kind: 'DAILY_CONTROLLER_RUN_PREPARATION' as const })
  dailyPreparations.set(preparation, { options: freeze(snapshot), runtime: freeze(runtime), runtimeDigest: sha256Canonical(runtime) })
  return preparation
}

/** Binds a protected-state request to the actual in-process Admission and daily
 * preparation. It does not serialize that authority across processes or write
 * an admin-only claim; the installed protected consumer must still verify it. */
export async function prepareDailyControllerProtectedRunRequest(options: Readonly<{
  preparation: ControllerDailyRunPreparation; admission: CodingV2Admission
}>) {
  const prepared = options.preparation && dailyPreparations.get(options.preparation)
  if (!prepared || !isCodingV2Admission(options.admission)) throw new Error('CONTROLLER_DAILY_CAPABILITY_REQUIRED')
  const { admission } = options, state = prepared.options
  const current = () => {
    admission.assertCurrent()
    parseTokenTrialGrant(state.tokenGrant, state.task)
    const scope = admission.request.scope
    if (scope.taskId !== state.task.taskId || scope.runId !== state.task.runId
      || scope.workspace.root !== state.securityScope.paths.workspaceRoot
      || scope.command.runnerSha256 !== state.task.runnerSha256) {
      throw new Error('CONTROLLER_DAILY_ADMISSION_SCOPE_REJECTED')
    }
  }
  current()
  await inspectControllerRunPreparation({ ...state, now: Date.now() })
  admission.assertDispatchLease()
  current()
  const authorizationId = admission.readState().authorizationId
  if (!authorizationId) throw new Error('CONTROLLER_DAILY_AUTHORIZATION_REQUIRED')
  return prepareControllerProtectedRunStateRequest({ binding: state.binding, contract: state.contract,
    request: { grantId: state.tokenGrant.grantId, authorizationId,
      independentReadbackDigest: state.record.evidence.independentReadbackDigest,
      securityScopeDigest: state.securityScopeDigest, runtimeDigest: prepared.runtimeDigest,
      workerDeploymentDigest: prepared.runtime.workerDeploymentDigest, requestDigest: admission.request.digest,
      issuedAt: new Date(Math.max(Date.parse(state.tokenGrant.issuedAt), Date.parse(admission.request.createdAt))).toISOString(),
      expiresAt: new Date(Math.min(Date.parse(state.tokenGrant.expiresAt), Date.parse(admission.request.expiresAt))).toISOString() } })
}

/** A durable single-Run claim reuses the existing signed Admission. The shared
 * claimsRoot belongs to a future protected deployment; ordinary files cannot
 * establish that authority. Deleting this TEST_ONLY ledger is not a replay defense. */
export async function claimDailyControllerRun(options: Readonly<{
  preparation: ControllerDailyRunPreparation; admission: CodingV2Admission
}>): Promise<ControllerDailyRunSession> {
  const prepared = options.preparation && dailyPreparations.get(options.preparation)
  if (!prepared || !isCodingV2Admission(options.admission)) throw new Error('CONTROLLER_DAILY_CAPABILITY_REQUIRED')
  const { admission } = options, state = prepared.options
  const current = () => {
    admission.assertCurrent()
    parseTokenTrialGrant(state.tokenGrant, state.task)
    const scope = admission.request.scope
    if (scope.taskId !== state.task.taskId || scope.runId !== state.task.runId
      || scope.workspace.root !== state.securityScope.paths.workspaceRoot
      || scope.command.runnerSha256 !== state.task.runnerSha256) {
      throw new Error('CONTROLLER_DAILY_ADMISSION_SCOPE_REJECTED')
    }
  }
  current()
  // Content and current Run scope are read again immediately before consuming.
  await inspectControllerRunPreparation({ ...state, now: Date.now() })
  await inspectDirectory(prepared.runtime.claimsRoot)
  admission.assertDispatchLease()
  current()
  const authorizationId = admission.readState().authorizationId
  if (!authorizationId) throw new Error('CONTROLLER_DAILY_AUTHORIZATION_REQUIRED')
  const claimPath = path.join(prepared.runtime.claimsRoot, state.tokenGrant.grantId + '.json')
  const record = freeze({ taskId: state.task.taskId, runId: state.task.runId,
    installationDigest: state.installationDigest, securityScopeDigest: state.securityScopeDigest,
    runtimeDigest: prepared.runtimeDigest, authorizationId, requestDigest: admission.request.digest,
    tokenGrantDigest: sha256Canonical(state.tokenGrant), grantId: state.tokenGrant.grantId, claimPath,
    workerDeploymentDigest: prepared.runtime.workerDeploymentDigest,
    maximumUses: 1 as const, evidenceType: 'ORDINARY_SOURCE_OFFLINE_CONTRACT_ONLY' as const,
    formalAcceptance: 'NOT_VERIFIED' as const, liveEnabled: false as const })
  const claimBytes = Buffer.from(JSON.stringify({ protocol: 'causetrail-controller-run-claim-v1', ...record,
    claimedAt: new Date().toISOString() }) + '\n')
  try {
    await writeFile(claimPath, claimBytes, { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('CONTROLLER_DAILY_RUN_ALREADY_CONSUMED', { cause: error })
    throw error
  }
  const assertCurrent = () => {
    current()
    if (admission.request.digest !== record.requestDigest || admission.readState().authorizationId !== record.authorizationId) {
      throw new Error('CONTROLLER_DAILY_AUTHORIZATION_CHANGED')
    }
    try {
      const before = lstatSync(claimPath)
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size !== claimBytes.length
        || realpathSync(claimPath) !== claimPath || !readFileSync(claimPath).equals(claimBytes)) {
        throw new Error('CONTROLLER_DAILY_CLAIM_CONTENT_REJECTED')
      }
      const after = lstatSync(claimPath)
      if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs
        || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error('CONTROLLER_DAILY_CLAIM_CHANGED_DURING_READ')
    } catch (error) { throw new Error('CONTROLLER_DAILY_CLAIM_CHANGED', { cause: error }) }
  }
  const guard = () => { assertCurrent(); admission.assertDispatchLease() }
  const beforeCreate = async () => {
    guard()
    await inspectControllerRunPreparation({ ...state, now: Date.now() })
    guard()
  }
  const session = Object.freeze({ kind: 'DAILY_CONTROLLER_RUN_SESSION' as const,
    assertCurrent, beforeCreate, beforeDispatch: guard })
  dailySessions.set(session, record)
  return session
}

export function readDailyControllerRunSession(session: ControllerDailyRunSession) {
  const state = session && dailySessions.get(session)
  if (!state) throw new Error('CONTROLLER_DAILY_SESSION_CAPABILITY_REQUIRED')
  session.assertCurrent()
  return state
}

/** Existing opaque deployment proof cannot be reinterpreted as a reusable installation approval. */
export function assertControllerReuseFormalReady(legacyProof?: JointDeploymentProof): never {
  if (!legacyProof) throw new Error('CONTROLLER_REUSE_TRUSTED_INSTALLATION_REQUIRED')
  readJointDeploymentProof(legacyProof)
  throw new Error('CONTROLLER_REUSE_PROTECTED_MIGRATION_REQUIRES_APPROVAL')
}
