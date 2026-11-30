import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { it } from 'node:test'
import { HistoryStore } from '../src/web/history-store.js'
import { startWebConsole } from '../src/web/server.js'

const name = 'worker-e2e-' + 'a'.repeat(32)
const liveName = 'real-model-coding-trial-v1-live-' + 'b'.repeat(32)
const secret = 'SYNTHETIC_PRIVATE_CONTENT_NEVER_RETURN'
const digest = 'c'.repeat(64)
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-web with spaces-'))
  const outputs = path.join(root, 'outputs'), controller = path.join(root, 'controller'), dist = path.join(root, 'dist')
  const put = async (file: string, value: unknown) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(value)) }
  const windows: any = { taskId: 'task-A', runId: 'run-A', status: 'POSITIVE_CHAIN_COMPLETED_NEGATIVES_PENDING',
    completion: { status: 'TASK_COMPLETED', approval: { validation: { acceptance: 'VALIDATOR_ACCEPTED' }, checkpoint: 'CHECKPOINT_APPROVED', controlResult: { checkpointApproved: true } } },
    coordinator: 'completed', domain: 'COMPLETED', realModelRequests: 0, hostState: { mutations: 1, executions: 1 }, workerToken: { pid: 42, sid: 'test-sid', controllerSid: 'controller-sid', observedBy: 'OpenProcessToken_GetTokenInformation', elevated: false }, authenticatedPeerSid: 'test-sid',
    trustedResultBinding: { planDigest: digest, evidenceDigest: digest, snapshotDigest: digest }, password: secret, authorization: secret,
  }
  await put(path.join(controller, name, 'execution.json'), windows)
  await put(path.join(outputs, liveName, 'trial', 'task.json'), { taskId: 'task-live', runId: 'run-live', initialSource: secret })
  const live: any = { kind: 'LIVE', status: 'TASK_COMPLETED', coordinatorStatus: 'completed', domainStatus: 'COMPLETED', candidateSha256: digest,
    provenance: { taskId: 'task-live', runId: 'run-live', successful: true, complete: true, planDigest: digest },
    approval: { checkpoint: 'CHECKPOINT_APPROVED', validation: { acceptance: 'VALIDATOR_ACCEPTED' } },
    hostState: { mutations: 1, executions: 1 }, events: [{ kind: 'SUPERVISOR_PLANNING_OUTCOME', detail: { successful: true, stage: 'COMPLETE' } }],
    providerAccounting: { failureTelemetry: { SUPERVISOR: { modelId: 'gpt-6.1-sol', allowedEndpoint: 'https://yunbay.xyz/v1/responses', startedAt: '2026-10-21T13:52:52.031Z' }, EXECUTOR: { modelId: 'deepseek-v4-pro-0813', allowedEndpoint: 'https://www.codex2api.com/v1/responses' } } },
    source: secret, authorization: { privateKey: secret },
  }
  await put(path.join(outputs, liveName, 'trial', 'same-process-result.json'), live)
  await mkdir(path.join(dist, 'assets'), { recursive: true })
  await writeFile(path.join(dist, 'index.html'), '<!doctype html><title>MiniCode</title>')
  await writeFile(path.join(dist, 'assets', 'index-safe.js'), 'void 0')
  return { root, outputs, controller, dist, put, windows, live, store: new HistoryStore(outputs, controller),
    dispose: async () => { assert.equal(path.dirname(root), os.tmpdir()); await rm(root, { recursive: true, force: true }) } }
}
function request(url: string, route: string, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const target = new URL(url)
    const client = http.request({ hostname: target.hostname, port: target.port, path: route, headers, method }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => { body += chunk }); response.on('end', () => resolve({ status: response.statusCode!, body, headers: response.headers }))
    }); client.on('error', reject); client.end()
  })
}

