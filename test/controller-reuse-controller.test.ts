import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { it, type TestContext } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { bindControllerRun, createControllerInstallation, pinControllerRunContract } from '../src/multi-agent/controller-installation.js'
import { offlineControllerRunPolicy, runOfflineJointController } from '../src/multi-agent/trial-joint-controller.js'
import { createJointDeploymentManifest } from '../src/multi-agent/trial-joint-readiness.js'
import { createTrialProviders, TRIAL_MODELS, type TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { createTestOnlyBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { createTokenBudgetJournal, inspectTokenBudgetJournal, type TokenBudgetEvent } from '../src/multi-agent/trial-token-budget.js'
import { inspectIndependentCodingSnapshotV1, type IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import type { TrialWorkerIO, TrialWorkerExit } from '../src/multi-agent/trial-worker-supervision.js'
import type { TrialControlEvent } from '../src/multi-agent/trial-coding-application-session.js'
import { fixtureCandidate, prepareJointValidatorTestOnlyFixture } from '../scripts/joint-validator-test-only-fixture.js'
import { tokenFixture } from './trial-token-budget-fixture.js'

const sourceRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const sid = 'S-1-5-21-1-2-3-9998'
const files = ['src/multi-agent/trial-joint-controller.ts', 'src/multi-agent/controller-installation.ts']
const nodes = { controllerNode: process.execPath, hostNode: process.execPath, workerNode: process.execPath }

async function setup(test: TestContext) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'controller-reuse-')))
  const installation = await createControllerInstallation({ root: sourceRoot, versionId: 'ordinary-controller-v1',
    controllerEntry: files[0], files })
  const installationDigest = sha256Canonical(installation)
  const manifest = await createJointDeploymentManifest({ sourceRoot, nodeSource: process.execPath, nodeTarget: process.execPath,
    files: files.map(source => ({ role: 'CONTROLLER_PRIVATE', source, target: 'controller/' + source })) })
  const createRun = async (name: string, failure?: 'validator' | 'checkpoint') => {
    const root = path.join(directory, name), events: TrialControlEvent[] = [], workerSnapshots: IndependentCodingSnapshot[] = []
    await mkdir(root)
    const fixture = await prepareJointValidatorTestOnlyFixture({ root, taskId: 'reuse-task-' + name, runId: 'reuse-run-' + name,
      guard: path.join(sourceRoot, 'test/coding-v2-network-guard.mjs'),
      reviewCandidate: async preview => ({ decision: 'APPROVE', reviewDigest: preview.reviewDigest,
        candidateSha256: preview.candidateSha256, confirmedBy: 'OFFLINE_CONTROLLER_REUSE_FIXTURE' }),
      checkpointDecision: phase => failure === 'checkpoint' && phase === 'TASK_FINAL' ? 'ESCALATE' : 'APPROVE_CONTINUE',
      observe: event => events.push(event) })
    fixture.trial.providers.dispose()
    const task = { ...fixture.task, runBudgetMode: 'TOKEN_V2' as const, modelTimeoutMs: 1000 }
    await writeFile(path.join(root, 'task.json'), JSON.stringify(task))
    await writeFile(path.join(root, 'freeze.json'), JSON.stringify({
      ...JSON.parse(await readFile(path.join(root, 'freeze.json'), 'utf8')), taskDigest: sha256Canonical(task) }))
    const grant = structuredClone(tokenFixture({ maxRunDurationMs: 300000, maxValidatorDurationMs: 1000 }).grant)
    Object.assign(grant, { grantId: randomUUID(), taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task),
      attempts: { A: task.runId + '-attempt-A', B: task.runId + '-attempt-B' } })
    for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) Object.assign(grant.roles[role], {
      maxInputTokens: 100000, contextWindowTokens: 110000, maxOutputTokens: 1000, maxWireBytes: 1048576,
      usageFormat: 'RESPONSES' })
    const journalFile = path.join(root, 'budget.jsonl'), journal = createTokenBudgetJournal(journalFile)
    test.after(() => journal.close())
    const sends: TrialRole[] = []
    const transport = (role: TrialRole): typeof fetch => async (_target, init) => {
      sends.push(role)
      const body = JSON.parse(String(init?.body))
      const contract = role === 'SUPERVISOR'
        ? JSON.parse(body.input.find((message: { role: string }) => message.role === 'user').content) : undefined
      const plan = contract && { schemaVersion: '1.0', planId: task.runId + '-plan', objective: contract.task.objective,
        assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
        createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(stepId => ({ id: stepId, title: stepId,
          description: 'Explicit offline fixture', dependsOn: stepId === 'A' ? [] : ['A'],
          allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'], expectedInputs: [], expectedOutputs: [],
          maxAttempts: 1, optional: false, successCriteria: [{ id: 'criterion-' + stepId, type: 'custom_evaluator',
            target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) }
      const answer = role === 'EXECUTOR' ? { source: fixtureCandidate } : { binding: contract.binding, plan,
        stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }
      return new Response(JSON.stringify({ id: task.runId + '-' + role, model: TRIAL_MODELS[role], status: 'completed',
        output: [{ type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: JSON.stringify(answer) }] }], usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }))
    }
    const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
      liveTask: task, boundedConsent: createTestOnlyBoundedTrialConsent(task, grant),
      transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
      readCredential: () => 'OFFLINE_NOT_A_KEY', claimRequest() {},
      observeBudget: event => journal.append(event as TokenBudgetEvent) })
    test.after(() => providers.dispose())
    const trial = { ...fixture.trial, providers, runtimeDigest: installationDigest,
      authorization: { ...fixture.trial.authorization, taskDigest: sha256Canonical(task) } }
    let dispatch!: Parameters<TrialWorkerIO['serve']>[0], finish!: (record: TrialWorkerExit) => void
    const exited = new Promise<TrialWorkerExit>(resolve => { finish = resolve })
    const io: TrialWorkerIO = {
      async serve(handler) { dispatch = handler; return { async close() {} } },
      async launch() { return { token: { pid: 42, sid, elevated: false }, exited,
        async start() {
          const packet = JSON.parse(await dispatch(JSON.stringify({ operation: 'REQUEST' }), sid))
          workerSnapshots.push(packet.snapshot)
          const validation = await inspectIndependentCodingSnapshotV1(packet.snapshot)
          await dispatch(JSON.stringify({ operation: 'RESULT', binding: packet.binding, tamperRejected: true,
            validation: failure === 'validator' ? { ...validation, acceptance: 'VALIDATOR_REJECTED' } : validation }), sid)
          finish({ pid: 42, exitCode: 0, terminated: true, cause: 'NATURAL' })
        }, async cleanup() { return { pid: 42, terminated: true, forced: false } } } }, observe() {},
    }
    const binding = await bindControllerRun({ installation, installationDigest, task, runRoot: root, existingRuns: [] })
    const contract = pinControllerRunContract(binding, { authorization: trial.authorization, tokenGrant: grant,
      policy: offlineControllerRunPolicy(task, sid, trial.nodeOptions) })
    const options = { trial, manifest, manifestDigest: sha256Canonical(manifest), nodes, expectedSid: sid, io,
      reuse: { installation, installationDigest, binding, contract, existingRuns: [] as (typeof binding)[] } }
    return { options, task, sends, events, workerSnapshots, journalFile, budget: providers.runBudget!, execution: fixture.execution }
  }
  return { directory, installationDigest, createRun }
}

