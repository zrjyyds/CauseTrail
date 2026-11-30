import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createPublicKey } from 'node:crypto'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { parseTokenTrialGrant, tokenGrantSchema, verifyBudgetExtension, type TokenTrialGrant } from '../src/multi-agent/trial-token-contract.js'
import { TrialBudgetPause, TrialTokenBudget } from '../src/multi-agent/trial-token-budget.js'
import { tokenFixture, signTokenExtension, h } from './trial-token-budget-fixture.js'

// Only the existing in-memory OFFLINE fixture identity is used. No keys or
// approvals are persisted and none of these grants belongs to the formal Run.
for (const mode of ['keyless', 'historical-fixed', 'extensible'] as const) it('fixed-budget contract preserves ' + mode + ' without hash normalization', () => {
  const f = tokenFixture(), grant: TokenTrialGrant = structuredClone(f.grant)
  grant.extensionAuthority = mode === 'keyless' ? { authorityId: grant.authorityId, extensible: false }
    : { ...f.grant.extensionAuthority, extensible: mode === 'extensible' }
  const original = JSON.stringify(grant), digest = sha256Canonical(grant)
  const parsed = parseTokenTrialGrant(grant, f.task)
  assert.deepEqual(parsed, grant); assert.equal(sha256Canonical(parsed), digest)
  assert.equal(JSON.stringify(grant), original)
  assert.equal(JSON.stringify(parsed.extensionAuthority), JSON.stringify(grant.extensionAuthority))
  if (mode === 'keyless') assert.deepEqual(Object.keys(parsed.extensionAuthority), ['authorityId', 'extensible'])
  else assert.equal(createPublicKey(f.grant.extensionAuthority.publicKeySpki).asymmetricKeyType, 'ed25519')
})

const malformed: Record<string, (a: any) => void> = {
  'true without key': a => { a.extensible = true },
  'keyId alone': a => { a.keyId = 'offline-key' },
  'SPKI alone': a => { a.publicKeySpki = 'not-a-key' },
  'null keys': a => { a.keyId = null; a.publicKeySpki = null },
  'empty keys': a => { a.keyId = ''; a.publicKeySpki = '' },
  'missing mode': a => { delete a.extensible },
  'string mode': a => { a.extensible = 'false' },
  'missing authority': a => { delete a.authorityId },
  'extra field': a => { a.algorithm = 'Ed25519' },
}
for (const [name, change] of Object.entries(malformed)) it('fixed-budget strict schema rejects ' + name, () => {
  const f = tokenFixture(), grant: any = { ...f.grant, extensionAuthority: { authorityId: f.grant.authorityId, extensible: false } }
  change(grant.extensionAuthority)
  assert.equal(tokenGrantSchema.safeParse(grant).success, false)
  assert.throws(() => parseTokenTrialGrant(grant, f.task))
})

for (const extensible of [false, true]) it('fixed-budget parser still validates supplied key: ' + extensible, () => {
  const f = tokenFixture()
  f.grant.extensionAuthority.extensible = extensible
  f.grant.extensionAuthority.publicKeySpki = 'NOT_AN_ED25519_PUBLIC_KEY'
  assert.throws(() => parseTokenTrialGrant(f.grant, f.task))
})

for (const fault of ['task', 'run', 'attempt', 'authority', 'expired', 'role'] as const) it('fixed-budget binding rejects ' + fault, () => {
  const f = tokenFixture(), grant: TokenTrialGrant = { ...f.grant, extensionAuthority: { authorityId: f.grant.authorityId, extensible: false } }
  if (fault === 'task') grant.taskId = 'other'
  if (fault === 'run') grant.runId = 'other'
  if (fault === 'attempt') grant.attempts.A = 'other'
  if (fault === 'authority') grant.extensionAuthority.authorityId = 'other'
  if (fault === 'expired') grant.expiresAt = '2020-01-01T00:00:00.000Z'
  if (fault === 'role') grant.roles.SUPERVISOR.providerId = 'other'
  assert.throws(() => parseTokenTrialGrant(grant, f.task), /REJECTED/)
})

