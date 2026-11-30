import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { ProxyAgent } from 'undici'
import { runInputFixture } from './run-input-fixture.js'
import { loadRunInput } from '../src/multi-agent/current-user-run-input.js'
import { assertCurrentUserCredentialReadiness } from '../src/multi-agent/current-user-controller-entry.js'
import { createTrialNetworkRoute } from '../src/multi-agent/trial-network-route.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { ToolRegistry } from '../src/tool.js'
import { captureRunProcess } from '../scripts/capture-current-user-run.mjs'
import { sha } from '../src/multi-agent/current-user-authority.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

test('explicit frozen new Run is read from its manifest and returns no mutable config', t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  assert.equal(input.task.runId, f.plan.runId); assert.equal(input.grant.limits.maxRunTokens, 221056)
  assert.equal(input.task.network.proxyUrl, 'http://127.0.0.1:7897'); input.checkReady(() => {})
  assert.throws(() => { input.task.network.proxyUrl = 'http://127.0.0.1:1' as never }, TypeError)
  assert.ok(input.evidence().every(e => path.isAbsolute(e.path) && e.sha256.length === 64))
})

for (const [name, change, expected] of [
  ['controller version', (f: ReturnType<typeof runInputFixture>) => { f.manifest.controllerVersionId = 'wrong-version' }, /CONTROLLER_VERSION_MISMATCH/],
  ['Plan hash', (f: ReturnType<typeof runInputFixture>) => { f.manifest.runPlanSha256 = '0'.repeat(64) }, /PLAN_HASH_MISMATCH/],
  ['Package hash', (f: ReturnType<typeof runInputFixture>) => { f.manifest.runPackageSha256 = '0'.repeat(64) }, /PACKAGE_HASH_MISMATCH/],
  ['Task ID', (f: ReturnType<typeof runInputFixture>) => { f.manifest.taskId = 'other-task' }, /TASK_RUN_MISMATCH/],
  ['Run ID', (f: ReturnType<typeof runInputFixture>) => { f.manifest.runId = '0'.repeat(32) }, /TASK_RUN_MISMATCH/],
] as const) test(name + ' mismatch is rejected before any Claim or runtime', () => {
  const f = runInputFixture(); change(f); f.save(f.manifestPath, f.manifest)
  assert.throws(f.load, expected)
})

