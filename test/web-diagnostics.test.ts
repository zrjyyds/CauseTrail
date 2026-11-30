import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import { HistoryStore } from '../src/web/history-store.js'
import { loadStreamingHistory } from '../src/web/streaming-history.js'
import { diagnoseTask } from '../src/web/diagnostics.js'
import { startWebConsole } from '../src/web/server.js'

const outputs = fileURLToPath(new URL('../../outputs/', import.meta.url))
const controller = 'C:\\MiniCodeValidatorE2ETest\\controller'
const archive = 'causetrail-first-streaming-failure-26f24e8aa5c24fc8809a26b7d01f872f'
const taskId = 'sse-task-e59210fa-a2ba-445a-bbee-35046c841f2d'
const runId = 'sse-run-2c0bc5b0-5c4e-4a00-a851-e5c1548cf1c3'
const files = ['summary.json', 'supervisor-result.json', 'supervisor-events.jsonl', 'executor-result.json', 'executor-events.jsonl']
const source = path.join(outputs, archive, 'incident-snapshot')
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail diagnostic offline '))
  const snapshot = path.join(root, archive, 'incident-snapshot')
  await mkdir(snapshot, { recursive: true })
  for (const name of files) await writeFile(path.join(snapshot, name), await readFile(path.join(source, name)))
  return { root, snapshot, store: new HistoryStore(root, path.join(root, 'missing-controller')), dispose: async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    await rm(root, { recursive: true, force: true })
  } }
}
const check = (detail: Awaited<ReturnType<typeof loadStreamingHistory>>, id: string) => detail.diagnostic!.checks.find(item => item.checkId === id)!

it('real incident snapshot yields deterministic refusal, NOT_VERIFIED root and independent Executor success', async () => {
  const detail = await loadStreamingHistory(new HistoryStore(outputs, controller), archive)
  assert.equal(detail.summary.taskId, taskId); assert.equal(detail.summary.runId, runId)
  assert.equal(detail.summary.status, 'FAILED')
  assert.equal(detail.diagnostic!.status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'RESPONSES_OUTPUT_INVALID')
  assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
  assert.ok(detail.diagnostic!.summary.finishedWork.some(text => text.includes('139/27/166')))
  for (const id of ['identity', 'transport', 'terminal', 'executor']) assert.equal(check(detail, id).status, 'PASS')
  assert.equal(check(detail, 'acceptance').status, 'FAIL')
  assert.equal(check(detail, 'output-shape').status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(check(detail, 'windows-precheck').status, 'NOT_APPLICABLE')
  assert.equal(detail.events[1].status, 'PASS')
  assert.deepEqual(detail.evidence.find(item => item.id === 'executor-stream')!.fields.inputTokens, 139)
  assert.equal(detail.diagnostic!.observedEvents.filter(item => item.component === 'SUPERVISOR' && item.eventType === 'response.completed').length, 1)
  for (const diagnostic of detail.diagnostic!.checks) for (const id of diagnostic.evidenceReferences) assert.ok(detail.evidence.some(item => item.id === id))
})

it('real Windows retrospective root and later independent acceptance are not first-snapshot claims', async () => {
  const details = (await new HistoryStore(outputs, controller).load()).details
  const detail = details.find(item => item.diagnostic?.kind === 'WINDOWS_VALIDATOR')!
  assert.ok(detail)
  assert.notEqual(detail.summary.status, 'PASS')
  assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'VERIFIED')
  assert.equal(detail.diagnostic!.finding.attributionSource, 'ARCHIVED_REVIEW')
  assert.equal(check(detail, 'paths').status, 'FAIL')
  assert.equal(check(detail, 'host').status, 'PASS')
  assert.equal(check(detail, 'sse-precheck').status, 'NOT_APPLICABLE')
  assert.equal(check(detail, 'historical-root').sourceKind, 'ARCHIVED_REVIEW')
  assert.equal(check(detail, 'later-acceptance').status, 'PASS')
  assert.ok(detail.diagnostic!.history.find(item => item.phase === 'FINAL_ACCEPTANCE')!.evidenceReferences.includes('repair-acceptance'))
  assert.ok(!detail.diagnostic!.history.find(item => item.phase === 'FIRST_SNAPSHOT')!.evidenceReferences.includes('path-analysis'))
  const missing = structuredClone(detail)
  missing.evidence = missing.evidence.filter(item => !['path-analysis', 'repair-review', 'repair-acceptance'].includes(item.id))
  const result = diagnoseTask(missing, 'WINDOWS_VALIDATOR')
  assert.equal(result.finding.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(result.checks.find(item => item.checkId === 'paths')!.status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(result.history.find(item => item.phase === 'FINAL_ACCEPTANCE')!.status, 'NOT_RUN')
})

it('foreign Request/Task journal stops dependent checks without promoting symptoms to root causes', async () => {
  const app = await fixture()
  try {
    const file = path.join(app.snapshot, 'supervisor-events.jsonl')
    const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    rows[0].requestId = 'foreign-request'; rows[0].taskId = 'foreign-task'
    await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const detail = await loadStreamingHistory(app.store, archive)
    assert.equal(check(detail, 'identity').status, 'FAIL')
    assert.equal(check(detail, 'acceptance').status, 'NOT_RUN')
    assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'NOT_VERIFIED')
    assert.ok(!detail.diagnostic!.observedEvents.some(item => item.eventId === 'supervisor-1'))
  } finally { await app.dispose() }
})

it('missing historical journal is evidence insufficiency, not failure or a fabricated output shape', async () => {
  const app = await fixture()
  try {
    await rm(path.join(app.snapshot, 'supervisor-events.jsonl'))
    const detail = await loadStreamingHistory(app.store, archive)
    assert.equal(check(detail, 'terminal').status, 'INSUFFICIENT_EVIDENCE')
    assert.equal(check(detail, 'output-shape').status, 'NOT_RUN')
    assert.equal(check(detail, 'acceptance').status, 'INSUFFICIENT_EVIDENCE')
    assert.equal(check(detail, 'executor').status, 'PASS')
    assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'NOT_VERIFIED')
  } finally { await app.dispose() }
})

