import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { prepareDiagnosticTrial, runObservedStreamingTrial as observedStreamingEntry } from '../scripts/diagnostic-streaming-entry.js'
import { localFixture } from '../scripts/prepare-real-streaming-trial.js'
import { diagnosticStreamingFixture, type DiagnosticFault } from '../scripts/diagnostic-streaming-fixture.js'
import { observeCodingOperation } from '../scripts/diagnostic-coding-entry.js'
import { createTrialProviders, TRIAL_MODELS, TRIAL_LIMITS, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { runTestOnlySameProcessTrial } from '../src/multi-agent/same-process-trial-launcher.js'
import { offlineCandidateExecution } from './trusted-candidate-execution-fixture.js'
import { TTL_STARTER, TTL_REQUIREMENTS, createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { startOfflineResponsesFixture } from '../scripts/streaming-offline-fixture.js'
import { HistoryStore } from '../src/web/history-store.js'
import { loadCapturedRun } from '../src/web/capture-view.js'
import { ControlledRunDiagnostics } from '../src/web/controlled-run-diagnostics.js'
import { withRunDiagnostics } from '../src/runtime/provider/diagnostic-observation.js'

const sourceRoot = fileURLToPath(new URL('../', import.meta.url))
const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const runObservedStreamingTrial = (directory: string, root: string, transport: typeof fetch) => observedStreamingEntry(directory, root, transport, { observeProcessExit: false })
async function temporary() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-v3-'))
  return { root, store: new HistoryStore(root, path.join(root, 'absent')), cleanup: async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true })
  } }
}
const check = (detail: Awaited<ReturnType<typeof loadCapturedRun>>, id: string) => detail.diagnostic!.checks.find(item => item.checkId === id)!

it('actual controlled entry normal path preserves both roles, budgets and no false failure', async () => {
  const app = await temporary(), fixture = await localFixture()
  try {
    const result = await runObservedStreamingTrial(path.join(app.root, 'run'), app.root, fixture.transport)
    assert.equal(result.summary.status, 'PASS'); assert.equal(result.summary.physicalRequests, 2)
    assert.deepEqual(result.summary.results.map(role => role.physicalRequests), [1, 1])
    assert.equal(result.summary.codingTaskCompleted, false); assert.equal(result.summary.realModelRequests, 0)
    const detail = await loadCapturedRun(app.store, path.basename(result.diagnostic.directory!))
    assert.equal(detail.diagnostic!.status, 'PASS'); assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'NOT_APPLICABLE')
    assert.equal(detail.evidence[0].fields.accountedPhysicalRequests, 2)
  } finally { await fixture.close(); await app.cleanup() }
})

for (const fault of ['output', 'model', 'usage', 'missing', 'failed', 'disconnect', 'timeout', 'abort'] as DiagnosticFault[]) {
  it(`actual controlled entry ${fault} fails safely with one request per role and independent Executor success`, async () => {
    const app = await temporary(), fixture = await diagnosticStreamingFixture(fault)
    try {
      const result = await runObservedStreamingTrial(path.join(app.root, 'run'), app.root, fixture.transport)
      assert.equal(result.summary.status, 'FAILED')
      console.log(JSON.stringify({ offlineFault: fault, firstUnderlyingError: result.summary.results[0].firstError, physicalRequests: result.summary.physicalRequests }))
      assert.equal(result.summary.physicalRequests, 2); assert.equal(result.summary.results[1].status, 'PASS_STREAMING_COMPATIBILITY_ONLY')
      const detail = await loadCapturedRun(app.store, path.basename(result.diagnostic.directory!))
      assert.equal(detail.diagnostic!.status, 'INSUFFICIENT_EVIDENCE'); assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
      assert.notEqual(detail.diagnostic!.finding.firstObservedFailure, 'NOT_VERIFIED')
      assert.equal(check(detail, 'executor').status, 'PASS'); assert.equal(detail.diagnostic!.capture!.toolsExecuted, 0)
      assert.equal(detail.diagnostic!.capture!.billing, 'NO_REAL_MODEL_OFFLINE')
      if (fault === 'output') {
        assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'RESPONSES_OUTPUT_INVALID')
        assert.equal(check(detail, 'output-shape').status, 'FAIL')
      }
      const wrapper = detail.diagnostic!.observedEvents.find(event => event.code === 'RESPONSES_FINAL_REJECTED')
      if (wrapper?.causeEventId) assert.ok(detail.diagnostic!.observedEvents.some(event => event.eventId === wrapper.causeEventId && event.requestId === wrapper.requestId && event.code !== null))
    } finally { await fixture.close(); await app.cleanup() }
  })
}

