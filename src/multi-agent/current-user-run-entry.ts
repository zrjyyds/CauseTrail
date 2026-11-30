import { spawnSync } from 'node:child_process'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { createCurrentUserInstallationAuthority, need, regularBytes, sha, writeNew,
  type CurrentUserInstallationAuthority, type CurrentUserRunPlan } from './current-user-authority.js'
import { assertAbsent, assertUserLocations, inspectVersionPackage, loadRunAuthorizationBinding, loadRunInput, userDirectory,
  versionInstallPlanSchema, versionInventory, versionPackageSchema, type LoadedRunInput, type VersionPackage } from './current-user-run-input.js'
import { assertConsumedUserGrant, assertRecordedUserGrant, assertUserGrantUnused, consumeUserGrant, grantReceiptSchema,
  userGrantScopeDigest, verifyUserGrant, versionGrantScope, type UserGrantIdentity, type VerifiedUserGrant } from './current-user-grant.js'
import { safeTrialFailureError } from './trial-failure-telemetry.js'
import type { WindowsLinuxDockerWorkerDeployment } from '../execution/windows-linux-docker-bridge.js'

/** Runtime supervision headroom, not a new authorization or an extension of the Run budget. */
export function assertRunSupervisionHeadroom(input: Readonly<{ plan: Pick<CurrentUserRunPlan, 'taskId' | 'runId' | 'limits'>;
  deployment: WindowsLinuxDockerWorkerDeployment }>, now = Date.now(), start = true) {
  if (!input.deployment.independentObservation) return
  const filename = process.env.CAUSETRAIL_SUPERVISION_SCOPE, expected = process.env.CAUSETRAIL_SUPERVISION_SCOPE_SHA256
  need(filename && expected && /^[a-f0-9]{64}$/.test(expected), 'USER_OUTER_SUPERVISION_REQUIRED')
  const bytes = regularBytes(filename, 16384)
  need(sha(bytes) === expected, 'USER_OUTER_SUPERVISION_HASH_MISMATCH')
  const scope = JSON.parse(bytes.toString('utf8'))
  need(scope.schema === 'causetrail.outer-supervision.v1' && scope.taskId === input.plan.taskId && scope.runId === input.plan.runId
    && scope.outerMs === 3600000 && scope.runMs === 2700000 && scope.cleanupReserveMs === 300000
    && input.plan.limits.durationMs === scope.runMs && Number.isSafeInteger(scope.startedUnixMs)
    && scope.deadlineUnixMs === scope.startedUnixMs + scope.outerMs && now >= scope.startedUnixMs
    && scope.deadlineUnixMs - now >= (start ? scope.runMs + scope.cleanupReserveMs : scope.cleanupReserveMs), 'USER_OUTER_RUN_HEADROOM_INSUFFICIENT_STOP')
}

export const RUN_INPUT_MODES = ['version-preflight', 'version-install', 'version-inspect', 'version-finalize', 'run-input-preflight', 'run-input-launch'] as const
type Identity = UserGrantIdentity & Readonly<{ pid: number }>
type RuntimeDependencies = Readonly<{ identity: () => Identity; credentials: () => void }>
export type UserRunPermissions = Readonly<{ docker: VerifiedUserGrant; paid: VerifiedUserGrant; assertCurrent: () => void }>
type Dependencies = RuntimeDependencies & Readonly<{
  execute: (plan: CurrentUserRunPlan, spec: VersionPackage, installation: CurrentUserInstallationAuthority,
    input: LoadedRunInput, permissions: UserRunPermissions) => Promise<unknown> }>
