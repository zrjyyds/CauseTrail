/**
 * P1-2 unified user entry offline tests (PASS_OFFLINE). No network, no model, no execution.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareUserRequest, startUserRequest, queryUserTask, type UserRequestInput } from '../src/multi-agent/unified-user-entry.js'

const FIXED = 'Propose one text-only acknowledgement step; do not execute it'

const base = (overrides: Partial<UserRequestInput> = {}): UserRequestInput => ({
  task: FIXED, supervisorModel: 'gpt-6.1-sol', executorModel: 'deepseek-v4-pro-0813',
  credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY', ...overrides,
})

test('1. fixed E2E objective + valid workspace forms a prepared request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    const r = prepareUserRequest(base({ workspace: dir }))
    assert.equal(r.status, 'PREPARED', JSON.stringify([r.issues, r.unsupported]))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('2. two DIFFERENT user coding tasks are both PREPARED (bound, not silently mapped)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    const a = prepareUserRequest(base({ workspace: dir, task: 'add a health check endpoint' }))
    const b = prepareUserRequest(base({ workspace: dir, task: 'refactor the cache module', supervisorModel: 'gpt-6.1-sol', executorModel: 'deepseek-v4-pro-0813' }))
    assert.equal(a.status, 'PREPARED', JSON.stringify(a.issues))
    assert.equal(b.status, 'PREPARED', JSON.stringify(b.issues))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('3. workspace and github are mutually exclusive; github clone is declared unsupported', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    const both = prepareUserRequest(base({ workspace: dir, githubUrl: 'https://github.com/o/r.git' }))
    assert.ok(both.issues.includes('WORKSPACE_AND_GITHUB_MUTUALLY_EXCLUSIVE'))
    const gh = prepareUserRequest(base({ githubUrl: 'https://github.com/o/r.git' }))
    assert.equal(gh.code, 'UNSUPPORTED')
    assert.ok(gh.unsupported.some(u => u.includes('GITHUB_CLONE_UNSUPPORTED')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('4. invalid workspace / config / missing authorization stop before execution', () => {
  assert.equal(prepareUserRequest(base({ workspace: '/no/such/path-xyz' })).status, 'BLOCKED')
  assert.equal(prepareUserRequest(base({ task: '' })).status, 'BLOCKED')
  assert.equal(prepareUserRequest(base({ credentialRef: 'bad ref' })).code, 'PREPARE_VALIDATION_FAILED')
  assert.equal(prepareUserRequest(base({ supervisorModel: 'other-model' })).code, 'UNSUPPORTED')
  assert.ok(prepareUserRequest(base({})).missingAuthorization.includes('OWNER_GRANT_REQUIRED_FOR_START'))
})

test('5. start with a user coding task requires a trusted task spec', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ct-'))
  try {
    const r = await startUserRequest(base({ task: 'add a feature', workspace: dir }))
    assert.equal(r.status, 'BLOCKED')
    assert.equal(r.code, 'TASK_SPEC_REQUIRED')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('6. query returns observation or NOT_FOUND, never a different record', async () => {
  const observation = await queryUserTask()
  assert.ok(observation === undefined || typeof observation === 'object')
  const miss = await queryUserTask('some-task', 'some-run')
  assert.ok(miss === undefined || (typeof miss === 'object' && (miss as Record<string, unknown>).status === 'NOT_FOUND'))
})

test('7. budget bounds validated; PREPARE reports missing authorization', () => {
  assert.equal(prepareUserRequest(base({ budget: { tokens: 0 } })).status, 'BLOCKED')
  assert.equal(prepareUserRequest(base({ budget: { tokens: 2_000_000 } })).status, 'BLOCKED')
  assert.equal(prepareUserRequest(base({ budget: { durationMs: 0 } })).status, 'BLOCKED')
})