it('shared view maps LIVE and Windows separately, stage IDs bind, missing timestamps remain null', async () => {
  const app = await fixture()
  try {
    const { list, details } = await app.store.load()
    assert.equal(list.tasks.length, 2)
    assert.equal(list.streaming, 'SNAPSHOT_POLLING_ONLY')
    assert.deepEqual(new Set(list.tasks.map(task => task.executionMode)), new Set(['LIVE_TEST_ONLY', 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE']))
    for (const detail of details) { assert.equal(detail.summary.status, 'PASS'); assert.equal(detail.summary.endedAt, null); assert.ok(detail.events.every(event => event.taskId === detail.summary.taskId && event.runId === detail.summary.runId && event.parentEventId === null)) }
    assert.equal(details.find(detail => detail.summary.taskId === 'task-A')!.events[0].status, 'NOT_APPLICABLE')
    assert.ok(!JSON.stringify(details).includes(secret))
    delete app.windows.workerToken.observedBy
    await app.put(path.join(app.controller, name, 'execution.json'), app.windows)
    assert.equal((await app.store.load()).details.find(value => value.summary.taskId === 'task-A')!.summary.executionMode, 'UNKNOWN')
  } finally { await app.dispose() }
})
it('wrong Task/Run provenance never becomes a successful LIVE stage', async () => {
  const app = await fixture()
  try {
    app.live.provenance.runId = 'run-other'
    await app.put(path.join(app.outputs, liveName, 'trial', 'same-process-result.json'), app.live)
    const detail = (await app.store.load()).details.find(value => value.summary.taskId === 'task-live')!
    assert.equal(detail.summary.status, 'NOT_VERIFIED'); assert.ok(detail.events.every(event => event.status === 'NOT_VERIFIED'))
  } finally { await app.dispose() }
})
it('completion claim without Checkpoint is not PASS; unknown roots are not upgraded', async () => {
  const app = await fixture()
  try {
    app.windows.completion = { status: 'NOT_COMPLETED', reason: 'VALIDATOR_IPC_LOST' }
    app.windows.status = 'BLOCKED'; app.windows.coordinator = 'reviewing'
    await app.put(path.join(app.controller, name, 'execution.json'), app.windows)
    const detail = (await app.store.load()).details.find(value => value.summary.taskId === 'task-A')!
    assert.equal(detail.summary.status, 'BLOCKED'); assert.equal(detail.findings[0].rootCauseConfidence, 'UNKNOWN'); assert.notEqual(detail.findings[0].verificationStatus, 'DOCUMENTED_ANALYSIS')
    app.windows.completion = { status: 'TASK_COMPLETED' }
    await app.put(path.join(app.controller, name, 'execution.json'), app.windows)
    assert.notEqual((await app.store.load()).details.find(value => value.summary.taskId === 'task-A')!.summary.status, 'PASS')
  } finally { await app.dispose() }
})
it('test receipts are projected only for the matching task and run; stdout and signatures never leave backend', async () => {
  const app = await fixture()
  try {
    const artifact = { kind: 'TEST_COMMAND', binding: { taskId: 'task-live', runId: 'run-live', planDigest: digest }, executionOutcome: 'RETURNED', exitCode: 0, timedOut: false, stdout: secret, signature: secret }
    app.live.artifacts = [artifact, { ...artifact, binding: { taskId: 'task-B', runId: 'run-live' } }]
    await app.put(path.join(app.outputs, liveName, 'trial', 'same-process-result.json'), app.live)
    const detail = (await app.store.load()).details.find(value => value.summary.taskId === 'task-live')!
    assert.equal(detail.evidence.filter(value => value.id === 'node-test').length, 1)
    assert.equal(detail.evidence.find(value => value.id === 'node-test')!.fields.exitCode, 0)
    assert.ok(!JSON.stringify(detail).includes(secret))
  } finally { await app.dispose() }
})
it('oversized, malformed, outside and linked evidence is rejected without reading arbitrary paths', async () => {
  const app = await fixture()
  try {
    await assert.rejects(app.store.read(app.outputs, '../outside.json'))
    await writeFile(path.join(app.outputs, 'large.json'), ' '.repeat(2 * 1024 * 1024 + 1))
    await assert.rejects(app.store.read(app.outputs, 'large.json'), /SIZE_REJECTED/)
    await writeFile(path.join(app.outputs, 'broken.json'), '{')
    await assert.rejects(app.store.read(app.outputs, 'broken.json'))
    await symlink(app.controller, path.join(app.outputs, 'linked'), 'junction')
    await assert.rejects(app.store.read(app.outputs, `linked/${name}/execution.json`), /LINK_REJECTED/)
    assert.ok((await app.store.load()).list.tasks.length === 2)
  } finally { await app.dispose() }
})
it('local HTTP serves real mapped records and assets; repeated refresh does not mutate evidence', async () => {
  const app = await fixture()
  const original = await readFile(path.join(app.controller, name, 'execution.json'), 'utf8')
  const server = await startWebConsole({ store: app.store, distRoot: app.dist, port: 0, cacheMs: 0 })
  try {
    const list = JSON.parse((await request(server.url, '/api/tasks')).body)
    assert.equal(list.tasks.length, 2)
    const id = list.tasks[0].id
    assert.equal((await request(server.url, `/api/tasks/${id}`)).status, 200)
    assert.equal((await request(server.url, `/api/tasks/${id}/events`)).status, 200)
    const detail = JSON.parse((await request(server.url, `/api/tasks/${id}`)).body)
    assert.equal((await request(server.url, `/api/tasks/${id}/evidence/${detail.evidence[0].id}`)).status, 200)
    for (const route of ['/', '/assets/index-safe.js', '/api/tasks']) assert.equal((await request(server.url, route)).status, 200)
    assert.equal(await readFile(path.join(app.controller, name, 'execution.json'), 'utf8'), original)
    assert.ok(!(await request(server.url, `/api/tasks/${id}`)).body.includes(secret))
  } finally { await server.close(); await app.dispose() }
  await assert.rejects(request(server.url, '/api/tasks'))
})
it('Host/Origin, Fetch Metadata, methods, traversal, unknown IDs and file endpoints fail closed', async () => {
  const app = await fixture()
  const server = await startWebConsole({ store: app.store, distRoot: app.dist, port: 0 })
  try {
    const rejectedHeaders: Record<string, string>[] = [{ Host: 'attacker.invalid' }, { Origin: 'https://attacker.invalid' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }]
    for (const headers of rejectedHeaders) assert.equal((await request(server.url, '/api/tasks', headers)).status, 403)
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) assert.equal((await request(server.url, '/api/tasks', {}, method)).status, 405)
    for (const route of ['/api/tasks?path=C:/Windows', '/api/tasks/../../private', '/api/tasks/%2e%2e', '/api/tasks/..\\secret']) assert.equal((await request(server.url, route)).status, 400)
    for (const route of ['/api/file', '/package.json', '/api/tasks/' + '0'.repeat(24), '/api/tasks/' + '0'.repeat(24) + '/evidence/private']) assert.equal((await request(server.url, route)).status, 404)
    const response = await request(server.url, '/')
    assert.equal(response.headers['x-content-type-options'], 'nosniff'); assert.equal(response.headers['access-control-allow-origin'], undefined)
    assert.ok(String(response.headers['content-security-policy']).includes("default-src 'none'"))
  } finally { await server.close(); await app.dispose() }
})
it('secret-looking scalar fields are suppressed and no missing usage is forged as zero', async () => {
  const app = await fixture()
  try {
    app.live.providerAccounting.failureTelemetry.EXECUTOR.modelId = 'sk-proj-synthetic-private-value'
    await app.put(path.join(app.outputs, liveName, 'trial', 'same-process-result.json'), app.live)
    const detail = (await app.store.load()).details.find(value => value.summary.taskId === 'task-live')!
    assert.ok(!JSON.stringify(detail).includes('sk-proj-'))
    assert.equal(detail.evidence.find(value => value.id === 'executor')!.fields.inputTokens, null)
  } finally { await app.dispose() }
})

it('HTTP 404 is displayed as observed failure, never upgraded to verified remote root cause', async () => {
  const app = await fixture()
  try {
    app.live.status = 'NOT_COMPLETED'; delete app.live.provenance
    Object.assign(app.live.providerAccounting.failureTelemetry.EXECUTOR, { phase: 'FAILED', httpStatus: 404, failurePhase: 'HTTP_HEADERS_RECEIVED', category: 'HTTP_ERROR', allowedEndpoint: 'https://www.codex2api.com/v1/chat/completions' })
    await app.put(path.join(app.outputs, liveName, 'trial', 'same-process-result.json'), app.live)
    const detail = (await app.store.load()).details.find(value => value.summary.taskId === 'task-live')!
    assert.equal(detail.summary.status, 'FAILED'); assert.equal(detail.events[1].status, 'FAILED')
    assert.equal(detail.findings[0].rootCauseConfidence, 'UNKNOWN'); assert.match(detail.findings[0].symptom, /404/)
    assert.equal(detail.evidence.find(value => value.id === 'executor')!.fields.protocol, 'openai-chat-completions')
  } finally { await app.dispose() }
})

it('documented IPC diagnosis needs matching Task/Run/request error plus archived analysis; missing report stays unknown', async () => {
  const app = await fixture()
  const taskId = 'windows-validator-task-4a3d99a8-b07b-43aa-b2a5-18eb7ebc7446'
  const runId = 'windows-validator-run-64468baf-0429-4800-9929-3b0e4410c44a'
  const directory = path.join(app.outputs, 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a')
  try {
    app.windows.taskId = taskId; app.windows.runId = runId; app.windows.status = 'BLOCKED'
    app.windows.completion = { status: 'NOT_COMPLETED', reason: 'VALIDATOR_IPC_LOST' }
    await app.put(path.join(app.controller, name, 'execution.json'), app.windows)
    await app.put(path.join(directory, 'second-failure-analysis.json'), { binding: { taskId, runId, requestId: 'request-A', planDigest: digest },
      signedHostProgram: 'D:/node.exe', actualWorkerProgram: 'C:/node.exe', controllerEvents: [{ taskId, runId, requestId: 'request-A', phase: 'DISPATCH_ERROR', operation: 'RESULT', errorCode: 'WINDOWS_VALIDATOR_RESULT_REJECTED' }] })
    let detail = (await app.store.load()).details.find(value => value.summary.taskId === taskId)!
    assert.equal(detail.findings[0].rootCauseConfidence, 'UNKNOWN')
    await writeFile(path.join(directory, 'MINICODE_WINDOWS_VALIDATOR_PREVENTIVE_FIX_REPORT.md'), 'HIGH; scope.command.program === process.execPath')
    detail = (await app.store.load()).details.find(value => value.summary.taskId === taskId)!
    assert.equal(detail.findings[0].verificationStatus, 'DOCUMENTED_ANALYSIS'); assert.equal(detail.findings[0].rootCauseConfidence, 'HIGH')
    assert.match(detail.findings[0].rootCause, /原始 reason 未保留/)
    assert.match(detail.findings[0].repairedOutcome, /NOT_VERIFIED/)
    await app.put(path.join(directory, 'second-failure-analysis.json'), { binding: { taskId, runId: 'wrong-run' }, signedHostProgram: 'D:/node.exe', actualWorkerProgram: 'C:/node.exe' })
    detail = (await app.store.load()).details.find(value => value.summary.taskId === taskId)!
    assert.equal(detail.findings[0].rootCauseConfidence, 'UNKNOWN')
  } finally { await app.dispose() }
})

it('HTTP internal read errors return a fixed safe code, never raw paths or exception text', async () => {
  const app = await fixture()
  app.store.load = async () => { throw new Error(secret) }
  const server = await startWebConsole({ store: app.store, distRoot: app.dist, port: 0 })
  try {
    const response = await request(server.url, '/api/tasks')
    assert.equal(response.status, 500); assert.deepEqual(JSON.parse(response.body), { error: 'HISTORY_READ_FAILED' }); assert.ok(!response.body.includes(secret))
  } finally { await server.close(); await app.dispose() }
})

it('wrong Plan Digest and unbound process records are not merged into the selected run', async () => {
  const app = await fixture()
  try {
    await app.put(path.join(app.outputs, 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a', 'WINDOWS_VALIDATOR_ACCEPTANCE_READ_ONLY_AUDIT.json'), { runs: [{ binding: { taskId: 'task-A', runId: 'run-A', planDigest: 'wrong-plan' }, nodeTest: { exitCode: 0 } }] })
    await app.put(path.join(app.controller, name, 'worker-process-EXIT_CHECK_LOGS_SAVED.json'), { taskId: 'task-A', runId: 'other-run', exitCode: 0 })
    const detail = (await app.store.load()).details.find(value => value.summary.taskId === 'task-A')!
    assert.ok(!detail.evidence.some(value => value.id === 'node-test' || value.id === 'worker-process'))
  } finally { await app.dispose() }
})