const runHeadroomMs = 3000000
function installedEntry(root: string) {
  need(process.execPath === path.join(root, 'node.exe') && path.resolve(process.argv[1]) === path.join(root, 'controller.mjs'), 'USER_INSTALLED_ENTRY_REQUIRED')
}
function runtimeFor(deps: RuntimeDependencies) {
  const localAppData = process.env.LOCALAPPDATA
  need(localAppData && path.isAbsolute(localAppData) && realpathSync(localAppData) === localAppData && process.execArgv.length === 0
    && !process.env.NODE_OPTIONS && !process.env.NODE_PATH && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'USER_NATIVE_RUNTIME_REQUIRED')
  return { localAppData, identity: deps.identity }
}
function inspectResult(logRoot: string, spec: VersionPackage, packageSha256: string, sid: string) {
  const rawProcess = regularBytes(path.join(logRoot, 'inspector-process.json'), 16384)
  const stdout = regularBytes(path.join(logRoot, 'inspector.stdout.raw.log'), 1048576)
  const stderr = regularBytes(path.join(logRoot, 'inspector.stderr.raw.log'), 1048576)
  const child = JSON.parse(rawProcess.toString('utf8'))
  need(child.exitCode === 0 && child.error === null && child.signal === null && child.captureComplete === true
    && stderr.length === 0 && Number.isSafeInteger(child.pid) && child.pid > 0, 'USER_VERSION_INSPECTOR_NOT_CONFIRMED')
  const observed = JSON.parse(stdout.toString('utf8'))
  need(observed.status === 'USER_VERSION_INDEPENDENT_READBACK' && observed.installationDigest === spec.installationDigest
    && observed.versionId === spec.versionId && observed.controllerPackageSha256 === packageSha256
    && observed.identity.sid === sid && observed.identity.integrityRid === 8192 && observed.identity.pid === child.pid
    && observed.identity.sessionId === 1 && observed.identity.administrator === false, 'USER_VERSION_INDEPENDENT_ACCEPTANCE_REJECTED')
  return { inspectorPid: child.pid, inspectorIdentity: observed.identity,
    inspectorEvidenceSha256: sha256Canonical({ process: sha(rawProcess), stdout: sha(stdout), stderr: sha(stderr) }) }
}

export function readGuardianLease(leasePath: string, lastLease?: number) {
  const stat = lstatSync(leasePath, { bigint: true })
  need(stat.isFile() && stat.nlink === 1n && realpathSync(leasePath) === leasePath && stat.size <= 32n,
    'USER_GUARDIAN_LEASE_FILE_REJECTED')
  const fd = openSync(leasePath, 'r')
  try {
    const opened = fstatSync(fd, { bigint: true })
    need(opened.isFile() && opened.nlink === 1n && opened.dev === stat.dev && opened.ino === stat.ino,
      'USER_GUARDIAN_LEASE_FILE_REJECTED')
    const buffer = Buffer.alloc(14)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    // The Guardian publishes on the shared Windows performance counter.
    // Sample after the read so a concurrent publication cannot be newer by ordering alone.
    const observedAt = Number(process.hrtime.bigint() / 1_000_000n)
    const text = buffer.toString('latin1', 0, bytes)
    const value = Number(text)
    need(bytes === 13 && /^\d{13}$/.test(text) && value <= observedAt && (lastLease === undefined || value >= lastLease),
      'USER_GUARDIAN_LEASE_VALUE_REJECTED')
    need(observedAt - value <= 5000, 'USER_GUARDIAN_READY_OR_LEASE_REJECTED')
    return { value, observedAt }
  } finally { closeSync(fd) }
}

export function assertGuardianAlive(pid: number) {
  try { process.kill(pid, 0) } catch { throw new Error('USER_GUARDIAN_NOT_ALIVE') }
}

