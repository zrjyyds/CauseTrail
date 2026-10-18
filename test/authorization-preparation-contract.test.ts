import assert from 'node:assert/strict'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { getSingleStepCheckpoint } from '../src/multi-agent/executor-single-step-bridge.js'
import { SupervisorHandoffBridge, type TrustedExecutionApprovalLookup } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { SemanticReviewControlAdoptionBridge } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { createCheckpointDecision, ExecutionDomainRegistry } from '../src/runtime/execution-domain/index.js'
import { setup, NOW } from './executor-single-step-fixture.js'
import { trustedLookup } from './trusted-authorization-fixture.js'
import { fullChain, confirm } from './semantic-review-control-adoption-fixture.js'

async function guardFixture() {
  const app = await setup({ noCheckpoint: true })
  const state = { clockReads: 0, preparations: 0, rejectClock: false }
  const clock = () => {
    state.clockReads++
    if (state.rejectClock) throw new Error('OFFLINE_CLOCK_UNREADABLE')
    return new Date(NOW)
  }
  type Approval = NonNullable<Awaited<ReturnType<TrustedExecutionApprovalLookup>>>
  const approvals = new Map<string, Approval>()
  const lookup = trustedLookup(approvals)
  lookup.prepareCurrent = () => { state.preparations++ }
  const registry = new ExecutionDomainRegistry()
  const authorization = new SupervisorHandoffBridge({ ...app.handoffOptions, lookupApproval: lookup, registry, clock })
  const prepared = await authorization.createCandidate(app.proposal,
    { handoffId: 'handoff-preparation-contract', assignmentId: 'assignment-preparation-contract' })
  assert.ok(prepared.ok)
  const candidate = prepared.candidate, approvalRef = 'approval-preparation-contract'
  const original = app.approvals.get(app.request.approvalRef)!
  approvals.set(approvalRef, { ...original, decision: { ...original.decision,
    review_id: approvalRef, request_id: candidate.approvalRequestId } })
  assert.equal((await authorization.admitCandidate(candidate, approvalRef)).ok, true)
  const domain = registry.getByHandoffId(candidate.handoff.handoff_id)!
  assert.ok(domain)
  assert.equal(app.provider.calls().length, 0)
  assert.deepEqual(app.calls, { read: 0, list: 0 })
  return { authorization, candidate, approvalRef, domain, state }
}

it('real Handoff authorization guard coordinates explicitly and its callable phase never samples a clock', async () => {
  const app = await guardFixture()
  const guard = app.authorization.createExecutionAuthorizationGuard(app.candidate, app.approvalRef, app.domain)
  const before = { ...app.state }
  for (let i = 0; i < 5; i++) guard()
  assert.deepEqual(app.state, before)
  guard.prepareCurrent()
  assert.equal(app.state.preparations, before.preparations + 1)
  assert.ok(app.state.clockReads > before.clockReads)
  const prepared = { ...app.state }
  app.state.rejectClock = true
  for (let i = 0; i < 5; i++) guard()
  assert.equal(app.state.clockReads, prepared.clockReads)
  assert.equal(app.state.preparations, prepared.preparations)
})

it('failed Handoff preparation clears its earlier successful time sample before rejecting', async () => {
  const app = await guardFixture()
  const guard = app.authorization.createExecutionAuthorizationGuard(app.candidate, app.approvalRef, app.domain)
  guard.prepareCurrent()
  app.state.rejectClock = true
  assert.throws(() => guard.prepareCurrent(), /OFFLINE_CLOCK_UNREADABLE/)
  const reads = app.state.clockReads
  assert.throws(() => guard())
  assert.equal(app.state.clockReads, reads, 'rejected pure checks must not call the clock either')
})

