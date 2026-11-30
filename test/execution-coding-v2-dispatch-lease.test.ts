import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { syncBuiltinESMExports } from 'node:module'
import { HostCommandExecutor } from '../src/execution/host-command-executor.js'
import { DockerSandboxExecutor } from '../src/execution/docker-sandbox-executor.js'
import { codingSha256, withCodingBinding, type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createOfflineCodingV2Host } from '../src/multi-agent/coding-v2-trusted-host.js'
import { signOfflineCodingV2 } from '../src/multi-agent/coding-authorization-v2.js'

const binding: CodingBinding = { taskId: 'f1-task', runId: 'f1-run', planDigest: codingSha256('F1 fixed plan'),
  planRevision: 1, domainAttemptId: 'f1-domain', stepId: 'fix', attemptId: 'first', handoffDigest: 'handoff', approvalRef: 'review' }

function observeRealSpawns(t: TestContext) {
  const pids: number[] = []
  const listener = (message: unknown) => {
    const child = (message as { process: ChildProcess }).process
    child.once('spawn', () => {
      if (child.spawnfile === process.execPath && child.spawnargs.some(argument => argument.includes('F1_REAL_CHILD'))) pids.push(child.pid!)
    })
  }
  const events = channel('child_process')
  events.subscribe(listener)
  t.after(() => events.unsubscribe(listener))
  return pids
}

async function setup(t: TestContext, delayMs = 0) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-f1-dispatch-'))
  await mkdir(path.join(root, 'src'))
  const marker = path.join(root, 'started.txt')
  const launched = path.join(root, 'launched.txt')
  const runner = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(launched)},'1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${delayMs}); fs.writeFileSync(${JSON.stringify(marker)},'1'); console.log('F1_REAL_CHILD')\n`
  const contents = { 'src/value.ts': 'export const value = 1\n', 'runner.mjs': runner, 'started.txt': '0', 'launched.txt': '0' }
  for (const [name, text] of Object.entries(contents)) await writeFile(path.join(root, name), text)
  let now = new Date()
  const keys = generateKeyPairSync('ed25519')
  const host = await createOfflineCodingV2Host({ ...binding, workspaceRoot: root,
    reviewerKeyId: 'f1-ephemeral', reviewerPublicKey: keys.publicKey,
    files: Object.entries(contents).map(([name, text]) => ({ path: name, access: name === 'runner.mjs' ? 'READ' : 'WRITE', sha256: codingSha256(text) })),
    budget: { maxOperations: 4, maxMutations: 1, maxExecutions: 2, maxTestRuns: 2, maxRepairs: 0,
      maxFileBytes: 8192, maxDurationMs: 60000, maxProviderRequests: 0 },
    command: { command: process.execPath, args: ['runner.mjs'], cwd: '.', timeoutMs: 2000, maxOutputBytes: 4096 },
    nodeOptions: '--import=' + new URL('./coding-v2-network-guard.mjs', import.meta.url).href, clock: () => now })
  host.authorize(signOfflineCodingV2(host.request, 'f1-ephemeral', keys.privateKey, 'APPROVED', 'F1 exact scope', now))
  t.after(() => host.close())
  t.diagnostic('F1_WORKSPACE=' + root)
  const snapshot = async () => Promise.all(Object.keys(contents).map(async name => codingSha256(await readFile(path.join(root, name)))))
  const call = (name: string, input: unknown) => withCodingBinding(binding, () => host.definitions.find(tool => tool.name === name)!.run(input, { cwd: root }))
  const command = () => call('run_command', { command: process.execPath, args: ['runner.mjs'], cwd: '.' })
  return { root, marker, launched, host, snapshot, command, call, setTime: (time: number) => { now = new Date(time) } }
}

