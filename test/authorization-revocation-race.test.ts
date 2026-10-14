import { trustedLookup } from './trusted-authorization-fixture.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fullChain, confirm, changeArtifactReference } from './semantic-review-control-adoption-fixture.js'
import { setup, NOW } from './executor-single-step-fixture.js'
import { CheckpointControlDecisionBridge, type TrustedCheckpointControlRecord } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { SemanticReviewControlAdoptionBridge } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { createCheckpointDecision, createValidationRequest, DeterministicEvidenceValidator, createScopedModelSession, FileResourceScope, ProviderRegistry, ExplicitModelRouter, createOpenAICompatibleProvider, createProviderConfiguration } from '../src/runtime/index.js'
import { captureTrustedAuthorization } from '../src/multi-agent/trusted-authorization-lookup.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
function assertBarrier(app: Awaited<ReturnType<typeof fullChain>>) {
  assert.equal(app.checkpoint.barrier.active, true)
  assert.equal(app.checkpoint.status, 'VALIDATING')
  assert.equal(app.checkpoint.decision, undefined)
  assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
  assert.equal(app.executorProvider.calls().length, 2)
}

describe('P1-2 authoritative revocation ordering', () => {
  it('A: rejects old decision after task approval is revoked during FINAL decision lookup', async () => {
    const app = await fullChain({ policy: 'NOT_REQUIRED' })
    const binding = new CheckpointControlDecisionBridge(app.authorization, async () => undefined).binding(app.request)
    const ref = 'race-decision'
    const record: TrustedCheckpointControlRecord = { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: NOW, expiresAt: '2026-10-14T01:00:00Z',
      decision: createCheckpointDecision({ decision_id: ref, checkpoint_id: app.request.checkpointId, validation_id: binding.validationId,
        decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id, reason_code: 'RACE_FIXTURE', logical_sequence: 3,
        causal_parent_ref: 'binding-' + sha256Canonical(binding) }) }
    const entered = deferred(); const release = deferred(); let lookups = 0
    const lookup = async () => { if (++lookups === 2) { entered.resolve(); await release.promise } return record }
    const control = new CheckpointControlDecisionBridge(app.authorization, trustedLookup(new Map([[ref, record]]), lookup), () => new Date(NOW))
    const application = control.apply({ ...app.request, decisionRef: ref })
    await entered.promise
    app.approvals.delete(app.approvalRef) // REVOKE before final lookup resolves / COMMIT
    release.resolve()
    const outcome = await application
    assert.equal(outcome.ok, false)
    assertBarrier(app)
  })
  for (const revoke of ['review', 'human'] as const) {
    it(revoke === 'review' ? 'B: rejects revoked review during FINAL human confirmation lookup' : 'C: rejects revoked human confirmation despite stale lookup return', async () => {
      const app = await fullChain({ adoption: 'HUMAN_REQUIRED' })
      const request = await confirm(app)
      const original = app.humans.get(request.humanConfirmationRef)!
      const entered = deferred(); const release = deferred(); let lookups = 0
      const lookup = async () => { if (++lookups === 6) { entered.resolve(); await release.promise } return original }
      const adoption = new SemanticReviewControlAdoptionBridge(app.authorization, app.reviews, trustedLookup(app.humans, lookup), () => new Date(NOW))
      const application = adoption.adopt(request)
      await entered.promise
      if (revoke === 'review') app.reviews.revokeReview(app.review)
      else app.humans.delete(request.humanConfirmationRef)
      release.resolve()
      const outcome = await application
      assert.equal(outcome.ok, false)
      assertBarrier(app)
    })
  }
  it('D: revocation during model reservation prevents transport while lifecycle remains RUNNING', async () => {
    const app = await setup({ noCheckpoint: true }); const entered = deferred(); const release = deferred()
    const original = app.domain.budget.reserve.bind(app.domain.budget)
    app.domain.budget.reserve = async (...args) => {
      const receipt = await original(...args)
      if (args[0].kind === 'MODEL_REQUEST') { entered.resolve(); await release.promise }
      return receipt
    }
    const execution = app.bridge.execute(app.request)
    await entered.promise
    assert.equal(app.domain.status, 'RUNNING')
    app.approvals.delete(app.request.approvalRef)
    release.resolve()
    const result = await execution
    assert.equal(app.provider.calls().length, 0)
    assert.equal(result.ok, false); assert.equal(app.calls.read, 0)
    assert.notEqual(app.domain.status, 'CANCELLED')
    assert.notEqual(app.domain.status, 'FAILED')
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')?.state, 'RELEASED')
    assert.equal(ledger.consumed.provider_attempts, 0)
  })
})

