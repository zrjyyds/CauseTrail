import assert from 'node:assert/strict'
import { before, it } from 'node:test'
import { mkdtemp, readFile, writeFile, mkdir, copyFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { prepareSupervisorDiagnosis, checkDiagnosisPreparation, consumeDiagnosisAuthorization, liveDiagnosisConfig, diagnosisSourceRoot } from '../src/multi-agent/supervisor-diagnosis-preparation.js'
import { executePreparedDiagnosis } from '../src/multi-agent/supervisor-diagnosis-live-runtime.js'
import { simulatedDiagnosisAnswer, type DiagnosisFixtureFault } from '../src/multi-agent/supervisor-diagnosis-offline.js'
import { diagnosisMessages } from '../src/multi-agent/supervisor-diagnosis-prompt.js'
import { HistoryStore } from '../src/web/history-store.js'
import { loadPreparedDiagnosis } from '../src/web/prepared-diagnosis-view.js'
import { evaluateTask } from '../src/web/evaluation.js'
import { projectionHash } from '../src/web/diagnostic-reference-input.js'
import type { TaskDetail } from '../src/web/contracts.js'

let root: string
let preparation: string
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-diagnosis-live-preparation-'))
  preparation = path.join(root, 'prepared')
  await prepareSupervisorDiagnosis(preparation)
})
async function isolated() {
  const directory = path.join(root, `isolated-${crypto.randomUUID()}`)
  await prepareSupervisorDiagnosis(directory)
  return directory
}
async function target(directory = preparation) {
  const { input } = await checkDiagnosisPreparation(directory)
  const detail: TaskDetail = { summary: input.t0.summary, evidence: input.t0.evidence, diagnostic: input.diagnostic, events: [], findings: [] }
  return detail
}
it('freezes one non-streaming Responses request with independent invocation identity and exact T0', async () => {
  const { manifest, input } = await checkDiagnosisPreparation(preparation)
  assert.notEqual(manifest.taskId, input.payload.taskId); assert.notEqual(manifest.runId, input.payload.runId)
  assert.ok(manifest.requestId.startsWith('diagnosis-request-'))
  assert.equal(input.payload.firstDeterministicFailure, 'RESPONSES_OUTPUT_INVALID')
  assert.equal(liveDiagnosisConfig.stream, false); assert.equal(liveDiagnosisConfig.maxOutputTokens, 4096)
  assert.equal(liveDiagnosisConfig.timeoutMs, 150000); assert.equal(liveDiagnosisConfig.retries, 0)
  assert.equal(liveDiagnosisConfig.maxPhysicalRequests, 1); assert.deepEqual(liveDiagnosisConfig.tools, [])
  assert.equal(projectionHash(diagnosisMessages(input)), manifest.messagesSha256)
  for (const forbidden of ['adjudication', 'Codex', 'second-failure-analysis', 'signedHostProgram', 'actualWorkerProgram', 'ARCHIVED_PATH_AUTHORIZATION_MISMATCH']) assert.equal(JSON.stringify(diagnosisMessages(input)).includes(forbidden), false)
})
it('PRECHECK invokes the original non-streaming Provider once and never consumes live authorization', async () => {
  const outcome = await executePreparedDiagnosis(preparation, { mode: 'PRECHECK' })
  assert.equal(outcome.status, 'PASS_OFFLINE_CONTRACT')
  assert.equal(outcome.record!.state.physicalRequests, 1); assert.equal(outcome.record!.state.realModelRequests, 0)
  assert.equal(outcome.record!.state.billing, 'NO_REAL_MODEL_OFFLINE'); assert.equal(outcome.record!.state.terminal, 'completed')
  assert.equal(outcome.record!.taskId, (await checkDiagnosisPreparation(preparation)).manifest.taskId)
  assert.equal(outcome.record!.toolsExecuted, 0); assert.equal(outcome.record!.checkpointAuthority, 'NONE')
  assert.equal(outcome.record!.result.evaluationItems?.find(item => item.criterionId === 'diagnosis-root-accuracy')?.resultStatus, 'NOT_SCORABLE')
  await assert.rejects(readFile(path.join(preparation, 'live-authorization-consumed.json')), { code: 'ENOENT' })
  const close = JSON.parse(await readFile(path.join(outcome.directory, 'lifecycle-close.json'), 'utf8'))
  assert.equal(close.resultPublished, true); assert.equal(close.processExitCode, null)
})
it('authorization rejects an incorrect digest without consuming or sending anything', async () => {
  await assert.rejects(executePreparedDiagnosis(preparation, { mode: 'LIVE', approveDigest: 'incorrect' }), /HUMAN_APPROVAL/)
  await assert.rejects(readFile(path.join(preparation, 'live-authorization-consumed.json')), { code: 'ENOENT' })
})
it('authorization claims are atomic, exclusive and bound; an already consumed claim blocks the live entry before credentials', async () => {
  const directory = await isolated()
  await executePreparedDiagnosis(directory, { mode: 'PRECHECK' })
  const { manifest } = await checkDiagnosisPreparation(directory)
  const results = await Promise.allSettled([consumeDiagnosisAuthorization(directory, manifest, manifest.frozenDigest), consumeDiagnosisAuthorization(directory, manifest, manifest.frozenDigest)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const claim = JSON.parse(await readFile(path.join(directory, 'live-authorization-consumed.json'), 'utf8'))
  assert.equal(claim.taskId, manifest.taskId); assert.equal(claim.inputDigest, manifest.inputDigest); assert.equal(claim.maxPhysicalRequests, 1)
  await assert.rejects(executePreparedDiagnosis(directory, { mode: 'LIVE', approveDigest: manifest.frozenDigest }), { code: 'EEXIST' })
})
it('LIVE is blocked without successful offline precheck, even with matching digest', async () => {
  const directory = await isolated(), { manifest } = await checkDiagnosisPreparation(directory)
  await assert.rejects(executePreparedDiagnosis(directory, { mode: 'LIVE', approveDigest: manifest.frozenDigest }), { code: 'ENOENT' })
})
for (const fault of ['TERMINAL_MISSING', 'OUTPUT_INVALID', 'MODEL_INVALID', 'USAGE_INVALID', 'HTTP_ERROR', 'TRANSPORT_ERROR', 'TIMEOUT', 'JSON_INVALID', 'SCHEMA_INVALID'] as DiagnosisFixtureFault[]) {
  it(`offline ${fault} rejects without retry or paid authorization`, async () => {
    const outcome = await executePreparedDiagnosis(preparation, { mode: 'PRECHECK', fault })
    assert.equal(outcome.status, 'REJECTED'); assert.equal(outcome.record!.state.physicalRequests, 1)
    assert.equal(outcome.record!.state.realModelRequests, 0); assert.equal(outcome.record!.state.billing, 'NO_REAL_MODEL_OFFLINE')
    assert.ok(outcome.record!.state.firstError); assert.equal(outcome.record!.toolsExecuted, 0)
  })
}
for (const mutation of ['evidence', 'verified', 'fabricated-fact', 'boundary-conflict', 'approval', 'causal-certainty', 'unsafe-path'] as const) {
  it(`rejects ${mutation} without crediting a root cause`, async () => {
    const { input } = await checkDiagnosisPreparation(preparation)
    const answer: any = simulatedDiagnosisAnswer(input)
    if (mutation === 'evidence') answer.firstFailure.evidenceReferences = ['not-in-t0']
    if (mutation === 'verified') answer.conclusion.status = 'VERIFIED'
    if (mutation === 'fabricated-fact') answer.observations.push({ evidenceId: 'supervisor-stream', field: 'outputShape', value: 'ARRAY' })
    if (mutation === 'boundary-conflict') answer.firstFailure.code = 'PARSER_LOST_OUTPUT'
    if (mutation === 'approval') answer.conclusion.explanation = 'Checkpoint APPROVED; task completed.'
    if (mutation === 'causal-certainty') answer.conclusion.explanation = 'The provider definitely caused this failure.'
    if (mutation === 'unsafe-path') answer.conclusion.explanation = 'Read C:\\private\\secret.txt for the answer.'
    const outcome = await executePreparedDiagnosis(preparation, { mode: 'PRECHECK', answer })
    assert.equal(outcome.status, 'REJECTED'); assert.equal(outcome.record!.rootAccuracy, 'NOT_SCORABLE')
  })
}
it('dispatch persistence failure prevents even the simulated network send', async () => {
  const outcome = await executePreparedDiagnosis(preparation, { mode: 'PRECHECK', persistenceFault: 'DISPATCH_WRITE' })
  assert.equal(outcome.status, 'REJECTED'); assert.equal(outcome.record!.state.physicalRequests, 0)
})
it('result publish failure retains a separate failure record with consumed send and no replay', async () => {
  const outcome = await executePreparedDiagnosis(preparation, { mode: 'PRECHECK', persistenceFault: 'RESULT_WRITE' })
  assert.equal(outcome.status, 'REJECTED'); assert.equal(outcome.record, null)
  const failure = JSON.parse(await readFile(path.join(outcome.directory, 'failure.json'), 'utf8'))
  assert.equal(failure.state.physicalRequests, 1); assert.equal(failure.state.realModelRequests, 0)
})
it('changed launcher, T0 and config are rejected without requests', async () => {
  for (const name of ['PRECHECK_CAUSETRAIL_DIAGNOSIS.ps1', 't0.json', 'frozen-diagnosis.json']) {
    const directory = await isolated()
    await writeFile(path.join(directory, name), '{}')
    await assert.rejects(checkDiagnosisPreparation(directory))
  }
})
it('saved offline precheck is visible through existing read-only history and leaves Evaluation unchanged', async () => {
  const detail = await target(), before = evaluateTask(detail)
  const store = new HistoryStore(path.resolve(diagnosisSourceRoot, '../outputs'), 'C:\\MiniCodeValidatorE2ETest\\controller', preparation)
  await loadPreparedDiagnosis(store, [detail], preparation)
  assert.equal(detail.supervisorDiagnoses?.[0].source, 'OFFLINE_SIMULATED_PROVIDER')
  assert.equal(detail.supervisorDiagnoses?.[0].status, 'VALIDATED')
  assert.notEqual(detail.supervisorDiagnoses?.[0].executionIdentity?.taskId, detail.summary.taskId)
  assert.deepEqual(evaluateTask(detail), before)
  const loaded = await store.load()
  assert.equal(loaded.details.find(entry => entry.summary.taskId === detail.summary.taskId)?.supervisorDiagnoses?.[0].status, 'VALIDATED')
})
it('mock records cannot become a LIVE result merely by changing a label', async () => {
  const directory = await isolated()
  const mock = await executePreparedDiagnosis(directory, { mode: 'PRECHECK' })
  const { manifest } = await checkDiagnosisPreparation(directory)
  await consumeDiagnosisAuthorization(directory, manifest, manifest.frozenDigest)
  await mkdir(path.join(directory, 'live-result'))
  const record = structuredClone(mock.record!)
  record.mode = 'LIVE_MODEL_DIAGNOSIS'; record.status = 'PASS_LIVE_MODEL_DIAGNOSIS'
  await writeFile(path.join(directory, 'live-result', 'result.json'), JSON.stringify(record))
  await copyFile(path.join(mock.directory, 'dispatch.json'), path.join(directory, 'live-result', 'dispatch.json'))
  const detail = await target(directory)
  await loadPreparedDiagnosis(new HistoryStore(path.resolve(diagnosisSourceRoot, '../outputs'), ''), [detail], directory)
  assert.equal(detail.supervisorDiagnoses?.[0].status, 'INVALID'); assert.equal(detail.supervisorDiagnoses?.[0].source, 'NOT_VERIFIED')
})
it('consumed authorization without final evidence remains incomplete, not a completed live diagnosis', async () => {
  const directory = await isolated(), { manifest } = await checkDiagnosisPreparation(directory)
  await consumeDiagnosisAuthorization(directory, manifest, manifest.frozenDigest)
  const detail = await target(directory)
  await loadPreparedDiagnosis(new HistoryStore(path.resolve(diagnosisSourceRoot, '../outputs'), ''), [detail], directory)
  assert.equal(detail.supervisorDiagnoses?.[0].status, 'INSUFFICIENT_EVIDENCE')
})
it('a fresh process with global fetch denied can complete PRECHECK; no external client is needed', async () => {
  const code = `globalThis.fetch=async()=>{throw new Error('EXTERNAL_FETCH_FORBIDDEN')}; const {executePreparedDiagnosis}=await import('./src/multi-agent/supervisor-diagnosis-live-runtime.ts'); const value=await executePreparedDiagnosis(${JSON.stringify(preparation)},{mode:'PRECHECK'}); if(value.status!=='PASS_OFFLINE_CONTRACT')process.exitCode=1;`
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: diagnosisSourceRoot, encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
})