test('changed Controller bytes fail full inventory check', () => {
  const f = runInputFixture(); appendFileSync(path.join(f.installationRoot, 'controller.mjs'), '// changed')
  assert.throws(f.load, /VERSION_FILE_HASH_MISMATCH/)
})
test('unaccepted version cannot be used merely because its directory exists', () => {
  const f = runInputFixture(); const accepted = JSON.parse(readFileSync(f.acceptedPath, 'utf8'))
  f.save(f.acceptedPath, { ...accepted, controllerPackageSha256: '0'.repeat(64) })
  assert.throws(f.load, /VERSION_NOT_ACCEPTED/)
})
test('existing synthetic consumed Claim is refused without reading or replacing its contents', () => {
  const f = runInputFixture(), claim = path.join(f.dataRoot, 'config/claims', f.plan.runId + '.json')
  f.put(claim, 'TEST_ONLY_ALREADY_CONSUMED')
  assert.throws(f.load, /CLAIM_ALREADY_CONSUMED/); assert.equal(readFileSync(claim, 'utf8'), 'TEST_ONLY_ALREADY_CONSUMED')
})
test('existing Run directory is refused without modifying it', () => {
  const f = runInputFixture(); mkdirSync(path.join(f.dataRoot, 'runs', f.plan.runId), { recursive: true })
  assert.throws(f.load, /PRIOR_RUN_STOP/)
})
test('input inode replacement is refused even with identical content', t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  const p = path.join(f.output, 'run-input/task.json'), b = readFileSync(p)
  renameSync(p, p + '.original'); writeFileSync(p, b)
  assert.throws(input.assertCurrent, /INPUT_FILE_REPLACED/)
})
test('in-place input mutation is refused and original frozen memory is unchanged', t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  appendFileSync(path.join(f.output, 'run-input/automation.json'), '\n')
  assert.throws(input.assertCurrent, /INPUT_FILE_REPLACED/)
  assert.equal(input.automation.maximumCandidates, 1)
})
test('identity changes after input loading fail before readiness/Claim', t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close); f.changeIdentity()
  let credentials = 0
  assert.throws(() => input.checkReady(() => { credentials++ }), /IDENTITY_CHANGED/)
  assert.equal(credentials, 0)
})
test('bad synthetic credentials fail the exact launch readiness path without Claim', t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  assert.throws(() => input.checkReady(() => assertCurrentUserCredentialReadiness({ MINICODE_SUPERVISOR_API_KEY: 'test-only', MINICODE_EXECUTOR_API_KEY: '\n' })), /EXECUTOR_CREDENTIAL_FORMAT_REJECTED/)
  input.assertUnused()
})
test('Claim appearing during final precheck is refused; no overwrite or retry', t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  assert.throws(() => input.checkReady(() => f.put(path.join(f.dataRoot, 'config/claims', f.plan.runId + '.json'), 'TEST_ONLY_RACE_USED')), /CLAIM_ALREADY_CONSUMED/)
})
test('installed old task/budget/automation are never inherited by a new Run', t => {
  const f = runInputFixture()
  for (const n of ['task.json', 'token-grant.json', 'automation.json']) f.put(path.join(f.installationRoot, n), 'OLD_RUN_MUST_NOT_BE_PARSED')
  const input = f.load(); t.after(input.close)
  assert.equal(input.task.runId, f.plan.runId); assert.equal(input.grant.runId, f.plan.runId); assert.equal(input.automation.runId, f.plan.runId)
  assert.equal(input.grant.limits.maxRunTokens, 221056)
})
test('two independent Runs use their own scope; no input path or budget defaults leak', t => {
  const a = runInputFixture(), b = runInputFixture(), one = a.load(), two = b.load(); t.after(one.close); t.after(two.close)
  assert.notEqual(one.task.runId, two.task.runId); assert.notEqual(one.grant.grantId, two.grant.grantId)
  appendFileSync(path.join(a.output, 'run-input/token-grant.json'), '\n')
  assert.throws(one.assertCurrent, /INPUT_FILE_REPLACED/); two.checkReady(() => {})
})
test('two distinct Runs can share the same accepted immutable Controller version', t => {
  const f = runInputFixture(), first = f.load(); t.after(first.close)
  const secondRoot = path.join(f.root, 'second-input'), runId = randomUUID().replaceAll('-', '')
  const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x).replaceAll(f.plan.runId, runId))
  const task = clone(f.task), grant = clone(f.grant), automation = clone(f.automation), plan = clone(f.plan), manifest = clone(f.manifest)
  grant.grantId = randomUUID(); grant.taskDigest = sha256Canonical(task)
  const files = []
  for (const [name, value] of [['task.json', task], ['token-grant.json', grant], ['automation.json', automation]] as const) {
    const p = path.join(secondRoot, 'run-input', name); f.save(p, value); const b = readFileSync(p)
    files.push({ path: name, bytes: b.length, sha256: sha(b) })
  }
  const packagePath = path.join(secondRoot, 'RUN_PACKAGE.json')
  f.save(packagePath, { schema: 'causetrail.current-user.run-input-package.v1', taskId: task.taskId, runId, files })
  plan.packageSha256 = sha(readFileSync(packagePath)); f.save(path.join(secondRoot, 'RUN_PLAN.json'), plan)
  manifest.runPackageSha256 = plan.packageSha256; manifest.runPlanSha256 = sha(readFileSync(path.join(secondRoot, 'RUN_PLAN.json')))
  manifest.admissionTaskGrant = { ...manifest.admissionTaskGrant, taskDigest: sha256Canonical(task),
    tokenGrantDigest: sha256Canonical(grant), automationDigest: sha256Canonical(automation) }
  const manifestPath = path.join(secondRoot, 'RUN_INPUT_MANIFEST.json'); f.save(manifestPath, manifest)
  const second = loadRunInput({ ...f.options(), manifestPath, manifestSha256: sha(readFileSync(manifestPath)) }); t.after(second.close)
  assert.equal(first.spec.installationDigest, second.spec.installationDigest); assert.notEqual(first.task.runId, second.task.runId)
  first.checkReady(() => {}); second.checkReady(() => {})
})
for (const kind of ['budget', 'automation', 'proxy'] as const) test('inconsistent ' + kind + ' fails without taking any installed default', () => {
  const f = runInputFixture()
  if (kind === 'budget') f.grant.limits.maxRunTokens = 500000
  if (kind === 'automation') f.automation.runId = '0'.repeat(32)
  if (kind === 'proxy') f.task.network.proxyUrl = 'http://127.0.0.1:1'
  f.grant.taskDigest = f.manifest.admissionTaskGrant.taskDigest; f.freeze()
  assert.throws(f.load)
})
test('missing run input never falls back to installation-level old files', () => {
  const f = runInputFixture(), p = path.join(f.output, 'run-input/automation.json')
  renameSync(p, p + '.missing'); f.put(path.join(f.installationRoot, 'automation.json'), JSON.stringify(f.automation))
  assert.throws(f.load)
})
test('disposed snapshots refuse further use', () => {
  const f = runInputFixture(), input = f.load(); input.close()
  assert.throws(input.assertCurrent, /SNAPSHOT_CLOSED/)
})
test('missing or wrong manifest digest fails before deriving any Run input', () => {
  const f = runInputFixture()
  assert.throws(() => loadRunInput({ ...f.options(), manifestSha256: '0'.repeat(64) }), /MANIFEST_HASH_MISMATCH/)
})
test('TLS verification disabling is rejected before input/Claim processing', t => {
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  t.after(() => { if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before })
  const f = runInputFixture(); process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  assert.throws(f.load, /TLS_VERIFICATION_REQUIRED/)
})
test('frozen evidence preserves actual input bytes and version acceptance independently of later workspace changes', t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  const evidence = path.join(f.root, 'frozen-input'); input.persistEvidence(evidence)
  assert.equal(sha(readFileSync(path.join(evidence, 'RUN_INPUT_MANIFEST.json'))), f.options().manifestSha256)
  assert.equal(sha(readFileSync(path.join(evidence, 'CONTROLLER_PACKAGE.json'))), f.options().controllerPackageSha256)
  assert.deepEqual(readFileSync(path.join(evidence, 'VERSION_ACCEPTANCE.json')), readFileSync(f.acceptedPath))
  f.put(path.join(f.installationRoot, 'task.json'), 'OLD_WORKSPACE_CHANGE')
  input.checkReady(() => {})
})

