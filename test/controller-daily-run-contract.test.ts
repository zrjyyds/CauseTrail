import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createCodingV2Admission, signOfflineCodingV2 } from '../src/multi-agent/coding-authorization-v2.js'
import { bindControllerRun, createControllerInstallation, pinControllerRunContract } from '../src/multi-agent/controller-installation.js'
import { DAILY_CONTROLLER_SID, claimDailyControllerRun, createControllerInstallationRecord, createControllerRunSecurityScope,
  prepareDailyControllerProtectedRunRequest, prepareDailyControllerRun, readDailyControllerRunSession } from '../src/multi-agent/controller-reuse-readiness.js'
import { reusableControllerRunIdentity, reusableControllerTask } from '../src/multi-agent/trial-formal-live.js'
import { startDailyJointControllerRun } from '../src/multi-agent/trial-joint-controller.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { tokenFixture } from './trial-token-budget-fixture.js'

const hash = 'a'.repeat(64)
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'controller-daily-'))
  const installationRoot = path.join(root, 'installation'), claimsRoot = path.join(root, 'claims')
  await mkdir(installationRoot); await mkdir(claimsRoot)
  await writeFile(path.join(installationRoot, 'controller.mjs'), 'export const version=1\n')
  const installation = await createControllerInstallation({ versionId: 'stable-v1', root: installationRoot,
    controllerEntry: 'controller.mjs', files: ['controller.mjs'] })
  const installationDigest = sha256Canonical(installation)
  const record = await createControllerInstallationRecord({ installation, installationDigest, evidence: {
    reviewApprovalDigest: hash, maintenanceGrantDigest: hash, dispatchDigest: hash,
    independentReadbackDigest: hash, accessPolicyDigest: hash, integrityDigest: hash, moduleGraphDigest: hash } })
  const createRun = async (name: string, grantId: string = randomUUID()) => {
    const runRoot = path.join(root, name)
    await mkdir(runRoot)
    const paths = { workspaceRoot: path.join(runRoot, 'workspace'), evidenceRoot: path.join(runRoot, 'evidence'),
      logsRoot: path.join(runRoot, 'logs'), stateRoot: path.join(runRoot, 'state') }
    for (const directory of Object.values(paths)) await mkdir(directory)
    const runner = 'process.exitCode=0\n'
    const { task: template, grant } = tokenFixture()
    const task = { ...template, taskId: 'daily-task-' + name, runId: name,
      sourcePath: path.join(paths.workspaceRoot, 'source.ts'), runnerPath: path.join(paths.workspaceRoot, 'check.mjs'),
      runnerSha256: sha256Canonical(runner) }
    await writeFile(task.sourcePath, 'export const value=1\n'); await writeFile(task.runnerPath, runner)
    Object.assign(grant, { grantId, taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task),
      attempts: { A: name + '-attempt-A', B: name + '-attempt-B' } })
    const binding = await bindControllerRun({ installation, installationDigest, task, runRoot, existingRuns: [] })
    const authorization = { mode: 'OFFLINE_CONTRACT_FIXTURE', taskId: task.taskId, runId: task.runId }
    const policy = { tools: ['write_file', 'run_command'] }
    const contract = pinControllerRunContract(binding, { authorization, tokenGrant: grant, policy })
    const observedSecurity = { agents: { SUPERVISOR: 'supervisor-' + name, EXECUTOR: 'executor-' + name },
      sandbox: { backend: 'linux-docker' as const, imageDigest: 'sha256:' + hash, configurationDigest: hash },
      validator: { testDefinitionDigest: hash, executionPolicyDigest: hash, acceptanceRuleDigest: hash }, paths }
    const securityScope = createControllerRunSecurityScope({ binding, task, tokenGrant: grant,
      providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, toolPolicy: policy, ...observedSecurity })
    const options = { installation, installationDigest, record, recordDigest: sha256Canonical(record), binding, contract,
      task, existingRuns: [] as (typeof binding)[], authorization, tokenGrant: grant, policy, securityScope,
      securityScopeDigest: sha256Canonical(securityScope), providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, observedSecurity,
      runtime: { protocol: 'causetrail-daily-controller-runtime-v1' as const,
        windows: { sid: DAILY_CONTROLLER_SID, elevated: false as const, integrity: 'S-1-16-8192' as const },
        dockerAccess: 'USER_SOCKET' as const, workerDeploymentDigest: hash, claimsRoot,
        validatorAcceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED' as const } }
    const keys = generateKeyPairSync('ed25519')
    const admission = createCodingV2Admission({ taskId: task.taskId, runId: task.runId, planDigest: hash, planRevision: 1,
      workspace: { root: paths.workspaceRoot, identity: hash },
      files: [{ path: 'source.ts', access: 'WRITE', sha256: hash }, { path: 'check.mjs', access: 'READ', sha256: task.runnerSha256 }],
      tools: ['read_file', 'write_file', 'run_command'],
      command: { program: process.execPath, programSha256: hash, nodeOptionsSha256: hash, preloadSha256: hash,
        args: ['check.mjs'], cwd: '.', runnerSha256: task.runnerSha256, transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS',
        timeoutMs: 1000, maxOutputBytes: 4096 },
      budget: { maxOperations: 3, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1,
        maxRepairs: 0, maxFileBytes: 4096, maxDurationMs: 60000, maxProviderRequests: 0 } }, 'offline-reviewer', keys.publicKey)
    admission.authorize(signOfflineCodingV2(admission.request, 'offline-reviewer', keys.privateKey, 'APPROVED', 'Offline daily Run'))
    return { options, admission, preparation: await prepareDailyControllerRun(options) }
  }
  return { createRun, claimsRoot, installationRoot }
}

