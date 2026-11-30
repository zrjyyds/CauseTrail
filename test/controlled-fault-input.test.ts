import assert from 'node:assert/strict'
import { it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, symlink } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { DiagnosticCapture } from '../src/web/diagnostic-capture.js'
import { HistoryStore } from '../src/web/history-store.js'
import { loadControlledFaultInput, parseShadowInput, verifyControlledFaultSources } from '../src/web/controlled-fault-input.js'
import { referenceHash, projectionHash } from '../src/web/diagnostic-reference-input.js'
import { freezeShadow, readSealedShadow, readShadow, runShadow, runShadowWorker, compareShadow } from '../src/multi-agent/shadow-diagnosis.js'
import { freezeDiagnosisInput, validateSupervisorDiagnosis, evaluateSupervisorDiagnosis } from '../src/multi-agent/supervisor-diagnosis-contract.js'
import { simulatedDiagnosisAnswer } from '../src/multi-agent/supervisor-diagnosis-offline.js'
import { loadShadowDiagnosis } from '../src/web/shadow-diagnosis-view.js'
import { prepareFaultVersions } from '../src/web/fault-version-capture.js'
import { startWebConsole } from '../src/web/server.js'
import { runCapturedFault } from '../scripts/run-shadow-diagnosis.js'
import type { TaskDetail } from '../src/web/contracts.js'
import type { FaultExecution } from '../src/web/fault-context.js'

