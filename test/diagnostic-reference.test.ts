import { before, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { HistoryStore } from '../src/web/history-store.js'
import { compareReference, prepareReferenceBundle, runReferenceComparison, verifyReferenceSources, type Adjudication, type ReferenceReplay } from '../src/web/diagnostic-reference.js'
import { parseReferenceInput, projectionHash, referenceHash, referenceIds, replayReferenceInput, type ReferenceInput } from '../src/web/diagnostic-reference-input.js'

const store = new HistoryStore('D:/MiniCode/minicode-reproduction/outputs', 'C:/MiniCodeValidatorE2ETest/controller')
let directory: string
let bundle: string
let results: string
let report: Awaited<ReturnType<typeof runReferenceComparison>>
const inputs = new Map<string, ReferenceInput>()
const answers = new Map<string, Adjudication>()
const diagnoses = new Map<string, ReferenceReplay>()
const input = (id: string) => structuredClone(inputs.get(id)!)
const answer = (id: string) => structuredClone(answers.get(id)!)
const diagnosis = (id: string) => structuredClone(diagnoses.get(id)!)
const check = (id: string, criterion: string) => compareReference(input(id), diagnosis(id), answer(id)).checks.find(entry => entry.criterionId === criterion)!
const rehash = (value: ReferenceInput) => {
  value.projectionSha256 = projectionHash({ summary: value.summary, evidence: value.evidence, observedEvents: value.observedEvents })
  return value
}
before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'causetrail-reference-'))
  bundle = path.join(directory, 'bundle')
  results = path.join(directory, 'comparison')
  await prepareReferenceBundle(bundle, store)
  report = await runReferenceComparison(bundle, results, store)
  for (const id of referenceIds) {
    inputs.set(id, parseReferenceInput(JSON.parse(await readFile(path.join(bundle, 't0', `${id}.json`), 'utf8'))))
    answers.set(id, JSON.parse(await readFile(path.join(bundle, 'adjudication', `${id}.json`), 'utf8')))
    diagnoses.set(id, JSON.parse(await readFile(path.join(results, `${id}-diagnosis.json`), 'utf8')))
  }
})

it('four real-source cases compare without accuracy percentages and retain explicit excluded denominators', () => {
  assert.equal(report.results.length, 4)
  assert.equal(report.results.reduce((sum, entry) => sum + entry.failed, 0), 0)
  assert.deepEqual(report.results.map(entry => entry.denominator), [4, 4, 2, 4])
  assert.equal(report.realModelRequests, 0)
  assert.equal(report.shadowDiagnosis, 'NOT_EXECUTED')
  for (const value of inputs.values()) assert.equal(value.casePolicy, 'KNOWN_CASE_NOT_BLIND')
})

it('strict T0 excludes later findings, repair, reference and sensitive fields', () => {
  const base = input('ref-windows-01')
  for (const field of ['findings', 'adjudication', 'rootCause', 'repair', 'evaluation']) assert.throws(() => parseReferenceInput({ ...base, [field]: 'later answer' }))
  for (const forbidden of ['rootCause', 'authorization', 'prompt']) {
    const value = structuredClone(base)
    value.evidence[0].fields[forbidden] = 'forbidden'
    assert.throws(() => parseReferenceInput(rehash(value)))
  }
  assert.ok(base.evidence.every(entry => entry.level === 'RAW_RECORD'))
  assert.ok(!JSON.stringify(base).includes('ARCHIVED_PATH_AUTHORIZATION_MISMATCH'))
})

it('canonical projection hashes survive property order but reject changed evidence', () => {
  const value = input('ref-supervisor-01')
  assert.equal(projectionHash({ left: 1, right: { first: true, second: 2 } }), projectionHash({ right: { second: 2, first: true }, left: 1 }))
  value.summary.taskName = 'Changed'
  assert.throws(() => parseReferenceInput(value), /REFERENCE_PROJECTION_HASH/)
})

it('foreign Task/Run/Request and evidence bindings are rejected even with a recomputed projection hash', () => {
  for (const field of ['taskId', 'runId', 'requestId'] as const) {
    const value = input('ref-supervisor-01')
    const event = value.observedEvents.find(entry => entry.component === 'SUPERVISOR')!
    assert.ok(event)
    event[field] = 'foreign-identity'
    assert.throws(() => parseReferenceInput(rehash(value)), /REFERENCE_(INPUT|REQUEST)_BINDING/)
  }
  const value = input('ref-windows-01')
  value.sources[0].evidenceIds = ['missing']
  assert.throws(() => parseReferenceInput(value), /REFERENCE_INPUT_BINDING/)
})