function recordFor(app: Awaited<ReturnType<typeof fullChain>>, ref = 'final-decision'): TrustedCheckpointControlRecord {
  const binding = new CheckpointControlDecisionBridge(app.authorization, async () => undefined).binding(app.request)
  return { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
    issuedAt: NOW, expiresAt: '2026-10-14T01:00:00Z',
    decision: createCheckpointDecision({ decision_id: ref, checkpoint_id: app.request.checkpointId, validation_id: binding.validationId,
      decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id, reason_code: 'RACE_FIXTURE', logical_sequence: 3,
      causal_parent_ref: 'binding-' + sha256Canonical(binding) }) }
}

describe('P1-2 supported authority and commit boundaries', () => {
  for (const change of ['revoke-decision', 'replace-equal-decision', 'reissue-equal-task'] as const) {
    it('rejects ' + change + ' during final async decision query, with unchanged record digest', async () => {
      const app = await fullChain({ policy: 'NOT_REQUIRED' }); const record = recordFor(app)
      const ref = record.decision.decision_id; const records = new Map([[ref, record]])
      const entered = deferred(); const release = deferred(); let n = 0
      const lookup = trustedLookup(records, async () => { if (++n === 2) { entered.resolve(); await release.promise } return record })
      const pending = new CheckpointControlDecisionBridge(app.authorization, lookup, () => new Date(NOW)).apply({ ...app.request, decisionRef: ref })
      await entered.promise
      if (change === 'revoke-decision') records.delete(ref)
      else if (change === 'replace-equal-decision') records.set(ref, structuredClone(record))
      else { const approval = app.approvals.get(app.approvalRef)!; app.approvals.delete(app.approvalRef); app.approvals.set(app.approvalRef, approval) }
      release.resolve()
      assert.equal((await pending).ok, false); assert.equal(n, 2); assertBarrier(app)
    })
  }
  for (const change of ['task', 'equal-human-reissue'] as const) {
    it('rejects ' + change + ' during final human query', async () => {
      const app = await fullChain({ adoption: 'HUMAN_REQUIRED' }); const request = await confirm(app)
      const record = app.humans.get(request.humanConfirmationRef)!
      const entered = deferred(); const release = deferred(); let n = 0
      const lookup = trustedLookup(app.humans, async () => { if (++n === 6) { entered.resolve(); await release.promise } return record })
      const pending = new SemanticReviewControlAdoptionBridge(app.authorization, app.reviews, lookup, () => new Date(NOW)).adopt(request)
      await entered.promise
      if (change === 'task') app.approvals.clear()
      else { app.humans.delete(request.humanConfirmationRef); app.humans.set(request.humanConfirmationRef, record) }
      release.resolve()
      assert.equal((await pending).ok, false); assert.equal(n, 6); assertBarrier(app)
    })
  }
  it('async-only decision source fails closed rather than treating stale JSON as authority', async () => {
    const app = await fullChain({ policy: 'NOT_REQUIRED' }); const record = recordFor(app)
    const outcome = await new CheckpointControlDecisionBridge(app.authorization, async () => record, () => new Date(NOW))
      .apply({ ...app.request, decisionRef: record.decision.decision_id })
    assert.equal(outcome.code, 'AUTHORIZATION_COMMIT_CONSISTENCY_UNSUPPORTED'); assertBarrier(app)
  })
  it('async-only human source fails closed even when the supplied confirmation is valid', async () => {
    const app = await fullChain({ adoption: 'HUMAN_REQUIRED' }); const request = await confirm(app)
    const outcome = await new SemanticReviewControlAdoptionBridge(app.authorization, app.reviews,
      async ref => app.humans.get(ref), () => new Date(NOW)).adopt(request)
    assert.equal(outcome.code, 'AUTHORIZATION_COMMIT_CONSISTENCY_UNSUPPORTED'); assertBarrier(app)
  })
  it('async-only approval source cannot establish a final commit lease', () => {
    assert.throws(() => captureTrustedAuthorization(async () => ({ decision: 'APPROVED' }), 'approval'),
      /AUTHORIZATION_COMMIT_CONSISTENCY_UNSUPPORTED/)
  })
  for (const adoption of ['AUTOMATIC', 'HUMAN_REQUIRED'] as const) {
    it('valid ' + adoption + ' authorizes current PASS without new tools or budget consumption', async () => {
      const app = await fullChain({ adoption }); const request = adoption === 'HUMAN_REQUIRED' ? await confirm(app) : app.request
      const supervisor = await app.budget.getLedgerSnapshot(); const executor = await app.domain.budget.getLedgerSnapshot()
      const outcome = await app.adoption.adopt(request)
      assert.equal(outcome.ok, true); assert.equal(app.checkpoint.status, 'APPROVED'); assert.equal(app.checkpoint.barrier.active, false)
      assert.deepEqual(await app.budget.getLedgerSnapshot(), supervisor); assert.deepEqual(await app.domain.budget.getLedgerSnapshot(), executor)
      assert.deepEqual(app.toolsCalled, { read: 1, later: 0 }); assert.equal(app.executorProvider.calls().length, 2)
    })
  }
  it('revoke after synchronous Checkpoint COMMIT never rolls back the historical approval', async () => {
    const app = await fullChain({ adoption: 'HUMAN_REQUIRED' }); const request = await confirm(app)
    const prepared = await app.adoption.prepareDecision(request); assert.equal(prepared.ok, true)
    const original = app.checkpoint.applyDecision.bind(app.checkpoint)
    app.checkpoint.applyDecision = decision => {
      const committed = original(decision) // Runtime mutates before its first await
      assert.equal(app.checkpoint.status, 'APPROVED'); assert.equal(app.checkpoint.barrier.active, false)
      app.approvals.clear(); app.humans.clear(); app.reviews.revokeReview(app.review)
      return committed
    }
    assert.equal((await app.adoption.applyPrepared(request, prepared.decisionRef!)).ok, true)
    assert.equal(app.checkpoint.status, 'APPROVED')
    assert.equal((await app.adoption.applyPrepared(request, prepared.decisionRef!)).ok, false)
    assert.equal(app.checkpoint.status, 'APPROVED'); assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
  })
  it('competing distinct decisions serialize: exactly one state transition succeeds', async () => {
    const app = await fullChain({ policy: 'NOT_REQUIRED' }); const a = recordFor(app, 'compete-A'); const b = recordFor(app, 'compete-B')
    const lookup = trustedLookup(new Map([[a.decision.decision_id, a], [b.decision.decision_id, b]]))
    const one = new CheckpointControlDecisionBridge(app.authorization, lookup, () => new Date(NOW))
    const two = new CheckpointControlDecisionBridge(app.authorization, lookup, () => new Date(NOW))
    const results = await Promise.all([one.apply({ ...app.request, decisionRef: a.decision.decision_id }), two.apply({ ...app.request, decisionRef: b.decision.decision_id })])
    assert.equal(results.filter(result => result.ok).length, 1); assert.equal(app.checkpoint.status, 'APPROVED')
    assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
  })
  it('identical decisions preserve existing idempotency and trace once', async () => {
    const app = await fullChain(); const prepared = await app.adoption.prepareDecision(app.request); assert.ok(prepared.ok)
    const results = await Promise.all([app.adoption.applyPrepared(app.request, prepared.decisionRef!), app.adoption.applyPrepared(app.request, prepared.decisionRef!)])
    assert.ok(results.every(result => result.ok)); const count = app.domain.trace.read().length
    assert.equal((await app.adoption.applyPrepared(app.request, prepared.decisionRef!)).ok, true)
    assert.equal(app.domain.trace.read().length, count); assert.deepEqual(app.toolsCalled, { read: 1, later: 0 })
  })
  it('independent domain/Checkpoint sources do not share revocation generations', async () => {
    const one = await fullChain(); const two = await fullChain()
    one.approvals.clear()
    assert.equal((await one.adoption.adopt(one.request)).ok, false); assertBarrier(one)
    assert.equal((await two.adoption.adopt(two.request)).ok, true); assert.equal(two.checkpoint.status, 'APPROVED')
    assert.equal((await one.adoption.applyPrepared(two.request, 'fabricated-cross-domain')).ok, false)
  })
  it('reissued equal task approval cannot resurrect a previously issued review opinion', async () => {
    const app = await fullChain(); const record = app.approvals.get(app.approvalRef)!
    app.approvals.clear(); app.approvals.set(app.approvalRef, record)
    assert.equal((await app.adoption.adopt(app.request)).ok, false); assertBarrier(app)
  })
  it('new decision authority cannot resurrect changed Evidence', async () => {
    const app = await fullChain(); const prepared = await app.adoption.prepareDecision(app.request); assert.ok(prepared.ok)
    changeArtifactReference(app)
    assert.equal((await app.adoption.applyPrepared(app.request, prepared.decisionRef!)).ok, false); assertBarrier(app)
  })
  it('new task authorization cannot resurrect an opinion bound to an old ValidationResult', async () => {
    const app = await fullChain({ initialValidatorFailure: true, semantic: 'CONCERNS' })
    const old = app.checkpoint.currentValidationResult!.validation_id
    const validator = new DeterministicEvidenceValidator({ identity: 'revocation-test-revalidate', observe_evidence: ref => ({ content_identity: ref.content_identity, schema_valid: true }) })
    await app.checkpoint.validate(createValidationRequest({ validation_id: 'revocation-new-validation', checkpoint_id: app.request.checkpointId,
      execution_domain_id: app.domain.record.execution_domain_id, handoff_id: app.candidate.handoff.handoff_id,
      handoff_revision: app.candidate.handoff.handoff_revision, handoff_contract_digest: app.candidate.handoff.contract_digest,
      validator_identity: validator.identity, assertions: [...app.checkpoint.contract.acceptance_criteria_ref.checkpoint_criteria,
        ...app.candidate.handoff.acceptance_criteria.map(item => ({ criterion_id: item.id, description: item.description, check: 'SCHEMA_VALID' as const, evidence_type: 'STATE_ASSERTION' as const }))],
      evidence_refs: app.checkpoint.evidence, context_projection: {}, requested_by: app.candidate.handoff.source_agent_id, logical_sequence: 20 }), validator)
    assert.notEqual(app.checkpoint.currentValidationResult!.validation_id, old)
    assert.equal((await app.adoption.adopt(app.request)).ok, false); assertBarrier(app)
  })
  for (const pause of ['remaining', 'reserve'] as const) {
    it('raw domain Runtime rejects revoked authorization during ' + pause + ' with lifecycle still RUNNING', async () => {
      const app = await setup({ noCheckpoint: true }); await app.domain.start()
      const entered = deferred(); const release = deferred()
      if (pause === 'remaining') {
        const original = app.domain.budget.remaining.bind(app.domain.budget)
        app.domain.budget.remaining = async () => { const value = await original(); entered.resolve(); await release.promise; return value }
      } else {
        const original = app.domain.budget.reserve.bind(app.domain.budget)
        app.domain.budget.reserve = async (...args) => { const value = await original(...args); if (args[0].kind === 'MODEL_REQUEST') { entered.resolve(); await release.promise }; return value }
      }
      const session = createScopedModelSession(app.domain.tools, tools => app.router.createModelAdapter(app.router.routeForAgent('executor'), app.domain.runtime.invocationIdentity, tools))
      const guard = app.handoffBridge.createExecutionAuthorizationGuard(app.candidate, app.request.approvalRef, app.domain)
      const run = app.domain.runtime.runTurn({ model: session.model, tools: session.tools, cwd: process.cwd(), maxSteps: 2,
        messages: [{ role: 'user', content: 'offline revocation boundary' }] }, { execution_authorization: guard })
      const rejection = assert.rejects(run)
      await entered.promise; app.approvals.clear(); release.resolve(); await rejection
      assert.equal(app.domain.status, 'RUNNING'); assert.equal(app.provider.calls().length, 0); assert.equal(app.calls.read, 0)
      const ledger = await app.domain.budget.getLedgerSnapshot()
      assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')?.state, 'RELEASED')
      assert.equal(ledger.consumed.provider_attempts, 0); assert.equal(ledger.consumed.input_tokens, 0)
    })
  }
  for (const noUsage of [false, true]) {
    it('already dispatched model revocation retains ' + (noUsage ? 'ESTIMATED' : 'ACTUAL') + ' consumption and prevents returned tools', async () => {
      const app = await setup({ revokeDuringModel: true, noUsage })
      const outcome = await app.bridge.execute(app.request)
      assert.equal(outcome.ok, false); assert.equal(app.provider.calls().length, 1); assert.equal(app.calls.read, 0)
      const ledger = await app.domain.budget.getLedgerSnapshot(); const model = ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!
      assert.equal(model.state, 'COMMITTED'); assert.equal(model.accounting_quality, noUsage ? 'ESTIMATED' : 'ACTUAL')
      if (!noUsage) { assert.equal(model.actual?.input_tokens, 3); assert.equal(model.actual?.output_tokens, 4) }
      assert.equal(outcome.checkpointApproved, false)
      assert.equal((await app.bridge.execute(app.request)).ok, false); assert.equal(app.provider.calls().length, 1)
      assert.ok(app.domain.trace.read().some(event => event.event_type === 'MODEL_REQUESTED'))
    })
  }
  it('revocation during delegated resource authorization prevents the tool body after a sent model', async () => {
    const app = await setup(); const entered = deferred(); const release = deferred()
    const original = FileResourceScope.prototype.authorize
    FileResourceScope.prototype.authorize = async function (...args) {
      const value = await original.apply(this, args)
      if (this === app.domain.resource_scope && app.provider.calls().length) { entered.resolve(); await release.promise }
      return value
    }
    try {
      const execution = app.bridge.execute(app.request); await entered.promise; app.approvals.clear(); release.resolve()
      const outcome = await execution
      assert.equal(outcome.ok, false); assert.equal(app.calls.read, 0); assert.equal(app.provider.calls().length, 1)
      assert.equal(outcome.checkpointApproved, false)
      assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.input_tokens, 3)
    } finally { FileResourceScope.prototype.authorize = original }
  })
})

