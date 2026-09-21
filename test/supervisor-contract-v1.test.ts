import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'

import {
  ArtifactRefSchema,
  BudgetAllocationLedgerStateSchema,
  BudgetGrantSchema,
  IDENTITY_OWNERSHIP,
  IntegrationFailureSchema,
  IntegrationStateSchema,
  ReviewDecisionSchema,
  ReviewRequestSchema,
  RevisionRequestSchema,
  RunIdentitySchema,
  RuntimeEventEnvelopeSchema,
  admitBudgetGrant,
  aggregateBudgetUsage,
  budgetAllocationForLimits,
  canCreateIdentityField,
  classifyIntegrationFailure,
  classifyReviewRequestReplay,
  createBudgetGrantStorageKey,
  createBudgetRootStorageKey,
  createEmptyBudgetAllocationLedger,
  createReviewIdempotencyKey,
  digestReviewRequest,
  isExecutionStateTransitionAllowed,
  isReviewStateTransitionAllowed,
  isRunMutationAllowed,
  isSealStateTransitionAllowed,
  validateArtifactObservation,
  validateBudgetAllocationLedgerConsistency,
  validateBudgetUsage,
  validateBudgetGrantLineage,
  validateDerivedBudgetGrant,
  validateReviewDecisionCorrelation,
  validateReviewRequestContext,
  type ArtifactRef,
  type BudgetGrant,
  type BudgetUsage,
  type ReviewDecision,
  type ReviewRequest,
  type StoredReviewOperation,
} from '../src/integration/supervisor-contract-v1/index.js'

const fixtureRoot = new URL('./fixtures/supervisor-contract-v1/', import.meta.url)

async function loadFixture<T = unknown>(name: string): Promise<T> {
  const raw = await readFile(new URL(`${name}.json`, fixtureRoot), 'utf8')
  return JSON.parse(raw) as T
}