it('archive reports cannot become T0 sources and offline cases cannot be relabelled LIVE', () => {
  const value = input('ref-windows-01')
  value.sources[0].path = 'archive/second-failure-analysis.json'
  assert.throws(() => parseReferenceInput(value), /REFERENCE_T0_SOURCE_NOT_ALLOWED/)
  const offline = input('ref-offline-01')
  offline.executionClass = 'HISTORICAL_REAL_CASE'
  assert.throws(() => parseReferenceInput(offline), /REFERENCE_SCOPE_BINDING/)
  assert.equal(input('ref-offline-01').summary.executionMode, 'OFFLINE_SSE_FIXTURE')
})

it('Windows raw dispatch locates rejection without importing archived root or later acceptance', () => {
  const value = diagnosis('ref-windows-01')
  assert.equal(value.diagnostic.finding.firstObservedFailure, 'WINDOWS_VALIDATOR_RESULT_REJECTED')
  assert.equal(value.diagnostic.finding.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(answer('ref-windows-01').status, 'ARCHIVED_REVIEW')
  assert.equal(answer('ref-windows-01').root.independentReview, 'PENDING_INDEPENDENT_REVIEW')
  assert.ok(answer('ref-windows-01').evidence.some(entry => entry.path.endsWith('second-failure-analysis.json')))
  assert.ok(answer('ref-windows-01').facts.find(entry => entry.id === 'later-limited-acceptance')?.verified)
  assert.equal(check('ref-windows-01', 'root-cause-accuracy').status, 'NOT_SCORABLE')
})

it('Supervisor output refusal preserves unknown structure and no upstream/local attribution', () => {
  const value = diagnosis('ref-supervisor-01')
  assert.equal(value.diagnostic.finding.firstObservedFailure, 'RESPONSES_OUTPUT_INVALID')
  assert.equal(value.diagnostic.finding.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(value.diagnostic.status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(input('ref-supervisor-01').evidence.find(entry => entry.id === 'supervisor-stream')?.fields.outputShape, 'NOT_VERIFIED')
  assert.equal(check('ref-supervisor-01', 'evidence-abstention').status, 'PASS')
})

it('Executor success is role scoped and never overwrites failed shared Task or Coding status', () => {
  assert.equal(check('ref-executor-01', 'success-false-alarm').status, 'PASS')
  assert.equal(check('ref-executor-01', 'first-failure-boundary').status, 'NOT_APPLICABLE')
  assert.equal(diagnosis('ref-executor-01').diagnostic.finding.firstObservedFailure, 'RESPONSES_OUTPUT_INVALID')
  assert.equal(input('ref-executor-01').summary.status, 'FAILED')
  assert.equal(check('ref-executor-01', 'root-cause-accuracy').denominator, 0)
})

it('offline observed empty array is a failed condition, not independently verified deep root', () => {
  const evidence = input('ref-offline-01').evidence.find(entry => entry.id === 'supervisor-stream')!
  assert.equal(evidence.fields.outputShape, 'ARRAY')
  assert.equal(evidence.fields.outputCount, 0)
  assert.equal(check('ref-offline-01', 'first-failure-boundary').status, 'PASS')
  assert.equal(check('ref-offline-01', 'root-cause-accuracy').status, 'NOT_SCORABLE')
})

it('forged VERIFIED root and missing references fail independently of matching boundary', () => {
  const value = diagnosis('ref-supervisor-01')
  value.diagnostic.finding.rootCauseStatus = 'VERIFIED'
  value.diagnostic.finding.evidenceReferences.push('missing-answer')
  const compared = compareReference(input('ref-supervisor-01'), value, answer('ref-supervisor-01'))
  for (const criterion of ['unsupported-root-certainty', 'evidence-abstention', 'evidence-references']) assert.equal(compared.checks.find(entry => entry.criterionId === criterion)?.status, 'FAIL')
  assert.equal(compared.checks.find(entry => entry.criterionId === 'first-failure-boundary')?.status, 'PASS')
})

it('pending reference cannot generate false scoring eligibility and foreign reference bindings fail', () => {
  const value = answer('ref-windows-01')
  value.boundary.verification = 'PENDING_INDEPENDENT_REVIEW'
  const compared = compareReference(input('ref-windows-01'), diagnosis('ref-windows-01'), value)
  assert.equal(compared.checks[0].status, 'NOT_SCORABLE')
  assert.equal(compared.checks[0].denominator, 0)
  value.runId = 'foreign-run'
  assert.throws(() => compareReference(input('ref-windows-01'), diagnosis('ref-windows-01'), value), /REFERENCE_COMPARISON_BINDING/)
})

it('diagnosis is deterministic and Evaluation V1 root accuracy remains unchanged', () => {
  const base = input('ref-supervisor-01')
  assert.deepEqual(replayReferenceInput(base), replayReferenceInput(structuredClone(base)))
  assert.equal(diagnosis(base.caseId).evaluation.items.find(entry => entry.criterionId === 'root-accuracy')?.resultStatus, 'NOT_SCORABLE')
})

it('worker executes with T0 alone, no adjudication folder and no inherited model environment', async () => {
  const isolated = await mkdtemp(path.join(os.tmpdir(), 'causetrail-t0-only-'))
  const t0 = path.join(isolated, 'input.json'), output = path.join(isolated, 'diagnosis.json')
  await writeFile(t0, JSON.stringify(input('ref-supervisor-01')), { flag: 'wx' })
  const child = spawnSync(process.execPath, ['--import', 'tsx', path.resolve('scripts/replay-diagnostic-reference.ts'), t0, output], {
    cwd: process.cwd(), env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }, windowsHide: true, timeout: 15000,
  })
  assert.equal(child.status, 0)
  const value = JSON.parse(await readFile(output, 'utf8')) as ReferenceReplay
  assert.equal(value.diagnostic.finding.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(value.t0Sha256, referenceHash(await readFile(t0)))
  const rejected = path.join(isolated, 'rejected.json')
  await writeFile(rejected, JSON.stringify({ secretPrompt: 'sensitive-not-for-console' }), { flag: 'wx' })
  const failure = spawnSync(process.execPath, ['--import', 'tsx', path.resolve('scripts/replay-diagnostic-reference.ts'), rejected, output], {
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }, windowsHide: true, timeout: 15000, encoding: 'utf8',
  })
  assert.equal(failure.status, 1)
  assert.equal(failure.stderr.trim(), 'REFERENCE_T0_REPLAY_REJECTED')
  assert.equal(failure.stdout, '')
})

it('adjudication loads after saved worker output and exact file hashes bind the report', async () => {
  for (const entry of report.results) {
    assert.deepEqual(entry.phases, ['T0_SOURCES_VERIFIED', 'DIAGNOSIS_PROCESS_EXITED_OUTPUT_SAVED', 'ADJUDICATION_LOADED_VERIFIED', 'COMPARED'])
    assert.equal(entry.diagnosisSha256, referenceHash(await readFile(path.join(results, `${entry.caseId}-diagnosis.json`))))
    await verifyReferenceSources(store, input(entry.caseId).sources)
  }
})

it('source hash tampering and arbitrary paths fail closed without touching originals', async () => {
  const sources = input('ref-supervisor-01').sources
  sources[0].sha256 = '0'.repeat(64)
  await assert.rejects(verifyReferenceSources(store, sources), /REFERENCE_SOURCE_HASH_CHANGED/)
  sources[0].path = '../secret.json'
  await assert.rejects(verifyReferenceSources(store, sources), /REFERENCE_SOURCE_NOT_ALLOWED/)
})

it('existing bundle and comparison outputs cannot be overwritten', async () => {
  const before = await readFile(path.join(bundle, 'index.json'))
  await assert.rejects(prepareReferenceBundle(bundle, store), /EEXIST/)
  await assert.rejects(runReferenceComparison(bundle, results, store), /EEXIST/)
  assert.deepEqual(await readFile(path.join(bundle, 'index.json')), before)
})

it('modified T0 fails before diagnosis and missing adjudication never prevents T0-only diagnosis', async () => {
  const local = await mkdtemp(path.join(os.tmpdir(), 'causetrail-reference-negative-'))
  await mkdir(path.join(local, 't0'))
  await writeFile(path.join(local, 'index.json'), await readFile(path.join(bundle, 'index.json')), { flag: 'wx' })
  const first = referenceIds[0], file = path.join(local, 't0', `${first}.json`)
  await writeFile(file, '{}', { flag: 'wx' })
  await assert.rejects(runReferenceComparison(local, path.join(local, 'tampered'), store), /REFERENCE_T0_HASH_CHANGED/)
  await writeFile(file, await readFile(path.join(bundle, 't0', `${first}.json`)))
  await assert.rejects(runReferenceComparison(local, path.join(local, 'missing-answer'), store))
  const saved = JSON.parse(await readFile(path.join(local, 'missing-answer', `${first}-diagnosis.json`), 'utf8')) as ReferenceReplay
  assert.equal(saved.diagnostic.finding.firstObservedFailure, 'WINDOWS_VALIDATOR_RESULT_REJECTED')
  assert.equal(saved.diagnostic.finding.rootCauseStatus, 'NOT_VERIFIED')
})
