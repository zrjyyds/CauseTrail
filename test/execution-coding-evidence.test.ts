import assert from 'node:assert/strict'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { buildUnifiedDiff } from '../src/file-review.js'
import { codingSha256, createCodingEvidenceAuthority, evaluateCodingCriterion,
  type CodingArtifact, type CodingBinding, type CodingFileEvidence, type CodingTestEvidence } from '../src/multi-agent/coding-execution-evidence.js'

const before = 'export function add(a, b) { return a - b }\n'
const after = 'export function add(a, b) { return a + b }\n'
const testContent = 'trusted test entry identity\n'
const fileBinding: CodingBinding = { taskId: 'coding-unit-task', runId: 'coding-unit-run', domainAttemptId: 'coding-unit-domain',
  planDigest: 'a'.repeat(64), planRevision: 1, handoffDigest: 'b'.repeat(64), stepId: 'A', attemptId: 'attempt-A', approvalRef: 'approval-unit' }
const testBinding: CodingBinding = { ...fileBinding, stepId: 'B', attemptId: 'attempt-B' }
const finalBinding: CodingBinding = { ...testBinding, attemptId: 'attempt-final' }

/** These are defensive authority-issued unit records, not simulated claims of a
 * tool invocation. The integration suite separately executes the real tools. */
async function fixture(t: TestContext) {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'minicode-coding-validator-'))
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(workspaceRoot)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(workspaceRoot).startsWith('minicode-coding-validator-'))
    await rm(workspaceRoot, { recursive: true, force: true })
  })
  await writeFile(path.join(workspaceRoot, 'add.mjs'), after)
  await writeFile(path.join(workspaceRoot, 'check.mjs'), testContent)
  const authority = createCodingEvidenceAuthority()
  const policy = { workspaceRoot, targetPath: 'add.mjs', expectedBeforeSha256: codingSha256(before),
    expectedAfterSha256: codingSha256(after), testCommand: { command: process.execPath, args: ['check.mjs'], cwd: '.' },
    testFiles: [{ path: 'check.mjs', sha256: codingSha256(testContent) }] }
  const fileRecord = { kind: 'FILE_CHANGE' as const, binding: fileBinding, workspaceRoot,
    startedAt: '2026-10-19T00:00:00.000Z', endedAt: '2026-10-19T00:00:01.000Z', executionOutcome: 'RETURNED' as const,
    path: 'add.mjs', before: { sha256: codingSha256(before), content: before },
    after: { sha256: codingSha256(after), content: after }, diff: buildUnifiedDiff('add.mjs', before, after) }
  const files = [{ path: 'add.mjs', sha256: codingSha256(after) }, { path: 'check.mjs', sha256: codingSha256(testContent) }]
  const testRecord = { kind: 'TEST_COMMAND' as const, binding: testBinding, workspaceRoot,
    startedAt: '2026-10-19T00:00:02.000Z', endedAt: '2026-10-19T00:00:03.000Z', executionOutcome: 'RETURNED' as const,
    command: process.execPath, args: ['check.mjs'], cwd: workspaceRoot, exitCode: 0, stdout: 'unit log\n', stderr: '',
    stdoutSha256: codingSha256('unit log\n'), stderrSha256: codingSha256(''),
    stdoutTruncated: false, stderrTruncated: false, timedOut: false, filesBefore: files, filesAfter: files }
  const change = authority.issue(fileRecord)
  const test = authority.issue(testRecord)
  const integration = { authority, policy }
  const evaluate = (target: string, artifacts: readonly CodingArtifact[], binding = fileBinding, final = false) =>
    evaluateCodingCriterion(target, artifacts, integration, binding, final)
  return { workspaceRoot, authority, policy, integration, fileRecord, testRecord, change, test, evaluate }
}