function runPermissions(input: LoadedRunInput, directory: string, bindingPath: string, bindingSha256: string, deps: RuntimeDependencies) {
  const authorization = loadRunAuthorizationBinding(input, bindingPath, bindingSha256)
  const { binding, scopes } = authorization
  const runtime = { dataRoot: input.plan.dataRoot, identity: deps.identity }
  const task = verifyUserGrant(directory, 'TASK_START', scopes.TASK_START, runtime)
  const paid = verifyUserGrant(directory, 'PAID_MODEL_CALL', scopes.PAID_MODEL_CALL, runtime)
  const docker = verifyUserGrant(directory, 'DOCKER_ENVIRONMENT', scopes.DOCKER_ENVIRONMENT, runtime)
  const attemptPath = path.join(input.plan.dataRoot, 'config', 'execution-attempts', binding.runId, binding.attemptId + '.json')
  const supervisorPath = path.join(binding.sessionDirectory, 'OUTER_SUPERVISION.json')
  const leasePath = path.join(binding.sessionDirectory, 'GUARDIAN_LEASE.runtime')
  let attemptSha256: string | undefined
  let lastLease: number | undefined
  const assertReady = (start: boolean) => {
    const attemptBytes = regularBytes(attemptPath, 16384), attempt = JSON.parse(attemptBytes.toString('utf8'))
    const receipt = assertConsumedUserGrant(docker, 'DOCKER_ENVIRONMENT', {}, start ? runHeadroomMs : 0)
    need(attempt.schema === 'causetrail.current-user.execution-attempt.v1' && attempt.bindingSha256 === bindingSha256
      && attempt.attemptId === binding.attemptId && attempt.runId === binding.runId && attempt.taskId === binding.taskId
      && attempt.guardianPid === receipt.pid && attempt.automaticRetries === 0, 'USER_GUARDIAN_ATTEMPT_REJECTED')
    const readyBytes = regularBytes(path.join(binding.sessionDirectory, 'READY.json'), 16384), ready = JSON.parse(readyBytes.toString('utf8'))
    const readyBinding = JSON.parse(regularBytes(path.join(binding.sessionDirectory, 'GRANT_READY.json'), 16384).toString('utf8'))
    const lease = readGuardianLease(leasePath, lastLease)
    const now = Date.now()
    need(ready.kind === 'READY' && ready.taskId === binding.taskId && ready.runId === binding.runId && ready.ptraceReady === true
      && ready.scriptSha256 === input.deployment.independentObservation?.scriptSha256
      && ready.identity?.uid === input.deployment.accessContract?.uid
      && readyBinding.guardianPid === receipt.pid && readyBinding.dockerGrantId === receipt.grantId
      && readyBinding.attemptSha256 === sha(attemptBytes) && (!attemptSha256 || attemptSha256 === readyBinding.attemptSha256)
      && readyBinding.readySha256 === sha(readyBytes) && readyBinding.supervisionSha256 === process.env.CAUSETRAIL_SUPERVISION_SCOPE_SHA256,
    'USER_GUARDIAN_READY_OR_LEASE_REJECTED')
    need(process.env.CAUSETRAIL_SUPERVISION_SCOPE === supervisorPath, 'USER_GUARDIAN_SUPERVISION_PATH_REJECTED')
    assertRunSupervisionHeadroom(input, now, start)
    assertGuardianAlive(receipt.pid)
    lastLease = lease.value
    attemptSha256 = readyBinding.attemptSha256
    return receipt
  }
  const beforeStart = (dockerConsumed: boolean) => {
    input.checkReady(deps.credentials); input.assertGrantFinalized(); authorization.assertCurrent()
    need(Date.parse(input.plan.expiresAt) - Date.now() >= runHeadroomMs, 'USER_RUN_AUTHORIZATION_HEADROOM_INSUFFICIENT')
    assertUserGrantUnused(task, 'TASK_START', runHeadroomMs)
    assertUserGrantUnused(paid, 'PAID_MODEL_CALL', runHeadroomMs)
    if (dockerConsumed) return assertReady(true)
    assertUserGrantUnused(docker, 'DOCKER_ENVIRONMENT', runHeadroomMs)
    assertAbsent(attemptPath, 'USER_EXECUTION_ATTEMPT_ALREADY_USED')
    assertAbsent(binding.sessionDirectory, 'USER_GUARDIAN_SESSION_ALREADY_EXISTS')
  }
  return { authorization, task, paid, docker, attemptPath, beforeStart,
    assertCurrent() {
      input.assertCurrent(); authorization.assertCurrent()
      const taskReceipt = assertConsumedUserGrant(task, 'TASK_START'), paidReceipt = assertConsumedUserGrant(paid, 'PAID_MODEL_CALL')
      need(taskReceipt.pid === process.pid && paidReceipt.pid === process.pid, 'USER_RUN_GRANT_PROCESS_REJECTED')
      assertReady(false)
    } }
}

