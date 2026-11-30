import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { createLegacyCodingEvidenceTools as createCodingWorkspaceTools } from '../src/multi-agent/coding-workspace-tools.js'
import { createCodingEvidenceAuthority, withCodingBinding, type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const initial = 'export const add = (a, b) => a - b\n'
const corrected = 'export const add = (a, b) => a + b\n'
const normalRunner = "import { add } from './add.mjs'\nif (add(2, 3) !== 5) process.exit(7)\nconsole.log('TRUSTED_LOCAL_TEST_PASS')\n"
const binding: CodingBinding = { taskId: 'coding-tool-task', runId: 'coding-tool-run', stepId: 'A',
  attemptId: 'coding-tool-attempt-A', domainAttemptId: 'coding-domain-attempt', planDigest: 'coding-plan-digest',
  planRevision: 1, handoffDigest: 'coding-handoff-digest', approvalRef: 'coding-approval' }

async function fixture(t: TestContext, options: { runner?: string; maxOutputBytes?: number; maxMutations?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-p0-b-tool-test-'))
  t.after(async () => {
    const relative = path.relative(os.tmpdir(), root)
    assert.ok(relative.startsWith('minicode-p0-b-tool-test-') && !path.isAbsolute(relative) && !relative.includes('..'))
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(path.join(root, 'add.mjs'), initial)
  await writeFile(path.join(root, 'check.mjs'), options.runner ?? normalRunner)
  const guard = process.env.MINICODE_P0_B_TEST_GUARD
  assert.ok(guard, 'the strict offline guard URI must be provided by the test harness')
  const authority = createCodingEvidenceAuthority()
  const app = await createCodingWorkspaceTools({ workspaceRoot: root, writableFiles: ['add.mjs'],
    observedFiles: ['add.mjs', 'check.mjs'], authority, nodeOptions: `--import=${guard}`,
    maxMutations: options.maxMutations,
    command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000,
      maxOutputBytes: options.maxOutputBytes ?? 8192, requiredFileSha256: [{ path: 'add.mjs', sha256: sha(corrected) }] } })
  const invoke = (name: string, input: unknown, current: CodingBinding = binding) => withCodingBinding(current,
    () => app.definitions.find(tool => tool.name === name)!.run(input, { cwd: root }))
  const write = (content = corrected) => invoke('write_file', { path: 'add.mjs', content })
  const run = () => invoke('run_command', { command: process.execPath, args: ['check.mjs'], cwd: '.' },
    { ...binding, stepId: 'B', attemptId: 'coding-tool-attempt-B' })
  return { ...app, root, invoke, write, run, authority }
}

describe('isolated coding workspace formal tool adapters', () => {
  it('denies a direct call without a trusted execution binding before any file change', async t => {
    const app = await fixture(t)
    await assert.rejects(app.definitions[0].run({ path: 'add.mjs', content: corrected }, { cwd: app.root }), /TRUSTED_BINDING_REQUIRED/)
    assert.equal(await readFile(path.join(app.root, 'add.mjs'), 'utf8'), initial)
  })

  it('uses the formal reviewed write tool and captures exact before/after content, hashes and diff', async t => {
    const app = await fixture(t)
    const result = await app.write()
    assert.equal(result.ok, true)
    assert.equal(await readFile(path.join(app.root, 'add.mjs'), 'utf8'), corrected)
    const record = result.codingEvidence?.[0]
    assert.ok(record?.kind === 'FILE_CHANGE')
    assert.deepEqual(record.binding, binding)
    assert.equal(record.before.sha256, sha(initial))
    assert.equal(record.after?.sha256, sha(corrected))
    assert.equal(record.after?.content, corrected)
    assert.match(record.diff ?? '', /^--- a\/add\.mjs/m)
    assert.match(record.diff ?? '', /^\+export const add = \(a, b\) => a \+ b/m)
    assert.equal(record.executionOutcome, 'RETURNED')
    assert.equal(Object.isFrozen(record), true)
    assert.equal(Reflect.set(record.before, 'content', 'polluted'), false)
    assert.equal(JSON.parse(result.output).codingEvidenceId, record.evidenceId)
  })

  it('runs the exact formal command, captures actual exit code and both log identities', async t => {
    const app = await fixture(t)
    await app.write()
    const result = await app.run()
    assert.equal(result.ok, true)
    const record = result.codingEvidence?.[0]
    assert.ok(record?.kind === 'TEST_COMMAND')
    assert.equal(record.command, process.execPath)
    assert.deepEqual(record.args, ['check.mjs'])
    assert.equal(record.cwd, app.root)
    assert.equal(record.exitCode, 0)
    assert.match(record.stdout, /TRUSTED_LOCAL_TEST_PASS/)
    assert.equal(record.stderr, '')
    assert.equal(record.stdoutSha256, sha(record.stdout))
    assert.equal(record.stderrSha256, sha(record.stderr))
    assert.equal(record.stdoutTruncated, false)
    assert.equal(record.stderrTruncated, false)
    assert.equal(record.executionOutcome, 'RETURNED')
    assert.ok(record.filesBefore.some(file => file.path === 'add.mjs' && file.sha256 === sha(corrected)))
    assert.deepEqual(record.filesAfter, record.filesBefore)
    assert.equal(record.binding.stepId, 'B')
  })

  it('keeps actual nonzero exit code even when stdout claims PASS', async t => {
    const app = await fixture(t, { runner: "console.log('PASS')\nconsole.error('REAL_FAILURE')\nprocess.exit(3)\n" })
    await app.write()
    const result = await app.run()
    assert.equal(result.ok, false)
    const record = result.codingEvidence?.[0]
    assert.ok(record?.kind === 'TEST_COMMAND')
    assert.equal(record.exitCode, 3)
    assert.match(record.stdout, /PASS/)
    assert.match(record.stderr, /REAL_FAILURE/)
    assert.equal(record.executionOutcome, 'RETURNED')
  })

  for (const invalid of ['../outside.mjs', '/outside.mjs', 'check.mjs', 'sub/../add.mjs', 'C:\\outside.mjs']) {
    it(`denies an unauthorized write path ${invalid}`, async t => {
      const app = await fixture(t)
      await assert.rejects(app.invoke('write_file', { path: invalid, content: corrected }), /CODING_/)
      assert.equal(await readFile(path.join(app.root, 'add.mjs'), 'utf8'), initial)
      assert.equal(await readFile(path.join(app.root, 'check.mjs'), 'utf8'), normalRunner)
    })
  }

  it('rejects a shell expression or changed argument vector without launching the runner', async t => {
    const app = await fixture(t)
    await app.write()
    await assert.rejects(app.invoke('run_command', { command: 'node check.mjs && echo BAD', args: [], cwd: '.' }), /COMMAND_NOT_GRANTED/)
    await assert.rejects(app.invoke('run_command', { command: process.execPath, args: ['-e', 'process.exit(0)'], cwd: '.' }), /COMMAND_NOT_GRANTED/)
    assert.equal((await app.run()).ok, true, 'rejected inputs did not consume the one exact command operation')
  })

  it('denies a changed working directory without executing any command', async t => {
    const app = await fixture(t)
    await app.write()
    await assert.rejects(app.invoke('run_command', { command: process.execPath, args: ['check.mjs'], cwd: '..' }), /COMMAND_NOT_GRANTED/)
    assert.equal((await app.run()).ok, true)
  })

  it('rejects a test command against a source version that was not approved', async t => {
    const app = await fixture(t)
    await assert.rejects(app.run(), /SOURCE_VERSION_MISMATCH/)
    await app.write()
    assert.equal((await app.run()).ok, true)
  })

  it('rejects immutable runner drift before launching a subprocess', async t => {
    const app = await fixture(t)
    await app.write()
    await writeFile(path.join(app.root, 'check.mjs'), "console.log('forged')\n")
    await assert.rejects(app.run(), /TEST_RESOURCE_CHANGED/)
  })

  it('denies directory symlinks even if they resolve to another file inside the fixture', async t => {
    const app = await fixture(t)
    await mkdir(path.join(app.root, 'real'))
    await writeFile(path.join(app.root, 'real', 'target.mjs'), initial)
    await symlink(path.join(app.root, 'real'), path.join(app.root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(createCodingWorkspaceTools({ workspaceRoot: app.root,
      writableFiles: ['alias/target.mjs'], observedFiles: ['alias/target.mjs', 'check.mjs'], authority: app.authority,
      command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 1000, maxOutputBytes: 1024 } }), /LINK_OR_FILE_TYPE_NOT_ALLOWED/)
    assert.equal(await readFile(path.join(app.root, 'real', 'target.mjs'), 'utf8'), initial)
  })

  it('retains UNKNOWN after output-limit termination and prevents a new write or command operation', async t => {
    const app = await fixture(t, { runner: "console.log('x'.repeat(10000))\n", maxOutputBytes: 32, maxMutations: 2 })
    await app.write()
    const result = await app.run()
    assert.equal(result.ok, false)
    const record = result.codingEvidence?.[0]
    assert.ok(record?.kind === 'TEST_COMMAND')
    assert.equal(record.executionOutcome, 'UNKNOWN')
    assert.equal(record.exitCode, null)
    assert.ok(record.stdoutTruncated || record.timedOut || record.stdout.length > 0)
    const before = await readFile(path.join(app.root, 'add.mjs'), 'utf8')
    await assert.rejects(app.run(), /UNKNOWN_OUTCOME_REQUIRES_RECOVERY/)
    await assert.rejects(app.write(initial), /UNKNOWN_OUTCOME_REQUIRES_RECOVERY/)
    assert.equal(await readFile(path.join(app.root, 'add.mjs'), 'utf8'), before)
  })

  it('preserves an unchanged actual file snapshot rather than claiming a real modification', async t => {
    const app = await fixture(t)
    const result = await app.write(initial)
    const record = result.codingEvidence?.[0]
    assert.ok(record?.kind === 'FILE_CHANGE')
    assert.equal(record.before.sha256, record.after?.sha256)
    assert.match(record.diff ?? '', /no changes/)
  })

  it('enforces a local mutation cap without a second physical write', async t => {
    const app = await fixture(t)
    await app.write()
    await assert.rejects(app.write(initial), /MUTATION_LIMIT_EXCEEDED/)
    assert.equal(await readFile(path.join(app.root, 'add.mjs'), 'utf8'), corrected)
  })
})
