import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { it, type TestContext } from 'node:test'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { channel } from 'node:diagnostics_channel'
import type { ChildProcess } from 'node:child_process'
import { HostCommandExecutor } from '../src/execution/host-command-executor.js'
import { currentWindowsSid, createWindowsReviewerBroker, connectWindowsCodingV2Pipe, WINDOWS_CODING_V2_IPC_PROTOCOL as protocol, type WindowsCodingV2PipeRequest, type WindowsReviewerBrokerOptions } from '../src/multi-agent/windows-coding-v2-ipc.js'
import { authenticatedWindowsPipeClient } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import { codingSha256, type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'

const before = 'export function add(a: number, b: number): number { return a - b }\n'
const after = before.replace('a - b', 'a + b')
const runner = "import fs from 'node:fs'; fs.writeFileSync('executed.txt','1'); console.log('AUTH_REAL_PROCESS');\n"
const nativeScript = fileURLToPath(new URL('../scripts/windows-coding-v2-pipe-native.ps1', import.meta.url))
async function setup(t: TestContext, executorSid = currentWindowsSid(), duration = 60000) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-pipe-auth-'))
  const keys = generateKeyPairSync('ed25519'), sid = currentWindowsSid()
  await mkdir(path.join(root, 'src'))
  for (const [file, text] of [['src/calculator.ts', before], ['check.mjs', runner], ['executed.txt', '0']]) await writeFile(path.join(root, file), text)
  const principals = { reviewerSid: sid, executorSid }
  const pipe = `\\\\.\\pipe\\minicode-auth-${randomUUID()}`
  const binding: CodingBinding = { taskId: 'auth-task', runId: 'auth-run', planDigest: codingSha256('fixed-auth-plan'), planRevision: 1,
    domainAttemptId: 'auth-domain', stepId: 'A', attemptId: 'auth-attempt', handoffDigest: 'auth-handoff', approvalRef: 'auth-review' }
  const options: WindowsReviewerBrokerOptions = { pipeName: pipe, expectedReviewerSid: sid, expectedExecutorSid: executorSid, binding, reviewerKeyId: 'test-windows-auth-key', reviewerPrivateKey: keys.privateKey, reviewerPublicKey: keys.publicKey,
    host: { taskId: binding.taskId, runId: binding.runId, planDigest: binding.planDigest, planRevision: 1, workspaceRoot: root,
      reviewerKeyId: 'test-windows-auth-key', reviewerPublicKey: keys.publicKey,
      files: [{ path: 'src/calculator.ts', access: 'WRITE' as const, sha256: codingSha256(before) }, { path: 'check.mjs', access: 'READ' as const, sha256: codingSha256(runner) }, { path: 'executed.txt', access: 'WRITE' as const, sha256: codingSha256('0') }],
      budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0 as const, maxFileBytes: 65536, maxDurationMs: duration, maxProviderRequests: 0 as const },
      command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 1500, maxOutputBytes: 8192 },
      nodeOptions: '--import=' + new URL('./coding-v2-network-guard.mjs', import.meta.url).href } }
  const broker = await createWindowsReviewerBroker(options)
  const call = (request: WindowsCodingV2PipeRequest) => connectWindowsCodingV2Pipe(pipe, request, principals)
  const snapshot = async () => Promise.all(['src/calculator.ts', 'check.mjs', 'executed.txt'].map(async file => codingSha256(await readFile(path.join(root, file)))))
  const deny = async (request: WindowsCodingV2PipeRequest, reason?: RegExp) => {
    const original = await snapshot(), counters = broker.readState()
    if (reason) await assert.rejects(() => call(request), reason)
    else await assert.rejects(() => call(request))
    assert.deepEqual(await snapshot(), original)
    const state = broker.readState()
    assert.equal(state.operations, counters.operations); assert.equal(state.mutations, counters.mutations); assert.equal(state.executions, counters.executions)
  }
  const review = async () => (await call({ protocol, type: 'review', request: broker.request }) as { authorization: unknown }).authorization
  t.after(async () => { broker.close(); assert.equal(path.dirname(root), os.tmpdir()); await rm(root, { recursive: true, force: true }) })
  return { root, sid, broker, call, deny, review, snapshot, options, principals, pipe }
}