it('shape precheck uses only explicitly archived structure and never infers shape from deltas', async () => {
  const original = await loadStreamingHistory(new HistoryStore(outputs, controller), archive)
  for (const [shape, length, expected] of [['ARRAY', 0, 'FAIL'], ['ARRAY', 2, 'PASS'], ['ARRAY', null, 'INSUFFICIENT_EVIDENCE'], ['MISSING', null, 'FAIL'], ['NULL', null, 'FAIL']] as const) {
    const detail = structuredClone(original)
    Object.assign(detail.evidence.find(item => item.id === 'supervisor-stream')!.fields, { outputShape: shape, outputCount: length })
    const result = diagnoseTask(detail, 'RESPONSES_SSE', original.diagnostic!.observedEvents)
    assert.equal(result.checks.find(item => item.checkId === 'output-shape')!.status, expected)
    assert.equal(result.finding.rootCauseStatus, 'NOT_VERIFIED')
  }
})

it('missing transport or Usage fields remain insufficient evidence instead of failed protocol claims', async () => {
  const detail = await loadStreamingHistory(new HistoryStore(outputs, controller), archive)
  Object.assign(detail.evidence.find(item => item.id === 'supervisor-stream')!.fields, { httpStatus: null, sseContentType: null })
  Object.assign(detail.evidence.find(item => item.id === 'executor-stream')!.fields, { inputTokens: null })
  const result = diagnoseTask(detail, 'RESPONSES_SSE', detail.diagnostic!.observedEvents)
  assert.equal(result.checks.find(item => item.checkId === 'transport')!.status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(result.checks.find(item => item.checkId === 'executor')!.status, 'INSUFFICIENT_EVIDENCE')
  assert.equal(result.finding.rootCauseStatus, 'NOT_VERIFIED')
})

it('safe projection discards credentials, model text, unknown errors and malicious identifiers', async () => {
  const app = await fixture()
  const secret = 'SYNTHETIC_PRIVATE_MARKER_NEVER_EXPOSE'
  try {
    const file = path.join(app.snapshot, 'supervisor-result.json')
    const data = JSON.parse(await readFile(file, 'utf8'))
    Object.assign(data, { prompt: secret, authorization: secret, rawPayload: { output: secret }, rootCause: secret, privateKey: secret, firstError: secret, model: 'sk-private-credential' })
    await writeFile(file, JSON.stringify(data))
    const text = JSON.stringify(await loadStreamingHistory(app.store, archive))
    assert.ok(!text.includes(secret)); assert.ok(!text.includes('sk-private-credential'))
    assert.ok(!text.includes('rawPayload'))
    assert.equal((await loadStreamingHistory(app.store, archive)).diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    await assert.rejects(loadStreamingHistory(app.store, '../outside'))
    await assert.rejects(app.store.readText(app.root, '../outside'))
  } finally { await app.dispose() }
})

it('read-only diagnostic HTTP refresh preserves real snapshot bytes and local security', async () => {
  const app = await fixture()
  const dist = path.join(app.root, 'dist')
  await mkdir(path.join(dist, 'assets'), { recursive: true })
  await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>Offline diagnostics</title>')
  const hash = async () => Promise.all(files.map(async name => createHash('sha256').update(await readFile(path.join(app.snapshot, name))).digest('hex')))
  const before = await hash()
  const server = await startWebConsole({ store: app.store, distRoot: dist, port: 0, cacheMs: 0 })
  try {
    const list = await (await fetch(`${server.url}/api/tasks`)).json() as { tasks: { id: string }[] }
    const route = `/api/tasks/${list.tasks[0].id}/diagnostics`
    for (let index = 0; index < 3; index++) {
      const response = await fetch(server.url + route)
      assert.equal(response.status, 200)
      const value = await response.json() as { status: string; displayOnly: boolean }
      assert.equal(value.status, 'INSUFFICIENT_EVIDENCE'); assert.equal(value.displayOnly, true)
    }
    const forbiddenHeaders: Record<string, string>[] = [{ Origin: 'https://attacker.invalid' }, { Host: 'attacker.invalid' }]
    for (const headers of forbiddenHeaders) {
      const status = await new Promise<number>((resolve, reject) => {
        http.get(server.url + route, { headers }, response => { response.resume(); response.on('end', () => resolve(response.statusCode!)) }).on('error', reject)
      })
      assert.equal(status, 403)
    }
    assert.equal((await fetch(server.url + route, { method: 'POST' })).status, 405)
    assert.equal((await fetch(server.url + route + '?path=C:/Windows')).status, 400)
    assert.equal((await fetch(server.url + '/api/file')).status, 404)
    assert.deepEqual(await hash(), before)
  } finally { await server.close(); await app.dispose() }
})