for (const keyed of [false, true]) it('fixed-budget refuses signed extension before any ledger change: keyed=' + keyed, () => {
  const f = tokenFixture({ maxRunTokens: 4200 }), grant: TokenTrialGrant = { ...f.grant,
    extensionAuthority: keyed ? { ...f.grant.extensionAuthority, extensible: false } : { authorityId: f.grant.authorityId, extensible: false } }
  const budget = new TrialTokenBudget({ grant, task: f.task, evidenceRef: 'OFFLINE_FIXED_BUDGET', append() {} })
  budget.setResumePoint(f.point)
  const permit = budget.reserve('SUPERVISOR', 'one', f.point.attemptId, 2100)
  budget.dispatched('one', grant.roles.SUPERVISOR.endpoint, JSON.stringify({ model: grant.roles.SUPERVISOR.model, input: [], stream: false, max_output_tokens: permit.maxOutputTokens }))
  budget.settle('one', { input_tokens: 100, output_tokens: 50, total_tokens: 150 }, { model: grant.roles.SUPERVISOR.model, sha256: h })
  budget.setResumePoint({ ...f.point, attemptId: grant.attempts.B })
  assert.throws(() => budget.reserve('SUPERVISOR', 'two', grant.attempts.B, 2100), TrialBudgetPause)
  const before = budget.snapshot()
  // For the historical keyed form this is an authentic signature bound to the
  // exact fixed grant; for keyless it cannot establish any trusted authority.
  const approval = signTokenExtension(keyed ? grant : f.grant, before.pending!)
  assert.throws(() => verifyBudgetExtension(approval, grant, Date.now()), /EXTENSION_SIGNATURE_OR_SCOPE_REJECTED/)
  assert.throws(() => budget.applyExtension(approval, before.resumePoint!), /EXTENSION_SIGNATURE_OR_SCOPE_REJECTED/)
  const after = budget.snapshot()
  assert.deepEqual(after.limits, before.limits); assert.equal(after.actualTokens, 150)
  assert.equal(after.remainingTokens, 4050); assert.equal(after.requests.length, 1)
  assert.equal(after.revision, before.revision); assert.deepEqual(after.pending, before.pending)
  assert.deepEqual(after.approvals, []); assert.equal(after.addedTokens, 0); assert.equal(after.resumeCount, 0)
  assert.throws(() => budget.reserve('SUPERVISOR', 'later', grant.attempts.B, 2100), /NOT_RUNNING/)
})

for (const dimension of ['requests', 'time'] as const) it('fixed-budget retains ' + dimension + ' admission limit with no key', () => {
  let utc = Date.now(), mono = 0
  const f = tokenFixture({ maxSupervisorRequests: 1, maxRunDurationMs: 2000 }, { utc: () => utc, monotonic: () => mono })
  const grant: TokenTrialGrant = { ...f.grant, extensionAuthority: { authorityId: f.grant.authorityId, extensible: false } }
  const budget = new TrialTokenBudget({ grant, task: f.task, evidenceRef: 'OFFLINE_FIXED_BUDGET', append() {}, clock: { utc: () => utc, monotonic: () => mono } })
  budget.setResumePoint(f.point)
  if (dimension === 'requests') {
    const permit = budget.reserve('SUPERVISOR', 'one', f.point.attemptId, 2100)
    budget.dispatched('one', grant.roles.SUPERVISOR.endpoint, JSON.stringify({ model: grant.roles.SUPERVISOR.model, input: [], stream: false, max_output_tokens: permit.maxOutputTokens }))
    budget.settle('one', { input_tokens: 100, output_tokens: 50, total_tokens: 150 }, { model: grant.roles.SUPERVISOR.model, sha256: h })
  } else { mono = 1500; utc += 1500 }
  assert.throws(() => budget.reserve('SUPERVISOR', 'blocked', f.point.attemptId, 2100), TrialBudgetPause)
  assert.equal(budget.snapshot().requests.length, dimension === 'requests' ? 1 : 0)
  assert.deepEqual(budget.snapshot().limits, grant.limits)
  assert.equal(budget.snapshot().status, 'PAUSED_AWAITING_HUMAN_APPROVAL')
})