describe('P1-2 final capability regressions', () => {
  it('an admitted Handoff with an async-only approval source fails closed before a new Runtime request', async () => {
    const app = await setup()
    delete app.approvalLookup.readCurrent
    const validation = await app.handoffBridge.validateExecutionAdmission(app.candidate, app.request.approvalRef, app.domain)
    assert.equal(validation.ok, false)
    if (!validation.ok) assert.equal(validation.code, 'AUTHORIZATION_COMMIT_CONSISTENCY_UNSUPPORTED')
    assert.equal((await app.bridge.execute(app.request)).ok, false)
    assert.equal(app.provider.calls().length, 0); assert.equal(app.calls.read, 0)
  })
  it('Supervisor review authorization revoked during reservation prevents injected Responses fetch and releases unsent budget', async () => {
    const app = await fullChain(); const entered = deferred(); const release = deferred()
    const ledger = await app.budget.getLedgerSnapshot(); const beforeCalls = app.supervisorCalls.length
    const original = app.budget.reserve.bind(app.budget)
    app.budget.reserve = async (...args) => {
      const value = await original(...args)
      if (args[0].kind === 'MODEL_REQUEST') { entered.resolve(); await release.promise }
      return value
    }
    const run = app.reviews.reviewCheckpoint({ ...app.request, supervisorIdentity: { task_id: app.context.run.task_id,
      run_id: app.context.run.run_id, session_id: app.context.run.session_id, agent_id: app.context.identity.agent_id },
      callBudget: { grantId: ledger.grant_id, grantDigest: ledger.grant_digest } })
    await entered.promise; app.approvals.clear(); release.resolve()
    const outcome = await run
    assert.equal(outcome.ok, false); assert.equal(outcome.opinionAdmissible, false)
    assert.equal(app.supervisorCalls.length, beforeCalls); assertBarrier(app)
    const after = await app.budget.getLedgerSnapshot()
    assert.equal(after.consumed.input_tokens, ledger.consumed.input_tokens)
    assert.equal(after.consumed.output_tokens, ledger.consumed.output_tokens)
    const added = after.reservations.filter(item => !ledger.reservations.some(old => old.reservation_id === item.reservation_id))
    assert.equal(added.filter(item => item.operation.kind === 'MODEL_REQUEST').length, 1)
    assert.equal(added.find(item => item.operation.kind === 'MODEL_REQUEST')!.state, 'RELEASED')
  })
  it('source generations isolate individual Checkpoint references within one owner', () => {
    const records = new Map([['checkpoint-A', { binding: 'A' }], ['checkpoint-B', { binding: 'B' }]])
    const source = trustedLookup(records)
    const a = captureTrustedAuthorization(source, 'checkpoint-A'); const b = captureTrustedAuthorization(source, 'checkpoint-B')
    records.delete('checkpoint-A')
    assert.throws(() => a.assertCurrent(), /AUTHORIZATION_CHANGED_OR_REVOKED/)
    assert.doesNotThrow(() => b.assertCurrent())
    records.set('checkpoint-A', { binding: 'A' })
    assert.throws(() => a.assertCurrent(), /AUTHORIZATION_CHANGED_OR_REVOKED/)
  })
  it('rejected revoked control adoption retains earlier Supervisor Usage and real offline Trace', async () => {
    const app = await fullChain(); const before = await app.budget.getLedgerSnapshot()
    app.reviews.revokeReview(app.review)
    assert.equal((await app.adoption.adopt(app.request)).ok, false); assertBarrier(app)
    assert.deepEqual(await app.budget.getLedgerSnapshot(), before)
    assert.equal(before.consumed.input_tokens, 60); assert.equal(before.consumed.output_tokens, 80)
    assert.equal(app.supervisorCalls.length, 2)
    assert.ok(app.domain.trace.read().some(event => event.event_type === 'ERROR_OCCURRED'))
    assert.equal(app.domain.trace.health().incomplete, false)
  })
})

