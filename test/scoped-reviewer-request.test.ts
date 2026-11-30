import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createScopedReviewerPreparationRequest, validateScopedReviewerPreparationRequest,
  type ScopedReviewerPreparationScope } from '../src/multi-agent/scoped-reviewer-request.js'

const now = new Date('2026-10-19T12:00:00.000Z')
function scope(): ScopedReviewerPreparationScope {
  return { taskId: 'task-a', runId: 'run-a', planDigest: 'a'.repeat(64), planRevision: 0,
    candidateDigest: 'b'.repeat(64), executorId: 'executor-a', executorProvider: 'volcengine-ark',
    executorModel: 'deepseek-v4-1-flash-260910', workspaceRoot: 'C:/isolated/task-a',
    files: [{ path: 'src/add.ts', access: 'WRITE', sha256: 'c'.repeat(64) },
      { path: 'verify.mjs', access: 'READ', sha256: 'd'.repeat(64) }],
    tools: ['read_file', 'write_file', 'run_command'],
    commands: [{ executable: 'C:/Program Files/nodejs/node.exe', args: ['verify.mjs'], cwd: '.', timeoutMs: 10_000, maxOutputBytes: 8192 }],
    budget: { roles: { planning: { maxLogicalRequests: 1, maxTokens: 12_000 },
      executor: { maxLogicalRequests: 4, maxTokens: 20_000 }, review: { maxLogicalRequests: 3, maxTokens: 31_000 } },
    maxLogicalRequests: 8, maxPhysicalSends: 8, maxTokens: 64_000, maxToolCalls: 2,
    maxDurationMs: 180_000, maxRepairAttempts: 0, maxSupervisorAttempts: 0, httpRetries: 0, takeoverAllowed: false },
    checkpointIds: ['step-1', 'step-2', 'final'], revocationRef: 'revoke-a',
    createdAt: now.toISOString(), expiresAt: '2026-10-19T12:03:00.000Z' }
}
describe('Scoped Reviewer preparation disclosure never authorizes execution', () => {
  it('records complete immutable scope with a unique nonce and no grant or signing effect', () => {
    const input = scope(), request = createScopedReviewerPreparationRequest(input, now)
    assert.equal(request.authorizationEffect, 'NONE_PREPARATION_ONLY')
    assert.equal(request.pathVerification, 'LEXICAL_ONLY')
    assert.ok(Object.isFrozen(request.scope.budget.roles.executor))
    assert.equal(Object.keys(request).includes('signature'), false)
    input.files[0]!.path = 'changed.ts'
    assert.equal(request.scope.files[0]!.path, 'src/add.ts')
    assert.notEqual(request.nonce, createScopedReviewerPreparationRequest(scope(), now).nonce)
    assert.deepEqual(validateScopedReviewerPreparationRequest(request, scope(), now), request)
  })
  for (const field of ['taskId', 'runId', 'executorId', 'executorProvider', 'executorModel', 'planDigest', 'candidateDigest', 'revocationRef'] as const) {
    it(`rejects reusing a disclosure after ${field} changes`, () => {
      const request = createScopedReviewerPreparationRequest(scope(), now), current = scope()
      current[field] = field.endsWith('Digest') ? 'e'.repeat(64) : 'changed'
      assert.throws(() => validateScopedReviewerPreparationRequest(request, current, now))
    })
  }
  it('rejects a new revision and budget increase even when both scopes are otherwise valid', () => {
    const request = createScopedReviewerPreparationRequest(scope(), now), current = scope()
    current.planRevision++
    assert.throws(() => validateScopedReviewerPreparationRequest(request, current, now))
    current.planRevision = 0; current.budget.maxTokens++
    assert.throws(() => validateScopedReviewerPreparationRequest(request, current, now))
  })
  it('rejects changed file identity, command arguments and workspace', () => {
    const request = createScopedReviewerPreparationRequest(scope(), now)
    for (const mutate of [(s: ScopedReviewerPreparationScope) => { s.files[0]!.sha256 = 'e'.repeat(64) },
      (s: ScopedReviewerPreparationScope) => { s.commands[0]!.args = ['other.mjs'] },
      (s: ScopedReviewerPreparationScope) => { s.workspaceRoot = 'C:/other' }]) {
      const current = scope(); mutate(current)
      assert.throws(() => validateScopedReviewerPreparationRequest(request, current, now))
    }
  })
  it('rejects tampering even if the caller supplies matching new current scope', () => {
    const request = createScopedReviewerPreparationRequest(scope(), now)
    assert.throws(() => validateScopedReviewerPreparationRequest({ ...request, nonce: '00000000-0000-4000-8000-000000000000' }, scope(), now))
  })
  it('rejects expiry at the exact boundary and future or unreadable clocks', () => {
    const request = createScopedReviewerPreparationRequest(scope(), now)
    for (const time of [new Date(request.scope.expiresAt), new Date(now.getTime() - 1), new Date(NaN)]) {
      assert.throws(() => validateScopedReviewerPreparationRequest(request, scope(), time))
    }
  })
  for (const path of ['../secret', '/absolute', 'C:/absolute', 'src/../secret', 'src\\add.ts', 'src//add.ts', 'src/add.ts ', 'src/.', 'src/CON.ts', 'src/*.ts']) {
    it(`rejects ambiguous or escaping file path ${JSON.stringify(path)}`, () => {
      const value = scope(); value.files[0]!.path = path
      assert.throws(() => createScopedReviewerPreparationRequest(value, now))
    })
  }
  it('rejects case-insensitive duplicate files and checkpoint identities', () => {
    const value = scope(); value.files.push({ ...value.files[0]!, path: 'SRC/ADD.TS' })
    assert.throws(() => createScopedReviewerPreparationRequest(value, now))
    const other = scope(); other.checkpointIds.push('STEP-1')
    assert.throws(() => createScopedReviewerPreparationRequest(other, now))
  })
  it('rejects command scope without its tool and file scope without its file tool', () => {
    const value = scope(); value.tools = ['read_file', 'write_file']
    assert.throws(() => createScopedReviewerPreparationRequest(value, now))
    const other = scope(); other.tools = ['write_file', 'run_command']
    assert.throws(() => createScopedReviewerPreparationRequest(other, now))
  })
  it('rejects unbounded leases, nonfinite budgets, retry and takeover escalation', () => {
    for (const mutate of [(s: ScopedReviewerPreparationScope) => { s.expiresAt = '2026-10-19T14:00:00.000Z' },
      (s: ScopedReviewerPreparationScope) => { s.budget.maxTokens = Infinity },
      (s: ScopedReviewerPreparationScope) => { Object.assign(s.budget, { httpRetries: 1 }) },
      (s: ScopedReviewerPreparationScope) => { Object.assign(s.budget, { takeoverAllowed: true }) },
      (s: ScopedReviewerPreparationScope) => { s.budget.maxRepairAttempts = 3 },
      (s: ScopedReviewerPreparationScope) => { s.budget.maxSupervisorAttempts = 2 },
      (s: ScopedReviewerPreparationScope) => { s.budget.roles.executor.maxLogicalRequests = 100 }]) {
      const value = scope(); mutate(value)
      assert.throws(() => createScopedReviewerPreparationRequest(value, now))
    }
  })
  it('rejects extra fields including purported execution or production approval flags', () => {
    assert.throws(() => createScopedReviewerPreparationRequest({ ...scope(), executionAuthorized: true }, now))
    const request = createScopedReviewerPreparationRequest(scope(), now)
    assert.throws(() => validateScopedReviewerPreparationRequest({ ...request, signature: 'claimed' }, scope(), now))
  })
  it('rejects accessors without invoking them', () => {
    let calls = 0
    const value = { ...scope(), get taskId() { calls++; return 'task-a' } }
    assert.throws(() => createScopedReviewerPreparationRequest(value, now))
    assert.equal(calls, 0)
  })
  it('rejects device, UNC and drive-relative workspace aliases', () => {
    for (const path of ['C:relative', '\\rooted', '//server/share', 'C:/task/../other', 'C:/task.']) {
      const value = scope(); value.workspaceRoot = path
      assert.throws(() => createScopedReviewerPreparationRequest(value, now))
    }
  })
  it('rejects an oversized disclosure envelope before schema parsing', () => {
    const request = createScopedReviewerPreparationRequest(scope(), now)
    assert.throws(() => validateScopedReviewerPreparationRequest({ ...request, extra: 'x'.repeat(131_072) }, scope(), now), /DATA_TOO_LARGE/)
  })
  it('rejects a Proxy before executing prototype, key or value traps', () => {
    let calls = 0
    const value = new Proxy(scope(), { getPrototypeOf() { calls++; return Object.prototype },
      ownKeys() { calls++; return [] }, get() { calls++; return undefined } })
    assert.throws(() => createScopedReviewerPreparationRequest(value, now), /DATA_INVALID/)
    const request = createScopedReviewerPreparationRequest(scope(), now)
    assert.throws(() => validateScopedReviewerPreparationRequest(new Proxy(request, {
      getPrototypeOf() { calls++; return Object.prototype } }), scope(), now), /DATA_INVALID/)
    assert.equal(calls, 0)
  })
  it('bounds array length and aggregate node count before canonical serialization', () => {
    assert.throws(() => createScopedReviewerPreparationRequest({ ...scope(), extra: new Array(4097) }, now), /DATA_INVALID/)
    const extra = Array.from({ length: 64 }, () => Array.from({ length: 128 }, () => 0))
    assert.throws(() => createScopedReviewerPreparationRequest({ ...scope(), extra }, now), /DATA_INVALID/)
  })
})
