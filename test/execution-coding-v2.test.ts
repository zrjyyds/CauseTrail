import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { describe, it, type TestContext } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { codingSha256, withCodingBinding, type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createOfflineCodingV2Host, type OfflineCodingV2HostOptions } from '../src/multi-agent/coding-v2-trusted-host.js'
import { codingV2SigningBytes, signOfflineCodingV2, validateCodingV2Request } from '../src/multi-agent/coding-authorization-v2.js'
import { createCodingWorkspaceTools } from '../src/multi-agent/coding-workspace-tools.js'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
const guard = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const before = 'export function add(a: number, b: number): number { return a - b }\n'
const after = before.replace('a - b', 'a + b')
const binding: CodingBinding = { taskId: 'v2-task', runId: 'v2-run', planDigest: codingSha256('fixed-supervisor-plan'),
  planRevision: 1, domainAttemptId: 'v2-domain', stepId: 'A', attemptId: 'v2-attempt', handoffDigest: 'handoff', approvalRef: 'v2-review' }

async function setup(t: TestContext, budget: Partial<OfflineCodingV2HostOptions['budget']> = {}, runnerExit = 0) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-coding-v2-negative-'))
  const keys = generateKeyPairSync('ed25519')
  await mkdir(path.join(root, 'src'))
  const marker = path.join(root, 'executed.txt')
  const runner = `import fs from 'node:fs'; const file=${JSON.stringify(marker)}; fs.writeFileSync(file,String(Number(fs.readFileSync(file,'utf8'))+1)); console.log('REAL_TEST_EXECUTED'); process.exitCode=${runnerExit}\n`
  await writeFile(path.join(root, 'src/calculator.ts'), before)
  await writeFile(path.join(root, 'check.mjs'), runner)
  await writeFile(marker, '0')
  await writeFile(path.join(root, 'unapproved.txt'), 'DO_NOT_CHANGE')
  let now = new Date()
  const options: OfflineCodingV2HostOptions = { taskId: binding.taskId, runId: binding.runId, planDigest: binding.planDigest, planRevision: 1,
    workspaceRoot: root, reviewerKeyId: 'test-reviewer-key', reviewerPublicKey: keys.publicKey,
    files: [{ path: 'src/calculator.ts', access: 'WRITE', sha256: codingSha256(before) },
      { path: 'check.mjs', access: 'READ', sha256: codingSha256(runner) }, { path: 'executed.txt', access: 'WRITE', sha256: codingSha256('0') }],
    budget: { maxOperations: 4, maxMutations: 1, maxExecutions: 1, maxTestRuns: 1, maxRepairs: 0, maxFileBytes: 65536,
      maxDurationMs: 60000, maxProviderRequests: 0, ...budget },
    command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 8192 }, nodeOptions: '--import=' + guard,
    clock: () => now }
  const host = await createOfflineCodingV2Host(options)
  const signed = () => signOfflineCodingV2(host.request, options.reviewerKeyId, keys.privateKey, 'APPROVED', 'Exact offline test scope', now)
  const approve = () => host.authorize(signed())
  const call = (name: string, input: unknown, current = binding) => withCodingBinding(current,
    () => host.definitions.find(tool => tool.name === name)!.run(input, { cwd: root }))
  const snapshot = async () => Promise.all(['src/calculator.ts', 'check.mjs', 'executed.txt', 'unapproved.txt'].map(async name => codingSha256(await readFile(path.join(root, name)))))
  const deny = async (action: () => unknown | Promise<unknown>) => {
    const baseline = await snapshot()
    await assert.rejects(async () => action())
    assert.deepEqual(await snapshot(), baseline, 'Denied operation changed an actual workspace file or executed the sentinel command')
  }
  t.after(async () => {
    host.close()
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('minicode-coding-v2-negative-'))
    await rm(root, { recursive: true, force: true })
  })
  return { root, host, options, keys, signed, approve, call, snapshot, deny,
    expire: () => { now = new Date(now.getTime() + 60001) },
    write: (content = after) => call('write_file', { path: 'src/calculator.ts', content }),
    command: () => call('run_command', { command: process.execPath, args: ['check.mjs'], cwd: '.' }) }
}