it('diagnostic persistence failure cannot change original successful controlled result', async () => {
  const app = await temporary(), fixture = await localFixture()
  try {
    const result = await runObservedStreamingTrial(path.join(app.root, 'run'), path.join(app.root, 'missing-root'), fixture.transport)
    assert.equal(result.summary.status, 'PASS'); assert.equal(result.summary.physicalRequests, 2)
    assert.equal(result.diagnostic.available, false); assert.equal(result.diagnostic.directory, null)
  } finally { await fixture.close(); await app.cleanup() }
})

it('mandatory result archive error remains thrown; underlying rejection survives lifecycle failure', async () => {
  const app = await temporary(), fixture = await diagnosticStreamingFixture('output'), run = path.join(app.root, 'run')
  try {
    await assert.rejects(runObservedStreamingTrial(run, app.root, async (target, init) => {
      const response = await fixture.transport(target, init)
      if (JSON.parse(String(init?.body)).model === TRIAL_MODELS.EXECUTOR) await writeFile(path.join(run, 'summary.json'), 'EXCLUSIVE_EXISTING', { flag: 'wx' })
      return response
    }), { code: 'EEXIST' })
    assert.equal(await readFile(path.join(run, 'summary.json'), 'utf8'), 'EXCLUSIVE_EXISTING')
    const loaded = await app.store.load(), detail = loaded.details[0]
    assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'RESPONSES_OUTPUT_INVALID')
    assert.ok(detail.diagnostic!.observedEvents.some(event => event.code === 'RESULT_ARCHIVE_FAILED'))
  } finally { await fixture.close(); await app.cleanup() }
})

it('scoped observer isolates concurrent distinct runs and finish is idempotent', async () => {
  const app = await temporary()
  const captures: ControlledRunDiagnostics[] = []
  try {
    const operations = [1, 2].map(async () => {
      const diagnostics = new ControlledRunDiagnostics({ outputsRoot: app.root, mode: 'OFFLINE_SSE_FIXTURE', noTools: true, observeProcessExit: false })
      captures.push(diagnostics)
      const fixture = await localFixture()
      try {
        const result = await withRunDiagnostics(diagnostics.observer, () => import('../scripts/prepare-real-streaming-trial.js').then(module => module.runOfflineTrial(path.join(app.root, `run-${randomUUID()}`), fixture.transport)))
        diagnostics.finish('SUCCEEDED', result)
        return result
      } finally { await fixture.close() }
    })
    const results = await Promise.all(operations)
    assert.notEqual(results[0].runId, results[1].runId)
    const loaded = await app.store.load(); assert.equal(loaded.details.length, 2)
    for (const detail of loaded.details) assert.equal(check(detail, 'identity').status, 'PASS')
    const capture = captures[0].capture!
    const before = capture.finish('SUCCEEDED').snapshot
    assert.deepEqual(capture.finish('FAILED').snapshot, before)
  } finally { for (const diagnostics of captures) diagnostics.capture?.detachExitObserver(); await app.cleanup() }
})