for (const remainingMs of [1000, -1]) {
  it(`F1 preflight barrier leaves ${remainingMs}ms: no real child or file effects; retry stays closed`,
    { skip: remainingMs < 0 && process.platform !== 'win32' ? 'Windows executable resolution barrier' : false }, async t => {
    const app = await setup(t), before = await app.snapshot()
    const spawnedPids = observeRealSpawns(t)
    const original = fs.promises.lstat
    const originalExists = fs.existsSync
    let barriers = 0
    fs.promises.lstat = (async function (target, ...args) {
      if (remainingMs > 0 && !barriers && target === app.root) {
        barriers++
        await Promise.resolve()
        app.setTime(Date.parse(app.host.request.expiresAt) - remainingMs)
      }
      return Reflect.apply(original, fs.promises, [target, ...args])
    }) as typeof original
    fs.existsSync = target => {
      if (remainingMs < 0 && !barriers && target === process.execPath) {
        barriers++
        app.setTime(Date.parse(app.host.request.expiresAt) - remainingMs)
      }
      return originalExists(target)
    }
    syncBuiltinESMExports()
    t.after(() => { fs.promises.lstat = original; fs.existsSync = originalExists; syncBuiltinESMExports() })
    await assert.rejects(app.command, /CODING_V2_LEASE_EXPIRED_BEFORE_DISPATCH/)
    assert.equal(barriers, 1)
    assert.deepEqual(await app.snapshot(), before)
    assert.deepEqual(spawnedPids, [])
    const reserved = app.host.readState()
    assert.equal(reserved.state, 'CLOSED')
    assert.equal(reserved.operations, 1)
    assert.equal(reserved.executions, 1)
    await assert.rejects(app.command)
    assert.equal(app.host.readState().operations, reserved.operations)
    assert.equal(app.host.readState().executions, reserved.executions)
    assert.deepEqual(await app.snapshot(), before)
    t.diagnostic('F1_NO_CHILD_EFFECTS=' + JSON.stringify({ remainingMs, spawnedPids, marker: await readFile(app.marker, 'utf8'), reserved }))
  })
}

it('F1 valid lease still permits an actual write and real process with evidence', async t => {
  const app = await setup(t)
  const spawnedPids = observeRealSpawns(t)
  assert.equal((await app.call('write_file', { path: 'src/value.ts', content: 'export const value = 2\n' })).ok, true)
  assert.equal((await app.command()).ok, true)
  assert.equal(await readFile(app.marker, 'utf8'), '1')
  assert.equal(app.host.readState().operations, 2)
  assert.equal(app.host.readState().executions, 1)
  assert.equal(spawnedPids.length, 1)
  t.diagnostic('F1_VALID_REAL_SPAWN_PIDS=' + JSON.stringify(spawnedPids))
})

it('F1 final host adapter guard rejects at the real spawn boundary', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-f1-adapter-'))
  const marker = path.join(root, 'must-not-exist.txt')
  const request = { command: process.execPath, args: ['--eval', `require('fs').writeFileSync(${JSON.stringify(marker)},'bad')`],
    workingDirectory: root, beforeDispatch: () => { throw new Error('CODING_V2_LEASE_EXPIRED_BEFORE_DISPATCH') } }
  await assert.rejects(() => new HostCommandExecutor().execute(request), /LEASE_EXPIRED_BEFORE_DISPATCH/)
  assert.equal(fs.existsSync(marker), false)
  t.diagnostic('F1_ADAPTER_MARKER_ABSENT=' + marker)
})

it('F1 actual child timeout and spawn failure never become success', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-f1-timeout-'))
  const marker = path.join(root, 'late.txt')
  const executor = new HostCommandExecutor()
  const result = await executor.execute({ command: process.execPath, args: ['--eval',
    `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(marker)},'bad'),2000)`], workingDirectory: root, timeoutMs: 150 })
  assert.equal(result.timedOut, true)
  assert.equal(result.errorCode, 'COMMAND_TIMEOUT')
  await new Promise(resolve => setTimeout(resolve, 2100))
  assert.equal(fs.existsSync(marker), false)
  const failed = await executor.execute({ command: path.join(root, 'absent.exe'), args: [], workingDirectory: root })
  assert.equal(failed.errorCode, 'COMMAND_FAILED')
  assert.notEqual(failed.exitCode, 0)
  t.diagnostic('F1_DIRECT_CHILD_TIMEOUT=' + JSON.stringify(result))
})

it('F1 a guarded dispatch cannot silently select an unsupported backend', async () => {
  let invocations = 0
  const executor = new DockerSandboxExecutor(undefined, async () => { invocations++; throw new Error('UNEXPECTED_DOCKER') })
  await assert.rejects(() => executor.execute({ command: process.execPath, args: [], workingDirectory: os.tmpdir(),
    beforeDispatch: () => {} }), /DISPATCH_GUARD_REQUIRES_HOST_BACKEND/)
  assert.equal(invocations, 0)
})

it('F1 lifecycle limit: a trusted forward clock jump is detected after execution, not a process revocation guarantee', async t => {
  const app = await setup(t, 500)
  const timer = setInterval(() => {
    if (fs.readFileSync(app.launched, 'utf8') === '1') app.setTime(Date.parse(app.host.request.expiresAt) + 1)
  }, 10)
  t.after(() => clearInterval(timer))
  await assert.rejects(app.command)
  assert.equal(await readFile(app.marker, 'utf8'), '1')
  assert.equal(app.host.readState().state, 'CLOSED')
  t.diagnostic('F1_LIFECYCLE_LIMIT=wall-clock-forward-jump-does-not-revoke-already-running-child')
})
