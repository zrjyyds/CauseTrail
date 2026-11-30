import assert from 'node:assert/strict'
import { before, it } from 'node:test'
import { mkdtemp, readFile, writeFile, mkdir, copyFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HistoryStore } from '../src/web/history-store.js'
import { diagnosisBundle, diagnosisResults, loadSupervisorDiagnoses } from '../src/web/supervisor-diagnosis-view.js'
import { freezeDiagnosisInput } from '../src/multi-agent/supervisor-diagnosis-contract.js'
import { referenceIds } from '../src/web/diagnostic-reference-input.js'
import { evaluateTask } from '../src/web/evaluation.js'
import type { TaskDetail } from '../src/web/contracts.js'
import { replaySupervisorDiagnosis } from '../scripts/run-supervisor-diagnosis-offline.js'
import { startWebConsole } from '../src/web/server.js'

const outputs = fileURLToPath(new URL('../../outputs/', import.meta.url))
let root: string
let samples: string
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-web-diagnosis-'))
  samples = path.join(root, 'samples')
  assert.equal((await replaySupervisorDiagnosis(path.join(outputs, diagnosisBundle), samples, true)).status, 'PASS_OFFLINE_CONTRACT')
})
async function detail(caseId = 'ref-supervisor-01'): Promise<TaskDetail> {
  const input = freezeDiagnosisInput(JSON.parse(await readFile(path.join(outputs, diagnosisBundle, 't0', `${caseId}.json`), 'utf8')))
  return { summary: input.t0.summary, diagnostic: input.diagnostic, evidence: input.t0.evidence, events: [], findings: [] }
}
async function project(directory: string, caseId = 'ref-supervisor-01') {
  const target = await detail(caseId)
  await loadSupervisorDiagnoses(new HistoryStore(outputs, ''), [target], directory)
  return target
}
async function mutated(change: (record: any) => void, inputChange?: (saved: any) => void) {
  const directory = await mkdtemp(path.join(root, 'mutation-'))
  const record = JSON.parse(await readFile(path.join(samples, 'ref-supervisor-01-result.json'), 'utf8'))
  const saved = JSON.parse(await readFile(path.join(samples, 'ref-supervisor-01-input.json'), 'utf8'))
  change(record); inputChange?.(saved)
  await writeFile(path.join(directory, 'ref-supervisor-01-result.json'), JSON.stringify(record))
  await writeFile(path.join(directory, 'ref-supervisor-01-input.json'), JSON.stringify(saved))
  return (await project(directory)).supervisorDiagnoses![0]
}

