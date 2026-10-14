import { trustedLookup } from './trusted-authorization-fixture.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { getSingleStepCheckpoint } from '../src/multi-agent/executor-single-step-bridge.js'
import { createCheckpointDecision, createEvidenceRef, createValidationRequest, DeterministicEvidenceValidator } from '../src/runtime/execution-domain/index.js'
import { setup, NOW } from './executor-single-step-fixture.js'

async function fixture(options: Parameters<typeof setup>[0] = {}) {
  const app = await setup(options)
  const result = await app.bridge.execute(app.request)
  const records = new Map<string, TrustedCheckpointControlRecord>()
  const control = new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(records), () => new Date(NOW))
  const request = { domain: app.domain, candidate: app.candidate, result, approvalRef: app.request.approvalRef,
    checkpointId: 'checkpoint-step-final', decisionRef: 'control-decision-1' }
  const checkpoint = getSingleStepCheckpoint(result, app.domain, request.checkpointId)
  function record(kind: Parameters<typeof createCheckpointDecision>[0]['decision'] = 'APPROVE_CONTINUE', ref = request.decisionRef): TrustedCheckpointControlRecord {
    const binding = control.binding(request)
    return { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: NOW, expiresAt: '2026-10-14T01:00:00Z',
      decision: createCheckpointDecision({ decision_id: ref, checkpoint_id: request.checkpointId,
        validation_id: binding.validationId, decision: kind, decided_by: app.candidate.handoff.source_agent_id,
        reason_code: 'OFFLINE_CONTROL_REVIEW', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }) }
  }
  return { ...app, result, records, control, controlRequest: request, checkpoint, record }
}

async function assertBlocked(app: Awaited<ReturnType<typeof fixture>>) {
  const calls = app.provider.calls().length
  const result = await app.control.apply(app.controlRequest)
  assert.equal(result.ok, false)
  assert.equal(result.controlDecisionAccepted, false)
  assert.equal(result.checkpointApproved, false)
  assert.ok(app.checkpoint?.barrier.active)
  assert.notEqual(app.checkpoint?.status, 'APPROVED')
  assert.equal(app.provider.calls().length, calls)
  assert.equal(app.calls.list, 0)
  assert.ok(app.domain.trace.read().some(event => event.event_type === 'ERROR_OCCURRED'))
  return result
}

