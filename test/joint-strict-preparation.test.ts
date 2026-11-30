import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { it, type TestContext } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { bindControllerRun, createControllerInstallation, pinControllerRunContract } from '../src/multi-agent/controller-installation.js'
import { createControllerInstallationRecord, createControllerRunSecurityScope } from '../src/multi-agent/controller-reuse-readiness.js'
import { inspectStrictJointRunPreparation, offlineControllerRunPolicy, runOfflineJointController } from '../src/multi-agent/trial-joint-controller.js'
import { createJointDeploymentManifest } from '../src/multi-agent/trial-joint-readiness.js'
import { createTrialProviders, type TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { createTestOnlyBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { createTokenBudgetJournal, type TokenBudgetEvent } from '../src/multi-agent/trial-token-budget.js'
import { createTrustedValidatorExecution, inspectTrustedValidatorExecution, type TrustedValidatorTestDefinition } from '../src/multi-agent/validator-trusted-execution.js'
import type { TrialWorkerIO } from '../src/multi-agent/trial-worker-supervision.js'
import { prepareJointValidatorTestOnlyFixture } from '../scripts/joint-validator-test-only-fixture.js'
import { tokenFixture } from './trial-token-budget-fixture.js'

const sourceRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const hash = 'a'.repeat(64), sid = 'S-1-5-21-1-2-3-9998'
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const blockers = ['CONTROLLER_REUSE_TRUSTED_INSTALLATION_REQUIRED',
  'COMMAND_EXECUTOR_STRICT_S1_UNAVAILABLE', 'VALIDATOR_FORMAL_EXECUTION_NOT_READY']

async function setup(test: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'joint-strict-preparation-')))
  const installationRoot = path.join(root, 'installation')
  await mkdir(installationRoot)
  await mkdir(path.join(installationRoot, 'src'))
  const controllerFile = path.join(installationRoot, 'src/controller.mjs')
  await writeFile(controllerFile, 'export const version=1\n', { flag: 'wx' })
  const installation = await createControllerInstallation({ root: installationRoot, versionId: 'ordinary-controller-v1',
    controllerEntry: 'src/controller.mjs', files: ['src/controller.mjs'] })
  const installationDigest = sha256Canonical(installation)
  const record = await createControllerInstallationRecord({ installation, installationDigest, evidence: {
    reviewApprovalDigest: hash, maintenanceGrantDigest: hash, dispatchDigest: hash, independentReadbackDigest: hash,
    accessPolicyDigest: hash, integrityDigest: hash, moduleGraphDigest: hash } })
  const manifest = await createJointDeploymentManifest({ sourceRoot: installationRoot, nodeSource: process.execPath,
    nodeTarget: process.execPath, files: [{ role: 'CONTROLLER_PRIVATE', source: 'src/controller.mjs', target: 'controller/controller.mjs' }] })
  const createRun = async (id: string) => {
    const runRoot = path.join(root, id)
    await mkdir(runRoot)
    const controls: unknown[] = [], worker = { serves: 0, launches: 0 }, sends: TrialRole[] = []
    const fixture = await prepareJointValidatorTestOnlyFixture({ root: runRoot, taskId: 'strict-task-' + id, runId: 'strict-run-' + id,
      guard: path.join(sourceRoot, 'test/coding-v2-network-guard.mjs'),
      reviewCandidate: async () => { throw new Error('MUST_NOT_REVIEW') },
      checkpointDecision: () => { throw new Error('MUST_NOT_CHECKPOINT') }, observe: event => controls.push(event) })
    fixture.trial.providers.dispose()
    const task = { ...fixture.task, runBudgetMode: 'TOKEN_V2' as const, modelTimeoutMs: 1000 }
    await writeFile(path.join(runRoot, 'task.json'), JSON.stringify(task))
    const grant = structuredClone(tokenFixture({ maxRunDurationMs: 300000, maxValidatorDurationMs: 1000 }).grant)
    Object.assign(grant, { grantId: randomUUID(), taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task),
      attempts: { A: task.runId + '-attempt-A', B: task.runId + '-attempt-B' } })
    const paths = { workspaceRoot: path.join(runRoot, 'workspace'), evidenceRoot: path.join(runRoot, 'evidence'),
      logsRoot: path.join(runRoot, 'logs'), stateRoot: path.join(runRoot, 'state') }
    for (const directory of [paths.evidenceRoot, paths.logsRoot, paths.stateRoot]) await mkdir(directory)
    const journalFile = path.join(paths.logsRoot, 'budget.jsonl'), journal = createTokenBudgetJournal(journalFile)
    test.after(() => journal.close())
    const transport = (role: TrialRole): typeof fetch => async () => { sends.push(role); throw new Error('MUST_NOT_SEND') }
    const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
      liveTask: task, boundedConsent: createTestOnlyBoundedTrialConsent(task, grant),
      transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
      readCredential: () => 'OFFLINE_NOT_A_KEY', claimRequest() {},
      observeBudget: event => journal.append(event as TokenBudgetEvent) })
    test.after(() => providers.dispose())
    const trial = { ...fixture.trial, providers, runtimeDigest: installationDigest,
      authorization: { ...fixture.trial.authorization, taskDigest: sha256Canonical(task) } }
    const binding = await bindControllerRun({ installation, installationDigest, task, runRoot, existingRuns: [] })
    const policy = offlineControllerRunPolicy(task, sid, trial.nodeOptions)
    const contract = pinControllerRunContract(binding, { authorization: trial.authorization, tokenGrant: grant, policy })
    const runner = "console.log('SYNTHETIC_TEST_ONLY')"
    const definition: TrustedValidatorTestDefinition = { program: '/usr/bin/node', runner, runnerSha256: sha(runner),
      candidateLogicalPath: 'src/add.mjs', dependencies: [], timeoutMs: 1000, maxOutputBytes: 4096,
      expectedStdoutSha256: sha('SYNTHETIC_TEST_ONLY\n'), expectedStderrSha256: sha('') }
    const validator = createTrustedValidatorExecution({ mode: 'FORMAL', taskId: task.taskId, runId: task.runId,
      candidatePath: task.sourcePath, candidateSha256: sha(task.initialSource), definition })
    const observedSecurity = { agents: { SUPERVISOR: 'supervisor-' + id, EXECUTOR: 'executor-' + id }, paths,
      sandbox: { backend: 'linux-docker' as const, imageDigest: 'sha256:' + hash, configurationDigest: hash },
      validator: { testDefinitionDigest: inspectTrustedValidatorExecution(validator).testDefinitionDigest,
        executionPolicyDigest: hash, acceptanceRuleDigest: hash } }
    const securityScope = createControllerRunSecurityScope({ binding, task, tokenGrant: grant,
      providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, toolPolicy: policy, ...observedSecurity })
    const preparation = { installation, installationDigest, record, recordDigest: sha256Canonical(record), binding, contract, task,
      existingRuns: [] as (typeof binding)[], authorization: trial.authorization, tokenGrant: grant, policy, securityScope,
      securityScopeDigest: sha256Canonical(securityScope), providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, observedSecurity }
    const sandbox = { name: 'docker' as const, linuxProfile: { protocol: 'causetrail-linux-docker-candidate-v1' as const,
      imageId: 'sha256:' + hash } }
    const io: TrialWorkerIO = {
      async serve() { worker.serves++; throw new Error('MUST_NOT_SERVE') },
      async launch() { worker.launches++; throw new Error('MUST_NOT_LAUNCH') }, observe() {},
    }
    const preserved = [task.sourcePath, task.runnerPath, path.join(paths.evidenceRoot, 'acceptance.json'),
      path.join(paths.logsRoot, 'run.jsonl'), path.join(paths.stateRoot, 'checkpoint.json'), journalFile]
    for (const file of preserved.slice(2, 5)) await writeFile(file, JSON.stringify({ runId: task.runId, status: 'NOT_VERIFIED' }), { flag: 'wx' })
    const snapshot = async () => Promise.all(preserved.map(async file => [file, await readFile(file, 'utf8')]))
    const options = { trial, manifest, manifestDigest: sha256Canonical(manifest),
      nodes: { controllerNode: process.execPath, hostNode: process.execPath, workerNode: process.execPath }, expectedSid: sid, io,
      strictPreparation: { preparation, validator, sandbox } }
    return { options, task, paths, snapshot, sends, worker, controls, budget: providers.runBudget!, execution: fixture.execution }
  }
  return { root, controllerFile, installation, installationDigest, createRun }
}