for (const invalidation of ['expiry', 'clock-error'] as const) {
  it(`adoption decision inspection is pure and explicit ${invalidation} preparation permanently invalidates it`, async () => {
    const app = await fullChain({ adoption: 'HUMAN_REQUIRED' })
    const request = await confirm(app)
    let clockReads = 0, humanPreparations = 0, clockTime = Date.parse(NOW), rejectClock = false
    const human = trustedLookup(app.humans)
    human.prepareCurrent = () => { humanPreparations++ }
    const adoption = new SemanticReviewControlAdoptionBridge(app.authorization, app.reviews, human, () => {
      clockReads++
      if (rejectClock) throw new Error('OFFLINE_ADOPTION_CLOCK_UNREADABLE')
      return new Date(clockTime)
    })
    const prepared = await adoption.prepareDecision(request)
    assert.equal(prepared.ok, true)
    assert.ok(prepared.decisionRef)
    // Inspect the real private lookup port without replacing its implementation.
    const inspection = adoption as unknown as {
      currentDecision: (ref: string) => Readonly<{ generation: string; value: TrustedCheckpointControlRecord }> | undefined
      prepareDecisionCurrent: (ref: string) => void
    }
    const before = inspection.currentDecision(prepared.decisionRef)
    assert.ok(before)
    const reads = clockReads, preparations = humanPreparations
    rejectClock = true
    for (let i = 0; i < 5; i++) {
      const current = inspection.currentDecision(prepared.decisionRef)
      assert.ok(current)
      assert.equal(current.generation, before.generation)
      assert.strictEqual(current.value, before.value)
    }
    assert.equal(clockReads, reads)
    assert.equal(humanPreparations, preparations)
    rejectClock = invalidation === 'clock-error'
    if (invalidation === 'expiry') clockTime = Date.parse(before.value.expiresAt)
    assert.throws(() => inspection.prepareDecisionCurrent(prepared.decisionRef!),
      invalidation === 'expiry' ? /CONTROL_DECISION_EXPIRED_OR_NOT_EFFECTIVE/ : /OFFLINE_ADOPTION_CLOCK_UNREADABLE/)
    assert.equal(inspection.currentDecision(prepared.decisionRef), undefined)
    rejectClock = false; clockTime = Date.parse(NOW)
    inspection.prepareDecisionCurrent(prepared.decisionRef)
    assert.equal(inspection.currentDecision(prepared.decisionRef), undefined, 'clock rollback must not restore the old decision')
    assert.equal(app.checkpoint.status, 'VALIDATING')
    assert.equal(app.checkpoint.decision, undefined)
    assert.equal(app.checkpoint.barrier.active, true)
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
    assert.equal(app.executorProvider.calls().length, 2)
    assert.deepEqual(app.supervisorCalls.map(call => call.purpose), ['INITIAL_PLAN', 'CHECKPOINT_REVIEW'])
  })
}

for (const revokedSource of ['execution-approval', 'checkpoint-decision'] as const) {
  it(`Checkpoint prepares every source before pure checks when final preparation revokes ${revokedSource}`, async () => {
    const app = await setup()
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, true)
    const records = new Map<string, TrustedCheckpointControlRecord>()
    const events: string[] = []
    let decisionQueries = 0, decisionPreparations = 0, finalRevocations = 0
    const lookup = trustedLookup(records, async ref => {
      decisionQueries++
      events.push('decision-query-' + decisionQueries)
      return records.get(ref)
    })
    lookup.prepareCurrent = () => {
      decisionPreparations++
      events.push('decision-prepare-' + decisionPreparations)
      if (decisionQueries === 2 && revokedSource === 'execution-approval') {
        app.approvals.clear(); finalRevocations++
        events.push('execution-approval-revoked')
      }
    }
    app.approvalLookup.prepareCurrent = () => {
      if (decisionQueries === 2 && revokedSource === 'checkpoint-decision') {
        records.clear(); finalRevocations++
        events.push('checkpoint-decision-revoked')
      }
    }
    const control = new CheckpointControlDecisionBridge(app.handoffBridge, lookup, () => new Date(NOW))
    const request = { domain: app.domain, candidate: app.candidate, result, approvalRef: app.request.approvalRef,
      checkpointId: 'checkpoint-step-final', decisionRef: 'decision-preparation-contract' }
    const checkpoint = getSingleStepCheckpoint(result, app.domain, request.checkpointId)
    assert.ok(checkpoint)
    assert.equal(checkpoint.currentValidationResult?.status, 'PASS')
    const binding = control.binding(request)
    records.set(request.decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: NOW, expiresAt: '2026-10-14T01:00:00Z',
      decision: createCheckpointDecision({ decision_id: request.decisionRef, checkpoint_id: request.checkpointId,
        validation_id: binding.validationId, decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
        reason_code: 'OFFLINE_PREPARATION_CONTRACT', logical_sequence: 3,
        causal_parent_ref: 'binding-' + sha256Canonical(binding) }) })
    const ledger = await app.domain.budget.getLedgerSnapshot()
    const sends = app.provider.calls().length, calls = { ...app.calls }
    const outcome = await control.apply(request)
    assert.equal(decisionQueries, 2, 'revocation must occur after both formal async decision queries')
    assert.equal(decisionPreparations, 2, 'capture and final commit must each coordinate the decision source')
    assert.equal(finalRevocations, 1)
    assert.ok(events.indexOf('decision-query-2') < events.indexOf(revokedSource + '-revoked'))
    assert.equal(outcome.ok, false)
    assert.equal(outcome.code, 'AUTHORIZATION_CHANGED_OR_REVOKED')
    assert.equal(outcome.controlDecisionAccepted, false)
    assert.equal(outcome.checkpointApproved, false)
    assert.equal(checkpoint.status, 'VALIDATING')
    assert.equal(checkpoint.decision, undefined)
    assert.equal(checkpoint.barrier.active, true)
    assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT')
    assert.equal(app.provider.calls().length, sends)
    assert.deepEqual(app.calls, calls)
    assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), ledger)
  })
}