it('native DACL readback is exact; an actual anonymous Windows token gets ACCESS_DENIED', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t)
  const sddl = await authenticatedWindowsPipeClient(app.pipe, app.principals, '', true)
  assert.ok(sddl.includes(app.sid)); assert.ok(sddl.includes('D:P')); assert.equal((sddl.match(/\(A;/g) ?? []).length, 2)
  assert.ok(!sddl.includes(';;;AU)') && !sddl.includes(';;;BU)') && !sddl.includes(';;;WD)'))
  const result = execFileSync(path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-File', nativeScript,
    '-Mode', 'anonymous-probe', '-PipeName', app.pipe, '-ReviewerSid', app.sid, '-ExecutorSid', app.sid], { encoding: 'utf8', windowsHide: true, timeout: 10000 })
  assert.match(result, /DACL_DENIED:5/)
  t.diagnostic(JSON.stringify({ pipeDacl: sddl, anonymousToken: 'ACCESS_DENIED_5' }))
})

it('actual current-user client token cannot forge the expected Executor SID for any message', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t, 'S-1-5-18')
  for (const type of ['describe', 'review', 'execute', 'close'] as const) await app.deny({ protocol, type }, /PIPE_PEER_SID_REJECTED/)
  await app.deny({ protocol, type: 'review', request: { sid: 'S-1-5-18', role: 'executor' } }, /PIPE_PEER_SID_REJECTED/)
  assert.equal(app.broker.readState().state, 'PENDING')
})

it('fixed complete request, TEST_ONLY key, one review, no self-selected key or SID', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t)
  await app.deny({ protocol, type: 'review', request: { ...app.broker.request, digest: '0'.repeat(64) } })
  const request = structuredClone(app.broker.request); request.scope.budget.maxOperations++
  await app.deny({ protocol, type: 'review', request })
  await app.deny({ protocol, type: 'review', request: app.broker.request, publicKey: 'self-chosen', sid: app.sid } as WindowsCodingV2PipeRequest)
  await app.deny({ protocol, type: 'execute', authorization: { approved: true, publicKey: 'self-chosen' }, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } })
  const authorization = await app.review()
  assert.equal((authorization as { payload: { reviewerKeyId: string } }).payload.reviewerKeyId, 'test-windows-auth-key')
  await app.deny({ protocol, type: 'review', request: app.broker.request }, /REVIEW_REPLAY_REJECTED/)
  await app.deny({ protocol, type: 'execute', authorization: { ...(authorization as object), signature: 'A'.repeat(86) }, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } })
})

it('authenticated native pipe succeeds in a real write/test then cannot spend an exhausted budget', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t), authorization = await app.review()
  const description = await app.call({ protocol, type: 'describe' }) as { authenticatedSid: string; peerAuthentication: string }
  assert.equal(description.authenticatedSid, app.sid); assert.equal(description.peerAuthentication, 'PEER_WINDOWS_IDENTITY_VERIFIED')
  await app.call({ protocol, type: 'execute', authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } })
  const tested = await app.call({ protocol, type: 'execute', authorization, operation: { tool: 'run_command', input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } } }) as { ok: boolean; codingEvidence: { exitCode: number; stdout: string; executionOutcome: string }[] }
  assert.equal(tested.ok, true); assert.equal(tested.codingEvidence[0].exitCode, 0)
  assert.equal(tested.codingEvidence[0].executionOutcome, 'RETURNED'); assert.match(tested.codingEvidence[0].stdout, /AUTH_REAL_PROCESS/)
  assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '1')
  assert.equal(await readFile(path.join(app.root, 'src/calculator.ts'), 'utf8'), after)
  await app.deny({ protocol, type: 'execute', authorization, operation: { tool: 'run_command', input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } } })
  t.diagnostic('REAL_NATIVE_PIPE_WRITE_AND_CHILD_EXIT_0=' + JSON.stringify(app.broker.readState()))
})

for (const kind of ['path', 'command'] as const) it('authenticated native pipe rejects unapproved ' + kind + ' without effects', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t), authorization = await app.review()
  const operation = kind === 'path' ? { tool: 'write_file' as const, input: { path: '../outside.ts', content: after } }
    : { tool: 'run_command' as const, input: { command: 'cmd.exe', args: ['/c', 'echo BAD'], cwd: '.' } }
  await app.deny({ protocol, type: 'execute', authorization, operation })
})

it('closed and restarted services never accept a previous signed authorization', { skip: process.platform !== 'win32' }, async t => {
  const first = await setup(t), authorization = await first.review()
  await first.call({ protocol, type: 'close' })
  await first.deny({ protocol, type: 'execute', authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } }, /IPC_SERVICE_CLOSED/)
  first.broker.close()
  const restarted = await setup(t)
  await restarted.deny({ protocol, type: 'execute', authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } })
  await restarted.review()
  await restarted.deny({ protocol, type: 'execute', authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } })
})