describe('MiniCode-Supervisor Integration Contract V1', () => {
  it('keeps a deterministic 17-file golden corpus and validates positive fixtures', async () => {
    const names = (await readdir(fixtureRoot))
      .filter(name => name.endsWith('.json'))
      .sort()

    assert.deepEqual(names, [
      'approved_decision.json',
      'budget_exhausted.json',
      'duplicate_review_request.json',
      'final_validation_revise_decision.json',
      'hash_mismatch.json',
      'malformed_schema.json',
      'revise_decision.json',
      'sealed_child_revision_request.json',
      'stale_revision.json',
      'transport_failure.json',
      'unknown_run.json',
      'valid_artifact_ref.json',
      'valid_budget_grant.json',
      'valid_identity.json',
      'valid_review_request.json',
      'valid_revision_request.json',
      'valid_runtime_event.json',
    ])

    RunIdentitySchema.parse(await loadFixture('valid_identity'))
    ArtifactRefSchema.parse(await loadFixture('valid_artifact_ref'))
    BudgetGrantSchema.parse(await loadFixture('valid_budget_grant'))
    ReviewRequestSchema.parse(await loadFixture('valid_review_request'))
    ReviewDecisionSchema.parse(await loadFixture('approved_decision'))
    ReviewDecisionSchema.parse(await loadFixture('revise_decision'))
    ReviewDecisionSchema.parse(
      await loadFixture('final_validation_revise_decision'),
    )
    RevisionRequestSchema.parse(await loadFixture('valid_revision_request'))
    RevisionRequestSchema.parse(
      await loadFixture('sealed_child_revision_request'),
    )
    IntegrationFailureSchema.parse(await loadFixture('transport_failure'))
    IntegrationFailureSchema.parse(await loadFixture('budget_exhausted'))
    RuntimeEventEnvelopeSchema.parse(await loadFixture('valid_runtime_event'))
  })

  it('rejects a breaking or malformed schema version', async () => {
    const fixture = await loadFixture<Record<string, unknown>>('malformed_schema')
    const result = ReviewRequestSchema.safeParse(fixture)
    assert.equal(result.success, false)
    assert.equal(ReviewRequestSchema.safeParse({
      ...fixture,
      schema_version: 'minicode-supervisor-integration/v1',
    }).success, true)
  })

  it('rejects missing required fields', async () => {
    const fixture = await loadFixture<Record<string, unknown>>('valid_review_request')
    delete fixture.task_id
    const result = ReviewRequestSchema.safeParse(fixture)
    assert.equal(result.success, false)
  })

  it('rejects unknown enum values', async () => {
    const fixture = await loadFixture<Record<string, unknown>>('approved_decision')
    fixture.decision = 'MAYBE'
    const result = ReviewDecisionSchema.safeParse(fixture)
    assert.equal(result.success, false)
  })

  it('freezes one creator for every shared identity field', () => {
    assert.deepEqual(Object.keys(IDENTITY_OWNERSHIP).sort(), [
      'agent_id',
      'agent_role',
      'parent_run_id',
      'review_id',
      'run_id',
      'session_id',
      'task_id',
    ])
    assert.equal(
      canCreateIdentityField('task_id', 'SUPERVISOR_CONTRACT_ADMISSION'),
      true,
    )
    assert.equal(canCreateIdentityField('task_id', 'MINICODE_RUNTIME'), false)
    assert.equal(canCreateIdentityField('run_id', 'MINICODE_RUNTIME'), true)
    assert.equal(canCreateIdentityField('run_id', 'SUPERVISOR_REVIEW'), false)
    assert.equal(canCreateIdentityField('review_id', 'SUPERVISOR_REVIEW'), true)
  })

  it('deduplicates review retries across a serialized restart record', async () => {
    const fixture = await loadFixture<{
      first: unknown
      retry: unknown
    }>('duplicate_review_request')
    const first = ReviewRequestSchema.parse(fixture.first) as ReviewRequest
    const retry = ReviewRequestSchema.parse(fixture.retry) as ReviewRequest

    assert.equal(
      first.idempotency_key,
      createReviewIdempotencyKey(
        first.task_id,
        first.run_id,
        first.revision_no,
        first.review_stage,
      ),
    )
    const initial = classifyReviewRequestReplay(undefined, first)
    assert.equal(initial.kind, 'NEW')

    const persisted = JSON.parse(JSON.stringify({
      idempotency_key: first.idempotency_key,
      request_digest: digestReviewRequest(first),
      review_id: 'review-phase9-001',
    })) as StoredReviewOperation
    const duplicate = classifyReviewRequestReplay(persisted, retry)
    assert.deepEqual(duplicate, {
      kind: 'DUPLICATE',
      request_digest: persisted.request_digest,
      review_id: 'review-phase9-001',
    })

    const changed = {
      ...retry,
      candidate_digest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    }
    assert.equal(classifyReviewRequestReplay(persisted, changed).kind, 'COLLISION')

    const forgedKey = {
      ...retry,
      idempotency_key: 'review-v1/forged',
    }
    assert.equal(ReviewRequestSchema.safeParse(forgedKey).success, false)
    assert.equal(
      classifyReviewRequestReplay(persisted, forgedKey).kind,
      'INVALID',
    )
  })

  it('rejects unknown runs and stale revisions without changing schema validity', async () => {
    const knownContext = {
      known_task_ids: new Set(['task-phase9-001']),
      known_run_ids: new Set(['run-phase9-001']),
      current_revision_by_run: new Map([['run-phase9-001', 1]]),
    }
    const unknown = ReviewRequestSchema.parse(
      await loadFixture('unknown_run'),
    ) as ReviewRequest
    const stale = ReviewRequestSchema.parse(
      await loadFixture('stale_revision'),
    ) as ReviewRequest

    assert.deepEqual(
      validateReviewRequestContext(unknown, knownContext),
      ['UNKNOWN_RUN'],
    )
    assert.deepEqual(
      validateReviewRequestContext(stale, knownContext),
      ['STALE_REVISION'],
    )
  })

  it('validates artifact hash metadata and portable relative paths', async () => {
    const fixture = await loadFixture<{
      artifact_ref: unknown
      observed: {
        sha256: string
        size_bytes: number
        media_type: string
      }
    }>('hash_mismatch')
    const reference = ArtifactRefSchema.parse(
      fixture.artifact_ref,
    ) as ArtifactRef

    assert.deepEqual(validateArtifactObservation(reference, {
      sha256: reference.sha256,
      size_bytes: reference.size_bytes,
      media_type: reference.media_type,
    }), [])
    assert.deepEqual(
      validateArtifactObservation(reference, fixture.observed),
      ['HASH_MISMATCH'],
    )

    assert.equal(ArtifactRefSchema.safeParse({
      ...reference,
      relative_path: '../outside.txt',
    }).success, false)
    assert.equal(ArtifactRefSchema.safeParse({
      ...reference,
      relative_path: 'C:\\machine-specific\\output.txt',
    }).success, false)
    assert.equal(ArtifactRefSchema.safeParse({
      ...reference,
      relative_path: 'artifacts/NUL/report.json',
    }).success, false)
    assert.equal(ArtifactRefSchema.safeParse({
      ...reference,
      relative_path: 'artifacts/report.json:stream',
    }).success, false)
  })

  it('keeps execution, review, and seal states orthogonal', () => {
    const completedButPending = IntegrationStateSchema.parse({
      execution_state: 'COMPLETED',
      review_state: 'PENDING',
      seal_state: 'UNSEALED',
    })
    const approvedButUnsealed = IntegrationStateSchema.parse({
      execution_state: 'COMPLETED',
      review_state: 'APPROVED',
      seal_state: 'UNSEALED',
    })

    assert.equal(completedButPending.review_state, 'PENDING')
    assert.equal(approvedButUnsealed.seal_state, 'UNSEALED')
    assert.equal(IntegrationStateSchema.safeParse({
      execution_state: 'RUNNING',
      review_state: 'PENDING',
      seal_state: 'SEALED',
    }).success, false)
    assert.equal(IntegrationStateSchema.safeParse({
      execution_state: 'COMPLETED',
      review_state: 'APPROVED',
      seal_state: 'SEALED',
    }).success, true)
    assert.equal(
      isExecutionStateTransitionAllowed('COMPLETED', 'RUNNING'),
      false,
    )
    assert.equal(
      isExecutionStateTransitionAllowed('COMPLETED', 'RUNNING', 'REVISION'),
      true,
    )
    assert.equal(isReviewStateTransitionAllowed('REVIEWING', 'APPROVED'), true)
    assert.equal(isSealStateTransitionAllowed('SEALED', 'UNSEALED'), false)
    assert.equal(isRunMutationAllowed('SEALED', 'APPEND_RUNTIME_EVENT'), false)
    assert.equal(isRunMutationAllowed('SEALED', 'CREATE_CHILD_RUN'), true)
  })

  it('enforces same-run revision versus final or sealed child continuation', async () => {
    const revision = RevisionRequestSchema.parse(
      await loadFixture('valid_revision_request'),
    )
    assert.equal(revision.continuation_mode, 'CONTINUE_CURRENT_RUN')

    const sealedSameRun = {
      ...revision,
      source_seal_state: 'SEALED',
      parent_seal_digest:
        '4444444444444444444444444444444444444444444444444444444444444444',
    }
    assert.equal(RevisionRequestSchema.safeParse(sealedSameRun).success, false)
    assert.equal(RevisionRequestSchema.safeParse({
      ...sealedSameRun,
      continuation_mode: 'CREATE_CHILD_RUN',
    }).success, true)

    assert.equal(RevisionRequestSchema.safeParse({
      ...revision,
      source_review_stage: 'FINAL_VALIDATION',
    }).success, false)
    assert.equal(RevisionRequestSchema.safeParse({
      ...revision,
      source_review_stage: 'FINAL_VALIDATION',
      continuation_mode: 'CREATE_CHILD_RUN',
    }).success, true)
  })

  it('classifies transport failure without converting it to task failure', async () => {
    const transport = IntegrationFailureSchema.parse(
      await loadFixture('transport_failure'),
    )
    const exhausted = IntegrationFailureSchema.parse(
      await loadFixture('budget_exhausted'),
    )

    assert.deepEqual(classifyIntegrationFailure(transport.kind), {
      execution_effect: 'UNCHANGED',
      review_effect: 'UNCHANGED',
      task_outcome: 'UNCHANGED',
    })
    assert.deepEqual(classifyIntegrationFailure(exhausted.kind), {
      execution_effect: 'BLOCKED',
      review_effect: 'UNCHANGED',
      task_outcome: 'UNCHANGED',
    })
  })

  it('accounts provider retry, router fallback, and agent retry in one grant', async () => {
    const grant = BudgetGrantSchema.parse(
      await loadFixture('valid_budget_grant'),
    ) as BudgetGrant
    const emptyLedger = createEmptyBudgetAllocationLedger()
    const invalidInitial = {
      ...grant,
      grant_id: 'grant-schema-invalid-001',
      root_grant_id: 'root-grant-schema-invalid-001',
      root_limits: {
        ...grant.root_limits,
        max_turns: 1,
      },
      limits: {
        ...grant.limits,
        max_turns: 999,
      },
    }
    assert.equal(BudgetGrantSchema.safeParse(invalidInitial).success, false)
    const invalidAdmission = admitBudgetGrant(emptyLedger, invalidInitial)
    assert.equal(invalidAdmission.kind, 'REJECTED')
    if (invalidAdmission.kind !== 'REJECTED') {
      assert.fail('schema-invalid root grant accepted')
    }
    assert.deepEqual(invalidAdmission.errors, ['INVALID_BUDGET_GRANT'])

    const rootAdmission = admitBudgetGrant(
      emptyLedger,
      grant,
    )
    assert.equal(rootAdmission.kind, 'ACCEPTED')
    if (rootAdmission.kind !== 'ACCEPTED') assert.fail('root grant rejected')
    assert.equal(rootAdmission.expected_state_revision, null)
    assert.equal(rootAdmission.lineage_revision, 0)
    const rehydratedLedger = BudgetAllocationLedgerStateSchema.parse(
      JSON.parse(JSON.stringify(rootAdmission.state)),
    )
    assert.deepEqual(
      validateBudgetAllocationLedgerConsistency(rehydratedLedger),
      [],
    )
    assert.equal(
      admitBudgetGrant(rehydratedLedger, grant).kind,
      'DUPLICATE',
    )
    const partialLedger = {
      ...rehydratedLedger,
      lineages: {},
      run_root_bindings: {},
    }
    assert.equal(
      BudgetAllocationLedgerStateSchema.safeParse(partialLedger).success,
      true,
    )
    assert.equal(
      validateBudgetAllocationLedgerConsistency(partialLedger).length > 0,
      true,
    )
    const partialReplay = admitBudgetGrant(partialLedger, grant)
    assert.deepEqual(partialReplay, {
      kind: 'REJECTED',
      errors: ['INVALID_BUDGET_LEDGER_STATE'],
    })

    const resetRoot: BudgetGrant = {
      ...grant,
      grant_id: 'grant-reset-001',
      root_grant_id: 'root-grant-reset-001',
      deadline: '2026-09-20T04:00:00.000Z',
      root_limits: {
        ...grant.root_limits,
        max_turns: 999,
      },
    }
    assert.equal(BudgetGrantSchema.safeParse(resetRoot).success, true)
    assert.deepEqual(validateBudgetGrantLineage([resetRoot]), [])
    const resetAdmission = admitBudgetGrant(rehydratedLedger, resetRoot)
    assert.equal(resetAdmission.kind, 'REJECTED')
    if (resetAdmission.kind !== 'REJECTED') assert.fail('root reset accepted')
    assert.equal(
      resetAdmission.errors.includes('RUN_ALREADY_BOUND_TO_ROOT'),
      true,
    )

    const attempts: BudgetUsage[] = [
      {
        turns: 1,
        tool_calls: 2,
        input_tokens: 3000,
        output_tokens: 1000,
        cost_amount_micros: 100000,
        provider_attempts: 2,
        agent_attempts: 1,
        revisions: 0,
      },
      {
        turns: 1,
        tool_calls: 1,
        input_tokens: 3000,
        output_tokens: 1000,
        cost_amount_micros: 160000,
        provider_attempts: 3,
        agent_attempts: 1,
        revisions: 0,
      },
    ]
    const total = aggregateBudgetUsage(attempts)
    const errors = validateBudgetUsage(
      grant,
      total,
      new Date('2026-09-20T01:30:00.000Z'),
    )

    assert.equal(total.provider_attempts, 5)
    assert.equal(errors.includes('MAX_PROVIDER_ATTEMPTS_EXCEEDED'), true)
    assert.equal(errors.includes('MAX_COST_EXCEEDED'), true)

    const child: BudgetGrant = {
      ...grant,
      grant_id: 'grant-revision-001',
      parent_grant_id: grant.grant_id,
      parent_usage_ack_id: 'usage-ack-initial-001',
      allocation_sequence: 1,
      scope: 'REVISION_EXECUTION',
      revision_no: 1,
      issued_at: '2026-09-20T01:31:00.000Z',
      deadline: '2026-09-20T01:50:00.000Z',
      allocated_before: budgetAllocationForLimits(grant),
      limits: {
        max_turns: 4,
        max_tool_calls: 8,
        max_input_tokens: 5000,
        max_output_tokens: 2000,
        max_provider_attempts: 2,
        max_agent_attempts: 1,
        max_revisions: 1,
        max_cost: {
          currency: 'USD',
          amount_micros: 100000,
        },
      },
    }
    assert.equal(BudgetGrantSchema.safeParse(child).success, true)
    assert.deepEqual(validateDerivedBudgetGrant(grant, child), [])
    assert.equal(BudgetGrantSchema.safeParse({
      ...child,
      parent_usage_ack_id: undefined,
    }).success, false)

    const sibling: BudgetGrant = {
      ...child,
      grant_id: 'grant-revision-sibling-001',
    }
    assert.deepEqual(validateDerivedBudgetGrant(grant, sibling), [])
    assert.equal(
      validateBudgetGrantLineage([grant, child, sibling]).includes(
        'DUPLICATE_ALLOCATION_SEQUENCE',
      ),
      true,
    )
    const childAdmission = admitBudgetGrant(rehydratedLedger, child)
    assert.equal(childAdmission.kind, 'ACCEPTED')
    if (childAdmission.kind !== 'ACCEPTED') assert.fail('child grant rejected')
    assert.equal(childAdmission.expected_state_revision, 0)
    assert.equal(childAdmission.lineage_revision, 1)
    const siblingAdmission = admitBudgetGrant(childAdmission.state, sibling)
    assert.equal(siblingAdmission.kind, 'REJECTED')
    if (siblingAdmission.kind !== 'REJECTED') {
      assert.fail('concurrent sibling accepted')
    }
    assert.deepEqual(siblingAdmission.errors, ['STALE_ALLOCATION_HEAD'])
    assert.equal(validateDerivedBudgetGrant(grant, {
      ...child,
      deadline: '2026-09-20T03:00:00.000Z',
    }).includes('DEADLINE_EXTENSION'), true)
    assert.equal(validateDerivedBudgetGrant(grant, {
      ...child,
      root_limits: {
        ...child.root_limits,
        max_turns: 17,
      },
    }).includes('ROOT_LIMITS_MISMATCH'), true)
    assert.equal(validateDerivedBudgetGrant(grant, {
      ...child,
      scope: 'SEALED_CHILD_EXECUTION',
    }).includes('CHILD_RUN_REQUIRED'), true)

    const sealedChild: BudgetGrant = {
      ...child,
      grant_id: 'grant-sealed-child-001',
      parent_grant_id: child.grant_id,
      parent_usage_ack_id: 'usage-ack-revision-001',
      allocation_sequence: 2,
      run_id: 'run-phase9-child-001',
      scope: 'SEALED_CHILD_EXECUTION',
      revision_no: 0,
      issued_at: '2026-09-20T01:40:00.000Z',
      deadline: '2026-09-20T01:45:00.000Z',
      allocated_before: aggregateBudgetUsage([
        child.allocated_before,
        budgetAllocationForLimits(child),
      ]),
      limits: {
        max_turns: 2,
        max_tool_calls: 4,
        max_input_tokens: 2000,
        max_output_tokens: 1000,
        max_provider_attempts: 1,
        max_agent_attempts: 1,
        max_revisions: 1,
        max_cost: {
          currency: 'USD',
          amount_micros: 50000,
        },
      },
    }
    assert.equal(BudgetGrantSchema.safeParse(sealedChild).success, true)
    assert.deepEqual(validateDerivedBudgetGrant(child, sealedChild), [])
    const sealedChildAdmission = admitBudgetGrant(
      childAdmission.state,
      sealedChild,
    )
    assert.equal(sealedChildAdmission.kind, 'ACCEPTED')
    if (sealedChildAdmission.kind !== 'ACCEPTED') {
      assert.fail('sealed child grant rejected')
    }
    const childRootReset = {
      ...resetRoot,
      grant_id: 'grant-child-reset-001',
      root_grant_id: 'root-grant-child-reset-001',
      run_id: sealedChild.run_id,
    }
    assert.equal(BudgetGrantSchema.safeParse(childRootReset).success, true)
    const childResetAdmission = admitBudgetGrant(
      sealedChildAdmission.state,
      childRootReset,
    )
    assert.equal(childResetAdmission.kind, 'REJECTED')
    if (childResetAdmission.kind !== 'REJECTED') {
      assert.fail('sealed child run was re-rooted')
    }
    assert.equal(
      childResetAdmission.errors.includes('RUN_ALREADY_BOUND_TO_ROOT'),
      true,
    )

    const oldRunReuse: BudgetGrant = {
      ...sealedChild,
      grant_id: 'grant-old-run-reuse-001',
      parent_grant_id: sealedChild.grant_id,
      parent_usage_ack_id: 'usage-ack-sealed-child-001',
      allocation_sequence: 3,
      run_id: grant.run_id,
      issued_at: '2026-09-20T01:42:00.000Z',
      deadline: '2026-09-20T01:44:00.000Z',
      allocated_before: aggregateBudgetUsage([
        sealedChild.allocated_before,
        budgetAllocationForLimits(sealedChild),
      ]),
      limits: {
        max_turns: 1,
        max_tool_calls: 2,
        max_input_tokens: 1000,
        max_output_tokens: 500,
        max_provider_attempts: 1,
        max_agent_attempts: 0,
        max_revisions: 0,
        max_cost: {
          currency: 'USD',
          amount_micros: 25000,
        },
      },
    }
    assert.equal(BudgetGrantSchema.safeParse(oldRunReuse).success, true)
    assert.deepEqual(
      validateDerivedBudgetGrant(sealedChild, oldRunReuse),
      [],
    )
    const oldRunAdmission = admitBudgetGrant(
      sealedChildAdmission.state,
      oldRunReuse,
    )
    assert.equal(oldRunAdmission.kind, 'REJECTED')
    if (oldRunAdmission.kind !== 'REJECTED') {
      assert.fail('sealed-child allocation reused an old run')
    }
    assert.deepEqual(oldRunAdmission.errors, ['CHILD_RUN_ALREADY_BOUND'])

    const rootKey = createBudgetRootStorageKey(
      grant.task_id,
      grant.root_grant_id,
    )
    const oldRunGrantKey = createBudgetGrantStorageKey(
      oldRunReuse.task_id,
      oldRunReuse.grant_id,
    )
    const rehydratedOldRunReuse = {
      ...sealedChildAdmission.state,
      lineages: {
        ...sealedChildAdmission.state.lineages,
        [rootKey]: {
          ...sealedChildAdmission.state.lineages[rootKey]!,
          head_grant_id: oldRunReuse.grant_id,
          state_revision: oldRunReuse.allocation_sequence,
        },
      },
      grants: {
        ...sealedChildAdmission.state.grants,
        [oldRunGrantKey]: oldRunReuse,
      },
    }
    assert.equal(
      BudgetAllocationLedgerStateSchema.safeParse(rehydratedOldRunReuse).success,
      true,
    )
    assert.equal(
      validateBudgetGrantLineage([
        grant,
        child,
        sealedChild,
        oldRunReuse,
      ]).includes('CHILD_RUN_REUSED'),
      true,
    )
    assert.equal(
      validateBudgetAllocationLedgerConsistency(
        rehydratedOldRunReuse,
      ).includes('INVALID_ROOT_LINEAGE'),
      true,
    )
    assert.deepEqual(admitBudgetGrant(
      rehydratedOldRunReuse,
      oldRunReuse,
    ), {
      kind: 'REJECTED',
      errors: ['INVALID_BUDGET_LEDGER_STATE'],
    })
  })

  it('allows only selected integration events to become evidence candidates', async () => {
    const event = RuntimeEventEnvelopeSchema.parse(
      await loadFixture('valid_runtime_event'),
    )
    assert.equal(event.evidence_candidate, true)

    const internalAccountingEvent = {
      ...event,
      event_type: 'budget.acknowledged',
    }
    assert.equal(
      RuntimeEventEnvelopeSchema.safeParse(internalAccountingEvent).success,
      false,
    )
    assert.equal(RuntimeEventEnvelopeSchema.safeParse({
      ...internalAccountingEvent,
      evidence_candidate: false,
      artifact_refs: [],
    }).success, true)
  })

  it('correlates ReviewDecision to the exact request identity', async () => {
    const request = ReviewRequestSchema.parse(
      await loadFixture('valid_review_request'),
    ) as ReviewRequest
    const decision = ReviewDecisionSchema.parse(
      await loadFixture('approved_decision'),
    ) as ReviewDecision

    assert.deepEqual(validateReviewDecisionCorrelation(request, decision), [])
    assert.deepEqual(validateReviewDecisionCorrelation(request, {
      ...decision,
      run_id: 'run-other-001',
    }), ['MISMATCH_RUN_ID'])
    assert.equal(ReviewDecisionSchema.safeParse({
      ...decision,
      idempotency_key: 'review-v1/forged',
    }).success, false)
  })
})