const root = await mkdtemp(path.join(os.tmpdir(), 'controlled-fault-'))
const store = new HistoryStore(root, '')
const task = { taskId: 'task-multi-attempt', runId: 'run-multi-attempt' }
const execution = (): FaultExecution => ({ executionDomainId: 'domain-one', domainAttemptId: `attempt-${randomUUID()}`, stepId: 'B', attemptId: `step-${randomUUID()}` })
const output = () => path.join(root, randomUUID())
async function fixture(options: { execution?: FaultExecution; versions?: boolean; missing?: boolean; successful?: boolean } = {}) {
  const workspace = output()
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'source.ts'), 'export const value = 1\n')
  await writeFile(path.join(workspace, 'check.mjs'), 'export const testVersion = 1\n')
  await writeFile(path.join(workspace, 'package.json'), '{"type":"module"}')
  const binding = options.execution ?? execution()
  const capture = new DiagnosticCapture(root, task, { mode: 'OFFLINE_SSE_FIXTURE', runKind: 'CODING_TRIAL', execution: binding, observeProcessExit: false,
    ...(options.versions === false ? {} : { versionSources: { root: workspace, files: [
      { id: 'source', kind: 'SOURCE' as const, relative: options.missing ? 'missing.ts' : 'source.ts' },
      { id: 'test', kind: 'TEST_SCRIPT' as const, relative: 'check.mjs' }, { id: 'config', kind: 'CONFIG' as const, relative: 'package.json' },
    ] } }) })
  const observation = { ...task, execution: binding, requestId: 'same-request', role: 'SUPERVISOR' as const, providerId: 'trial-supervisor', model: 'gpt-6.1-sol' }
  capture.observe({ ...observation, eventId: 'start', phase: 'REQUEST_STARTED' })
  capture.observe({ ...observation, eventId: 'failure', phase: options.successful ? 'STAGE_OBSERVED' : 'STAGE_REJECTED', stage: 'TRUSTED_EXECUTION',
    ...(options.successful ? { controlType: 'TASK_COMPLETED' as const } : { code: 'RUN_FAILED' }) })
  const result = capture.finish(options.successful ? 'SUCCEEDED' : 'FAILED')
  assert.equal(result.persisted, true)
  return { workspace, binding, capture, snapshot: result.snapshot, name: path.basename(capture.directory),
    input: () => loadControlledFaultInput(store, path.basename(capture.directory), 'controlled-coding-one') }
}
it('new arbitrary controlled Case ID freezes and seals using the existing offline Supervisor contract', async () => {
  const sample = await fixture()
  const input = await sample.input()
  const directory = output()
  const result = await runCapturedFault(root, sample.name, input.caseId, directory)
  assert.equal(result.status, 'PASS_OFFLINE_CONTRACT')
  const sealed = await readSealedShadow(directory)
  assert.deepEqual(sealed.manifest.execution, sample.binding)
  assert.equal(sealed.result.diagnosis.validation.value.binding.execution.attemptId, sample.binding.attemptId)
  assert.equal(sealed.result.diagnosis.status, 'PASS_OFFLINE_CONTRACT')
  assert.equal(sealed.result.realModelRequests, 0)
  assert.equal(sealed.result.toolsExecuted, 0)
  assert.ok('rootAccuracy' in result)
  assert.equal(result.rootAccuracy, 'NOT_SCORABLE')
  assert.equal(result.rootAccuracyDenominator, 0)
  assert.equal(result.codexVsCauseTrail, 'NOT_COMPARABLE')
  assert.equal(sealed.result.diagnosis.evaluationItems.find((item: { criterionId: string }) => item.criterionId === 'diagnosis-attempt-binding').resultStatus, 'PASS')
})
it('two attempts with identical Task/Run/Request remain independently bound', async () => {
  const first = await fixture(), second = await fixture()
  const left = await first.input(), right = await second.input()
  const one = await freezeShadow(left, output(), undefined, root)
  const two = await freezeShadow(right, output(), undefined, root)
  assert.notEqual(one.inputDigest, two.inputDigest)
  assert.notEqual(one.execution?.domainAttemptId, two.execution?.domainAttemptId)
  const target = freezeDiagnosisInput(left)
  const answer = simulatedDiagnosisAnswer(target)
  answer.binding.execution = right.execution
  assert.deepEqual(validateSupervisorDiagnosis(answer, target), { ok: false, code: 'DIAGNOSIS_BINDING_REJECTED' })
  assert.equal(evaluateSupervisorDiagnosis(target, validateSupervisorDiagnosis(answer, target), true)
    .find(item => item.criterionId === 'diagnosis-attempt-binding')?.resultStatus, 'FAIL')
  delete answer.binding.execution
  assert.equal(validateSupervisorDiagnosis(answer, target).ok, false)
})
it('Supervisor success and Executor failure in one bound coding attempt retain separate original requests', async () => {
  const binding = execution()
  const capture = new DiagnosticCapture(root, task, { mode: 'OFFLINE_SSE_FIXTURE', runKind: 'CODING_TRIAL', execution: binding, observeProcessExit: false })
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const identity = { ...task, execution: binding, role, requestId: `${role}-request`,
      providerId: role === 'SUPERVISOR' ? 'trial-supervisor' : 'trial-executor', model: role === 'SUPERVISOR' ? 'gpt-6.1-sol' : 'deepseek-v4-pro-0813' }
    capture.observe({ ...identity, eventId: `${role}-start`, phase: 'REQUEST_STARTED' })
    capture.observe({ ...identity, eventId: `${role}-terminal`, phase: role === 'SUPERVISOR' ? 'RESPONSE_VALIDATED' : 'REQUEST_FAILED',
      ...(role === 'EXECUTOR' ? { code: 'RESPONSES_OUTPUT_INVALID' } : {}) })
  }
  assert.equal(capture.finish('FAILED').persisted, true)
  const input = await loadControlledFaultInput(store, path.basename(capture.directory), 'two-role-coding')
  assert.equal(input.targetRole, 'EXECUTOR')
  assert.equal(input.requestId, 'EXECUTOR-request')
  assert.equal(input.observedEvents.some(event => event.requestId === 'SUPERVISOR-request'), true)
  assert.equal((await runShadow(input, output(), { sourcesRoot: root })).status, 'PASS_OFFLINE_CONTRACT')
})
for (const key of ['executionDomainId', 'domainAttemptId', 'stepId', 'attemptId'] as const) {
  it(`cross-${key} evidence cannot be relabeled by changing Request ID or projection hash`, async () => {
    const input = await (await fixture()).input()
    input.capture.events[0].execution![key] = key === 'domainAttemptId' ? `attempt-${randomUUID()}` : 'other'
    input.requestId = 'changed-request'
    input.projectionSha256 = projectionHash({ summary: input.summary, evidence: input.evidence, observedEvents: input.observedEvents })
    assert.throws(() => parseShadowInput(input), /FAULT_ATTEMPT_BINDING/)
  })
}
for (const key of ['taskId', 'runId', 'requestId'] as const) {
  it(`cross-${key} events are rejected`, async () => {
    const input = await (await fixture()).input()
    input.capture.events[0][key] = 'wrong'
    assert.throws(() => parseShadowInput(input), /FAULT_ATTEMPT_BINDING/)
  })
}
it('missing execution context or missing one required identity does not default to a prior attempt', async () => {
  const input = await (await fixture()).input()
  const raw = JSON.parse(JSON.stringify(input))
  delete raw.capture.manifest.execution
  assert.throws(() => parseShadowInput(raw))
  delete raw.execution.stepId
  assert.throws(() => parseShadowInput(raw))
})
it('source A and authorized config/test hashes are captured at failure, not read from later B', async () => {
  const sample = await fixture()
  await writeFile(path.join(sample.workspace, 'source.ts'), 'export const value = 2\n')
  const input = await sample.input()
  assert.equal(input.permittedSourceVersion, 'CAPTURED_AT_FAILURE_OBSERVATION')
  assert.equal(input.capture.versionObservation?.entries[0].sha256, referenceHash('export const value = 1\n'))
  assert.equal(input.capture.versionObservation?.entries[1].kind, 'TEST_SCRIPT')
  assert.equal(input.capture.versionObservation?.entries[2].kind, 'CONFIG')
  const later = await fixture({ successful: true })
  await assert.rejects(later.input(), /FAULT_CAPTURE_UNAVAILABLE/)
  const directory = output()
  await freezeShadow(input, directory, undefined, root)
  await writeFile(path.join(sample.workspace, 'source.ts'), 'export const value = 3\n')
  assert.equal((await readShadow(directory)).input.payload.permittedSourceVersion, 'CAPTURED_AT_FAILURE_OBSERVATION')
})
for (const options of [{ versions: false }, { missing: true }]) {
  it(`unavailable T0 source is explicitly unverified: ${JSON.stringify(options)}`, async () => {
    const input = await (await fixture(options)).input()
    assert.equal(input.permittedSourceVersion, 'NOT_VERIFIED_NO_PINNED_T0_CODE')
    if (options.missing) assert.equal(input.capture.versionObservation?.entries[0].status, 'NOT_VERIFIED')
    const result = await runShadow(input, output(), { sourcesRoot: root })
    assert.equal(result.status, 'PASS_OFFLINE_CONTRACT')
  })
}
it('a post-hoc hash cannot replace a version witness and pass original source verification', async () => {
  const sample = await fixture()
  const input = await sample.input()
  input.capture.versionObservation!.entries[0].sha256 = referenceHash('post-hoc source')
  input.projectionSha256 = projectionHash({ summary: input.summary, evidence: input.evidence, observedEvents: input.observedEvents })
  await assert.rejects(freezeShadow(input, output(), undefined, root), /FAULT_SOURCE_CHANGED/)
  input.capture.versionObservation!.observedAt = new Date(Date.now() + 10000).toISOString()
  assert.throws(() => parseShadowInput(input), /FAULT_VERSION_WITNESS/)
})
it('source file mutation after loading is rejected before freeze; a missing authorized root is rejected', async () => {
  const sample = await fixture(), input = await sample.input()
  await writeFile(path.join(sample.capture.directory, 'events.jsonl'), '')
  await assert.rejects(verifyControlledFaultSources(input, root), /FAULT_SOURCE_BINDING/)
  await assert.rejects(freezeShadow(input, output()), /FAULT_AUTHORIZED_SOURCES_ROOT/)
})
it('partial capture and injected later-attempt evidence fail closed', async () => {
  const sample = await fixture(), input = await sample.input()
  input.capture.integrity = 'PARTIAL'
  assert.throws(() => parseShadowInput(input), /FAULT_CAPTURE_UNAVAILABLE/)
  input.capture.integrity = 'COMPLETE'
  input.observedEvents[0].execution.attemptId = 'other'
  assert.throws(() => parseShadowInput(input), /FAULT_PROJECTION_BINDING/)
})
it('untrusted paths, extra prompts, secret fields and version-source escape do not enter T0', async () => {
  const sample = await fixture(), input = await sample.input()
  await assert.rejects(loadControlledFaultInput(store, '../outside', 'valid'))
  input.sources[0].path = '../outside/manifest.json'
  assert.throws(() => parseShadowInput(input), /FAULT_SOURCE_SCOPE/)
  const raw = JSON.parse(JSON.stringify(await sample.input()))
  raw.evidence[0].fields.Authorization = 'Bearer fake-sensitive'
  assert.throws(() => parseShadowInput(raw))
  raw.prompt = 'untrusted text'
  assert.throws(() => parseShadowInput(raw))
  assert.throws(() => prepareFaultVersions({ root: sample.workspace, files: [{ id: 'source', kind: 'SOURCE', relative: '../source.ts' }] }))
})
it('junction and size restrictions retain explicit unavailable version status', async () => {
  const sample = await fixture()
  const outside = output()
  await mkdir(outside)
  await writeFile(path.join(outside, 'other.ts'), 'outside')
  await symlink(outside, path.join(sample.workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const observe = prepareFaultVersions({ root: sample.workspace, files: [{ id: 'source', kind: 'SOURCE', relative: 'linked/other.ts' }] })
  assert.equal(observe('failure', new Date().toISOString()).entries[0].status, 'NOT_VERIFIED')
  await writeFile(path.join(sample.workspace, 'large.ts'), 'x'.repeat(2 * 1024 * 1024 + 1))
  const large = prepareFaultVersions({ root: sample.workspace, files: [{ id: 'source', kind: 'SOURCE', relative: 'large.ts' }] })
  assert.equal(large('failure', new Date().toISOString()).entries[0].sha256, null)
})
it('no adjudication is loaded before a valid seal; seal/t0 tampering and partial persistence block comparison', async () => {
  const sample = await fixture(), directory = output()
  await freezeShadow(await sample.input(), directory, undefined, root)
  let loaded = false
  await assert.rejects(compareShadow(directory, async () => { loaded = true; throw new Error('must not load') }))
  assert.equal(loaded, false)
  assert.equal(await runShadowWorker(directory), 0)
  const before = referenceHash(await readFile(path.join(directory, 'diagnosis.json')))
  await compareShadow(directory)
  assert.equal(referenceHash(await readFile(path.join(directory, 'diagnosis.json'))), before)
  const raw = JSON.parse(await readFile(path.join(directory, 't0.json'), 'utf8'))
  raw.execution.attemptId = 'wrong'
  await writeFile(path.join(directory, 't0.json'), JSON.stringify(raw))
  await assert.rejects(readSealedShadow(directory))
  await assert.rejects(compareShadow(directory, async () => { loaded = true; throw new Error('must not load') }))
  assert.equal(loaded, false)
})
it('injected diagnosis failures never change the original task or grant execution', async () => {
  for (const fault of ['REFERENCE', 'VERIFIED', 'CROSS_RUN', 'MISSING'] as const) {
    const input = await (await fixture()).input(), before = projectionHash(input)
    const original = { status: 'COMPLETED', validator: 'VALIDATOR_ACCEPTED', checkpoint: 'APPROVED' }
    const result = await runShadow(input, output(), { sourcesRoot: root, fixture: fault })
    assert.equal(result.status, 'INSUFFICIENT_EVIDENCE')
    assert.equal(projectionHash(input), before)
    assert.deepEqual(original, { status: 'COMPLETED', validator: 'VALIDATOR_ACCEPTED', checkpoint: 'APPROVED' })
  }
})
it('existing read-only Web evidence expansion exposes identity and version scope without raw paths or source', async () => {
  const sample = await fixture(), directory = output()
  await runCapturedFault(root, sample.name, 'generic-web-case', directory)
  const details: TaskDetail[] = []
  await loadShadowDiagnosis(store, details, directory)
  const view = details[0].supervisorDiagnoses![0]
  assert.equal(view.status, 'VALIDATED')
  assert.equal(view.evidence[0].fields.attemptId, sample.binding.attemptId)
  assert.equal(view.evidence[0].fields.sourceVersionStatus, 'CAPTURED_AT_FAILURE_OBSERVATION')
  assert.equal(view.shadow?.rootAccuracy, 'NOT_SCORABLE')
  assert.equal(JSON.stringify(view).includes(sample.workspace), false)
  assert.equal(JSON.stringify(view).includes('export const value'), false)
})
it('sensitive execution identities and inconsistent failure observation times are rejected', async () => {
  for (const key of ['executionDomainId', 'stepId', 'attemptId'] as const) {
    await assert.rejects(fixture({ execution: { ...execution(), [key]: 'bearer-sensitive-value' } }))
  }
  const input = await (await fixture()).input()
  input.capture.manifest.startedAt = '2099-01-01T00:00:00.000Z'
  assert.throws(() => parseShadowInput(input), /FAULT_CUTOFF_REJECTED/)
  const earlier = await (await fixture()).input()
  earlier.capture.endedAt = '2000-01-01T00:00:00.000Z'
  assert.throws(() => parseShadowInput(earlier), /FAULT_CUTOFF_REJECTED/)
})
it('Capture rejects missing or mismatched attempt metadata without throwing into the original workflow', async () => {
  for (const binding of [undefined, execution()]) {
    const capture = new DiagnosticCapture(root, task, { mode: 'OFFLINE_SSE_FIXTURE', runKind: 'CODING_TRIAL', execution: execution(), observeProcessExit: false })
    assert.doesNotThrow(() => capture.observe({ ...task, execution: binding, eventId: 'failure', requestId: 'same-request', role: 'SUPERVISOR',
      providerId: 'trial-supervisor', model: 'gpt-6.1-sol', phase: 'STAGE_REJECTED', code: 'RUN_FAILED' }))
    const result = capture.finish('FAILED')
    assert.equal(result.snapshot.integrity, 'PARTIAL')
    assert.equal(result.snapshot.bindingValid, false)
    await assert.rejects(loadControlledFaultInput(store, path.basename(capture.directory), 'missing-binding'))
  }
})
it('manual offline CLI and existing GET-only API restore a sealed generic result without executing diagnosis on refresh', async () => {
  const sample = await fixture(), directory = output()
  const child = spawnSync(process.execPath, ['--import', './test/offline-network-guard.mjs', '--import', 'tsx',
    'scripts/run-shadow-diagnosis.ts', '--capture', root, sample.name, 'generic-cli-case', directory], { encoding: 'utf8', timeout: 30000 })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(JSON.parse(child.stdout.trim()).realModelRequests, 0)
  const before = referenceHash(await readFile(path.join(directory, 'diagnosis.json')))
  const boundId = (await sample.input()).summary.id
  const app = await startWebConsole({ store: new HistoryStore(root, '', directory), distRoot: path.resolve('web/dist'), port: 0, cacheMs: 0 })
  try {
    for (let refresh = 0; refresh < 2; refresh++) {
      const list = await (await fetch(`${app.url}/api/tasks`)).json() as { tasks: { id: string; taskId: string }[] }
      const target = list.tasks.find(entry => entry.id === boundId)!
      const detail = await (await fetch(`${app.url}/api/tasks/${target.id}`)).json() as TaskDetail
      const view = detail.supervisorDiagnoses!.find(entry => entry.caseId === 'generic-cli-case')!
      assert.equal(view.status, 'VALIDATED')
      assert.equal(view.evidence[0].fields.attemptId, sample.binding.attemptId)
      assert.equal(view.source, 'OFFLINE_SIMULATED_PROVIDER')
      assert.equal(view.shadow?.rootAccuracy, 'NOT_SCORABLE')
      const unrelated = list.tasks.find(entry => entry.taskId === task.taskId && entry.id !== boundId)!
      const other = await (await fetch(`${app.url}/api/tasks/${unrelated.id}`)).json() as TaskDetail
      assert.equal(other.supervisorDiagnoses, undefined)
    }
    assert.equal((await fetch(`${app.url}/api/tasks`, { method: 'POST' })).status, 405)
    assert.equal((await fetch(`${app.url}/api/diagnosis/start`)).status, 404)
    assert.equal(referenceHash(await readFile(path.join(directory, 'diagnosis.json'))), before)
    await writeFile(path.join(root, 'delivery-index.json'), JSON.stringify({ captureRoot: root, capture: sample.name, shadowDirectory: directory,
      task, execution: sample.binding, source: 'OFFLINE_SIMULATED_PROVIDER', realModelRequests: 0, originalTaskMutations: 0 }, null, 2))
  } finally { await app.close() }
})
