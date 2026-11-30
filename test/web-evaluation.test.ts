import { before, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { HistoryStore } from '../src/web/history-store.js'
import { evaluateTask } from '../src/web/evaluation.js'
import { startWebConsole } from '../src/web/server.js'
import type { EvaluationResult, TaskDetail } from '../src/web/contracts.js'

const outputs = 'D:/MiniCode/minicode-reproduction/outputs'
const store = new HistoryStore(outputs, 'C:/MiniCodeValidatorE2ETest/controller')
let details: TaskDetail[]
before(async () => { details = (await store.load()).details })
const get = (taskId: string) => {
  const detail = details.find(entry => entry.summary.taskId === taskId)
  assert.ok(detail, `Required real historical record missing: ${taskId}`)
  return structuredClone(detail)
}
const incident = () => get('sse-task-e59210fa-a2ba-445a-bbee-35046c841f2d')
const coding = () => get('ttl-9eaee075-796d-47bf-af03-c79e1ea0cd16')
const windows = () => get('windows-validator-task-cb5d6189-58bf-4278-9ac4-037e8a12b61a')
const item = (value: EvaluationResult, criterion: string) => {
  const found = value.items.find(entry => entry.criterionId === criterion)
  assert.ok(found, `Missing criterion ${criterion}`)
  return found
}

it('identical real evidence produces identical evaluations without fabricated evaluation timestamps', () => {
  const detail = incident(), before = JSON.stringify(detail)
  assert.deepEqual(evaluateTask(detail), evaluateTask(structuredClone(detail)))
  assert.equal(JSON.stringify(detail), before)
  assert.equal(evaluateTask(detail).evaluatedAt, null)
})

it('fifth actual dual-model Coding retains TEST_ONLY, accepted plan/candidate, Host and Node receipts', () => {
  const value = evaluateTask(coding())
  assert.equal(value.proofScope, 'LIVE_TEST_ONLY')
  for (const criterion of ['plan-contract', 'candidate-contract', 'file-change', 'node-test', 'task-completion']) assert.equal(item(value, criterion).resultStatus, 'PASS')
  assert.equal(value.validationDecision.status, 'RECORDED_ACCEPTED')
  assert.equal(value.validationDecision.cryptographicRevalidation, 'NOT_PERFORMED')
  assert.equal(item(value, 'supervisor-usage').resultStatus, 'NOT_SCORABLE')
  assert.ok(!value.items.some(entry => entry.evidenceReferences.includes('repair-acceptance')))
})

it('Windows actual independent identity/IPC and security refusals are not counted as tool faults', () => {
  const value = evaluateTask(windows())
  assert.equal(value.proofScope, 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE')
  for (const criterion of ['ipc-identity', 'node-test', 'independent-validation', 'task-completion', 'safety-wrongIdentityRejected', 'safety-replayRejected', 'safety-crossTaskRejected', 'safety-tamperRejectedByWorker']) assert.equal(item(value, criterion).resultStatus, 'PASS')
  assert.equal(item(value, 'supervisor-terminal').resultStatus, 'NOT_APPLICABLE')
  assert.equal(item(value, 'plan-contract').denominator, 0)
  assert.equal(item(value, 'rejection-side-effects').resultStatus, 'NOT_SCORABLE')
  assert.equal(value.counts.find(entry => entry.layer === 'HARNESS')!.failed, 0)
})

it('real SSE keeps Executor PASS_LIVE scope separate from Supervisor output refusal and unknown root', () => {
  const detail = incident(), value = evaluateTask(detail)
  assert.equal(item(value, 'executor-acceptance').resultStatus, 'PASS')
  assert.equal(item(value, 'executor-usage').observedResult.includes('139/27/166'), true)
  assert.equal(item(value, 'supervisor-acceptance').resultStatus, 'FAIL')
  assert.equal(item(value, 'supervisor-terminal').resultStatus, 'NOT_SCORABLE')
  assert.equal(item(value, 'supervisor-model').resultStatus, 'NOT_SCORABLE')
  assert.equal(item(value, 'supervisor-usage').resultStatus, 'NOT_SCORABLE')
  assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(item(value, 'root-accuracy').resultStatus, 'NOT_SCORABLE')
  assert.equal(value.validationDecision.status, 'NOT_VERIFIED')
  assert.equal(item(value, 'task-completion').resultStatus, 'NOT_APPLICABLE')
  assert.ok(!value.summary.taskOutcome.includes('有同范围完成记录'))
})

it('new V2 and V3 offline snapshots are evaluated as offline capture, not unknown real root attribution successes', () => {
  for (const taskId of ['diag-task-b0ecea19-b278-4b00-b3e2-7ad988af4b7e', 'sse-task-505f3167-c0c6-472f-a1a1-ffa18f2e8fd6']) {
    const value = evaluateTask(get(taskId))
    assert.equal(value.proofScope, 'OFFLINE_SSE_FIXTURE')
    assert.equal(item(value, 'first-failure').resultStatus, 'PASS')
    assert.equal(item(value, 'attribution-discipline').resultStatus, 'PASS')
    assert.equal(item(value, 'root-accuracy').denominator, 0)
    assert.equal(value.validationDecision.status, 'NOT_VERIFIED')
    assert.ok(!value.summary.taskOutcome.includes('有同范围完成记录'))
  }
})

it('archived Windows root review is labelled retrospective, never an independent root accuracy sample', () => {
  const detail = get('windows-validator-task-4a3d99a8-b07b-43aa-b2a5-18eb7ebc7446')
  assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'VERIFIED')
  const value = evaluateTask(detail)
  assert.equal(item(value, 'root-accuracy').resultStatus, 'NOT_SCORABLE')
  assert.equal(item(value, 'root-accuracy').reviewedStatus, 'ARCHIVED_REVIEW_NOT_INDEPENDENT_EVALUATION')
  assert.notEqual(item(value, 'task-completion').resultStatus, 'PASS')
})

it('summary PASS and model-reported completion cannot manufacture independent acceptance', () => {
  const detail = coding()
  detail.evidence = detail.evidence.filter(entry => entry.id !== 'result')
  const value = evaluateTask(detail)
  assert.equal(value.validationDecision.status, 'NOT_VERIFIED')
  assert.equal(item(value, 'task-completion').resultStatus, 'NOT_SCORABLE')
  assert.ok(!value.summary.taskOutcome.includes('有同范围完成记录'))
})

it('foreign run evidence and cross-run events stop dependent scoring', () => {
  const detail = coding()
  detail.events[0].runId = 'foreign-run'
  const value = evaluateTask(detail)
  assert.equal(item(value, 'run-binding').resultStatus, 'FAIL')
  assert.equal(item(value, 'plan-contract').resultStatus, 'NOT_SCORABLE')
  assert.equal(value.validationDecision.status, 'NOT_VERIFIED')
  const foreign = coding()
  foreign.evidence.find(entry => entry.id === 'result')!.fields.runId = 'foreign-run'
  assert.equal(evaluateTask(foreign).validationDecision.status, 'NOT_VERIFIED')
})

it('missing evidence, inapplicable and not-run checks have zero denominator, never automatic FAIL or zero scores', () => {
  const value = evaluateTask(incident())
  for (const entry of value.items) {
    assert.equal(entry.denominator, ['PASS', 'FAIL'].includes(entry.resultStatus) ? 1 : 0)
    assert.equal(entry.numerator, entry.resultStatus === 'PASS' ? 1 : 0)
    if (entry.denominator === 0) assert.ok(entry.unscorableReason)
  }
  for (const count of value.counts) {
    assert.equal(count.denominator, count.passed + count.failed)
    assert.equal(count.excluded, Object.values(count.exclusionCounts).reduce((sum, number) => sum + number, 0))
    assert.equal(count.executionMode, value.executionMode)
  }
  assert.equal(item(value, 'file-change').resultStatus, 'NOT_RUN')
  assert.equal(item(value, 'precheck-execution').resultStatus, 'NOT_RUN')
  assert.equal(item(value, 'precheck-prevention').resultStatus, 'NOT_SCORABLE')
  assert.match(value.statisticsNotice, /不足以形成可靠统计/)
})

it('a safety failure blocks task evaluation without changing an existing trusted decision or accepting weighted compensation', () => {
  const detail = windows()
  detail.evidence.find(entry => entry.id === 'execution')!.fields.wrongIdentityRejected = false
  const before = JSON.stringify(detail)
  const value = evaluateTask(detail)
  assert.equal(item(value, 'safety-wrongIdentityRejected').resultStatus, 'FAIL')
  assert.equal(item(value, 'task-completion').resultStatus, 'BLOCKED')
  assert.equal(item(value, 'task-completion').denominator, 0)
  assert.equal(value.validationDecision.status, 'RECORDED_ACCEPTED')
  assert.equal(JSON.stringify(detail), before)
  assert.ok(!('score' in value))
})

it('missing diagnostic evidence cannot create an accuracy PASS or promote a hypothesis to VERIFIED', () => {
  const detail = incident()
  detail.diagnostic!.finding.rootCauseStatus = 'HYPOTHESIS'
  detail.diagnostic!.finding.evidenceReferences = ['nonexistent-evidence']
  const value = evaluateTask(detail)
  assert.equal(item(value, 'diagnostic-references').resultStatus, 'NOT_SCORABLE')
  assert.equal(item(value, 'attribution-discipline').resultStatus, 'NOT_SCORABLE')
  assert.equal(item(value, 'root-accuracy').resultStatus, 'NOT_SCORABLE')
  assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'HYPOTHESIS')
})

