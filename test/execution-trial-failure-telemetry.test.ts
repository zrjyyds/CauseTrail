import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, readdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTrialProviders, TRIAL_LIMITS, TRIAL_MODELS, type TrialTask, type TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { runTestOnlySameProcessTrial, runSameProcessLiveTrial } from '../src/multi-agent/same-process-trial-launcher.js'
import { createTrialFailureEvidence, createTrialFailureTelemetry } from '../src/multi-agent/trial-failure-telemetry.js'
import { offlineCandidateExecution } from './trusted-candidate-execution-fixture.js'

const fakeSecret = 'FAKE_TOKEN_never_log_this'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const guard = new URL('./coding-v2-network-guard.mjs', import.meta.url).href

async function setup(test: TestContext, mode: string | number, controllerEvidence = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trial-failure-')), workspace = path.join(root, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  const source = 'export const TEST_ONLY_PENDING = true\n', runner = 'throw new Error("TEST_ONLY_MUST_NOT_RUN")\n'
  const task: TrialTask = { taskId: `task-${path.basename(root)}`, runId: `run-${path.basename(root)}`, objective: 'TEST_ONLY diagnostic task',
    requirements: ['Single file only'], initialSource: source, sourcePath: path.join(workspace, 'src/ttl-cache.ts'),
    runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: hash(runner) }
  const binding = { taskDigest: sha256Canonical(task), sourceSha256: hash(source), runnerSha256: hash(runner) }
  await writeFile(task.sourcePath, source); await writeFile(task.runnerPath, runner)
  await writeFile(path.join(root, 'task.json'), JSON.stringify(task)); await writeFile(path.join(root, 'freeze.json'), JSON.stringify(binding))
  const writer = createTrialFailureEvidence(root, binding, controllerEvidence ? { taskId: task.taskId, runId: task.runId,
    initialAttemptId: task.runId + '-attempt-A', installationDigest: hash('OFFLINE_INSTALLATION'),
    grantId: '7c9a2d4e-8b1f-4c6a-9d3e-5f7081b2c4d6', taskGrantDigest: hash('OFFLINE_GRANT'),
    nodeSha256: hash('OFFLINE_NODE'), entrySha256: hash('OFFLINE_ENTRY') } : undefined)
  const wires: TrialRole[] = []
  let enterTransport!: () => void
  const transportStarted = new Promise<void>(resolve => { enterTransport = resolve })
  const transport = (role: TrialRole): typeof fetch => async (_url, init) => {
    wires.push(role)
    enterTransport()
    if (typeof mode === 'number') return new Response(`<html>Authorization: Bearer ${fakeSecret}; Cookie: secret; PRIVATE_PROMPT</html>`, { status: mode })
    if (mode === 'deadline') return new Promise<Response>(() => undefined)
    if (mode === 'abort') throw new DOMException(fakeSecret, 'AbortError')
    if (mode === 'transport timeout') throw new DOMException(fakeSecret, 'TimeoutError')
    if (mode === 'dns' || mode === 'connection') throw Object.assign(new Error(`Authorization: Bearer ${fakeSecret}; PRIVATE_PROMPT`), {
      code: mode === 'dns' ? 'ENOTFOUND' : 'ECONNREFUSED', cause: { token: fakeSecret } })
    if (mode === 'unknown') throw new Error(fakeSecret)
    if (mode === 'bad json') return new Response(`not-json ${fakeSecret}`)
    const body = JSON.parse(String(init?.body)), prompt = body.input.find((item: { role: string }) => item.role === 'user')
    const contract = JSON.parse(typeof prompt.content === 'string' ? prompt.content : prompt.content[0].text)
    const plan = { schemaVersion: '1.0', planId: 'TEST_ONLY-plan', objective: contract.task.objective, assumptions: [],
      constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
      createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(stepId => ({ id: stepId, title: stepId,
        description: 'TEST_ONLY', dependsOn: stepId === 'A' ? [] : ['A'], allowedTools: ['unauthorized-tool'],
        expectedInputs: [], expectedOutputs: [], maxAttempts: 1, optional: false,
        successCriteria: [{ id: `criterion-${stepId}`, type: 'custom_evaluator', target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) }
    const text = mode === 'plan parse' ? '{' + fakeSecret : JSON.stringify({ binding: contract.binding, plan,
      stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] })
    return new Response(JSON.stringify({ id: 'TEST_ONLY-response', model: mode === 'wrong model' ? 'wrong-model' : TRIAL_MODELS.SUPERVISOR,
      status: 'completed', output: mode === 'bad protocol' ? [] : [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text }] }], usage: mode === 'missing usage' ? undefined : mode === 'invalid usage'
        ? { input_tokens: -1, output_tokens: 5, total_tokens: 4 } : { input_tokens: 100, output_tokens: 200, total_tokens: 300 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') }, readCredential: () => 'TEST_ONLY-sentinel',
    claimRequest: () => undefined, observeTelemetry: state => writer.observe({ kind: 'TRIAL_PROVIDER_STATE', detail: state }) })
  test.after(() => providers.dispose())
  const authorization = { kind: 'TEST_ONLY_TRIAL_AUTHORIZATION', taskDigest: binding.taskDigest,
    configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS), models: TRIAL_MODELS, limits: TRIAL_LIMITS,
    riskAcceptance: 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST', confirmedBy: 'TEST_ONLY',
    expiresAt: new Date(Date.now() + 600000).toISOString() }
  const run = () => runTestOnlySameProcessTrial({ root, authorization, providers, nodeOptions: `--import=${guard}`,
    candidateExecution: { mode: 'TEST_ONLY_ISOLATED', adapter: offlineCandidateExecution(workspace).adapter },
    reviewCandidate: async () => { throw new Error('TEST_ONLY_REVIEW_MUST_NOT_BE_REACHED') }, observe: event => writer.observe(event),
    ...(controllerEvidence ? { observeFailure: writer.freezeControllerFailure } : {}) })
  return { root, task, binding, providers, writer, wires, run, transportStarted }
}

const cases: [string | number, string][] = [
  [401, 'PROVIDER_HTTP_ERROR'], [403, 'PROVIDER_HTTP_ERROR'], [404, 'PROVIDER_HTTP_ERROR'], [429, 'PROVIDER_HTTP_ERROR'], [500, 'PROVIDER_HTTP_ERROR'],
  ['dns', 'PROVIDER_NETWORK_ERROR'], ['connection', 'PROVIDER_NETWORK_ERROR'], ['abort', 'PROVIDER_ABORTED'],
  ['transport timeout', 'PROVIDER_TIMEOUT'], ['bad json', 'PROVIDER_PROTOCOL_ERROR'], ['bad protocol', 'PROVIDER_PROTOCOL_ERROR'],
  ['wrong model', 'PROVIDER_MODEL_MISMATCH'], ['missing usage', 'PROVIDER_USAGE_INVALID'], ['invalid usage', 'PROVIDER_USAGE_INVALID'],
  ['plan parse', 'SUPERVISOR_PLAN_PARSE_FAILED'], ['plan validation', 'SUPERVISOR_PLAN_VALIDATION_FAILED'], ['unknown', 'UNKNOWN'],
]
for (const mode of [429, 500, 'connection', 'missing usage']) it('controller first failure freezes provider rejection without retry: ' + mode, async test => {
  const app = await setup(test, mode, true)
  app.writer.controllerStage('MODEL_AND_CODING')
  const result = await app.run()
  assert.equal(result.status, 'NOT_COMPLETED')
  assert.deepEqual(app.wires, ['SUPERVISOR'])
  const report = app.writer.finish('NOT_COMPLETED')
  const bytes = await readFile(path.join(app.root, 'failure-evidence/controller-first-failure.json'))
  const record = JSON.parse(bytes.toString('utf8'))
  assert.equal(record.stage, 'MODEL_AND_CODING')
  assert.notEqual(record.error.firstUnderlyingError, 'DOCKER_JOINT_CONTROLLER_UNCLASSIFIED_ERROR')
  assert.equal(record.automaticRetry, false)
  assert.equal(report.physicalAttempts.SUPERVISOR, 1)
  assert.equal(report.physicalAttempts.EXECUTOR, 0)
  assert.equal(hash(bytes.toString('utf8')), report.controllerFirstFailure!.sha256)
  assert.equal(bytes.includes(Buffer.from(fakeSecret)), false)
  assert.equal(report.roles.SUPERVISOR.usage, null)
})
for (const [mode, category] of cases) it('offline Supervisor failure persists and stops Executor: ' + mode, async test => {
  const app = await setup(test, mode), result = await app.run()
  assert.equal(result.status, 'NOT_COMPLETED')
  const report = app.writer.finish('NOT_COMPLETED')
  assert.equal(report.planning?.category === 'UNKNOWN' ? report.roles.SUPERVISOR.category : report.planning?.category ?? report.roles.SUPERVISOR.category, category)
  assert.deepEqual(app.wires, ['SUPERVISOR'])
  assert.equal(report.physicalAttempts.SUPERVISOR, 1); assert.equal(report.physicalAttempts.EXECUTOR, 0)
  assert.equal(report.roles.EXECUTOR.phase, 'NOT_REQUESTED'); assert.equal(report.roles.EXECUTOR.usage, null)
  assert.equal(report.roles.SUPERVISOR.requestDelivered, 'UNKNOWN')
  assert.equal(report.roles.SUPERVISOR.httpStatus, typeof mode === 'number' ? mode : ['dns', 'connection', 'abort', 'transport timeout', 'unknown'].includes(mode) ? null : 200)
  assert.equal(await readFile(app.task.sourcePath, 'utf8'), app.task.initialSource)
  if (mode === 'plan parse') { assert.equal(report.planning?.planParsingEntered, true); assert.equal(report.planning?.planValidatorEntered, false) }
  if (mode === 'plan validation') assert.equal(report.planning?.planValidatorEntered, true)
  if (mode === 'missing usage' || mode === 'invalid usage' || typeof mode === 'number') assert.equal(report.roles.SUPERVISOR.usage, null)
  const directory = path.join(app.root, 'failure-evidence')
  for (const name of await readdir(directory)) {
    const text = await readFile(path.join(directory, name), 'utf8')
    for (const forbidden of [fakeSecret, 'Authorization:', 'Cookie:', 'PRIVATE_PROMPT', 'TEST_ONLY-sentinel']) assert.ok(!text.includes(forbidden), name)
  }
  assert.equal(JSON.parse(await readFile(path.join(directory, 'failure-report.json'), 'utf8')).status, 'NOT_COMPLETED')
})

it('configured deadline is recorded without inferring delivery', async test => {
  const app = await setup(test, 'deadline')
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = app.run()
  await app.transportStarted
  test.mock.timers.tick(TRIAL_LIMITS.timeoutMs - 1)
  assert.equal(app.providers.snapshot().failureTelemetry.SUPERVISOR.deadlineReached, false)
  test.mock.timers.tick(1)
  const result = await pending
  assert.equal(result.status, 'NOT_COMPLETED')
  const report = app.writer.finish('NOT_COMPLETED')
  assert.equal(report.roles.SUPERVISOR.category, 'PROVIDER_TIMEOUT')
  assert.equal(report.roles.SUPERVISOR.deadlineReached, true)
  assert.equal(report.roles.SUPERVISOR.abortSignalTriggered, true)
  assert.ok(Number.isFinite(report.roles.SUPERVISOR.durationMs))
  assert.equal(report.roles.SUPERVISOR.httpStatus, null); assert.equal(report.roles.SUPERVISOR.usage, null)
  assert.equal(report.physicalAttempts.SUPERVISOR, 1); assert.equal(report.physicalAttempts.EXECUTOR, 0)
  assert.equal(TRIAL_LIMITS.timeoutMs, 150000)
})

it('explicit signal abort is distinct from local deadline and does not retain error payload', () => {
  const telemetry = createTrialFailureTelemetry(), controller = new AbortController()
  telemetry.begin('SUPERVISOR'); telemetry.attempted('SUPERVISOR'); telemetry.transport('SUPERVISOR')
  controller.abort(); telemetry.fail('SUPERVISOR', new DOMException(fakeSecret, 'AbortError'), controller.signal)
  const state = telemetry.snapshot().SUPERVISOR
  assert.equal(state.category, 'PROVIDER_ABORTED'); assert.equal(state.abortSignalTriggered, true)
  assert.equal(state.deadlineReached, false); assert.ok(!JSON.stringify(state).includes(fakeSecret))
})

it('late response after timeout cannot overwrite the failed telemetry or fill unknown usage', () => {
  const telemetry = createTrialFailureTelemetry(), controller = new AbortController()
  telemetry.begin('SUPERVISOR'); telemetry.attempted('SUPERVISOR'); telemetry.transport('SUPERVISOR')
  telemetry.deadline('SUPERVISOR'); controller.abort(); telemetry.fail('SUPERVISOR', undefined, controller.signal)
  const failed = telemetry.snapshot()
  telemetry.headers('SUPERVISOR', 200); telemetry.body('SUPERVISOR')
  telemetry.verified('SUPERVISOR', { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, true); telemetry.success('SUPERVISOR')
  assert.deepEqual(telemetry.snapshot(), failed)
})

it('writer strips unapproved fields and rejects unsafe state values without logging them', async test => {
  const app = await setup(test, 401), state = createTrialFailureTelemetry().snapshot().SUPERVISOR
  app.writer.observe({ kind: 'TRIAL_PROVIDER_STATE', detail: { ...state, Authorization: fakeSecret, Cookie: fakeSecret, body: fakeSecret,
    providerId: fakeSecret, modelId: fakeSecret, allowedEndpoint: 'https://user:secret@bad.invalid/?token=' + fakeSecret } })
  app.writer.finish('NOT_COMPLETED')
  const log = await readFile(path.join(app.root, 'failure-evidence/safe-events.jsonl'), 'utf8')
  assert.ok(!log.includes(fakeSecret)); assert.ok(log.includes('trial-supervisor'))
})

it('persistence failure prevents dispatch and cannot produce a successful report', async test => {
  const app = await setup(test, 401)
  await mkdir(path.join(app.root, 'failure-evidence/safe-events.jsonl'))
  await assert.rejects(app.run(), /PERSISTENCE_FAILED/)
  assert.equal(app.wires.length, 0)
  assert.throws(() => app.writer.finish('TASK_COMPLETED'), /PERSISTENCE_FAILED/)
})

it('fresh evidence creation refuses an existing directory without overwriting its files', async test => {
  const app = await setup(test, 401), file = path.join(app.root, 'failure-evidence/binding.json'), before = await readFile(file)
  assert.throws(() => createTrialFailureEvidence(app.root, app.binding))
  assert.deepEqual(await readFile(file), before)
})

it('CLI nonzero exit leaves a failure report and both roles NOT_REQUESTED without TTY authorization', async test => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trial-failure-cli-'))
  const prepared = spawnSync(process.execPath, ['--import', guard, '--import', 'tsx', 'scripts/run-real-model-coding-trial.ts', 'prepare', root],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 20000, env: { ...process.env, MINICODE_P0_B_TEST_GUARD: guard } })
  assert.equal(prepared.status, 0, prepared.stderr)
  const child = spawnSync(process.execPath, ['--import', guard, '--import', 'tsx', 'scripts/run-real-model-coding-trial.ts', 'live', root],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 20000, env: { ...process.env, MINICODE_P0_B_TEST_GUARD: guard } })
  assert.equal(child.status, 1, child.stderr)
  const report = JSON.parse(await readFile(path.join(root, 'failure-evidence/failure-report.json'), 'utf8'))
  assert.equal(report.status, 'NOT_COMPLETED'); assert.equal(report.physicalAttempts.SUPERVISOR, 0); assert.equal(report.physicalAttempts.EXECUTOR, 0)
  assert.equal(report.roles.SUPERVISOR.usage, null)
})

it('a forged LIVE JSON cannot reach HTTP or adopt a TEST_ONLY authorization', async test => {
  const app = await setup(test, 401)
  await assert.rejects(runSameProcessLiveTrial({ root: app.root, authorization: { kind: 'TERMINAL_LIVE_CONSENT' }, nodeOptions: `--import=${guard}`,
    reviewCandidate: async () => ({}) }), /READINESS_BLOCKED/)
  assert.equal(app.wires.length, 0)
})