function executor(input: ReturnType<typeof loadRunInput>, fetchImpl: typeof fetch) {
  return new OpenAIResponsesRealAdapter({ config: { protocol: 'openai-responses', baseUrl: 'https://www.codex2api.com/v1',
    apiKey: 'TEST_ONLY_SYNTHETIC_NOT_USER_KEY', model: input.manifest.modelProviders.EXECUTOR.model,
    requestTimeoutMs: input.grant.limits.maxModelRequestDurationMs, maxOutputTokens: 4096, maxRetries: 0,
    stream: false, streamIncludeUsage: false, mcpServers: {}, sourcePath: 'TEST_ONLY' }, tools: new ToolRegistry([]), fetchImpl })
}
test('new manifest reaches actual Responses Executor adapter and ProxyAgent dispatcher, offline only', async t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  let calls = 0
  const transport: typeof fetch = async (target, init) => {
    calls++; assert.equal(String(target), input.manifest.modelProviders.EXECUTOR.endpoint)
    assert.ok((init as RequestInit & { dispatcher?: unknown }).dispatcher instanceof ProxyAgent)
    assert.equal(JSON.parse(String(init?.body)).model, 'deepseek-v4-pro-0813')
    return new Response(JSON.stringify({ status: 'completed', model: 'deepseek-v4-pro-0813', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'TEST_ONLY' }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }), { status: 200 })
  }
  const route = await createTrialNetworkRoute(transport, input.task.network); t.after(() => route.dispose())
  await executor(input, route.fetchImpl).next([{ role: 'user', content: 'TEST_ONLY' }]); assert.equal(calls, 1)
})
test('actual Undici ProxyAgent with simulated local proxy refusal never tries DIRECT or retries', async t => {
  const f = runInputFixture(), input = f.load(); t.after(input.close)
  const attempts: { hostname?: string; host?: string; port?: unknown }[] = []
  t.mock.method(net, 'connect', (options: { hostname?: string; host?: string; port?: unknown }) => {
    attempts.push(options)
    const socket = Object.assign(new EventEmitter(), { destroyed: false, setNoDelay() { return this }, setKeepAlive() { return this }, destroy() { this.destroyed = true; return this } })
    queueMicrotask(() => socket.emit('error', Object.assign(new Error('TEST_ONLY_LOCAL_PROXY_REFUSED'), { code: 'ECONNREFUSED' })))
    return socket
  })
  const route = await createTrialNetworkRoute(globalThis.fetch, input.task.network); t.after(() => route.dispose())
  try { await executor(input, route.fetchImpl).next([{ role: 'user', content: 'TEST_ONLY' }]) } catch { /* Expected classified provider failure. */ }
  assert.equal(attempts.length, 1); assert.equal(attempts[0].hostname ?? attempts[0].host, '127.0.0.1'); assert.equal(Number(attempts[0].port), 7897)
})