it('real-clock expiration through the native pipe refuses command dispatch and leaves sentinel zero', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t, currentWindowsSid(), 6000), authorization = await app.review()
  const delay = Date.parse(app.broker.request.expiresAt) - Date.now() + 25
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
  await app.deny({ protocol, type: 'execute', authorization, operation: { tool: 'run_command', input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } } })
  assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '0')
})

it('F1 native IPC: initial admission succeeds, real pre-dispatch wait expires, original adapter never spawns', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t, currentWindowsSid(), 10000), authorization = await app.review()
  const original = HostCommandExecutor.prototype.execute
  let reached = false
  const pids: number[] = []
  const events = channel('child_process')
  const observer = (message: unknown) => {
    const child = (message as { process: ChildProcess }).process
    child.once('spawn', () => { if (child.spawnfile === process.execPath && child.spawnargs.some(arg => arg.includes('AUTH_REAL_PROCESS'))) pids.push(child.pid!) })
  }
  events.subscribe(observer)
  HostCommandExecutor.prototype.execute = async function (request) {
    reached = true
    const delay = Date.parse(app.broker.request.expiresAt) - Date.now() + 30
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
    return original.call(this, request)
  }
  try {
    const beforeSnapshot = await app.snapshot()
    await assert.rejects(() => app.call({ protocol, type: 'execute', authorization, operation: { tool: 'run_command', input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } } }), /LEASE_EXPIRED_BEFORE_DISPATCH/)
    assert.equal(reached, true); assert.deepEqual(pids, []); assert.deepEqual(await app.snapshot(), beforeSnapshot)
    assert.equal(app.broker.readState().executions, 1)
    await app.deny({ protocol, type: 'execute', authorization, operation: { tool: 'run_command', input: { command: process.execPath, args: ['check.mjs'], cwd: '.' } } })
    t.diagnostic(JSON.stringify({ initialAdmission: 'PASSED', expiredBeforeDispatch: true, spawnedCodingPids: pids, sentinel: '0', budgetReservationNotRefunded: true }))
  } finally { HostCommandExecutor.prototype.execute = original; events.unsubscribe(observer) }
})

it('first pipe instance refuses a competing server and malformed JSON does not reach review', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t)
  await assert.rejects(() => createWindowsReviewerBroker(app.options), /PIPE_NATIVE_FAILED/)
  const malformed = JSON.parse(await authenticatedWindowsPipeClient(app.pipe, app.principals, '{bad-json')) as { ok: boolean }
  assert.equal(malformed.ok, false)
  assert.equal(app.broker.readState().state, 'PENDING')
  const response = await app.call({ protocol, type: 'describe' }) as { authenticatedSid: string }
  assert.equal(response.authenticatedSid, app.sid)
})

it('an incomplete real pipe frame times out and closes the trusted host without file effects', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t), snapshot = await app.snapshot()
  const result = execFileSync(path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-File', nativeScript,
    '-Mode', 'stall-probe', '-PipeName', app.pipe, '-ReviewerSid', app.sid, '-ExecutorSid', app.sid], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
  assert.match(result, /STALLED_FRAME_CONNECTION_CLOSED/)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(app.broker.readState().state, 'CLOSED'); assert.equal(app.broker.readState().operations, 0)
  assert.deepEqual(await app.snapshot(), snapshot)
})

it('concurrent native clients cannot spend the same mutation budget twice', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t), authorization = await app.review()
  const request: WindowsCodingV2PipeRequest = { protocol, type: 'execute', authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } }
  const results = await Promise.allSettled([app.call(request), app.call(request)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(app.broker.readState().mutations, 1)
  assert.equal(app.broker.readState().operations, 1)
  assert.equal(await readFile(path.join(app.root, 'src/calculator.ts'), 'utf8'), after)
  assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '0')
})

it('restarting the native service on the same endpoint does not restore old authorization', { skip: process.platform !== 'win32' }, async t => {
  const app = await setup(t), authorization = await app.review(), baseline = await app.snapshot()
  app.broker.close()
  await new Promise(resolve => setTimeout(resolve, 300))
  const restarted = await createWindowsReviewerBroker(app.options)
  try {
    assert.notEqual(restarted.request.hostId, app.broker.request.hostId)
    await assert.rejects(() => app.call({ protocol, type: 'execute', authorization, operation: { tool: 'write_file', input: { path: 'src/calculator.ts', content: after } } }))
    assert.deepEqual(await app.snapshot(), baseline)
    assert.equal(restarted.readState().operations, 0)
  } finally { restarted.close() }
})