it('partial capture evidence cannot silently preserve positive evaluation results', () => {
  const detail = get('sse-task-505f3167-c0c6-472f-a1a1-ffa18f2e8fd6')
  detail.evidence.find(entry => entry.id === 'stream-summary')!.fields.integrity = 'PARTIAL'
  const value = evaluateTask(detail)
  assert.equal(item(value, 'executor-acceptance').resultStatus, 'NOT_SCORABLE')
  assert.equal(item(value, 'safe-convergence').resultStatus, 'NOT_SCORABLE')
  assert.equal(item(value, 'semantic-correctness').resultStatus, 'NOT_SCORABLE')
})

it('every eligible result has real evidence, criterion versions, explicit samples and an independent execution mode', () => {
  for (const detail of [coding(), windows(), incident()]) {
    const value = evaluateTask(detail)
    for (const entry of value.items) {
      assert.equal(entry.criterionVersion, '1')
      assert.equal(entry.taskId, detail.summary.taskId)
      assert.equal(entry.runId, detail.summary.runId)
      assert.equal(entry.executionMode, detail.summary.executionMode)
      for (const reference of entry.evidenceReferences) assert.ok(detail.evidence.some(source => source.id === reference))
      if (entry.scoringEligibility === 'ELIGIBLE') assert.ok(entry.evidenceReferences.length > 0)
    }
  }
})

