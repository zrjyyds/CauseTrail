import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { trustedLookup } from './trusted-authorization-fixture.js'
import { fullChain, blocked, confirm, changeArtifactReference, NOW } from './semantic-review-control-adoption-fixture.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CheckpointControlDecisionBridge } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { createCheckpointDecision, createValidationRequest, DeterministicEvidenceValidator } from '../src/runtime/index.js'

describe('Cross-module offline semantic opinion control adoption', () => {
  it('connects actual planning → admission → scoped execution → validation → Responses review → trusted adoption → Checkpoint approval', async () => {
    const app = await fullChain()
    const supervisorLedger = await app.budget.getLedgerSnapshot()
    const executorLedger = await app.domain.budget.getLedgerSnapshot()
    const prepared = await app.adoption.prepareDecision(app.request)
    assert.equal(prepared.ok, true); assert.equal(prepared.checkpointApproved, false)
    assert.equal(app.checkpoint.barrier.active, true)
    const applied = await app.adoption.applyPrepared(app.request, prepared.decisionRef!)
    assert.equal(applied.ok, true); assert.equal(applied.controlDecisionAccepted, true); assert.equal(applied.checkpointApproved, true)
    assert.equal(app.checkpoint.status, 'APPROVED'); assert.equal(app.checkpoint.barrier.active, false)
    assert.equal(app.domain.status, 'RUNNING')
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 }); assert.equal(app.executorProvider.calls().length, 2)
    assert.deepEqual(app.supervisorCalls.map((call: { purpose: string }) => call.purpose), ['INITIAL_PLAN', 'CHECKPOINT_REVIEW'])
    assert.equal(supervisorLedger.consumed.input_tokens, 60); assert.equal(supervisorLedger.consumed.output_tokens, 80)
    assert.equal(executorLedger.consumed.input_tokens, 6); assert.equal(executorLedger.consumed.output_tokens, 8)
    assert.equal(executorLedger.consumed.tool_calls, 1)
    assert.deepEqual(await app.budget.getLedgerSnapshot(), supervisorLedger)
    assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), executorLedger)
    assert.ok(app.domain.trace.read().some((event: any) => event.validator_identity === 'semantic-review-control-adoption-v1' && event.decision_id === prepared.decisionRef))
    assert.ok(app.domain.trace.read().some((event: any) => event.event_type === 'CHECKPOINT_DECIDED' && event.decision_id === prepared.decisionRef))
  })
  for (const deterministic of ['FAIL', 'INCONCLUSIVE'] as const) {
    it(`model completion opinion cannot override independent ${deterministic}`, async () => {
      const app = await fullChain({ deterministic })
      assert.equal(app.review.code, 'DETERMINISTIC_SEMANTIC_CONFLICT')
      assert.equal(app.review.reviewOpinionProduced, true)
      assert.equal((await blocked(app)).code, 'DETERMINISTIC_NOT_PASS')
      assert.equal(app.checkpoint.currentValidationResult?.status, deterministic)
    })
  }
  for (const semantic of ['CONCERNS', 'INSUFFICIENT_EVIDENCE'] as const) {
    it(`${semantic} remains blocked without coercing PASS into FAIL or executing rework`, async () => {
      const app = await fullChain({ semantic })
      const outcome = await blocked(app)
      assert.equal(outcome.code, semantic === 'CONCERNS' ? 'REVIEW_CONCERNS' : 'REVIEW_EVIDENCE_INSUFFICIENT')
      assert.equal(app.checkpoint.currentValidationResult?.status, 'PASS')
    })
  }
  for (const kind of ['copied JSON', 'modified verdict', 'forged source'] as const) {
    it(`refuses ${kind} even when IDs and binding digests were copied from a legitimate review`, async () => {
      const app = await fullChain()
      const fake = structuredClone(app.review)
      if (kind === 'modified verdict') Object.assign(fake.opinion!, { verdict: 'CONCERNS' })
      if (kind === 'forged source') Object.assign(fake, { source: 'SUPERVISOR_RUNTIME', controlDecisionAccepted: true })
      const outcome = await blocked(app, () => app.adoption.adopt({ ...app.request, review: fake }))
      assert.equal(outcome.code, 'REVIEW_NOT_ISSUED_OR_REVOKED')
    })
  }
  it('a Schema-invalid model approval declaration never obtains service provenance', async () => {
    const app = await fullChain({ forgedModelApproval: true })
    assert.equal(app.review.code, 'INVALID_REVIEW_OPINION')
    assert.equal((await blocked(app)).code, 'REVIEW_NOT_ISSUED_OR_REVOKED')
    assert.equal((await app.budget.getLedgerSnapshot()).consumed.input_tokens, 60)
  })
  it('missing a required opinion cannot be treated as implicit semantic approval', async () => {
    const app = await fullChain()
    assert.equal((await blocked(app, () => app.adoption.adopt({ ...app.request, review: undefined }))).code, 'REQUIRED_REVIEW_MISSING')
  })
  it('an authentic review from a different execution cannot be transplanted using identical textual IDs', async () => {
    const app = await fullChain()
    const other = await fullChain()
    assert.equal((await blocked(other, () => other.adoption.adopt({ ...other.request, review: app.review }))).code, 'REVIEW_NOT_ISSUED_OR_REVOKED')
    const source = await app.reviews.lookupVerifiedReview(app.review, other.request)
    assert.equal(source.ok, false)
  })
  it('changed evidence after review invalidates the actual issued opinion', async () => {
    const app = await fullChain()
    changeArtifactReference(app)
    assert.equal((await blocked(app)).code, 'STALE_REVIEW_PACKET')
  })
  it('live task approval revocation after review prohibits adoption and preserves spent tokens', async () => {
    const app = await fullChain()
    app.approvals.clear()
    assert.equal((await blocked(app)).code, 'APPROVAL_UNAVAILABLE_OR_REVOKED')
    assert.equal((await app.budget.getLedgerSnapshot()).consumed.output_tokens, 80)
  })
  it('revoking a genuine service-issued opinion prevents adoption', async () => {
    const app = await fullChain()
    assert.equal(app.reviews.revokeReview(app.review), true)
    assert.equal((await blocked(app)).code, 'REVIEW_NOT_ISSUED_OR_REVOKED')
  })
  for (const change of ['evidence', 'authorization', 'opinion', 'decision', 'expiry'] as const) {
    it(`rechecks ${change} between control issuance and Checkpoint application`, async () => {
      const app = await fullChain()
      const prepared = await app.adoption.prepareDecision(app.request)
      assert.equal(prepared.ok, true)
      if (change === 'evidence') changeArtifactReference(app)
      if (change === 'authorization') app.approvals.clear()
      if (change === 'opinion') app.reviews.revokeReview(app.review)
      if (change === 'decision') app.adoption.revokeDecision(prepared.decisionRef!)
      if (change === 'expiry') app.setControlTime('2026-10-14T00:06:00Z')
      await blocked(app, () => app.adoption.applyPrepared(app.request, prepared.decisionRef!))
    })
  }
  it('HUMAN_REQUIRED waits for independent confirmation and accepts a correctly bound trusted fixture only', async () => {
    const app = await fullChain({ adoption: 'HUMAN_REQUIRED' })
    assert.equal((await blocked(app)).code, 'PENDING_HUMAN_CONFIRMATION')
    const request = await confirm(app)
    const applied = await app.adoption.adopt(request)
    assert.equal(applied.ok, true); assert.equal(app.checkpoint.status, 'APPROVED')
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
  })
  for (const mismatch of ['bindingDigest', 'reviewId', 'reviewDigest', 'authorityId', 'expiresAt'] as const) {
    it(`human confirmation with invalid ${mismatch} cannot authorize a Checkpoint`, async () => {
      const app = await fullChain({ adoption: 'HUMAN_REQUIRED' })
      const request = await confirm(app, { [mismatch]: mismatch === 'expiresAt' ? NOW : 'wrong-value' })
      assert.equal((await blocked(app, () => app.adoption.adopt(request))).code, 'HUMAN_CONFIRMATION_INVALID')
    })
  }
  it('revoking human confirmation after decision issuance prevents application', async () => {
    const app = await fullChain({ adoption: 'HUMAN_REQUIRED' })
    const request = await confirm(app)
    const prepared = await app.adoption.prepareDecision(request)
    assert.equal(prepared.ok, true)
    app.humans.clear()
    await blocked(app, () => app.adoption.applyPrepared(request, prepared.decisionRef!))
  })
  it('the existing decision bridge itself refuses missing human confirmation under approved HUMAN_REQUIRED policy', async () => {
    const app = await fullChain({ adoption: 'HUMAN_REQUIRED' })
    const projection = new CheckpointControlDecisionBridge(app.authorization, async () => undefined).binding(app.request)
    const decision = createCheckpointDecision({ decision_id: 'direct-trusted-decision', checkpoint_id: app.request.checkpointId,
      validation_id: projection.validationId, decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
      reason_code: 'OFFLINE_MISSING_HUMAN_FIXTURE', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(projection)}` })
    const verified = await app.reviews.lookupVerifiedReview(app.review, app.request)
    assert.ok(verified.ok)
    const record = { binding: projection, source: 'TRUSTED_CONTROL', role: 'supervisor',
      issuedAt: NOW, expiresAt: '2026-10-14T01:00:00Z', revoked: false, decision, semanticReview: { reviewId: app.review.evidence.reviewId,
        reviewDigest: verified.reviewDigest, bindingDigest: sha256Canonical(projection), source: 'TRUSTED_INDEPENDENT_REVIEW', status: 'APPROVED' } } as const
    const direct = new CheckpointControlDecisionBridge(app.authorization, trustedLookup(new Map([[decision.decision_id, record]])), () => new Date(NOW))
    const outcome = await direct.apply({ ...app.request, decisionRef: decision.decision_id })
    assert.equal(outcome.code, 'PENDING_HUMAN_CONFIRMATION')
    assert.equal(app.checkpoint.barrier.active, true); assert.equal(app.checkpoint.decision, undefined)
  })
  for (const options of [{ policy: 'MISSING' as const }, { policy: 'UNSUPPORTED' as const }, { adoption: 'MISSING' as const }]) {
    it(`does not infer adoption authority from missing or unsupported policy ${JSON.stringify(options)}`, async () => {
      await blocked(await fullChain(options))
    })
  }
  it('NOT_REQUIRED follows preapproved deterministic control policy without spending a semantic model call', async () => {
    const app = await fullChain({ policy: 'NOT_REQUIRED' })
    assert.equal(app.review.code, 'REVIEW_NOT_REQUIRED')
    const ledger = await app.budget.getLedgerSnapshot()
    const outcome = await app.adoption.adopt({ ...app.request, review: undefined })
    assert.equal(outcome.ok, true); assert.equal(app.checkpoint.status, 'APPROVED')
    assert.equal(app.supervisorCalls.length, 1)
    assert.deepEqual(await app.budget.getLedgerSnapshot(), ledger)
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
  })
  it('same legitimate decision is idempotent under concurrent and repeated adoption without repeated effects or trace', async () => {
    const app = await fullChain()
    const outcomes = await Promise.all([app.adoption.adopt(app.request), app.adoption.adopt(app.request)])
    assert.ok(outcomes.every(outcome => outcome.ok))
    assert.equal(outcomes[0].decisionRef, outcomes[1].decisionRef)
    const events = app.domain.trace.read().length
    assert.equal((await app.adoption.adopt(app.request)).ok, true)
    assert.equal(app.domain.trace.read().length, events)
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 }); assert.equal(app.supervisorCalls.length, 2)
  })
  it('two different genuine reviews cannot produce two successful competing Checkpoint decisions', async () => {
    const app = await fullChain()
    const second = await app.reviews.reviewCheckpoint({ ...app.request, supervisorIdentity: { task_id: app.context.run.task_id,
      run_id: app.context.run.run_id, session_id: app.context.run.session_id, agent_id: app.context.identity.agent_id },
      callBudget: { grantId: (await app.budget.getLedgerSnapshot()).grant_id, grantDigest: (await app.budget.getLedgerSnapshot()).grant_digest } })
    assert.equal(second.ok, true)
    const outcomes = await Promise.all([app.adoption.adopt(app.request), app.adoption.adopt({ ...app.request, review: second })])
    assert.equal(outcomes.filter(outcome => outcome.ok).length, 1)
    assert.ok(['CHECKPOINT_ALREADY_DECIDED', 'CHECKPOINT_DECISION_REPLAY_CONFLICT'].includes(outcomes.find(outcome => !outcome.ok)!.code))
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 }); assert.equal(app.supervisorCalls.length, 3)
  })
  it('a prepared decision cannot be applied with substituted review JSON or a fabricated decision reference', async () => {
    const app = await fullChain()
    const prepared = await app.adoption.prepareDecision(app.request)
    await blocked(app, () => app.adoption.applyPrepared({ ...app.request, review: structuredClone(app.review) }, prepared.decisionRef!))
    await blocked(app, () => app.adoption.applyPrepared(app.request, 'fabricated-control-decision'))
  })
  for (const field of ['approvalRef', 'checkpointId'] as const) {
    it(`a prepared control decision rejects a replaced ${field} without releasing its barrier`, async () => {
      const app = await fullChain()
      const prepared = await app.adoption.prepareDecision(app.request)
      assert.equal(prepared.ok, true)
      const outcome = await app.adoption.applyPrepared({ ...app.request, [field]: 'replaced-context' }, prepared.decisionRef!)
      assert.equal(outcome.ok, false)
      assert.equal(outcome.code, 'DECISION_NOT_ISSUED_FOR_CONTEXT')
      assert.equal(app.checkpoint.status, 'VALIDATING')
      assert.equal(app.checkpoint.barrier.active, true)
      assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
    })
  }
  it('actual supported Validator retry after review invalidates old review provenance', async () => {
    const app = await fullChain({ initialValidatorFailure: true, semantic: 'CONCERNS' })
    assert.equal(app.checkpoint.currentValidationResult?.failure_classification, 'VALIDATOR_FAILURE')
    const validator = new DeterministicEvidenceValidator({ identity: 'adoption-revalidation-fixture',
      observe_evidence: ref => ({ content_identity: ref.content_identity, schema_valid: true }) })
    await app.checkpoint.validate(createValidationRequest({ validation_id: 'new-independent-validation', checkpoint_id: app.request.checkpointId,
      execution_domain_id: app.domain.record.execution_domain_id, handoff_id: app.candidate.handoff.handoff_id,
      handoff_revision: app.candidate.handoff.handoff_revision, handoff_contract_digest: app.candidate.handoff.contract_digest,
      validator_identity: validator.identity, assertions: [...app.checkpoint.contract.acceptance_criteria_ref.checkpoint_criteria,
        ...app.candidate.handoff.acceptance_criteria.map(item => ({ criterion_id: item.id, description: item.description,
          check: 'SCHEMA_VALID' as const, evidence_type: 'STATE_ASSERTION' as const }))], evidence_refs: app.checkpoint.evidence,
      context_projection: {}, requested_by: app.candidate.handoff.source_agent_id, logical_sequence: 20 }), validator)
    assert.equal(app.checkpoint.currentValidationResult?.status, 'PASS')
    assert.equal((await blocked(app)).code, 'STALE_REVIEW_PACKET')
  })
  it('the actual immutable opinion cannot be modified in place by a caller', async () => {
    const app = await fullChain()
    assert.throws(() => Object.assign(app.review.opinion!, { verdict: 'APPROVED_BY_CONTROL' }), TypeError)
    const verified = await app.reviews.lookupVerifiedReview(app.review, app.request)
    assert.ok(verified.ok); assert.equal(verified.source, 'SUPERVISOR_RUNTIME')
    assert.equal((await app.adoption.adopt(app.request)).ok, true)
  })
})