it('stable Controller task preparation separates the version from both Run roots and keeps one-use Run scope', () => {
  const base = { versionId: 'stable-v1', installationRoot: 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-stable-v1',
    installationDigest: hash }
  const a = reusableControllerTask({ ...base, runId: '1'.repeat(32), runRoot: 'D:\\Runs\\one' })
  const b = reusableControllerTask({ ...base, runId: '2'.repeat(32), runRoot: 'D:\\Runs\\two' })
  assert.equal(a.identity.versionRoot, b.identity.versionRoot)
  assert.equal(a.runner, b.runner)
  assert.equal(a.identity.maximumRuns, 1)
  assert.equal(a.target, 'WINDOWS_VALIDATOR_TEST_DEFINITION_ONLY')
  assert.equal(a.dockerRunnerCompatibility, 'NOT_VERIFIED')
  assert.notEqual(a.task.runnerPath, b.task.runnerPath)
  assert.equal(a.identity.installationTrust, 'NOT_VERIFIED')
  assert.throws(() => reusableControllerRunIdentity({ ...base, runId: '1'.repeat(32),
    runRoot: base.installationRoot + '\\run' }), /OVERLAP/)
})

it('new daily entry claims two Runs against one version with independent authorization, budget and Evidence', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b')
  const sessions = await Promise.all([a, b].map(run => startDailyJointControllerRun({ mode: 'OFFLINE_PROTOCOL', ...run })))
  const records = sessions.map(readDailyControllerRunSession)
  assert.equal(records[0].installationDigest, records[1].installationDigest)
  assert.notEqual(records[0].authorizationId, records[1].authorizationId)
  assert.notEqual(records[0].tokenGrantDigest, records[1].tokenGrantDigest)
  assert.notEqual(records[0].claimPath, records[1].claimPath)
  for (const session of sessions) { await session.beforeCreate(); session.beforeDispatch() }
  const binding = { taskId: a.options.task.taskId, runId: 'a', planDigest: hash, planRevision: 1,
    domainAttemptId: 'a-domain', stepId: 'A', attemptId: 'a-attempt-A', handoffDigest: hash, approvalRef: 'offline' }
  await a.admission.execute(binding, 'run_command', { command: process.execPath, args: ['check.mjs'], cwd: '.' }, async () => {
    await sessions[0].beforeCreate()
    await writeFile(path.join(a.options.observedSecurity.paths.evidenceRoot, 'offline.json'), JSON.stringify(records[0]))
  })
  assert.equal(a.admission.readState().executions, 1)
  assert.equal(b.admission.readState().executions, 0)
  assert.deepEqual(await readdir(b.options.observedSecurity.paths.evidenceRoot), [])
  const record = JSON.parse(await readFile(records[0].claimPath, 'utf8'))
  assert.equal(record.maximumUses, 1)
  assert.equal(record.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(record.liveEnabled, false)
})