/** Called inside the fixed Guardian before it can start the WSL session. */
export function beginUserDockerSession(args: readonly string[], controllerPath: string, deps: RuntimeDependencies) {
  const runtime = runtimeFor(deps)
  need(args.length === 8 && args[0] === 'run-input-launch', 'USER_GUARDIAN_AUTHORIZATION_ARGUMENTS_REQUIRED')
  const [, manifestPath, manifestSha256, controllerPackagePath, controllerPackageSha256, directory, bindingPath, bindingSha256] = args
  const input = loadRunInput({ ...runtime, manifestPath, manifestSha256, controllerPackagePath, controllerPackageSha256 })
  try {
    need(process.execPath === path.join(input.plan.installationRoot, 'node.exe')
      && controllerPath === path.join(input.plan.installationRoot, 'controller.mjs'), 'USER_GUARDIAN_INSTALLED_RUNTIME_REQUIRED')
    installedEntry(input.plan.installationRoot)
    const run = runPermissions(input, directory, bindingPath, bindingSha256, deps)
    const binding = run.authorization.binding
    assertAbsent(binding.observer.windowsDirectory, 'USER_GUARDIAN_WINDOW_CAPTURE_EXISTS')
    run.beforeStart(false)
    userDirectory(path.dirname(run.attemptPath))
    const attempt = JSON.stringify({ schema: 'causetrail.current-user.execution-attempt.v1', bindingSha256, runId: binding.runId,
      taskId: binding.taskId, attemptId: binding.attemptId, guardianPid: process.pid, automaticRetries: 0, at: new Date().toISOString() })
    writeNew(run.attemptPath, attempt)
    const grant = consumeUserGrant(run.docker, 'DOCKER_ENVIRONMENT', userDirectory)
    return Object.freeze({ binding, ownerSid: input.plan.ownerSid, installationRoot: input.plan.installationRoot,
      nodeSha256: input.spec.files.find(pin => pin.path === 'node.exe')!.sha256,
      assertCurrent() { input.assertCurrent(); run.authorization.assertCurrent(); assertConsumedUserGrant(run.docker, 'DOCKER_ENVIRONMENT') },
      markReady() {
        input.assertCurrent(); run.authorization.assertCurrent()
        assertConsumedUserGrant(run.docker, 'DOCKER_ENVIRONMENT', {}, runHeadroomMs)
        const ready = regularBytes(path.join(binding.sessionDirectory, 'READY.json'), 16384)
        const supervision = regularBytes(path.join(binding.sessionDirectory, 'OUTER_SUPERVISION.json'), 16384)
        writeNew(path.join(binding.sessionDirectory, 'GRANT_READY.json'), JSON.stringify({ guardianPid: process.pid,
          dockerGrantId: grant.grantId, attemptSha256: sha(attempt), readySha256: sha(ready), supervisionSha256: sha(supervision) }))
      }, close: input.close })
  } catch (error) { input.close(); throw error }
}

