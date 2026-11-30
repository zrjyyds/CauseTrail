import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, rm, rename } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { DiagnosticCapture } from '../src/web/diagnostic-capture.js'
import { loadCapturedRun } from '../src/web/capture-view.js'
import type { ProviderDiagnosticObservation } from '../src/web/capture-records.js'
import { HistoryStore } from '../src/web/history-store.js'
import { startWebConsole } from '../src/web/server.js'
import { runDiagnosticDemo } from '../scripts/run-diagnostic-demo.js'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-v2-'))
  const identity = { taskId: `diag-task-${randomUUID()}`, runId: `diag-run-${randomUUID()}` }
  const store = new HistoryStore(root, path.join(root, 'missing-controller'))
  const create = () => new DiagnosticCapture(root, identity, { mode: 'OFFLINE_SSE_FIXTURE', observeProcessExit: false })
  const event = (extra: Partial<ProviderDiagnosticObservation> = {}): ProviderDiagnosticObservation => ({ ...identity,
    eventId: 'request-1:1', requestId: 'request-1', role: 'SUPERVISOR', providerId: 'trial-supervisor', model: 'gpt-6.1-sol', phase: 'REQUEST_STARTED', ...extra })
  return { root, identity, store, create, event, dispose: async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    await rm(root, { recursive: true, force: true })
  } }
}
const check = (detail: Awaited<ReturnType<typeof loadCapturedRun>>, id: string) => detail.diagnostic!.checks.find(item => item.checkId === id)!

it('real local HTTP/SSE rejection automatically captures first error, binding and separate V1 diagnosis', async () => {
  const app = await fixture()
  try {
    const { capture, outcome, counts } = await runDiagnosticDemo(app.root)
    capture.detachExitObserver()
    assert.equal(outcome, 'FAILED'); assert.deepEqual(counts, { SUPERVISOR: 1, EXECUTOR: 0 })
    const detail = await loadCapturedRun(app.store, path.basename(capture.directory))
    assert.equal(detail.summary.taskId, capture.manifest.taskId)
    assert.equal(check(detail, 'identity').status, 'PASS')
    assert.equal(check(detail, 'transport').status, 'PASS')
    assert.equal(check(detail, 'terminal').status, 'PASS')
    assert.equal(check(detail, 'output-shape').status, 'FAIL')
    assert.equal(check(detail, 'executor').status, 'NOT_RUN')
    assert.equal(check(detail, 'windows-precheck').status, 'NOT_APPLICABLE')
    assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'RESPONSES_OUTPUT_INVALID')
    assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    assert.equal(detail.diagnostic!.status, 'INSUFFICIENT_EVIDENCE')
    assert.equal(detail.diagnostic!.capture!.physicalRequests, 1)
    assert.equal(detail.diagnostic!.capture!.toolsExecuted, 0)
    assert.equal(detail.diagnostic!.capture!.billing, 'NO_REAL_MODEL_OFFLINE')
    const snapshot = JSON.parse(await readFile(path.join(capture.directory, 'observation.json'), 'utf8'))
    assert.equal(snapshot.events.find((event: { outputShape: string }) => event.outputShape === 'ARRAY').outputCount, 0)
    assert.equal(snapshot.rootCause, undefined)
    assert.equal(snapshot.events.some((event: { phase: string }) => event.phase === 'RESPONSE_VALIDATED'), false)
    assert.ok(await readFile(path.join(capture.directory, 'diagnosis.json'), 'utf8'))
    assert.deepEqual(capture.finish('SUCCEEDED').snapshot, capture.finish('FAILED').snapshot)
  } finally { await app.dispose() }
})

it('local SSE disconnect is diagnosed without final result, retry or guessed output shape', async () => {
  const app = await fixture()
  try {
    const result = await runDiagnosticDemo(app.root, 'disconnect'); result.capture.detachExitObserver()
    assert.equal(result.outcome, 'FAILED'); assert.equal(result.counts.SUPERVISOR, 1)
    const detail = await loadCapturedRun(app.store, path.basename(result.capture.directory))
    assert.equal(check(detail, 'terminal').status, 'FAIL')
    assert.equal(check(detail, 'output-shape').status, 'NOT_RUN')
    assert.notEqual(detail.diagnostic!.finding.firstObservedFailure, 'NOT_VERIFIED')
    assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    assert.equal(detail.diagnostic!.capture!.integrity, 'COMPLETE')
  } finally { await app.dispose() }
})