function assertNoDispatch(run: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['createRun']>>) {
  assert.deepEqual(run.sends, [])
  assert.deepEqual(run.worker, { serves: 0, launches: 0 })
  assert.deepEqual(run.controls, [])
  assert.equal(run.execution.state.starts, 0)
  const budget = run.budget.snapshot()
  assert.equal(budget.requests.length, 0)
  assert.equal(budget.operations.length, 0)
  assert.equal(budget.actualTokens, 0)
  assert.equal(budget.reservedTokens, 0)
  assert.deepEqual(budget.acceptance, { validator: 'NOT_VERIFIED', checkpoint: 'NOT_VERIFIED', coordinator: 'NOT_VERIFIED',
    candidateVersion: null, sourceSha256: null, candidateSha256: null })
}

it('two Runs share one content installation and fail closed without consuming independent state or dispatching', async test => {
  const app = await setup(test), a = await app.createRun('a'), b = await app.createRun('b')
  a.options.strictPreparation.preparation.existingRuns = [b.options.strictPreparation.preparation.binding]
  b.options.strictPreparation.preparation.existingRuns = [a.options.strictPreparation.preparation.binding]
  assert.equal(a.options.strictPreparation.preparation.installation, b.options.strictPreparation.preparation.installation)
  assert.notEqual(a.options.strictPreparation.preparation.tokenGrant.grantId, b.options.strictPreparation.preparation.tokenGrant.grantId)
  assert.notEqual(a.budget, b.budget)
  assert.throws(() => a.budget.assertAuthorization(b.task.taskId, b.task.runId), /CROSS_RUN_REJECTED/)
  for (const key of ['workspaceRoot', 'evidenceRoot', 'logsRoot', 'stateRoot'] as const) assert.notEqual(a.paths[key], b.paths[key])
  const beforeA = await a.snapshot(), beforeB = await b.snapshot(), controller = await readFile(app.controllerFile, 'utf8')
  for (const run of [a, b]) {
    const readiness = await inspectStrictJointRunPreparation(run.options.strictPreparation)
    assert.equal(readiness.status, 'BLOCKED')
    assert.deepEqual(readiness.blockers, blockers)
    assert.equal(readiness.content.installationTrust, 'NOT_VERIFIED')
    assert.equal(readiness.formalAcceptance, 'NOT_VERIFIED')
    assert.equal(readiness.liveEnabled, false)
    await assert.rejects(runOfflineJointController(run.options), error => {
      assert.equal((error as Error).message, 'JOINT_STRICT_PREPARATION_BLOCKED')
      assert.deepEqual(((error as Error).cause as typeof readiness).blockers, blockers)
      return true
    })
    assert.deepEqual(await a.snapshot(), beforeA)
    assert.deepEqual(await b.snapshot(), beforeB)
    assertNoDispatch(run)
  }
  assert.equal(await readFile(app.controllerFile, 'utf8'), controller)
  test.diagnostic(JSON.stringify({ scope: 'OFFLINE_STRICT_PREPARATION_REFUSAL_ONLY', installationDigest: app.installationDigest,
    taskIds: [a.task.taskId, b.task.taskId], runIds: [a.task.runId, b.task.runId], blockers,
    providerRequests: 0, candidateProcesses: 0, validatorProcesses: 0, workerProcesses: 0,
    formalAcceptance: 'NOT_VERIFIED', evidenceRoot: app.root }))
})