it('four archived T0 cases project independently with simulated provenance and no postmortem answers', async () => {
  for (const id of referenceIds) {
    const target = await project(samples, id), view = target.supervisorDiagnoses!.find(entry => entry.caseId === id)!
    assert.equal(view.status, id === 'ref-executor-01' ? 'NOT_APPLICABLE' : 'VALIDATED')
    assert.equal(view.source, 'OFFLINE_SIMULATED_PROVIDER')
    assert.equal(view.rootCauseStatus, 'NOT_VERIFIED')
    assert.equal(view.repairStatus, 'NOT_RUN')
    assert.equal(view.authority, 'NONE_READ_ONLY')
    assert.ok(view.candidates.every(candidate => candidate.status === 'HYPOTHESIS'))
    for (const forbidden of ['second-failure-analysis', 'signedHostProgram', 'actualWorkerProgram', 'ARCHIVED_PATH_AUTHORIZATION_MISMATCH', 'PASS_WINDOWS_E2E', 'adjudication', 'Codex']) assert.equal(JSON.stringify(view).includes(forbidden), false)
    if (id === 'ref-supervisor-01') assert.equal(view.firstFailure, 'RESPONSES_OUTPUT_INVALID')
  }
})
it('original abstention records remain usable without fabricated candidate roots', async () => {
  const target = await project(path.join(outputs, diagnosisResults))
  assert.equal(target.supervisorDiagnoses![0].conclusion?.status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(target.supervisorDiagnoses![0].candidates.length, 0)
})
it('no saved result remains not executed, never a fabricated failure', async () => {
  const directory = path.join(root, 'empty'); await mkdir(directory)
  assert.equal((await project(directory)).supervisorDiagnoses, undefined)
})
it('missing saved input produces explicit evidence insufficiency', async () => {
  const directory = path.join(root, 'missing-input'); await mkdir(directory)
  await copyFile(path.join(samples, 'ref-supervisor-01-result.json'), path.join(directory, 'ref-supervisor-01-result.json'))
  const view = (await project(directory)).supervisorDiagnoses![0]
  assert.equal(view.status, 'INSUFFICIENT_EVIDENCE'); assert.deepEqual(view.candidates, [])
})
for (const [name, change] of [
  ['cross task', (record: any) => { record.taskId = 'other-task' }],
  ['cross run', (record: any) => { record.runId = 'other-run' }],
  ['wrong digest', (record: any) => { record.inputDigest = '0'.repeat(64) }],
  ['invented evidence', (record: any) => { record.result.validation.value.hypotheses[0].supportingEvidence = ['invented'] }],
  ['AI VERIFIED', (record: any) => { record.result.validation.value.hypotheses[0].status = 'VERIFIED' }],
  ['checkpoint authority', (record: any) => { record.result.checkpointAuthority = 'APPROVED' }],
  ['unsafe file path', (record: any) => { record.result.validation.value.hypotheses[0].description = 'Read C:\\private\\data to diagnose.' }],
  ['execution text', (record: any) => { record.result.validation.value.conclusion.explanation = 'Automatically invoke powershell to fix this.' }],
  ['live masquerade', (record: any) => { record.mode = 'PASS_LIVE_AI_DIAGNOSIS' }],
  ['missing terminal', (record: any) => { record.requestObservations = record.requestObservations.filter((event: any) => event.protocolType !== 'response.completed') }],
  ['wrong model', (record: any) => { record.requestObservations[0].model = 'other-model' }],
  ['invalid usage', (record: any) => { record.result.usage.totalTokens = 1 }],
  ['partial evidence', (record: any) => { record.evidenceIntegrity = 'PARTIAL' }],
  ['rejected output', (record: any) => { record.result.ok = false; record.result.status = 'REJECTED' }],
] as const) it(`rejects ${name} without normal candidate exposure`, async () => {
  const view = await mutated(change)
  assert.equal(view.status, 'INVALID'); assert.equal(view.source, 'NOT_VERIFIED'); assert.deepEqual(view.candidates, []); assert.deepEqual(view.suggestions, [])
})
it('saved payload and original T0 byte digest are both mandatory', async () => {
  for (const change of [(saved: any) => { saved.t0Sha256 = '0'.repeat(64) }, (saved: any) => { saved.payload.missingEvidence = [] }]) {
    assert.equal((await mutated(() => {}, change)).status, 'INVALID')
  }
})
it('legacy missing binding material is unverified rather than silently repaired', async () => {
  const view = await mutated(record => { delete record.requestObservations })
  assert.equal(view.status, 'INSUFFICIENT_EVIDENCE'); assert.deepEqual(view.candidates, [])
})
it('untrusted extra fields never enter the projection', async () => {
  const view = await mutated(record => { record.rawPrompt = 'PRIVATE_PROMPT_SENTINEL'; record.result.rawIpc = 'PRIVATE_IPC_SENTINEL' })
  assert.equal(view.status, 'VALIDATED'); assert.equal(JSON.stringify(view).includes('SENTINEL'), false)
})
it('same task other run cannot acquire a diagnosis and evaluation decisions do not change', async () => {
  const target = await detail(), before = evaluateTask(target)
  await loadSupervisorDiagnoses(new HistoryStore(outputs, ''), [target], samples)
  assert.deepEqual(evaluateTask(target), before)
  target.supervisorDiagnoses = undefined; target.summary = { ...target.summary, runId: 'other-run' }
  await loadSupervisorDiagnoses(new HistoryStore(outputs, ''), [target], samples)
  assert.equal(target.supervisorDiagnoses, undefined)
})
it('actual read-only task API serves persisted AI views; requests cannot start diagnosis or choose paths', async () => {
  const store = new HistoryStore(outputs, 'C:\\MiniCodeValidatorE2ETest\\controller', samples)
  const app = await startWebConsole({ store, distRoot: path.resolve('web/dist'), port: 0 })
  try {
    const list = await (await fetch(`${app.url}/api/tasks`)).json() as { tasks: { id: string; taskId: string }[] }
    const task = list.tasks.find(entry => entry.taskId === 'sse-task-e59210fa-a2ba-445a-bbee-35046c841f2d')!
    const target = await (await fetch(`${app.url}/api/tasks/${task.id}`)).json() as TaskDetail
    assert.equal(target.supervisorDiagnoses?.length, 2)
    assert.equal(target.supervisorDiagnoses?.find(entry => entry.targetRole === 'EXECUTOR')?.status, 'NOT_APPLICABLE')
    assert.equal(target.diagnostic?.finding.rootCauseStatus, 'NOT_VERIFIED')
    assert.equal(target.evaluation?.items.find(item => item.criterionId === 'root-accuracy')?.resultStatus, 'NOT_SCORABLE')
    assert.equal((await fetch(`${app.url}/api/tasks/${task.id}`, { method: 'POST' })).status, 405)
    assert.equal((await fetch(`${app.url}/api/tasks/${task.id}?path=private`)).status, 400)
    assert.equal((await fetch(`${app.url}/api/diagnosis/start`)).status, 404)
  } finally { await app.close() }
})