for (const failure of [undefined, 'validator', 'checkpoint'] as const) {
  it(`one source installation, full OFFLINE Controller flow, A ${failure ?? 'accepts'} and B accepts`, async test => {
    const app = await setup(test), a = await app.createRun('a', failure), b = await app.createRun('b')
    a.options.reuse.existingRuns = [b.options.reuse.binding]
    b.options.reuse.existingRuns = [a.options.reuse.binding]
    assert.throws(() => a.budget.assertAuthorization(b.task.taskId, b.task.runId), /CROSS_RUN_REJECTED/)
    const untouchedB = await readFile(b.journalFile, 'utf8')
    const resultA = await runOfflineJointController(a.options)
    assert.equal(resultA.status, failure === 'validator' ? 'BLOCKED_UNSAFE_RESUME'
      : failure === 'checkpoint' ? 'NOT_COMPLETED' : 'TASK_COMPLETED', JSON.stringify(resultA))
    if (failure === 'validator') {
      assert.equal(a.budget.snapshot().firstError?.code, 'WINDOWS_VALIDATOR_RESULT_REJECTED')
      assert.equal(a.budget.snapshot().operations.find(operation => operation.kind === 'VALIDATOR')?.status, 'FAILED')
      assert.equal(a.budget.snapshot().operations.some(operation => operation.status === 'TIMED_OUT'), false)
    }
    assert.equal(await readFile(b.journalFile, 'utf8'), untouchedB)
    const settledA = await readFile(a.journalFile, 'utf8')
    const resultB = await runOfflineJointController(b.options)
    assert.equal(resultB.status, 'TASK_COMPLETED', JSON.stringify(resultB))
    assert.equal(await readFile(a.journalFile, 'utf8'), settledA)
    for (const run of [a, b]) {
      assert.deepEqual(run.sends, ['SUPERVISOR', 'EXECUTOR'])
      assert.equal(run.workerSnapshots.length, 1)
      assert.equal(run.workerSnapshots[0].binding.taskId, run.task.taskId)
      assert.equal(run.workerSnapshots[0].binding.runId, run.task.runId)
      assert.equal(run.execution.state.starts, 1, 'Existing OFFLINE_MOCK execution adapter was consumed')
      const state = inspectTokenBudgetJournal(await readFile(run.journalFile, 'utf8'), run.task.taskId, run.task.runId).state
      assert.equal(state.requests.length, 2)
      assert.ok(state.operations.some(operation => operation.kind === 'VALIDATOR'))
      assert.ok(state.operations.some(operation => operation.kind === 'CHECKPOINT'))
      assert.ok(state.operations.some(operation => operation.kind === 'COORDINATOR'))
    }
    assert.equal(b.budget.snapshot().acceptance.validator, 'ACCEPTED')
    assert.equal(b.budget.snapshot().acceptance.checkpoint, 'ACCEPTED')
    assert.equal(b.budget.snapshot().acceptance.coordinator, 'TASK_COMPLETED')
    if (failure) assert.notEqual(a.budget.snapshot().acceptance.coordinator, 'TASK_COMPLETED')
    assert.equal(resultB.preparation.acl, 'NOT_VERIFIED')
    assert.equal(resultB.preparation.liveEnabled, false)
    assert.equal(resultB.liveJointAcceptance, 'NOT_VERIFIED')
    const summary = { scope: 'OFFLINE_CONTROLLER_FLOW_WITH_OFFLINE_MOCK_COMMAND_AND_INJECTED_WORKER',
      failure: failure ?? null, installationDigest: app.installationDigest, taskIds: [a.task.taskId, b.task.taskId],
      runIds: [a.task.runId, b.task.runId], statuses: [resultA.status, resultB.status], remoteRequests: 0,
      candidateCommandProcesses: 0, windowsRoleProcesses: 0, formalAcceptance: 'NOT_VERIFIED', evidenceRoot: app.directory }
    await writeFile(path.join(app.directory, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' })
    test.diagnostic(JSON.stringify(summary))
  })
}

for (const attack of ['cross-run-contract', 'cross-run-api', 'cross-run-budget', 'node-options', 'runtime-digest',
  'policy', 'installation-digest', 'api-expired'] as const) {
  it(`reused source Controller rejects ${attack} before provider or execution`, async test => {
    const app = await setup(test), a = await app.createRun('a'), b = await app.createRun('b')
    const options = { ...a.options, trial: { ...a.options.trial }, reuse: { ...a.options.reuse } }
    if (attack === 'cross-run-contract') options.reuse.contract = b.options.reuse.contract
    if (attack === 'cross-run-api') options.trial.authorization = b.options.trial.authorization
    if (attack === 'cross-run-budget') options.trial.providers = b.options.trial.providers
    if (attack === 'node-options') options.trial.nodeOptions += ' --no-warnings'
    if (attack === 'runtime-digest') options.trial.runtimeDigest = '0'.repeat(64)
    if (attack === 'policy') options.reuse.contract = { ...options.reuse.contract, policyDigest: '0'.repeat(64) }
    if (attack === 'installation-digest') options.reuse.installationDigest = options.trial.runtimeDigest = '0'.repeat(64)
    if (attack === 'api-expired') options.trial.authorization = { ...options.trial.authorization, expiresAt: '2020-01-01T00:00:00.000Z' }
    await assert.rejects(runOfflineJointController(options))
    for (const run of [a, b]) {
      assert.equal(run.sends.length, 0)
      assert.equal(run.execution.state.starts, 0)
      assert.equal(run.workerSnapshots.length, 0)
      assert.equal(run.budget.snapshot().acceptance.coordinator, 'NOT_VERIFIED')
    }
  })
}