describe('Coding V2 real-signature contract and no-side-effect denials', () => {
  it('uses deterministic signing bytes and detects an altered request digest', async t => {
    const app = await setup(t)
    const token = app.signed()
    assert.deepEqual(codingV2SigningBytes(token.payload), codingV2SigningBytes(Object.fromEntries(Object.entries(token.payload).reverse())))
    const changed = structuredClone(app.host.request); changed.scope.budget.maxOperations++
    assert.throws(() => validateCodingV2Request(changed, new Date(changed.createdAt)))
    await app.deny(() => app.host.authorize({ ...token, payload: { ...token.payload, requestDigest: 'a'.repeat(64) } }))
  })
  for (const tool of ['write_file', 'run_command', 'read_file']) it('denies no authorization at the real ' + tool + ' entry', async t => {
    const app = await setup(t)
    await app.deny(() => tool === 'write_file' ? app.write() : tool === 'run_command' ? app.command() : app.call('read_file', { path: 'src/calculator.ts' }))
    assert.equal(app.host.readState().operations, 0)
  })
  it('the default Coding factory rejects a missing or forged admission capability before tools exist', async t => {
    const app = await setup(t)
    await app.deny(() => createCodingWorkspaceTools({ workspaceRoot: app.root, writableFiles: ['src/calculator.ts'],
      observedFiles: ['src/calculator.ts', 'check.mjs'], authority: app.host.authority, command: app.options.command,
      admission: { request: app.host.request, execute: async () => ({ ok: true }) } as any }))
  })
  for (const variant of ['trial-v1', 'trial-v1-signature-bytes', 'wrong-key', 'forged-signature', 'own-public-key', 'approved-boolean', 'denied']) {
    it('rejects ' + variant + ' without file or process effects', async t => {
      const app = await setup(t), token = app.signed()
      let raw: unknown = token
      if (variant === 'trial-v1') raw = { ...token, payload: { ...token.payload, protocol: 'MINICODE_EXECUTOR_INDEPENDENT_REVIEW_V1' } }
      if (variant === 'trial-v1-signature-bytes') raw = { ...token, signature: sign(null, Buffer.from(canonicalJson(token.payload)), app.keys.privateKey).toString('base64url') }
      if (variant === 'wrong-key') raw = { ...token, signature: sign(null, codingV2SigningBytes(token.payload), generateKeyPairSync('ed25519').privateKey).toString('base64url') }
      if (variant === 'forged-signature') raw = { ...token, signature: 'A'.repeat(86) }
      if (variant === 'own-public-key') raw = { ...token, publicKey: generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }) }
      if (variant === 'approved-boolean') raw = { ...token, approved: true }
      if (variant === 'denied') raw = signOfflineCodingV2(app.host.request, app.options.reviewerKeyId, app.keys.privateKey, 'DENIED', 'Not approved', new Date(app.host.request.createdAt))
      await app.deny(() => app.host.authorize(raw))
      await app.deny(() => app.write())
    })
  }
  for (const field of ['files', 'budget', 'tools', 'workspace']) it('rejects post-signature scope tampering: ' + field, async t => {
    const app = await setup(t), token = app.signed(), request = structuredClone(app.host.request)
    if (field === 'files') request.scope.files[0].path = 'unapproved.txt'
    if (field === 'budget') request.scope.budget.maxMutations++
    if (field === 'tools') request.scope.tools = ['write_file']
    if (field === 'workspace') request.scope.workspace.root += '-other'
    const { digest: _digest, ...fields } = request
    await app.deny(() => app.host.authorize({ ...token, payload: { ...token.payload, requestDigest: sha256Canonical(fields) } }))
    await app.deny(() => app.write())
  })
  it('rejects expired authorization before the tool runs', async t => {
    const app = await setup(t); app.approve(); app.expire()
    await app.deny(() => app.command())
  })
  it('rechecks the lease after asynchronous permission checks, before the actual write', async t => {
    const app = await setup(t); app.approve()
    await app.deny(() => { const pending = app.write(); app.expire(); return pending })
  })
  it('concurrent submissions close the pending writer before it produces a side effect', async t => {
    const app = await setup(t); app.approve()
    await app.deny(async () => {
      const results = await Promise.allSettled([app.write(), app.write()])
      assert.ok(results.every(result => result.status === 'rejected'))
      throw new Error('BOTH_OPERATIONS_DENIED')
    })
  })
  it('rejects duplicate submission, closes the original session, and cannot execute afterward', async t => {
    const app = await setup(t), token = app.signed(); app.host.authorize(token)
    await app.deny(() => app.host.authorize(token))
    await app.deny(() => app.write())
  })
  for (const field of ['taskId', 'runId', 'planDigest', 'planRevision']) it('rejects actual executor binding mismatch: ' + field, async t => {
    const app = await setup(t); app.approve()
    await app.deny(() => app.call('write_file', { path: 'src/calculator.ts', content: after },
      { ...binding, [field]: field === 'planRevision' ? 2 : 'different-binding' }))
  })
  for (const file of ['unapproved.txt', '../escaped.ts', '/absolute.ts', 'C:/Windows/forbidden.ts', 'SRC/calculator.ts', 'src\\calculator.ts', 'src/calculator.ts:stream', 'src/CON.ts']) {
    it('rejects actual file arguments ' + file, async t => {
      const app = await setup(t); app.approve()
      await app.deny(() => app.call('write_file', { path: file, content: after }))
    })
  }
  for (const input of [{ command: 'cmd.exe', args: ['/c', 'echo bad'], cwd: '.' },
    { command: process.execPath + ' && echo bad', args: [], cwd: '.' },
    { command: process.execPath, args: ['--eval', "console.log('bad')"], cwd: '.' },
    { command: process.execPath, args: ['check.mjs'], cwd: '..' }]) it('rejects non-approved actual command arguments ' + JSON.stringify(input), async t => {
    const app = await setup(t); app.approve()
    await app.deny(() => app.call('run_command', input))
  })
  it('refuses an unknown file operation instead of falling back to a legacy tool', async t => {
    const app = await setup(t); app.approve()
    assert.equal(app.host.definitions.some(tool => ['delete_file', 'apply_patch', 'create_file'].includes(tool.name)), false)
    await app.deny(() => app.call('write_file', { path: 'new-file.ts', content: after }))
  })
  it('supports an authorized real descriptor read without exposing a model-supplied filesystem context', async t => {
    const app = await setup(t); app.approve()
    assert.equal((await app.call('read_file', { path: 'src/calculator.ts' })).output, before)
    assert.equal(app.host.readState().operations, 1)
  })
  it('cannot run a second actual process after the signed execution limit', async t => {
    const app = await setup(t); app.approve()
    const result = await app.command()
    assert.equal(result.codingEvidence?.[0].kind, 'TEST_COMMAND')
    assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '1')
    await app.deny(() => app.command())
    assert.equal(app.host.readState().executions, 1)
  })
  it('cannot perform a second file mutation or enlarge scope on retry', async t => {
    const app = await setup(t); app.approve(); await app.write()
    await app.deny(() => app.write(before))
    assert.equal(await readFile(path.join(app.root, 'src/calculator.ts'), 'utf8'), after)
  })
  it('failed mutation admission requires a fresh Reviewer request before any retry', async t => {
    const app = await setup(t); app.approve()
    await app.deny(() => app.write('x'.repeat(65537)))
    await app.deny(() => app.write())
    assert.equal(app.host.readState().state, 'CLOSED')
  })
  it('preserves an actual failed test exit and requires reapproval instead of automatically retrying', async t => {
    const app = await setup(t, {}, 7); app.approve()
    const result = await app.command()
    assert.equal(result.ok, false)
    const evidence = result.codingEvidence?.[0]
    assert.equal(evidence?.kind === 'TEST_COMMAND' ? evidence.exitCode : undefined, 7)
    assert.equal(app.host.readState().state, 'CLOSED')
    await app.deny(() => app.command())
    assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '1')
  })
  it('enforces the total operation budget separately from mutation/execution limits', async t => {
    const app = await setup(t, { maxOperations: 1 }); app.approve()
    await app.call('read_file', { path: 'src/calculator.ts' })
    await app.deny(() => app.write())
  })
  it('rejects a substituted file inode before modification and keeps retries closed', async t => {
    const app = await setup(t); app.approve()
    const source = path.join(app.root, 'src/calculator.ts'), held = path.join(app.root, 'src/original.ts')
    await rename(source, held); await writeFile(source, before)
    await app.deny(() => app.write())
    assert.equal(await readFile(held, 'utf8'), before)
    await app.deny(() => app.write())
  })
  it('rejects a real Windows junction redirect and never mutates its target', async t => {
    const app = await setup(t); app.approve()
    app.host.close()
    const source = path.join(app.root, 'src'), held = path.join(app.root, 'src-held'), outside = path.join(app.root, 'outside')
    await mkdir(outside); await writeFile(path.join(outside, 'calculator.ts'), before)
    await rename(source, held)
    await symlink(outside, source, process.platform === 'win32' ? 'junction' : 'dir')
    await app.deny(() => createOfflineCodingV2Host(app.options))
    assert.equal(await readFile(path.join(outside, 'calculator.ts'), 'utf8'), before)
    assert.equal(await readFile(path.join(held, 'calculator.ts'), 'utf8'), before)
  })
  it('does not permit an in-flight parent-directory replacement while pinned handles are live', async t => {
    const app = await setup(t); app.approve()
    const source = path.join(app.root, 'src'), held = path.join(app.root, 'src-held')
    const baseline = await app.snapshot()
    if (process.platform === 'win32') {
      await assert.rejects(rename(source, held), { code: 'EPERM' })
      assert.deepEqual(await app.snapshot(), baseline)
    } else {
      await rename(source, held); await mkdir(source)
      await writeFile(path.join(source, 'calculator.ts'), before)
      await app.deny(() => app.write())
      assert.equal(await readFile(path.join(held, 'calculator.ts'), 'utf8'), before)
    }
    assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '0')
  })
  it('a fresh process defaults to rejecting an old signed host request', async t => {
    const app = await setup(t), token = app.signed()
    const options = { ...app.options, reviewerPublicKey: undefined, clock: undefined }
    const child = spawnSync(process.execPath, ['--import', guard, '--import', 'tsx',
      fileURLToPath(new URL('./coding-v2-restart-fixture.mjs', import.meta.url))], { input: JSON.stringify({ options, token,
      publicKey: app.keys.publicKey.export({ type: 'spki', format: 'pem' }) }), encoding: 'utf8', timeout: 15000,
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } })
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, /CODING_V2_RESTART_REPLAY_DENIED/)
    assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '0')
    assert.equal(await readFile(path.join(app.root, 'src/calculator.ts'), 'utf8'), before)
  })
  for (const field of ['workspace-root', 'workspace-identity', 'budget', 'files']) {
    it('rejects a valid Reviewer signature for a different trusted request: ' + field, async t => {
      const app = await setup(t), request = structuredClone(app.host.request)
      if (field === 'workspace-root') request.scope.workspace.root = path.join(app.root, 'src')
      if (field === 'workspace-identity') request.scope.workspace.identity = codingSha256('different-workspace')
      if (field === 'budget') request.scope.budget.maxMutations++
      if (field === 'files') request.scope.files[0].path = 'unapproved.txt'
      const { digest: _digest, ...fields } = request
      request.digest = sha256Canonical(fields)
      const token = signOfflineCodingV2(request, app.options.reviewerKeyId, app.keys.privateKey, 'APPROVED', 'Different request', new Date(request.createdAt))
      await app.deny(() => app.host.authorize(token))
      await app.deny(() => app.write())
    })
  }
})
