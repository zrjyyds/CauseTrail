/**
 * P1-2B unified user entry binding tests (PASS_OFFLINE). No network, no model, no execution.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareUserRequest, startUserRequest, buildTrialTask, type UserRequestInput, type UserCodingTaskSpec } from '../src/multi-agent/unified-user-entry.js'

const FIXED = 'Propose one text-only acknowledgement step; do not execute it'
const SPEC: UserCodingTaskSpec = { sourcePath: 'src/index.ts', runnerPath: 'src/index.test.ts', runnerSha256: 'a'.repeat(64) }

const base = (overrides: Partial<UserRequestInput> = {}): UserRequestInput => ({
  task: FIXED, supervisorModel: 'gpt-6.1-sol', executorModel: 'deepseek-v4-pro-0813',
  credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY', ...overrides,
})

test('1. two DIFFERENT user tasks produce different TrialTask identity/objective/source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    mkdirSync(join(dir, 'src'), { recursive: true }); writeFileSync(join(dir, 'src', 'index.ts'), 'export const a = 1')
    const a = buildTrialTask(base({ task: 'implement feature A' }), SPEC, dir)
    const b = buildTrialTask(base({ task: 'implement feature B' }), SPEC, dir)
    assert.notEqual(a.objective, b.objective)
    assert.notEqual(a.taskId, b.taskId)
    assert.equal(a.sourcePath, 'src/index.ts') // not ttl-cache
    assert.equal(b.sourcePath, 'src/index.ts')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('2. non-ttl-cache filename flows into the bound TrialTask', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true }); writeFileSync(join(dir, 'lib', 'util.ts'), 'export const x = 1')
    const task = buildTrialTask(base({ task: 'add a util' }), { sourcePath: 'lib/util.ts', runnerPath: 'lib/util.test.ts', runnerSha256: 'b'.repeat(64) }, dir)
    assert.equal(task.sourcePath, 'lib/util.ts')
    assert.notEqual(task.sourcePath, 'src/ttl-cache.ts')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('3. different initial source and trusted runner bind correctly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    mkdirSync(join(dir, 'src'), { recursive: true }); writeFileSync(join(dir, 'src', 'index.ts'), 'export const seed = 42')
    const t1 = buildTrialTask(base({ task: 'task one' }), { sourcePath: 'src/index.ts', runnerPath: 'src/one.test.ts', runnerSha256: 'c'.repeat(64) }, dir)
    const t2 = buildTrialTask(base({ task: 'task two' }), { sourcePath: 'src/index.ts', runnerPath: 'src/two.test.ts', runnerSha256: 'd'.repeat(64) }, dir)
    assert.equal(t1.initialSource, 'export const seed = 42')
    assert.notEqual(t1.runnerPath, t2.runnerPath)
    assert.notEqual(t1.runnerSha256, t2.runnerSha256)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('4. startUserRequest never reports a synthetic run identity without an authorized launch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    const a = await startUserRequest(base({ task: 'implement feature A', workspace: dir }), SPEC)
    const b = await startUserRequest(base({ task: 'implement feature B', workspace: dir }), SPEC)
    assert.equal(a.code, 'FORMAL_LAUNCH_AUTHORIZATION_REQUIRED')
    assert.equal(b.code, 'FORMAL_LAUNCH_AUTHORIZATION_REQUIRED')
    assert.equal(a.taskId, undefined)
    assert.equal(a.runId, undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('5. startUserRequest without trusted task spec is BLOCKED (TASK_SPEC_REQUIRED)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    const r = await startUserRequest(base({ workspace: dir }))
    assert.equal(r.status, 'BLOCKED')
    assert.equal(r.code, 'TASK_SPEC_REQUIRED')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('6. a valid user coding task with workspace is PREPARED (no longer rejected)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    const r = prepareUserRequest(base({ task: 'do real coding work', workspace: dir }))
    assert.equal(r.status, 'PREPARED', JSON.stringify([r.issues, r.unsupported]))
    assert.equal(r.code, 'PREPARED')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