it('normal completed operation is not diagnosed as failed or Coding TASK_COMPLETED', async () => {
  const app = await fixture()
  try {
    const result = await runDiagnosticDemo(app.root, 'normal'); result.capture.detachExitObserver()
    assert.equal(result.outcome, 'SUCCEEDED'); assert.equal(result.counts.SUPERVISOR, 1)
    const detail = await loadCapturedRun(app.store, path.basename(result.capture.directory))
    assert.equal(detail.diagnostic!.status, 'PASS')
    assert.equal(check(detail, 'acceptance').status, 'PASS')
    assert.equal(check(detail, 'run-outcome').status, 'PASS')
    assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'NOT_APPLICABLE')
    assert.notEqual(detail.summary.status, 'FAILED')
    assert.notEqual(detail.summary.status, 'TASK_COMPLETED')
  } finally { await app.dispose() }
})

it('duplicate events are idempotent, conflicting duplicates and foreign identities stop dependent checks', async () => {
  const app = await fixture()
  try {
    const capture = app.create()
    capture.observe(app.event()); capture.observe(app.event())
    assert.equal(capture.finish('FAILED').snapshot.duplicateEvents, 1)
    assert.equal(capture.finish('FAILED').snapshot.events.filter(event => event.phase === 'REQUEST_STARTED').length, 1)
    for (const invalid of [app.event({ phase: 'REQUEST_FAILED', code: 'HTTP_ERROR' }), app.event({ taskId: 'foreign-task', eventId: 'foreign:1' }), app.event({ requestId: 'request-2', eventId: 'request-2:1' })]) {
      const other = app.create(); other.observe(app.event()); other.observe(invalid); other.finish('FAILED')
      const detail = await loadCapturedRun(app.store, path.basename(other.directory))
      assert.equal(check(detail, 'identity').status, 'FAIL')
      assert.equal(check(detail, 'transport').status, 'NOT_RUN')
      assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    }
  } finally { await app.dispose() }
})

it('projection never persists arbitrary text, prompts, headers or unknown error strings', async () => {
  const app = await fixture()
  try {
    const capture = app.create(), secret = 'SYNTHETIC_PRIVATE_MARKER_NEVER_EXPOSE'
    capture.observe(Object.assign(app.event({ phase: 'REQUEST_FAILED', code: secret }), { text: secret, prompt: secret, headers: { authorization: secret }, rawPayload: secret }))
    capture.finish('FAILED')
    for (const name of ['manifest.json', 'events.jsonl', 'observation.json', 'diagnosis.json']) assert.ok(!(await readFile(path.join(capture.directory, name), 'utf8')).includes(secret))
    const detail = await loadCapturedRun(app.store, path.basename(capture.directory))
    assert.equal(detail.diagnostic!.finding.firstObservedFailure, 'UNCLASSIFIED_FAILURE')
    assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
  } finally { await app.dispose() }
})