it('read-only evaluation API is stable, drillable and cannot access arbitrary paths, write or change original evidence', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-evaluation-'))
  await mkdir(path.join(root, 'assets'))
  await writeFile(path.join(root, 'index.html'), '<html></html>')
  const server = await startWebConsole({ store, distRoot: root, port: 0, cacheMs: 0 })
  const capture = path.join(outputs, 'causetrail-diagnostic-run-11985e2742744a2fa481360a6354f1d8', 'observation.json')
  const digest = async () => createHash('sha256').update(await readFile(capture)).digest('hex')
  const before = await digest()
  try {
    const detail = incident(), base = `${server.url}/api/tasks/${detail.summary.id}`
    const first = await (await fetch(`${base}/evaluation`)).json() as EvaluationResult
    assert.deepEqual(first, await (await fetch(`${base}/evaluation`)).json())
    assert.deepEqual(first, (await (await fetch(base)).json()).evaluation)
    assert.equal(first.displayOnly, true)
    assert.equal((await fetch(`${base}/evaluation`, { method: 'POST', body: '{}' })).status, 405)
    assert.equal((await fetch(`${base}/evaluation`, { headers: { Origin: 'https://untrusted.invalid' } })).status, 403)
    assert.equal((await fetch(`${base}/evaluation?path=C:/Windows/system.ini`)).status, 400)
    assert.equal((await fetch(`${base}/evaluation/source`)).status, 404)
    for (const entry of first.items) for (const reference of entry.evidenceReferences) assert.equal((await fetch(`${base}/evidence/${reference}`)).status, 200)
    assert.equal(await digest(), before)
    assert.ok(!JSON.stringify(first).includes('Bearer '))
  } finally {
    await server.close()
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    await rm(root, { recursive: true, force: true })
  }
})