for (const code of [0, 17] as const) test('raw output and real child exit ' + code + ' are preserved without retry', async () => {
  const f = runInputFixture(), directory = path.join(f.root, 'capture-' + code)
  const result = await captureRunProcess({ node: process.execPath, args: ['-e', `process.stdout.write('TEST_ONLY_STDOUT');process.stderr.write('TEST_ONLY_STDERR');process.exit(${code})`],
    directory, timeoutMs: 10000, stdin: 'ignore' })
  assert.equal(result.osExitCode, code); assert.equal(result.captureComplete, true); assert.equal(result.automaticRetries, 0)
  assert.equal(result.status, code === 0 ? 'CHILD_EXITED_ZERO' : 'BLOCKED')
  assert.equal(readFileSync(path.join(directory, 'stdout.raw.log'), 'utf8'), 'TEST_ONLY_STDOUT')
  assert.equal(readFileSync(path.join(directory, 'stderr.raw.log'), 'utf8'), 'TEST_ONLY_STDERR')
})
test('native child PowerShell-independent exception is nonzero and raw stderr survives', async () => {
  const f = runInputFixture(), directory = path.join(f.root, 'capture-exception')
  const result = await captureRunProcess({ node: process.execPath, args: ['-e', "process.stdout.write('TEST_ONLY_BEFORE');throw new Error('TEST_ONLY_EXCEPTION')"],
    directory, timeoutMs: 10000, stdin: 'ignore' })
  assert.notEqual(result.osExitCode, 0); assert.equal(result.status, 'BLOCKED'); assert.equal(result.captureComplete, true)
  assert.match(readFileSync(path.join(directory, 'stderr.raw.log'), 'utf8'), /TEST_ONLY_EXCEPTION/)
})
test('timed-out child cannot produce a successful or complete-capture result', async () => {
  const f = runInputFixture(), directory = path.join(f.root, 'capture-timeout')
  const result = await captureRunProcess({ node: process.execPath, args: ['-e', "process.stdout.write('TEST_ONLY_BEGIN');setInterval(()=>{},1000)"],
    directory, timeoutMs: 300, stdin: 'ignore' })
  assert.equal(result.status, 'BLOCKED'); assert.equal(result.timedOut, true); assert.equal(result.captureComplete, false)
  assert.notEqual(result.pid, null)
})
test('compiled candidate consumes the same independent Run manifest offline', { skip: !process.env.CAUSETRAIL_RUN_INPUT_BUNDLE }, async t => {
  const built = await import(pathToFileURL(process.env.CAUSETRAIL_RUN_INPUT_BUNDLE!).href)
  const f = runInputFixture(), input = built.loadRunInput(f.options()); t.after(input.close)
  assert.equal(input.task.runId, f.plan.runId); assert.equal(input.plan.schema, 'causetrail.current-user.run-plan.v2')
  assert.equal(input.task.network.mode, 'HTTP_CONNECT'); input.checkReady(() => {})
})