it('a declared success without validated response or with an earlier failure is not promoted to PASS', async () => {
  const app = await fixture()
  try {
    for (const failed of [false, true]) {
      const capture = app.create()
      if (failed) capture.observe(app.event({ phase: 'REQUEST_FAILED', code: 'RESPONSES_OUTPUT_INVALID' }))
      assert.equal(capture.finish('SUCCEEDED').snapshot.outcome, 'NOT_VERIFIED')
      const detail = await loadCapturedRun(app.store, path.basename(capture.directory))
      assert.equal(detail.diagnostic!.status, 'INSUFFICIENT_EVIDENCE')
      assert.equal(detail.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    }
  } finally { await app.dispose() }
})

it('partial journal, absent snapshot and bounded event overflow remain incomplete evidence', async () => {
  const app = await fixture()
  try {
    const capture = app.create(); capture.observe(app.event()); capture.finish('FAILED')
    await rename(path.join(capture.directory, 'observation.json'), path.join(capture.directory, 'saved-observation.json'))
    await writeFile(path.join(capture.directory, 'events.jsonl'), (await readFile(path.join(capture.directory, 'events.jsonl'), 'utf8')) + '{"partial":')
    const partial = await loadCapturedRun(app.store, path.basename(capture.directory))
    assert.equal(partial.diagnostic!.capture!.integrity, 'PARTIAL')
    assert.equal(partial.summary.status, 'NOT_VERIFIED')
    assert.equal(partial.diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    const bounded = app.create()
    for (let index = 0; index < 650; index++) bounded.observe(app.event({ eventId: `delta:${index}`, phase: 'DELTA_OBSERVED' }))
    bounded.observe(app.event({ eventId: 'error:1', phase: 'REQUEST_FAILED', code: 'RESPONSES_OUTPUT_INVALID' }))
    const result = bounded.finish('FAILED')
    assert.equal(result.snapshot.events.length, 513)
    assert.equal(result.snapshot.droppedEvents, 138)
    assert.equal(result.snapshot.integrity, 'PARTIAL')
    assert.ok(result.snapshot.events.some(event => event.code === 'RESPONSES_OUTPUT_INVALID'))
  } finally { await app.dispose() }
})

it('journal and final-publication failures are observable and cannot overwrite exclusive files', async () => {
  const app = await fixture()
  try {
    const capture = app.create(); capture.observe(app.event())
    await writeFile(path.join(capture.directory, 'diagnosis.json'), 'existing-exclusive-file')
    const result = capture.finish('FAILED')
    assert.equal(result.persisted, false)
    assert.equal(await readFile(path.join(capture.directory, 'diagnosis.json'), 'utf8'), 'existing-exclusive-file')
    const detail = await loadCapturedRun(app.store, path.basename(capture.directory))
    assert.equal(detail.diagnostic!.capture!.integrity, 'PARTIAL')
    const journal = app.create()
    const originalWrite = process.stderr.write
    const messages: string[] = []
    process.stderr.write = ((value: string) => { messages.push(String(value)); return true }) as typeof process.stderr.write
    try {
      const fs = await import('node:fs')
      const descriptor = (journal as unknown as { descriptor: number }).descriptor
      fs.closeSync(descriptor)
      journal.observe(app.event())
      assert.equal(journal.finish('FAILED').persisted, false)
      assert.ok(messages.join('').includes('DIAGNOSTIC_PERSISTENCE_FAILED'))
    } finally { process.stderr.write = originalWrite }
  } finally { await app.dispose() }
})

it('actual Node exit records numeric status, and unfinished lifecycle stays partial', async () => {
  const app = await fixture()
  try {
    const moduleUrl = new URL('../src/web/diagnostic-capture.ts', import.meta.url).href
    const script = `import { DiagnosticCapture } from ${JSON.stringify(moduleUrl)}; const capture = new DiagnosticCapture(${JSON.stringify(app.root)}, ${JSON.stringify({ ...app.identity, prompt: 'SYNTHETIC_PRIVATE_MARKER_NEVER_EXPOSE' })}, {mode:'OFFLINE_SSE_FIXTURE'}); capture.observe(${JSON.stringify(app.event())}); process.exit(7)`
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: fileURLToPath(new URL('../', import.meta.url)), timeout: 10000, encoding: 'utf8' })
    assert.equal(child.status, 7, child.stderr)
    const loaded = await app.store.load()
    assert.equal(loaded.details.length, 1)
    assert.equal(loaded.details[0].diagnostic!.capture!.processExitCode, 7)
    assert.equal(loaded.details[0].diagnostic!.capture!.integrity, 'PARTIAL')
    assert.equal(loaded.details[0].diagnostic!.finding.firstObservedFailure, 'PROCESS_EXIT_WITHOUT_FINISH')
    assert.equal(loaded.details[0].diagnostic!.finding.rootCauseStatus, 'NOT_VERIFIED')
    const { readdir } = await import('node:fs/promises')
    const [directory] = await readdir(app.root)
    assert.ok(!(await readFile(path.join(app.root, directory, 'process-exit.json'), 'utf8')).includes('SYNTHETIC_PRIVATE_MARKER_NEVER_EXPOSE'))
  } finally { await app.dispose() }
})

it('persisted new failure is read-only through Web; refresh and hostile paths cannot reexecute or write', async () => {
  const app = await fixture()
  let web: Awaited<ReturnType<typeof startWebConsole>> | undefined
  try {
    const result = await runDiagnosticDemo(app.root); result.capture.detachExitObserver()
    const dist = path.join(app.root, 'dist'); await mkdir(path.join(dist, 'assets'), { recursive: true }); await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>Diagnostic offline</title>')
    web = await startWebConsole({ store: app.store, distRoot: dist, port: 0, cacheMs: 0 })
    const digest = async () => createHash('sha256').update(await readFile(path.join(result.capture.directory, 'events.jsonl'))).digest('hex')
    const before = await digest()
    const list = await (await fetch(web.url + '/api/tasks')).json() as { tasks: { id: string }[] }
    const route = `${web.url}/api/tasks/${list.tasks[0].id}/diagnostics`
    for (let index = 0; index < 3; index++) {
      const response = await fetch(route); assert.equal(response.status, 200)
      assert.equal((await response.json() as { status: string }).status, 'INSUFFICIENT_EVIDENCE')
    }
    assert.equal((await fetch(route, { method: 'POST' })).status, 405)
    assert.equal((await fetch(route + '?path=C:/Windows')).status, 400)
    assert.equal((await fetch(web.url + '/api/file')).status, 404)
    const blocked = await new Promise<number>((resolve, reject) => http.get(route, { headers: { Origin: 'https://attacker.invalid' } }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode!))
    }).on('error', reject))
    assert.equal(blocked, 403)
    await assert.rejects(loadCapturedRun(app.store, '../outside'))
    await assert.rejects(app.store.readText(app.root, '../outside'))
    assert.equal(await digest(), before); assert.equal(result.counts.SUPERVISOR, 1)
  } finally { await web?.close(); await app.dispose() }
})