it('duplicate and conflicting observations in the actual entry never change result or dispatch count', async () => {
  for (const conflict of [false, true]) {
    const app = await temporary(), fixture = await localFixture()
    const diagnostics = new ControlledRunDiagnostics({ outputsRoot: app.root, mode: 'OFFLINE_SSE_FIXTURE', noTools: true, observeProcessExit: false })
    try {
      const result = await withRunDiagnostics({ provider: event => {
        diagnostics.observer.provider(event)
        diagnostics.observer.provider(conflict ? { ...event, taskId: 'foreign-task' } : event)
      } }, () => import('../scripts/prepare-real-streaming-trial.js').then(module => module.runOfflineTrial(path.join(app.root, 'run'), fixture.transport)))
      diagnostics.finish('SUCCEEDED', result)
      assert.equal(result.status, 'PASS'); assert.equal(result.physicalRequests, 2)
      const snapshot = diagnostics.capture!.finish('FAILED').snapshot
      assert.equal(snapshot.bindingValid, !conflict)
      if (!conflict) assert.ok(snapshot.duplicateEvents > 0)
      const detail = await loadCapturedRun(app.store, path.basename(diagnostics.capture!.directory))
      assert.equal(detail.diagnostic!.status, conflict ? 'INSUFFICIENT_EVIDENCE' : 'PASS')
    } finally { await fixture.close(); await app.cleanup() }
  }
})