describe('Coding deterministic artifact validation', () => {
  it('independently checks complete file, test and final records against actual current file identities', async t => {
    const app = await fixture(t)
    assert.equal(await app.evaluate('coding:file-changed', [app.change]), true)
    assert.equal(await app.evaluate('coding:test-passed', [app.test], testBinding), true)
    assert.equal(await app.evaluate('coding:task-final', [app.change, app.test], finalBinding, true), true)
    assert.equal(await app.evaluate('unsupported:criterion', []), undefined)
    assert.equal(await app.evaluate('coding:file-changed', []), false)
    assert.ok(Object.isFrozen(app.change.binding))
    assert.throws(() => Object.assign(app.change.binding, { taskId: 'changed' }), TypeError)
  })

  it('rejects copied observations and records issued by another owner', async t => {
    const app = await fixture(t)
    assert.equal(await app.evaluate('coding:file-changed', [structuredClone(app.change)]), false)
    assert.equal(await app.evaluate('coding:file-changed', [createCodingEvidenceAuthority().issue(app.fileRecord)]), false)
  })

  for (const field of ['taskId', 'runId', 'domainAttemptId', 'planDigest', 'planRevision', 'handoffDigest',
    'stepId', 'attemptId', 'approvalRef'] as const) {
    it(`rejects the wrong ${field} in an otherwise trusted step record`, async t => {
      const app = await fixture(t)
      const binding = { ...fileBinding, [field]: field === 'planRevision' ? 2 : 'different-identity' }
      const artifact = app.authority.issue({ ...app.fileRecord, binding })
      assert.equal(await app.evaluate('coding:file-changed', [artifact]), false)
    })
  }

  for (const [name, mutation] of [
    ['workspace identity', { workspaceRoot: 'different-workspace' }],
    ['invalid start time', { startedAt: 'not-a-timestamp' }],
    ['end before start', { endedAt: '2026-10-18T23:59:59.000Z' }],
  ] as const) {
    it(`rejects ${name} in a trusted observation`, async t => {
      const app = await fixture(t)
      assert.equal(await app.evaluate('coding:file-changed', [app.authority.issue({ ...app.fileRecord, ...mutation })]), false)
    })
  }

  it('preserves UNKNOWN as inconclusive for each criterion rather than approving or treating it as nonexecution', async t => {
    const app = await fixture(t)
    const unknownFile = app.authority.issue({ ...app.fileRecord, executionOutcome: 'UNKNOWN', after: undefined, diff: undefined })
    const unknownTest = app.authority.issue({ ...app.testRecord, executionOutcome: 'UNKNOWN', exitCode: null })
    assert.equal(await app.evaluate('coding:file-changed', [unknownFile]), undefined)
    assert.equal(await app.evaluate('coding:test-passed', [unknownTest], testBinding), undefined)
    assert.equal(await app.evaluate('coding:task-final', [app.change, unknownTest], finalBinding, true), undefined)
  })

  const invalidFiles: readonly [string, (record: Omit<CodingFileEvidence, 'evidenceId'>) => Omit<CodingFileEvidence, 'evidenceId'>][] = [
    ['wrong target', record => ({ ...record, path: 'other.mjs' })],
    ['missing after snapshot', record => ({ ...record, after: undefined })],
    ['wrong before hash', record => ({ ...record, before: { ...record.before, sha256: 'c'.repeat(64) } })],
    ['wrong after hash', record => ({ ...record, after: { ...record.after!, sha256: 'd'.repeat(64) } })],
    ['wrong before version', record => ({ ...record, before: { content: 'old wrong version', sha256: codingSha256('old wrong version') } })],
    ['wrong after version', record => ({ ...record, after: { content: 'new wrong version', sha256: codingSha256('new wrong version') } })],
    ['unchanged source', record => ({ ...record, before: record.after! })],
    ['missing diff', record => ({ ...record, diff: undefined })],
    ['diff inconsistent with source snapshots', record => ({ ...record, diff: 'forged diff' })],
  ]
  for (const [name, mutate] of invalidFiles) {
    it(`rejects ${name} despite an authority-issued file record`, async t => {
      const app = await fixture(t)
      assert.equal(await app.evaluate('coding:file-changed', [app.authority.issue(mutate(app.fileRecord))]), false)
    })
  }

  const invalidTests: readonly [string, (record: Omit<CodingTestEvidence, 'evidenceId'>) => Omit<CodingTestEvidence, 'evidenceId'>][] = [
    ['wrong command', record => ({ ...record, command: 'different-executable' })],
    ['wrong arguments', record => ({ ...record, args: ['other-test.mjs'] })],
    ['wrong cwd', record => ({ ...record, cwd: path.dirname(record.cwd) })],
    ['nonzero exit despite PASS text', record => ({ ...record, exitCode: 1, stdout: 'PASS', stdoutSha256: codingSha256('PASS') })],
    ['missing exit code', record => ({ ...record, exitCode: null })],
    ['timeout', record => ({ ...record, timedOut: true })],
    ['termination signal', record => ({ ...record, signal: 'SIGTERM' })],
    ['truncated stdout', record => ({ ...record, stdoutTruncated: true })],
    ['truncated stderr', record => ({ ...record, stderrTruncated: true })],
    ['stdout identity mismatch', record => ({ ...record, stdoutSha256: 'e'.repeat(64) })],
    ['stderr identity mismatch', record => ({ ...record, stderrSha256: 'f'.repeat(64) })],
    ['missing source identity', record => ({ ...record, filesBefore: record.filesBefore.filter(file => file.path !== 'add.mjs') })],
    ['missing test entry identity', record => ({ ...record, filesAfter: record.filesAfter.filter(file => file.path !== 'check.mjs') })],
    ['duplicate source identity', record => ({ ...record, filesBefore: [...record.filesBefore, record.filesBefore[0]] })],
    ['wrong tested source version', record => ({ ...record,
      filesBefore: record.filesBefore.map(file => file.path === 'add.mjs' ? { ...file, sha256: codingSha256(before) } : file) })],
    ['test entry version mismatch', record => ({ ...record,
      filesAfter: record.filesAfter.map(file => file.path === 'check.mjs' ? { ...file, sha256: codingSha256('different test') } : file) })],
    ['changed observed file set', record => ({ ...record, filesAfter: [...record.filesAfter, { path: 'extra.mjs', sha256: 'a'.repeat(64) }] })],
  ]
  for (const [name, mutate] of invalidTests) {
    it(`rejects ${name} in the trusted test result`, async t => {
      const app = await fixture(t)
      assert.equal(await app.evaluate('coding:test-passed', [app.authority.issue(mutate(app.testRecord))], testBinding), false)
    })
  }

  it('rejects missing or duplicate required file and test records', async t => {
    const app = await fixture(t)
    assert.equal(await app.evaluate('coding:file-changed', [app.test], finalBinding, true), false)
    assert.equal(await app.evaluate('coding:test-passed', [app.change], finalBinding, true), false)
    assert.equal(await app.evaluate('coding:task-final', [app.change, app.change, app.test], finalBinding, true), false)
    assert.equal(await app.evaluate('coding:task-final', [app.change, app.test, app.test], finalBinding, true), false)
  })

  it('requires tests to start after the accepted source change ended', async t => {
    const app = await fixture(t)
    const premature = app.authority.issue({ ...app.testRecord, startedAt: '2026-10-19T00:00:00.500Z' })
    assert.equal(await app.evaluate('coding:task-final', [app.change, premature], finalBinding, true), false)
  })

  it('compares actual instants across timezone offsets for test-after-change ordering', async t => {
    const app = await fixture(t)
    const actuallyEarlier = app.authority.issue({ ...app.testRecord, startedAt: '2026-10-19T02:00:00.000+05:00' })
    assert.equal(await app.evaluate('coding:task-final', [app.change, actuallyEarlier], finalBinding, true), false)
    const actuallyLater = app.authority.issue({ ...app.testRecord, startedAt: '2026-10-18T20:00:02.000-04:00' })
    assert.equal(await app.evaluate('coding:task-final', [app.change, actuallyLater], finalBinding, true), true)
  })

  it('rejects drift in actual source and test files even when the frozen records remain internally consistent', async t => {
    const app = await fixture(t)
    await writeFile(path.join(app.workspaceRoot, 'add.mjs'), before)
    assert.equal(await app.evaluate('coding:task-final', [app.change, app.test], finalBinding, true), false)
    await writeFile(path.join(app.workspaceRoot, 'add.mjs'), after)
    await writeFile(path.join(app.workspaceRoot, 'check.mjs'), 'changed test entry')
    assert.equal(await app.evaluate('coding:task-final', [app.change, app.test], finalBinding, true), false)
  })

  it('returns inconclusive when an actual required file can no longer be observed', async t => {
    const app = await fixture(t)
    await unlink(path.join(app.workspaceRoot, 'add.mjs'))
    assert.equal(await app.evaluate('coding:file-changed', [app.change]), undefined)
  })
})