describe('P1-2 physical Provider dispatch boundary', () => {
  for (const timing of ['before-fetch', 'after-fetch-start'] as const) {
    it('orders authorization revocation ' + timing + ' without changing RUNNING lifecycle or retry budgeting', async () => {
      const app = await setup({ noCheckpoint: true }); await app.domain.start(); let sent = 0
      const metadata = app.provider.metadata()
      const provider = createOpenAICompatibleProvider(createProviderConfiguration({ provider_id: metadata.provider_id,
        type: 'openai-compatible', base_url: 'https://offline.invalid/v1', auth_reference: 'env:OFFLINE_REVOCATION_FIXTURE',
        models: [...metadata.models], options: { max_retries: 0 } }), {
        credentialResolver: () => 'OFFLINE_REVOCATION_FIXTURE',
        beforePhysicalAttempt: () => { if (timing === 'before-fetch') app.approvals.clear() },
        fetchImpl: async () => {
          sent++ // physical COMMIT precedes this revocation
          app.approvals.clear()
          return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'offline completion' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }), { status: 200 })
        },
      })
      const registry = new ProviderRegistry(); registry.registerProvider(provider)
      const router = new ExplicitModelRouter(registry, { executor: metadata.models[0].identity })
      const session = createScopedModelSession(app.domain.tools, tools => router.createModelAdapter(router.routeForAgent('executor'), app.domain.runtime.invocationIdentity, tools))
      const guard = app.handoffBridge.createExecutionAuthorizationGuard(app.candidate, app.request.approvalRef, app.domain)
      await assert.rejects(app.domain.runtime.runTurn({ model: session.model, tools: session.tools, cwd: process.cwd(), maxSteps: 1,
        messages: [{ role: 'user', content: 'offline physical authorization' }] }, { execution_authorization: guard }))
      assert.equal(app.domain.status, 'RUNNING'); assert.equal(app.calls.read, 0)
      const ledger = await app.domain.budget.getLedgerSnapshot(); const model = ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!
      if (timing === 'before-fetch') {
        assert.equal(sent, 0); assert.equal(model.state, 'RELEASED'); assert.equal(ledger.consumed.provider_attempts, 0)
      } else {
        assert.equal(sent, 1); assert.equal(model.state, 'COMMITTED'); assert.equal(model.accounting_quality, 'ACTUAL')
        assert.equal(ledger.consumed.input_tokens, 3); assert.equal(ledger.consumed.output_tokens, 4)
        assert.equal(ledger.consumed.provider_attempts, 1)
      }
    })
  }
})