describe('Single-step trusted Checkpoint control offline bridge', () => {
  it('collects independent executed evidence; PASS alone stays blocked without a control decision', async () => {
    const app = await fixture()
    assert.equal(app.result.stepExecuted, true)
    assert.equal(app.candidate.executionAuthorized, false)
    assert.equal(app.candidate.semanticReview, 'PENDING_REVIEW')
    assert.equal(app.result.evidenceComplete, true)
    assert.equal(app.checkpoint?.currentValidationResult?.status, 'PASS')
    assert.equal(app.calls.read, 1)
    await assertBlocked(app)
  })
  it('accepts trusted deterministic approval using the existing applyDecision without next-step execution or ledger change', async () => {
    const app = await fixture()
    app.records.set(app.controlRequest.decisionRef, app.record())
    const ledger = await app.domain.budget.getLedgerSnapshot()
    const calls = app.provider.calls().length
    const outcome = await app.control.apply(app.controlRequest)
    assert.equal(outcome.ok, true)
    assert.equal(outcome.controlDecisionAccepted, true)
    assert.equal(outcome.checkpointApproved, true)
    assert.equal(outcome.decisionSource, 'OFFLINE_CONTROL_FIXTURE')
    assert.equal(app.checkpoint?.status, 'APPROVED')
    assert.equal(app.checkpoint?.barrier.active, false)
    assert.equal(app.domain.status, 'RUNNING')
    assert.equal(app.calls.read, 1); assert.equal(app.calls.list, 0)
    assert.equal(app.provider.calls().length, calls)
    assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), ledger)
    assert.ok(app.domain.trace.read().some(event => event.event_type === 'CHECKPOINT_DECIDED'
      && event.causal_parent_ref?.startsWith('OFFLINE_CONTROL_FIXTURE-')))
  })
  for (const reviewPolicy of ['REQUIRED', 'UNSUPPORTED', 'OMITTED'] as const) {
    it(`does not release PASS with ${reviewPolicy} semantic policy and no review`, async () => {
      const app = await fixture({ reviewPolicy })
      app.records.set(app.controlRequest.decisionRef, app.record())
      await assertBlocked(app)
    })
  }
  it('accepts an explicitly identified independent offline semantic review, without claiming real GPT review', async () => {
    const app = await fixture({ reviewPolicy: 'REQUIRED' })
    const record = app.record()
    app.records.set(app.controlRequest.decisionRef, { ...record, semanticReview: { reviewId: 'offline-review-1',
      bindingDigest: sha256Canonical(record.binding), source: 'OFFLINE_REVIEW_FIXTURE', status: 'APPROVED' } })
    const result = await app.control.apply(app.controlRequest)
    assert.equal(result.ok, true)
    assert.equal(result.semanticReviewSource, 'OFFLINE_REVIEW_FIXTURE')
    assert.equal(app.calls.list, 0)
  })
  for (const status of ['PENDING', 'REJECTED'] as const) {
    it(`keeps semantic ${status} separate from deterministic PASS`, async () => {
      const app = await fixture({ reviewPolicy: 'REQUIRED' })
      const record = app.record()
      app.records.set(app.controlRequest.decisionRef, { ...record, semanticReview: { reviewId: 'offline-review-1',
        bindingDigest: sha256Canonical(record.binding), source: 'OFFLINE_REVIEW_FIXTURE', status } })
      await assertBlocked(app)
    })
  }
  for (const field of ['taskId', 'runId', 'executorId', 'domainAttemptId', 'stepId', 'attemptId', 'planDigest',
    'handoffDigest', 'checkpointId', 'checkpointDigest', 'validationId', 'validationDigest', 'evidenceDigest',
    'checkpointEvidenceDigest', 'artifactDigest', 'policyDigest', 'planRevision', 'handoffRevision'] as const) {
    it(`rejects stale or tampered ${field} bindings without removing Barrier`, async () => {
      const app = await fixture()
      const record = app.record()
      const binding = { ...record.binding, [field]: typeof record.binding[field] === 'number' ? 999 : 'stale-value' }
      app.records.set(app.controlRequest.decisionRef, { ...record, binding })
      await assertBlocked(app)
    })
  }
  for (const kind of ['expired', 'future', 'revoked', 'executor-role', 'model-source', 'digest', 'wrong-authority', 'wrong-validation', 'wrong-checkpoint', 'semantic-digest'] as const) {
    it(`rejects ${kind} control records`, async () => {
      const app = await fixture({ reviewPolicy: 'REQUIRED' })
      const record = structuredClone(app.record())
      const semanticReview = { reviewId: 'offline-review-1', bindingDigest: sha256Canonical(record.binding),
        source: 'OFFLINE_REVIEW_FIXTURE' as const, status: 'APPROVED' as const }
      let bad: unknown = { ...record, semanticReview }
      if (kind === 'expired') bad = { ...record, expiresAt: NOW }
      if (kind === 'future') bad = { ...record, issuedAt: '2026-10-15T00:00:00Z' }
      if (kind === 'revoked') bad = { ...record, revoked: true }
      if (kind === 'executor-role') bad = { ...record, role: 'executor' }
      if (kind === 'model-source') bad = { ...record, source: 'MODEL_OUTPUT' }
      if (kind === 'digest') bad = { ...record, decision: { ...record.decision, decision_digest: 'fake' } }
      if (kind === 'wrong-authority') bad = { ...record, decision: createCheckpointDecision({ ...record.decision, decided_by: app.request.executorId }) }
      if (kind === 'wrong-validation') bad = { ...record, decision: createCheckpointDecision({ ...record.decision, validation_id: 'old-validation' }) }
      if (kind === 'wrong-checkpoint') bad = { ...record, decision: createCheckpointDecision({ ...record.decision, checkpoint_id: 'other-checkpoint' }) }
      if (kind === 'semantic-digest') bad = { ...record, semanticReview: { ...semanticReview, bindingDigest: 'fake' } }
      app.records.set(app.controlRequest.decisionRef, bad as TrustedCheckpointControlRecord)
      await assertBlocked(app)
    })
  }
  it('does not trust an Executor/model-shaped copy of a genuine result or forged approval JSON', async () => {
    const app = await fixture()
    const outcome = await app.control.apply({ ...app.controlRequest, result: structuredClone(app.result) })
    assert.equal(outcome.ok, false)
    assert.ok(app.checkpoint?.barrier.active)
    assert.equal(app.checkpoint?.decision, undefined)
  })
  it('live task approval revocation still blocks Checkpoint decisions after Admission', async () => {
    const app = await fixture()
    app.records.set(app.controlRequest.decisionRef, app.record())
    app.approvals.clear()
    await assertBlocked(app)
  })
  it('control lookup revocation between asynchronous rechecks is fail closed', async () => {
    const app = await fixture()
    let lookups = 0
    const record = app.record()
    const records = new Map([[app.controlRequest.decisionRef, record]])
    const control = new CheckpointControlDecisionBridge(app.handoffBridge,
      trustedLookup(records, async () => ++lookups === 1 ? record : undefined), () => new Date(NOW))
    const outcome = await control.apply(app.controlRequest)
    assert.equal(outcome.ok, false)
    assert.ok(app.checkpoint?.barrier.active)
  })
  it('mutation of the lookup record during authority recheck is rejected', async () => {
    const app = await fixture()
    const record = structuredClone(app.record())
    let count = 0
    const control = new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(new Map([[app.controlRequest.decisionRef, record]]), async () => {
      if (++count === 2) Object.assign(record, { expiresAt: '2026-10-14T02:00:00Z' })
      return record
    }), () => new Date(NOW))
    assert.equal((await control.apply(app.controlRequest)).ok, false)
    assert.ok(app.checkpoint?.barrier.active)
  })
  for (const decision of ['APPROVE_CONTINUE', 'REJECT_RETRY', 'REJECT_RECOVER'] as const) {
    it(`INCONCLUSIVE cannot be converted to ${decision}`, async () => {
      const app = await fixture({ unknownCriterion: true })
      assert.equal(app.checkpoint?.currentValidationResult?.status, 'INCONCLUSIVE')
      app.records.set(app.controlRequest.decisionRef, app.record(decision))
      await assertBlocked(app)
    })
  }
  it('deterministic FAIL cannot be approved by semantic/model opinion', async () => {
    const app = await fixture({ laterAcceptance: true })
    assert.equal(app.checkpoint?.currentValidationResult?.status, 'FAIL')
    app.records.set(app.controlRequest.decisionRef, app.record())
    await assertBlocked(app)
  })
  for (const kind of ['REJECT_RETRY', 'REJECT_RECOVER'] as const) {
    it(`current FAIL accepts ${kind} via existing state machine but never retries execution`, async () => {
      const app = await fixture({ laterAcceptance: true })
      app.records.set(app.controlRequest.decisionRef, app.record(kind))
      const outcome = await app.control.apply(app.controlRequest)
      assert.equal(outcome.ok, true); assert.equal(outcome.checkpointApproved, false)
      assert.equal(app.checkpoint?.status, 'REJECTED'); assert.ok(app.checkpoint?.barrier.active)
      assert.equal(app.domain.status, 'BLOCKED'); assert.equal(app.calls.list, 0)
    })
  }
  it('identical sequential/concurrent decisions are idempotent without repeated trace or tool effects', async () => {
    const app = await fixture()
    app.records.set(app.controlRequest.decisionRef, app.record())
    const results = await Promise.all([app.control.apply(app.controlRequest), app.control.apply(app.controlRequest)])
    assert.ok(results.every(result => result.ok))
    const events = app.domain.trace.read().length
    assert.equal((await app.control.apply(app.controlRequest)).ok, true)
    assert.equal(app.domain.trace.read().length, events)
    assert.equal(app.calls.read, 1); assert.equal(app.calls.list, 0)
    app.records.clear()
    assert.equal((await app.control.apply(app.controlRequest)).ok, false)
  })
  it('conflicting concurrent decisions cannot both succeed, even across bridge instances', async () => {
    const app = await fixture()
    app.records.set(app.controlRequest.decisionRef, app.record())
    app.records.set('other-decision', app.record('ABORT', 'other-decision'))
    const other = new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(app.records), () => new Date(NOW))
    const outcomes = await Promise.all([app.control.apply(app.controlRequest), other.apply({ ...app.controlRequest, decisionRef: 'other-decision' })])
    assert.equal(outcomes.filter(result => result.ok).length, 1)
    assert.equal(outcomes.find(result => !result.ok)?.code, 'CHECKPOINT_DECISION_REPLAY_CONFLICT')
    assert.equal(app.checkpoint?.decision?.decision_id, app.controlRequest.decisionRef)
    assert.equal(app.calls.read, 1)
  })
  it('a changed record with the same decision ID conflicts rather than repeating a transition', async () => {
    const app = await fixture()
    app.records.set(app.controlRequest.decisionRef, app.record())
    assert.equal((await app.control.apply(app.controlRequest)).ok, true)
    app.records.set(app.controlRequest.decisionRef, app.record('ABORT'))
    assert.equal((await app.control.apply(app.controlRequest)).ok, false)
    assert.equal(app.checkpoint?.status, 'APPROVED')
  })
  it('old validation decision becomes invalid after REQUEST_MORE_EVIDENCE and a new independent validation', async () => {
    const app = await fixture({ unknownCriterion: true })
    const old = app.record()
    app.records.set(app.controlRequest.decisionRef, app.record('REQUEST_MORE_EVIDENCE'))
    assert.equal((await app.control.apply(app.controlRequest)).ok, true)
    const events = app.domain.trace.read().length
    assert.equal((await app.control.apply(app.controlRequest)).ok, true)
    assert.equal(app.domain.trace.read().length, events)
    assert.ok(app.checkpoint)
    assert.equal(app.checkpoint.currentValidationResult, undefined)
    const refs = app.checkpoint.evidence.map((ref, index) => createEvidenceRef({ ...ref,
      evidence_id: `updated-evidence-${index}`, content_identity: sha256Canonical(['updated', index]), logical_sequence: 10 + index }))
    for (const ref of refs) await app.checkpoint.submitEvidence(ref)
    const validator = new DeterministicEvidenceValidator({ identity: 'independent-updated-validator',
      observe_evidence: ref => ({ content_identity: ref.content_identity, schema_valid: true }) })
    const criteria = old.binding
    await app.checkpoint.validate(createValidationRequest({ validation_id: 'updated-validation', checkpoint_id: app.controlRequest.checkpointId,
      execution_domain_id: app.domain.record.execution_domain_id, handoff_id: app.candidate.handoff.handoff_id,
      handoff_revision: criteria.handoffRevision, handoff_contract_digest: criteria.handoffDigest,
      validator_identity: validator.identity, assertions: [
        ...app.checkpoint.contract.acceptance_criteria_ref.checkpoint_criteria,
        ...app.candidate.handoff.acceptance_criteria.map(item => ({ criterion_id: item.id, description: item.description,
          check: 'SCHEMA_VALID' as const, evidence_type: 'STATE_ASSERTION' as const })) ],
      evidence_refs: refs, context_projection: {}, requested_by: app.candidate.handoff.source_agent_id, logical_sequence: 15 }), validator)
    app.records.set(app.controlRequest.decisionRef, old)
    await assertBlocked(app)
  })
  it('applyDecision failure is not falsely reported as accepted or approved', async () => {
    const app = await fixture()
    app.records.set(app.controlRequest.decisionRef, app.record())
    assert.ok(app.checkpoint)
    app.checkpoint.applyDecision = async () => { throw new Error('OFFLINE_INJECTED_APPLY_FAILURE') }
    await assertBlocked(app)
  })
  it('self-reported completion without tools cannot supply independent decision provenance', async () => {
    const app = await fixture({ mode: 'claim' })
    const outcome = await app.control.apply(app.controlRequest)
    assert.equal(outcome.ok, false)
    assert.equal(app.calls.read, 0); assert.equal(app.calls.list, 0)
    assert.notEqual(app.checkpoint?.status, 'APPROVED')
  })
  for (const decision of ['REJECT_RETRY', 'REJECT_RECOVER', 'REQUEST_MORE_EVIDENCE'] as const) {
    it(`PASS cannot be relabeled for ${decision}`, async () => {
      const app = await fixture()
      app.records.set(app.controlRequest.decisionRef, app.record(decision))
      await assertBlocked(app)
      assert.equal(app.checkpoint?.currentValidationResult?.status, 'PASS')
    })
  }
  for (const decision of ['ESCALATE', 'ABORT'] as const) {
    it(`INCONCLUSIVE retains its status during legal ${decision} and never releases the Barrier`, async () => {
      const app = await fixture({ unknownCriterion: true })
      app.records.set(app.controlRequest.decisionRef, app.record(decision))
      const outcome = await app.control.apply(app.controlRequest)
      assert.equal(outcome.ok, true)
      assert.equal(outcome.checkpointApproved, false)
      assert.equal(outcome.validationStatus, 'INCONCLUSIVE')
      assert.equal(app.checkpoint?.status, decision === 'ESCALATE' ? 'ESCALATED' : 'CANCELLED')
      assert.ok(app.checkpoint?.barrier.active)
      assert.equal(app.calls.list, 0)
    })
  }
  it('a lookup failure preserves the current Barrier and emits a controlled refusal trace', async () => {
    const app = await fixture()
    const control = new CheckpointControlDecisionBridge(app.handoffBridge, async () => { throw new Error('OFFLINE_LOOKUP_FAILURE') })
    assert.equal((await control.apply(app.controlRequest)).ok, false)
    assert.ok(app.checkpoint?.barrier.active)
    const event = app.domain.trace.read().at(-1)
    assert.equal(event?.event_type, 'ERROR_OCCURRED')
    assert.equal(event?.validation_id, app.checkpoint?.currentValidationResult?.validation_id)
    assert.ok(event?.causal_parent_ref?.startsWith('binding-'))
  })
  it('a wrong Checkpoint reference or candidate cannot reuse genuine execution evidence', async () => {
    const app = await fixture()
    app.records.set(app.controlRequest.decisionRef, app.record())
    assert.equal((await app.control.apply({ ...app.controlRequest, checkpointId: 'different-checkpoint' })).ok, false)
    assert.equal((await app.control.apply({ ...app.controlRequest, candidate: { ...app.candidate } })).ok, false)
    assert.ok(app.checkpoint?.barrier.active)
  })
})