it('daily identity does not inherit legacy SID1035, elevation or sudo mode', async () => {
  const app = await fixture(), run = await app.createRun('a')
  for (const runtime of [
    { ...run.options.runtime, windows: { ...run.options.runtime.windows, sid: DAILY_CONTROLLER_SID.replace(/1001$/, '1035') } },
    { ...run.options.runtime, windows: { ...run.options.runtime.windows, elevated: true } },
    { ...run.options.runtime, dockerAccess: 'SUDO_DOCKER_TEST_ONLY' },
    { ...run.options.runtime, validatorAcceptanceScope: 'LEGACY_SELF_REPORT' },
  ]) await assert.rejects(prepareDailyControllerRun({ ...run.options, runtime } as never))
})

it('a grant is consumed once across preparation instances and across Run identities', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b', a.options.tokenGrant.grantId)
  await claimDailyControllerRun(a)
  await assert.rejects(claimDailyControllerRun(a), /ALREADY_CONSUMED/)
  await assert.rejects(claimDailyControllerRun(b), /ALREADY_CONSUMED/)
  assert.equal((await readdir(app.claimsRoot)).length, 1)
})

it('forged preparation or Admission and cross Run authorization cannot create a claim', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b')
  await assert.rejects(claimDailyControllerRun({ preparation: { ...a.preparation }, admission: a.admission }), /CAPABILITY_REQUIRED/)
  await assert.rejects(claimDailyControllerRun({ preparation: a.preparation, admission: { ...a.admission } }), /CAPABILITY_REQUIRED/)
  await assert.rejects(claimDailyControllerRun({ preparation: a.preparation, admission: b.admission }), /SCOPE_REJECTED/)
  assert.deepEqual(await readdir(app.claimsRoot), [])
})

it('revoked authorization and changed installation stop before a claim or dispatch', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b')
  const session = await claimDailyControllerRun(a)
  a.admission.invalidate()
  await assert.rejects(session.beforeCreate(), /AUTHORIZATION_REQUIRED_OR_CLOSED/)
  assert.throws(() => readDailyControllerRunSession({ ...session }), /CAPABILITY_REQUIRED/)
  await writeFile(path.join(app.installationRoot, 'controller.mjs'), 'export const version=2\n')
  await assert.rejects(claimDailyControllerRun(b), /CONTENT_CHANGED/)
  assert.equal((await readdir(app.claimsRoot)).length, 1)
})

it('claim deletion or mutation and installation changes after claiming stop before Docker create', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b'), c = await app.createRun('c')
  const first = await claimDailyControllerRun(a), second = await claimDailyControllerRun(b), third = await claimDailyControllerRun(c)
  const firstRecord = readDailyControllerRunSession(first), secondRecord = readDailyControllerRunSession(second)
  await writeFile(firstRecord.claimPath, '{}\n')
  assert.throws(first.beforeDispatch, /CLAIM_CHANGED/)
  await unlink(secondRecord.claimPath)
  await assert.rejects(second.beforeCreate(), /CLAIM_CHANGED/)
  await writeFile(path.join(app.installationRoot, 'controller.mjs'), 'export const version=2\n')
  await assert.rejects(third.beforeCreate(), /CONTENT_CHANGED/)
})

it('recomputed ordinary evidence pins cannot authorize formal daily execution', async () => {
  const app = await fixture(), run = await app.createRun('a')
  await assert.rejects(startDailyJointControllerRun({ mode: 'FORMAL', ...run }), /TRUSTED_INSTALLATION_REQUIRED/)
  assert.deepEqual(await readdir(app.claimsRoot), [])
})