/** New lifecycle entry; no v1 install Claim, defaults or task files are reused. */
export async function currentUserRunInputMain(args: readonly string[], deps: Dependencies) {
  const [mode, inputPath, inputSha256, packagePath, packageSha256, directory, bindingPath, bindingSha256] = args
  need((RUN_INPUT_MODES as readonly string[]).includes(mode)
    && args.length === (mode === 'run-input-launch' ? 8 : mode === 'version-install' || mode === 'version-finalize' ? 6 : 5),
  'USER_RUN_INPUT_ARGUMENTS_REQUIRED')
  const identity = deps.identity(), runtime = runtimeFor(deps)
  if (mode.startsWith('version-')) {
    const planBytes = regularBytes(inputPath, 16384), packageBytes = regularBytes(packagePath, 32768)
    need(sha(planBytes) === inputSha256 && sha(packageBytes) === packageSha256, 'USER_VERSION_FROZEN_INPUT_HASH_MISMATCH')
    const plan = versionInstallPlanSchema.parse(JSON.parse(planBytes.toString('utf8')))
    const spec = versionPackageSchema.parse(JSON.parse(packageBytes.toString('utf8')))
    assertUserLocations(plan, runtime)
    need(plan.controllerPackageSha256 === packageSha256 && spec.versionId === plan.versionId
      && spec.installationDigest === sha256Canonical(versionInventory(plan, spec)), 'USER_VERSION_PACKAGE_BINDING_REJECTED')
    if (mode === 'version-inspect') {
      installedEntry(plan.installationRoot); inspectVersionPackage(plan.installationRoot, spec)
      return { status: 'USER_VERSION_INDEPENDENT_READBACK', versionId: spec.versionId, controllerPackageSha256: packageSha256,
        installationDigest: spec.installationDigest, identity }
    }
    const acceptanceRoot = path.join(plan.dataRoot, 'config', 'versions', plan.versionId)
    const claim = path.join(plan.dataRoot, 'config', 'version-install-claims', plan.versionId + '.json')
    const logRoot = path.join(plan.dataRoot, 'logs', 'version-install-' + plan.versionId)
    const grantsRuntime = { dataRoot: plan.dataRoot, identity: deps.identity }
    const scope = { versionId: plan.versionId, installationRoot: plan.installationRoot, installationDigest: spec.installationDigest,
      controllerPackageSha256: packageSha256 }
    const current = () => {
      assertUserLocations(plan, runtime)
      need(sha(regularBytes(inputPath)) === inputSha256 && sha(regularBytes(packagePath)) === packageSha256, 'USER_VERSION_INPUT_CHANGED')
    }
    if (mode === 'version-finalize') {
      installedEntry(plan.installationRoot)
      const grant = verifyUserGrant(directory, 'FINALIZE', versionGrantScope(scope, inputSha256, 'FINALIZE'), grantsRuntime)
      assertUserGrantUnused(grant, 'FINALIZE')
      assertAbsent(path.join(acceptanceRoot, 'accepted.json'), 'USER_VERSION_ALREADY_ACCEPTED')
      const install = JSON.parse(regularBytes(claim, 16384).toString('utf8'))
      need(install.schema === 'causetrail.current-user.version-install-claim.v2' && install.state === 'ATTEMPTED_NO_RETRY'
        && install.planSha256 === inputSha256 && install.packageSha256 === packageSha256 && install.ownerSid === plan.ownerSid
        && install.versionId === plan.versionId, 'USER_VERSION_INSTALL_CLAIM_REQUIRED')
      const installReceipt = grantReceiptSchema.parse(install.grant)
      need(installReceipt.scopeSha256 === userGrantScopeDigest(versionGrantScope(scope, inputSha256, 'INSTALL')),
        'USER_VERSION_INSTALL_GRANT_SCOPE_REJECTED')
      assertRecordedUserGrant(plan.dataRoot, installReceipt, 'INSTALL')
      const observed = inspectResult(logRoot, spec, packageSha256, plan.ownerSid)
      const pending = JSON.parse(regularBytes(path.join(logRoot, 'READBACK_READY.json'), 16384).toString('utf8'))
      need(pending.installGrantId === installReceipt.grantId && pending.inspectorEvidenceSha256 === observed.inspectorEvidenceSha256,
        'USER_VERSION_READBACK_BINDING_REJECTED')
      current(); inspectVersionPackage(plan.installationRoot, spec)
      userDirectory(acceptanceRoot)
      const finalize = consumeUserGrant(grant, 'FINALIZE', userDirectory)
      const accepted = { schema: 'causetrail.current-user.version-acceptance.v1', status: 'USER_VERSION_READBACK_ACCEPTED',
        ownerSid: plan.ownerSid, ...scope, inspectorPid: observed.inspectorPid, inspectorIdentity: observed.inspectorIdentity,
        acceptedAt: new Date().toISOString(), grantProof: { install: installReceipt, finalize, installPlanSha256: inputSha256,
          inspectorEvidenceSha256: observed.inspectorEvidenceSha256 } }
      writeNew(path.join(acceptanceRoot, 'accepted.json'), JSON.stringify(accepted, null, 2))
      return { ...accepted, runStarted: false }
    }
    const source = path.join(path.dirname(packagePath), 'candidate')
    const preflight = () => {
      current(); inspectVersionPackage(source, spec)
      assertAbsent(plan.installationRoot, 'USER_VERSION_ALREADY_INSTALLED')
      assertAbsent(acceptanceRoot, 'USER_VERSION_ALREADY_ACCEPTED'); assertAbsent(claim, 'USER_VERSION_INSTALL_ALREADY_ATTEMPTED')
    }
    preflight()
    if (mode === 'version-preflight') return { status: 'PASS_OFFLINE', scope: 'VERSION_INSTALL_INPUTS_ONLY',
      versionId: plan.versionId, installed: false, runStarted: false }
    const grant = verifyUserGrant(directory, 'INSTALL', versionGrantScope(scope, inputSha256, 'INSTALL'), grantsRuntime)
    assertUserGrantUnused(grant, 'INSTALL')
    // Capture source bytes before the one-shot install Claim, then install only those bytes.
    const bytes = spec.files.map(p => ({ ...p, content: regularBytes(path.join(source, p.path)) }))
    for (const p of bytes) need(p.content.length === p.bytes && sha(p.content) === p.sha256, 'USER_VERSION_SOURCE_CHANGED')
    preflight(); assertAbsent(logRoot, 'USER_VERSION_INSTALL_LOG_EXISTS')
    userDirectory(path.dirname(claim))
    const install = consumeUserGrant(grant, 'INSTALL', userDirectory)
    writeNew(claim, JSON.stringify({ schema: 'causetrail.current-user.version-install-claim.v2', state: 'ATTEMPTED_NO_RETRY',
      ownerSid: plan.ownerSid, versionId: plan.versionId, planSha256: inputSha256, packageSha256,
      grant: install, createdAt: new Date().toISOString() }))
    userDirectory(logRoot)
    try {
      userDirectory(path.dirname(plan.installationRoot)); mkdirSync(plan.installationRoot)
      for (const p of bytes) { const target = path.join(plan.installationRoot, p.path); userDirectory(path.dirname(target)); writeNew(target, p.content) }
      const child = spawnSync(path.join(plan.installationRoot, 'node.exe'), [path.join(plan.installationRoot, 'controller.mjs'),
        'version-inspect', inputPath, inputSha256, packagePath, packageSha256], { encoding: 'utf8', windowsHide: true,
        timeout: 60000, maxBuffer: 1048576, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, LOCALAPPDATA: runtime.localAppData } })
      writeNew(path.join(logRoot, 'inspector.stdout.raw.log'), child.stdout ?? '')
      writeNew(path.join(logRoot, 'inspector.stderr.raw.log'), child.stderr ?? '')
      writeNew(path.join(logRoot, 'inspector-process.json'), JSON.stringify({ pid: child.pid, exitCode: child.status, signal: child.signal,
        error: child.error?.name ?? null, captureComplete: !child.error, retryAllowed: false }))
      const observed = inspectResult(logRoot, spec, packageSha256, plan.ownerSid)
      inspectVersionPackage(plan.installationRoot, spec); assertUserLocations(plan, runtime)
      writeNew(path.join(logRoot, 'READBACK_READY.json'), JSON.stringify({ installGrantId: install.grantId,
        inspectorEvidenceSha256: observed.inspectorEvidenceSha256 }))
      return { status: 'USER_VERSION_PENDING_FINALIZE', ...scope, ...observed, runStarted: false }
    } catch (error) {
      writeNew(path.join(logRoot, 'first-failure.json'), JSON.stringify({ status: 'BLOCKED', error: safeTrialFailureError(error), retryAllowed: false }))
      throw error
    }
  }
  const input = loadRunInput({ ...runtime, manifestPath: inputPath, manifestSha256: inputSha256,
    controllerPackagePath: packagePath, controllerPackageSha256: packageSha256 })
  try {
    installedEntry(input.plan.installationRoot)
    // Both read-only preflight and actual launch enforce exact current credentials before Claim.
    input.checkReady(deps.credentials)
    if (mode === 'run-input-preflight') return { status: 'PASS_OFFLINE', scope: 'ACCEPTED_VERSION_RUN_INPUTS_AND_CREDENTIALS',
      taskId: input.plan.taskId, runId: input.plan.runId, manifestSha256: inputSha256, claimConsumed: false, modelsCalled: 0 }
    const run = runPermissions(input, directory, bindingPath, bindingSha256, deps)
    const docker = run.beforeStart(true)!
    const claim = path.join(input.plan.dataRoot, 'config', 'claims', input.plan.runId + '.json')
    const logs = path.join(input.plan.dataRoot, 'logs', input.plan.runId)
    userDirectory(logs); userDirectory(path.dirname(claim))
    const task = consumeUserGrant(run.task, 'TASK_START', userDirectory)
    const paid = consumeUserGrant(run.paid, 'PAID_MODEL_CALL', userDirectory)
    writeNew(claim, JSON.stringify({ schema: 'causetrail.current-user.run-input-claim.v2', state: 'ATTEMPTED_NO_RETRY',
      ownerSid: input.plan.ownerSid, ...input.binding, planDigest: sha256Canonical(input.plan), taskDigest: sha256Canonical(input.task),
      attemptId: run.authorization.binding.attemptId, launchBindingSha256: bindingSha256, task, paid, docker,
      createdAt: new Date().toISOString(), pid: process.pid }))
    try {
      const installation = createCurrentUserInstallationAuthority({ installationRoot: input.plan.installationRoot,
        installationDigest: input.spec.installationDigest, inventory: versionInventory(input.plan, input.spec),
        runInputBinding: { ...input.binding, attemptId: run.authorization.binding.attemptId, launchBindingSha256: bindingSha256,
          grantIds: { task: task.grantId, paid: paid.grantId, docker: docker.grantId } } }, run.assertCurrent)
      return await deps.execute(input.plan, input.spec, installation, input, { docker: run.docker, paid: run.paid, assertCurrent: run.assertCurrent })
    } catch (error) {
      writeNew(path.join(logs, 'run-launch-first-failure.json'), JSON.stringify({ status: 'BLOCKED', error: safeTrialFailureError(error), retryAllowed: false }))
      throw error
    }
  } finally { input.close() }
}