for (const attack of ['cross-run-validator', 'ordinary-json-validator', 'sandbox-image', 'installation-drift'] as const) {
  it(`strict preparation rejects ${attack} before any model, tool or worker`, async test => {
    const app = await setup(test), a = await app.createRun('a'), b = await app.createRun('b')
    const options = { ...a.options, strictPreparation: { ...a.options.strictPreparation } }
    if (attack === 'cross-run-validator') options.strictPreparation.validator = b.options.strictPreparation.validator
    if (attack === 'ordinary-json-validator') options.strictPreparation.validator = { ...options.strictPreparation.validator }
    if (attack === 'sandbox-image') options.strictPreparation.sandbox = { ...options.strictPreparation.sandbox,
      linuxProfile: { ...options.strictPreparation.sandbox.linuxProfile, imageId: 'sha256:' + 'b'.repeat(64) } }
    if (attack === 'installation-drift') await writeFile(app.controllerFile, 'export const version=2\n')
    const beforeA = await a.snapshot(), beforeB = await b.snapshot()
    await assert.rejects(runOfflineJointController(options), attack === 'cross-run-validator' ? /JOINT_VALIDATOR_EXECUTION_SCOPE_REJECTED/
      : attack === 'ordinary-json-validator' ? /VALIDATOR_TEST_EXECUTION_CAPABILITY_REQUIRED/
        : attack === 'sandbox-image' ? /JOINT_SANDBOX_PREPARATION_REJECTED/ : /CONTROLLER_INSTALLATION_CONTENT_CHANGED/)
    assert.deepEqual(await a.snapshot(), beforeA); assert.deepEqual(await b.snapshot(), beforeB)
    assertNoDispatch(a); assertNoDispatch(b)
  })
}

for (const attack of ['cross-run-preparation', 'cross-run-authorization', 'cross-run-budget', 'runtime-digest', 'tool-policy'] as const) {
  it(`strict Controller entry rejects ${attack} before readiness dispatch`, async test => {
    const app = await setup(test), a = await app.createRun('a'), b = await app.createRun('b')
    const options = { ...a.options, trial: { ...a.options.trial }, strictPreparation: { ...a.options.strictPreparation,
      preparation: { ...a.options.strictPreparation.preparation } } }
    if (attack === 'cross-run-preparation') options.strictPreparation = b.options.strictPreparation
    if (attack === 'cross-run-authorization') options.trial.authorization = b.options.trial.authorization
    if (attack === 'cross-run-budget') options.trial.providers = b.options.trial.providers
    if (attack === 'runtime-digest') options.trial.runtimeDigest = 'b'.repeat(64)
    if (attack === 'tool-policy') options.strictPreparation.preparation.policy = {
      ...options.strictPreparation.preparation.policy, tools: ['unrestricted_shell'] }
    const beforeA = await a.snapshot(), beforeB = await b.snapshot()
    await assert.rejects(runOfflineJointController(options), /JOINT_STRICT_RUN_SCOPE_REJECTED/)
    assert.deepEqual(await a.snapshot(), beforeA); assert.deepEqual(await b.snapshot(), beforeB)
    assertNoDispatch(a); assertNoDispatch(b)
  })
}