it('same Task in different Runs remains isolated and invalid cause links cannot create verified evidence', async () => {
  const app = await temporary(), taskId = `task-${randomUUID()}`
  try {
    for (const runId of [`run-${randomUUID()}`, `run-${randomUUID()}`]) {
      const diagnostics = new ControlledRunDiagnostics({ outputsRoot: app.root, mode: 'OFFLINE_SSE_FIXTURE', identity: { taskId, runId }, observeProcessExit: false })
      diagnostics.record({ stage: 'ENTRY', phase: 'ENTRY_REJECTED', code: 'ENTRY_REJECTED', causeEventId: 'missing-event' })
      diagnostics.finish('FAILED')
    }
    const details = (await app.store.load()).details
    assert.equal(details.length, 2); assert.notEqual(details[0].summary.runId, details[1].summary.runId)
    for (const detail of details) { assert.equal(check(detail, 'identity').status, 'FAIL'); assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED') }
  } finally { await app.cleanup() }
})

it('role/model mismatch and cross-role request reuse invalidate diagnostic binding without execution', async () => {
  const app = await temporary()
  try {
    for (const mismatch of ['model', 'request']) {
      const identity = { taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}` }
      const diagnostics = new ControlledRunDiagnostics({ outputsRoot: app.root, mode: 'OFFLINE_SSE_FIXTURE', identity, observeProcessExit: false })
      diagnostics.observer.provider({ ...identity, eventId: 'supervisor:1', requestId: 'shared-request', role: 'SUPERVISOR', providerId: 'trial-supervisor', model: 'gpt-6.1-sol', phase: 'REQUEST_STARTED' })
      diagnostics.observer.provider({ ...identity, eventId: 'executor:1', requestId: mismatch === 'request' ? 'shared-request' : 'executor-request', role: 'EXECUTOR', providerId: 'trial-executor', model: mismatch === 'model' ? 'gpt-6.1-sol' : 'deepseek-v4-pro-0813', phase: 'REQUEST_STARTED' })
      const result = diagnostics.finish('FAILED')
      const detail = await loadCapturedRun(app.store, path.basename(result.directory!))
      assert.equal(check(detail, 'identity').status, 'FAIL'); assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    }
  } finally { await app.cleanup() }
})

for (const failure of ['plan', 'candidate']) it(`actual Coding Trial ${failure} rejection is observed without tools, approval or changed source`, async () => {
  const app = await temporary(), workspace = path.join(app.root, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  const runner = createTTLRunner(pathToFileURL(path.join(sourceRoot, 'node_modules/typescript/lib/typescript.js')).href)
  const task: TrialTask = { taskId: `coding-task-${randomUUID()}`, runId: `coding-run-${randomUUID()}`, objective: 'Offline diagnostic contract check',
    initialSource: TTL_STARTER, requirements: TTL_REQUIREMENTS, sourcePath: path.join(workspace, 'src/ttl-cache.ts'), runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: sha(runner), responsesStreaming: true }
  await writeFile(task.sourcePath, TTL_STARTER); await writeFile(task.runnerPath, runner)
  await writeFile(path.join(app.root, 'task.json'), JSON.stringify(task)); await writeFile(path.join(app.root, 'freeze.json'), JSON.stringify({ taskDigest: sha256Canonical(task), sourceSha256: sha(TTL_STARTER), runnerSha256: sha(runner) }))
  const fixture = await startOfflineResponsesFixture({ transformText: (text, role) => role === (failure === 'plan' ? 'SUPERVISOR' : 'EXECUTOR') ? '{"wrong":true}' : text })
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, streaming: true,
    transports: { SUPERVISOR: fixture.transport, EXECUTOR: fixture.transport }, readCredential: () => 'OFFLINE_SENTINEL', claimRequest: () => {} })
  try {
    const result = await observeCodingOperation({ outputsRoot: app.root, identity: task, mode: 'OFFLINE_SSE_FIXTURE', observeProcessExit: false }, () => runTestOnlySameProcessTrial({ root: app.root, providers,
      candidateExecution: { mode: 'TEST_ONLY_ISOLATED', adapter: offlineCandidateExecution(workspace).adapter },
      nodeOptions: '', authorization: { kind: 'TEST_ONLY_TRIAL_AUTHORIZATION', taskDigest: sha256Canonical(task), configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS), models: TRIAL_MODELS, limits: TRIAL_LIMITS,
        riskAcceptance: 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST', confirmedBy: 'OFFLINE_CONTROLLER', expiresAt: new Date(Date.now() + 60000).toISOString() },
      reviewCandidate: async () => { throw new Error('REVIEW_MUST_NOT_RUN') } }))
    assert.equal(result.result.status, 'NOT_COMPLETED'); assert.equal(result.result.codingAuthorizationIssued, false)
    assert.equal(await readFile(task.sourcePath, 'utf8'), TTL_STARTER)
    const detail = await loadCapturedRun(app.store, path.basename(result.diagnostic.directory!))
    assert.equal(check(detail, failure).status, 'FAIL'); assert.equal(check(detail, 'terminal').status, 'NOT_APPLICABLE')
    assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    assert.equal(fixture.counts.SUPERVISOR, 1); assert.equal(fixture.counts.EXECUTOR, failure === 'plan' ? 0 : 1)
  } finally { await providers.dispose(); await fixture.close(); await app.cleanup() }
})

it('new preparation actual CLI PRECHECK passes; output failure exits nonzero and survives process exit', async () => {
  const app = await temporary(), directory = path.join(app.root, 'preparation')
  try {
    await prepareDiagnosticTrial(directory, app.root)
    const entry = path.join(sourceRoot, 'scripts/diagnostic-streaming-entry.ts')
    const normal = spawnSync(process.execPath, ['--import', 'tsx', entry, '--mode', 'PRECHECK', '--preparation', directory], { cwd: sourceRoot, timeout: 20000, encoding: 'utf8' })
    assert.equal(normal.status, 0, normal.stderr)
    const invalid = spawnSync(process.execPath, ['--import', 'tsx', entry, '--mode', 'PRECHECK', '--preparation', directory, '--fault', 'output'], { cwd: sourceRoot, timeout: 20000, encoding: 'utf8' })
    assert.equal(invalid.status, 1, invalid.stderr)
    const details = (await app.store.load()).details
    assert.equal(details.length, 2)
    assert.ok(details.some(detail => detail.diagnostic!.capture!.processExitCode === 1 && detail.diagnostic!.finding.firstObservedFailure === 'RESPONSES_OUTPUT_INVALID'))
    assert.ok(details.some(detail => detail.diagnostic!.status === 'PASS' && detail.diagnostic!.capture!.processExitCode === 0))
    const denied = spawnSync(process.execPath, ['--import', 'tsx', entry, '--mode', 'LIVE', '--preparation', directory], { cwd: sourceRoot, timeout: 10000, encoding: 'utf8' })
    assert.equal(denied.status, 1)
    assert.ok(!(await readdir(directory)).includes('live-consent-consumed.json'))
  } finally { await app.cleanup() }
})