it('protected Run requests derive both identities and one-use scope from the actual Admission without writing claims', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b')
  const [one, two] = await Promise.all([a, b].map(prepareDailyControllerProtectedRunRequest))
  assert.equal(one.request.installationDigest, two.request.installationDigest)
  assert.equal(one.request.maximumUses, 1)
  assert.notEqual(one.request.grantId, two.request.grantId)
  assert.notEqual(one.request.authorizationId, two.request.authorizationId)
  assert.equal(one.request.requestDigest, a.admission.request.digest)
  assert.equal(one.request.independentReadbackDigest, a.options.record.evidence.independentReadbackDigest)
  assert.equal(one.status, 'PROTECTED_RUN_STATE_REQUEST_ONLY')
  assert.equal(one.liveEnabled, false)
  assert.deepEqual(await readdir(app.claimsRoot), [])
})

it('protected requests reject cross Run Admission, revoked authority and changed installation without claiming', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b')
  await assert.rejects(prepareDailyControllerProtectedRunRequest({ preparation: a.preparation, admission: b.admission }), /SCOPE_REJECTED/)
  await assert.rejects(prepareDailyControllerProtectedRunRequest({ preparation: { ...a.preparation }, admission: a.admission }), /CAPABILITY_REQUIRED/)
  a.admission.invalidate()
  await assert.rejects(prepareDailyControllerProtectedRunRequest(a), /AUTHORIZATION_REQUIRED_OR_CLOSED/)
  await writeFile(path.join(app.installationRoot, 'controller.mjs'), 'export const version=2\n')
  await assert.rejects(prepareDailyControllerProtectedRunRequest(b), /CONTENT_CHANGED/)
  assert.deepEqual(await readdir(app.claimsRoot), [])
})

it('concurrent claims consume only one ordinary ledger entry and retain one independent Run winner', async () => {
  const app = await fixture(), a = await app.createRun('a'), b = await app.createRun('b', a.options.tokenGrant.grantId)
  const settled = await Promise.allSettled([claimDailyControllerRun(a), claimDailyControllerRun(b)])
  const passed = settled.filter(result => result.status === 'fulfilled')
  const rejected = settled.filter(result => result.status === 'rejected')
  assert.equal(passed.length, 1)
  assert.equal(rejected.length, 1)
  assert.match(String(rejected[0].reason), /ALREADY_CONSUMED/)
  assert.equal((await readdir(app.claimsRoot)).length, 1)
})

it('a fresh process and fresh offline Admission cannot reuse an existing ordinary grant claim', async () => {
  const app = await fixture(), a = await app.createRun('a')
  await claimDailyControllerRun(a)
  const moduleUrl = pathToFileURL(path.resolve('src/multi-agent/controller-reuse-readiness.ts')).href
  const admissionUrl = pathToFileURL(path.resolve('src/multi-agent/coding-authorization-v2.ts')).href
  const guardUrl = pathToFileURL(path.resolve('test/coding-v2-network-guard.mjs')).href
  const script = `import ${JSON.stringify(guardUrl)};
import { generateKeyPairSync } from 'node:crypto';
import { prepareDailyControllerRun, claimDailyControllerRun } from ${JSON.stringify(moduleUrl)};
import { createCodingV2Admission, signOfflineCodingV2 } from ${JSON.stringify(admissionUrl)};
let input='';for await(const chunk of process.stdin)input+=chunk;
const {options,scope}=JSON.parse(input), keys=generateKeyPairSync('ed25519');
const admission=createCodingV2Admission(scope,'offline-reviewer',keys.publicKey);
admission.authorize(signOfflineCodingV2(admission.request,'offline-reviewer',keys.privateKey,'APPROVED','Offline restart rejection'));
try {await claimDailyControllerRun({preparation:await prepareDailyControllerRun(options),admission});throw Error('REPLAY_ACCEPTED')}
catch(error){if(!String(error).includes('CONTROLLER_DAILY_RUN_ALREADY_CONSUMED'))throw error;process.stdout.write('OFFLINE_LEDGER_REPLAY_REJECTED')}`
  const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    input: JSON.stringify({ options: a.options, scope: a.admission.request.scope }), encoding: 'utf8',
    windowsHide: true, timeout: 15000, maxBuffer: 8192, stdio: ['pipe', 'pipe', 'pipe'] })
  assert.equal(result, 'OFFLINE_LEDGER_REPLAY_REJECTED')
  assert.equal((await readdir(app.claimsRoot)).length, 1)
})
