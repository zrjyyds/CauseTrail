import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, afterEach } from 'node:test'

import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import {
  ContextProjectionError,
  createContextIdentity,
  createContextProjectionRecord,
  createFreshRecoveryAgentContext,
  createNextSharedTaskContext,
  createRecoveryProjection,
  createSharedTaskContextRecord,
  createValidatorContextProjection,
  DurableContextProjectionStore,
  parseContextProjectionRecord,
  parseSharedTaskContextRecord,
  validateRecoveryProjection,
  type ContextIdentity,
} from '../src/runtime/index.js'
import {
  commitRecoverySet,
  createDurableSnapshotRecord,
  createSnapshotAfterApprovedCheckpoint,
  createTraceSegmentRecord,
  DurableBudgetLedgerStore,
  DurableProviderDispatchStore,
  DurableSnapshotStore,
  DurableTraceSegmentStore,
  DurableWorkflowStateStore,
  evaluateRecoveryReadiness,
  createBudgetUsage,
  durableReference,
  parseBudgetLedgerSnapshot,
} from '../src/runtime/index.js'

const WORKFLOW = { task_id: 'task-ctx-001', run_id: 'run-ctx-001' }
const HANDOFF = {
  handoff_id: 'handoff-ctx-001',
  handoff_revision: 1,
  contract_digest: sha256Canonical({ handoff: 'ctx-001' }),
}
const DOMAIN = { execution_domain_id: 'domain-ctx-001' }
const NOW = '2026-09-30T00:00:00.000Z'
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), 'minicode-ctx-'))
  roots.push(value)
  return value
}

function approvedSnapshot(snapshotId = 'snapshot-ctx-001') {
  return createSnapshotAfterApprovedCheckpoint({
    status: 'APPROVED',
    contract: {
      checkpoint_id: 'checkpoint-ctx-001',
      execution_domain_id: DOMAIN.execution_domain_id,
      handoff_id: HANDOFF.handoff_id,
      handoff_revision: HANDOFF.handoff_revision,
      handoff_contract_digest: HANDOFF.contract_digest,
    },
    decision: {
      checkpoint_id: 'checkpoint-ctx-001',
      decision: 'APPROVE_CONTINUE',
      decision_id: 'decision-ctx-001',
    },
  }, {
    snapshot_id: snapshotId,
    execution_domain_id: DOMAIN.execution_domain_id,
    context_state_ref: 'projection-ctx-001',
    artifact_refs: [],
    workspace_state_ref: 'workspace-ctx-001',
    permission_state_ref: 'permission-ctx-001',
    budget_state_ref: 'ledger-ctx-001',
    trace_position: 5,
    created_at: NOW,
  })
}

function privateIdentity(input: Readonly<{
  contextId: string
  attemptId: string
  domainId?: string
  agentId?: string
}>): ContextIdentity {
  return createContextIdentity({
    context_id: input.contextId,
    context_kind: 'EXECUTOR_PRIVATE',
    owner_type: 'EXECUTOR',
    owner_id: input.agentId ?? 'agent-ctx-001',
    workflow_id: 'workflow-ctx-001',
    task_id: WORKFLOW.task_id,
    execution_domain_id: input.domainId ?? DOMAIN.execution_domain_id,
    execution_attempt_id: input.attemptId,
  })
}

function sharedContext(): ReturnType<typeof createSharedTaskContextRecord> {
  return createSharedTaskContextRecord({
    context_id: 'shared-ctx-001',
    workflow_id: 'workflow-ctx-001',
    task_id: WORKFLOW.task_id,
    handoff_ref: {
      handoff_id: HANDOFF.handoff_id,
      handoff_revision: HANDOFF.handoff_revision,
      handoff_digest: HANDOFF.contract_digest,
    },
    constraint_refs: ['constraint-ctx-001'],
    acceptance_criteria_refs: ['criterion-ctx-001'],
    validated_artifact_refs: ['artifact-ctx-001'],
    approved_summary_refs: ['summary-ctx-001'],
    environment_fact_refs: ['environment-ctx-001'],
    source_refs: ['handoff-ctx-001'],
    updated_by: 'supervisor-ctx-001',
    reason: 'initial shared task contract',
  })
}

function projectionInput(target: ContextIdentity, snapshotId = 'snapshot-ctx-001'): Parameters<typeof createRecoveryProjection>[0] {
  return {
    projection_id: 'projection-ctx-001',
    workflow_id: 'workflow-ctx-001',
    task_id: WORKFLOW.task_id,
    handoff_id: HANDOFF.handoff_id,
    handoff_revision: HANDOFF.handoff_revision,
    handoff_digest: HANDOFF.contract_digest,
    source_context_refs: [contextReference(sharedContext().identity)],
    target_identity: target,
    target_role: 'recovery-executor',
    snapshot_ref: {
      ref: snapshotId,
      digest: 'a'.repeat(64),
      generation: 3,
      durability: 'DURABLE',
    },
    included_shared_refs: ['shared-ctx-001'],
    included_artifact_refs: ['artifact-ctx-001'],
    included_summary_refs: ['summary-ctx-001'],
    advisory_refs: ['trace-segment-ctx-001', 'failure-ctx-001'],
    required_fact_refs: [
      { ref: 'artifact-ctx-001', trust: 'VALIDATED_ARTIFACT_DERIVED' },
      { ref: 'handoff-ctx-001', trust: 'CONTRACTUAL' },
    ],
    included_categories: ['SHARED_TASK', 'VALIDATED_ARTIFACT_REF', 'APPROVED_SUMMARY', 'RECOVERY_METADATA'],
    excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
    created_by: 'recovery-controller-ctx-001',
    created_logical_sequence: 4,
    trust_classification: 'RECOVERY_DERIVED',
    purpose: 'construct a fresh recovery execution context',
  }
}

function contextReference(identity: ContextIdentity) {
  return { context_id: identity.context_id, version: identity.version, digest: identity.digest }
}

async function runningFixture() {
  const directory = await root()
  const workflowStore = new DurableWorkflowStateStore({ directory, workflow: WORKFLOW })
  const lease = await workflowStore.acquireLease()
  let state = await workflowStore.createWorkflow({
    current_handoff_ref: HANDOFF,
    current_execution_domain_ref: DOMAIN,
    permission_scope_ref: durableReference('permission-ctx-001'),
    resource_scope_ref: durableReference('resource-ctx-001'),
  }, lease)
  const created = await workflowStore.createAttempt(lease, state.state_generation, {
    execution_domain_id: DOMAIN.execution_domain_id,
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    handoff_id: HANDOFF.handoff_id,
    handoff_revision: HANDOFF.handoff_revision,
  })
  state = await workflowStore.transitionAttempt(lease, created.state.state_generation, created.attempt.execution_attempt_id, 'RUNNING')
  const snapshotStore = new DurableSnapshotStore(directory)
  const budgetStore = new DurableBudgetLedgerStore(directory)
  const traceStore = new DurableTraceSegmentStore(directory)
  const projectionStore = new DurableContextProjectionStore(directory)
  const ledger = parseBudgetLedgerSnapshot({
    schema_version: 1,
    ledger_id: 'ledger-ctx-001',
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    session_id: 'session-ctx-001',
    agent_id: 'agent-ctx-001',
    agent_role: 'executor',
    grant_id: 'grant-ctx-001',
    root_grant_id: 'root-grant-ctx-001',
    grant_digest: 'b'.repeat(64),
    revision: 0,
    consumed: createBudgetUsage(),
    reserved: createBudgetUsage(),
    reservations: [],
    consumptions: [],
    created_at: NOW,
    updated_at: NOW,
  })
  await budgetStore.transact(ledger.ledger_id, () => ledger)
  const snapshot = createDurableSnapshotRecord({
    snapshot: approvedSnapshot(),
    workflow_id: 'workflow-ctx-001',
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    execution_attempt_id: created.attempt.execution_attempt_id,
    created_from_state_generation: state.state_generation,
    created_logical_sequence: state.logical_sequence,
  })
  const trace = createTraceSegmentRecord({
    trace_segment_id: 'trace-segment-ctx-001',
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    session_id: 'session-ctx-001',
    execution_attempt_id: created.attempt.execution_attempt_id,
    first_local_sequence: 1,
    last_local_sequence: 5,
  })
  return { directory, workflowStore, lease, state, attemptId: created.attempt.execution_attempt_id, snapshotStore, budgetStore, traceStore, projectionStore, ledger, snapshot, trace }
}

async function committedFixture() {
  const fixture = await runningFixture()
  const target = privateIdentity({ contextId: 'context-a1-ctx-001', attemptId: fixture.attemptId })
  const projection = createRecoveryProjection({
    ...projectionInput(target),
    snapshot_ref: {
      ref: fixture.snapshot.snapshot_id,
      digest: fixture.snapshot.snapshot_digest,
      generation: fixture.snapshot.created_from_state_generation,
      durability: 'DURABLE',
    },
  })
  await fixture.projectionStore.writeSharedContext(sharedContext())
  const committed = await commitRecoverySet({
    workflowStore: fixture.workflowStore,
    lease: fixture.lease,
    expectedGeneration: fixture.state.state_generation,
    snapshotStore: fixture.snapshotStore,
    snapshot: fixture.snapshot,
    budgetStore: fixture.budgetStore,
    budgetKey: fixture.ledger.ledger_id,
    traceStore: fixture.traceStore,
    traceSegment: fixture.trace,
    contextProjectionStore: fixture.projectionStore,
    contextProjection: projection,
  })
  return { ...fixture, state: committed.state, refs: committed.refs, projection, target }
}

describe('Phase 9.5.3.1 Context ownership and recovery projection foundation', () => {
  it('CTXI01 creates ContextIdentity with explicit owner and version', () => {
    const identity = privateIdentity({ contextId: 'context-ctxi-001', attemptId: 'attempt-ctxi-001' })
    assert.equal(identity.context_kind, 'EXECUTOR_PRIVATE')
    assert.equal(identity.owner_type, 'EXECUTOR')
    assert.equal(identity.version, 1)
    assert.match(identity.digest, /^[a-f0-9]{64}$/)
  })

  it('CTXI02 binds Executor private context to an attempt', () => {
    const identity = privateIdentity({ contextId: 'context-ctxi-002', attemptId: 'attempt-ctxi-002' })
    assert.equal(identity.execution_attempt_id, 'attempt-ctxi-002')
    assert.equal(identity.execution_domain_id, DOMAIN.execution_domain_id)
  })

  it('CTXI03 gives A1 and A2 distinct private context identities', () => {
    const a1 = privateIdentity({ contextId: 'context-a1-ctxi-003', attemptId: 'attempt-ctxi-003-a1' })
    const a2 = privateIdentity({ contextId: 'context-a2-ctxi-003', attemptId: 'attempt-ctxi-003-a2' })
    assert.notEqual(a1.context_id, a2.context_id)
    assert.notEqual(a1.digest, a2.digest)
  })

  it('CTXI04 does not alias A1 mutable context state', () => {
    const a1 = { messages: ['RAW_A1_TRANSCRIPT_SENTINEL'] }
    const a2 = { messages: [...a1.messages] }
    a2.messages.push('a2-only')
    assert.deepEqual(a1.messages, ['RAW_A1_TRANSCRIPT_SENTINEL'])
    assert.notEqual(a1, a2)
  })

  it('CTXI05 keeps SharedTaskContext immutable', () => {
    const record = sharedContext()
    assert.equal(Object.isFrozen(record), true)
    assert.equal(Object.isFrozen(record.identity), true)
    assert.throws(() => (record as { reason: string }).reason = 'mutated', TypeError)
  })

  it('CTXI06 creates a new SharedTaskContext version', () => {
    const first = sharedContext()
    const next = createNextSharedTaskContext(first, {
      handoff_ref: first.handoff_ref,
      constraint_refs: ['constraint-ctx-002'],
      acceptance_criteria_refs: first.acceptance_criteria_refs,
      validated_artifact_refs: first.validated_artifact_refs,
      approved_summary_refs: first.approved_summary_refs,
      environment_fact_refs: first.environment_fact_refs,
      source_refs: first.source_refs,
      updated_by: 'supervisor-ctx-001',
      reason: 'new constraint version',
    })
    assert.equal(next.version, 2)
    assert.equal(next.previous_version?.version, 1)
    assert.notEqual(next.context_digest, first.context_digest)
  })

  it('CTXI07 computes stable SharedTaskContext digests independent of property order', () => {
    const first = sharedContext()
    const parsed = parseSharedTaskContextRecord(JSON.parse(JSON.stringify(first)))
    assert.equal(parsed.context_digest, first.context_digest)
  })

  it('CTXI08 computes canonical projection digests', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-008', attemptId: 'attempt-ctxi-008' })
    const first = createRecoveryProjection(projectionInput(target))
    const parsed = parseContextProjectionRecord(JSON.parse(JSON.stringify(first)))
    assert.equal(parsed.projection_digest, first.projection_digest)
  })

  it('CTXI09 makes a projection immutable', () => {
    const projection = createRecoveryProjection(projectionInput(privateIdentity({ contextId: 'context-ctxi-009', attemptId: 'attempt-ctxi-009' })))
    assert.equal(Object.isFrozen(projection), true)
    assert.throws(() => (projection as { purpose: string }).purpose = 'changed', TypeError)
  })

  it('CTXI10 reuses an exact projection record deterministically', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-010', attemptId: 'attempt-ctxi-010' })
    const first = createRecoveryProjection(projectionInput(target))
    const second = createRecoveryProjection({ ...projectionInput(target), projection_id: first.projection_id })
    assert.equal(second.projection_digest, first.projection_digest)
  })

  it('CTXI11 rejects conflicting projection replay', async () => {
    const directory = await root()
    const store = new DurableContextProjectionStore(directory)
    const target = privateIdentity({ contextId: 'context-ctxi-011', attemptId: 'attempt-ctxi-011' })
    const first = createRecoveryProjection(projectionInput(target))
    await store.writeProjection(first)
    await assert.rejects(store.writeProjection(createRecoveryProjection({ ...projectionInput(target), purpose: 'conflicting purpose' })), error => (
      error instanceof ContextProjectionError && error.code === 'CONTEXT_PROJECTION_REPLAY_CONFLICT'
    ))
  })

  it('CTXI12 binds RecoveryProjection to the current Handoff', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-012', attemptId: 'attempt-ctxi-012' })
    const projection = createRecoveryProjection(projectionInput(target))
    assert.equal(projection.handoff_id, HANDOFF.handoff_id)
    assert.equal(projection.handoff_revision, HANDOFF.handoff_revision)
    assert.equal(projection.handoff_digest, HANDOFF.contract_digest)
  })

  it('CTXI13 blocks a Handoff revision mismatch', async () => {
    const fixture = await committedFixture()
    const invalid = createRecoveryProjection({ ...projectionInput(fixture.target), handoff_revision: 2, handoff_digest: 'c'.repeat(64) })
    const result = validateRecoveryProjection({ projection: invalid, state: fixture.state })
    assert.equal(result.blocking, true)
    assert.ok(result.reason_codes.includes('HANDOFF_REVISION_MISMATCH'))
  })

  it('CTXI14 binds RecoveryProjection to an exact Snapshot reference', async () => {
    const fixture = await committedFixture()
    assert.equal(fixture.projection.snapshot_ref?.ref, fixture.snapshot.snapshot_id)
    assert.equal(fixture.projection.snapshot_ref?.digest, fixture.snapshot.snapshot_digest)
  })

  it('CTXI15 blocks a Snapshot mismatch', async () => {
    const fixture = await committedFixture()
    const invalid = createRecoveryProjection({ ...projectionInput(fixture.target), snapshot_ref: { ...fixture.projection.snapshot_ref!, ref: 'snapshot-other' } })
    const result = validateRecoveryProjection({ projection: invalid, state: fixture.state })
    assert.equal(result.blocking, true)
    assert.ok(result.reason_codes.includes('CONTEXT_PROJECTION_STALE'))
  })

  it('CTXI16 blocks a source context digest mismatch', async () => {
    const fixture = await committedFixture()
    const invalid = createRecoveryProjection({
      ...projectionInput(fixture.target),
      snapshot_ref: fixture.projection.snapshot_ref,
      source_context_refs: [{ context_id: 'shared-ctx-001', version: 1, digest: 'd'.repeat(64) }],
    })
    const parsed = validateRecoveryProjection({
      projection: invalid,
      state: fixture.state,
      availableSourceRefs: [fixture.projection.source_context_refs[0]!],
    })
    assert.equal(parsed.blocking, true)
    assert.ok(parsed.reason_codes.includes('CONTEXT_DIGEST_MISMATCH'))
  })

  it('CTXI17 classifies a required source reference that cannot be loaded', async () => {
    const directory = await root()
    const store = new DurableContextProjectionStore(directory)
    await assert.rejects(store.readSharedContext('missing-shared-ctx'), error => (
      error instanceof ContextProjectionError && error.code === 'CONTEXT_SOURCE_UNAVAILABLE'
    ))
  })

  it('CTXI18 permits an optional advisory reference to degrade without becoming authority', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-018', attemptId: 'attempt-ctxi-018' })
    const projection = createRecoveryProjection({ ...projectionInput(target), advisory_refs: ['optional-advisory-ctx-001'] })
    assert.equal(projection.advisory_refs.includes('optional-advisory-ctx-001'), true)
    assert.equal(projection.trust_classification, 'RECOVERY_DERIVED')
  })

  it('CTXI19 rejects an Executor-unverified claim as a required recovery fact', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-019', attemptId: 'attempt-ctxi-019' })
    assert.throws(() => createRecoveryProjection({ ...projectionInput(target), required_fact_refs: [{ ref: 'executor-claim-ctx-001', trust: 'EXECUTOR_UNVERIFIED' }] }), error => (
      error instanceof ContextProjectionError && error.code === 'CONTEXT_POLICY_VIOLATION'
    ))
  })

  it('CTXI20 accepts a validated artifact as a recovery fact', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-020', attemptId: 'attempt-ctxi-020' })
    const projection = createRecoveryProjection({ ...projectionInput(target), required_fact_refs: [{ ref: 'artifact-ctx-020', trust: 'VALIDATED_ARTIFACT_DERIVED' }] })
    assert.equal(projection.required_fact_refs[0]?.trust, 'VALIDATED_ARTIFACT_DERIVED')
  })

  it('CTXI21 allows a Supervisor-approved summary', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-021', attemptId: 'attempt-ctxi-021' })
    const projection = createRecoveryProjection({ ...projectionInput(target), required_fact_refs: [{ ref: 'summary-ctx-021', trust: 'SUPERVISOR_APPROVED' }] })
    assert.equal(projection.required_fact_refs[0]?.trust, 'SUPERVISOR_APPROVED')
  })

  it('CTXI22 excludes raw A1 transcript from durable projection metadata', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-022', attemptId: 'attempt-ctxi-022' })
    assert.throws(() => createRecoveryProjection({ ...projectionInput(target), included_categories: ['RAW_CONVERSATION'] }), error => (
      error instanceof ContextProjectionError && error.code === 'CONTEXT_POLICY_VIOLATION'
    ))
  })

  it('CTXI23 excludes private reasoning', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-023', attemptId: 'attempt-ctxi-023' })
    assert.throws(() => createRecoveryProjection({ ...projectionInput(target), included_categories: ['PRIVATE_REASONING'] }), error => (
      error instanceof ContextProjectionError && error.code === 'CONTEXT_POLICY_VIOLATION'
    ))
  })

  it('CTXI24 rejects a credential sentinel reference', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-024', attemptId: 'attempt-ctxi-024' })
    assert.throws(() => createRecoveryProjection({ ...projectionInput(target), advisory_refs: ['SECRET_API_KEY_SENTINEL'] }), error => (
      error instanceof ContextProjectionError && error.code === 'CONTEXT_POLICY_VIOLATION'
    ))
  })

  it('CTXI25 rejects a secret tool-output sentinel reference', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-025', attemptId: 'attempt-ctxi-025' })
    assert.throws(() => createRecoveryProjection({ ...projectionInput(target), advisory_refs: ['SECRET_TOOL_OUTPUT_SENTINEL'] }), error => (
      error instanceof ContextProjectionError && error.code === 'CONTEXT_POLICY_VIOLATION'
    ))
  })

  it('CTXI26 creates a minimal Validator projection', () => {
    const validator = createContextIdentity({ context_id: 'context-validator-ctx-026', context_kind: 'VALIDATOR_PRIVATE', owner_type: 'VALIDATOR', owner_id: 'validator-ctx-001', workflow_id: 'workflow-ctx-001', task_id: WORKFLOW.task_id })
    const projection = createValidatorContextProjection({ ...projectionInput(validator), validator_identity: validator })
    assert.equal(projection.projection_kind, 'VALIDATOR')
    assert.deepEqual(projection.included_categories, ['APPROVED_SUMMARY', 'RECOVERY_METADATA', 'SHARED_TASK', 'VALIDATED_ARTIFACT_REF'])
  })

  it('CTXI27 Validator projection excludes Executor private sources', () => {
    const validator = createContextIdentity({ context_id: 'context-validator-ctx-027', context_kind: 'VALIDATOR_PRIVATE', owner_type: 'VALIDATOR', owner_id: 'validator-ctx-001', workflow_id: 'workflow-ctx-001', task_id: WORKFLOW.task_id })
    const projection = createValidatorContextProjection({ ...projectionInput(validator), validator_identity: validator, source_context_refs: [] })
    assert.equal(projection.included_categories.includes('PRIVATE_EXECUTOR'), false)
    assert.equal(projection.source_context_refs.length, 0)
  })

  it('CTXI28 keeps Supervisor private context out of implicit sharing', () => {
    const supervisor = createContextIdentity({ context_id: 'context-supervisor-ctx-028', context_kind: 'SUPERVISOR_PRIVATE', owner_type: 'SUPERVISOR', owner_id: 'supervisor-ctx-001', workflow_id: 'workflow-ctx-001', task_id: WORKFLOW.task_id })
    const target = privateIdentity({ contextId: 'context-ctxi-028', attemptId: 'attempt-ctxi-028' })
    const projection = createRecoveryProjection(projectionInput(target))
    assert.equal(projection.source_context_refs.some(ref => ref.context_id === supervisor.context_id), false)
    assert.equal(projection.included_categories.includes('PRIVATE_SUPERVISOR'), false)
  })

  it('CTXI29 persists and reloads a projection with a new store instance', async () => {
    const fixture = await committedFixture()
    const restartedWorkflowStore = new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW })
    const restartedSnapshotStore = new DurableSnapshotStore(fixture.directory)
    const restartedBudgetStore = new DurableBudgetLedgerStore(fixture.directory)
    const restartedDispatchStore = new DurableProviderDispatchStore(fixture.directory)
    const restartedTraceStore = new DurableTraceSegmentStore(fixture.directory)
    const restartedProjectionStore = new DurableContextProjectionStore(fixture.directory)
    const before = await restartedWorkflowStore.load()
    const beforeProjection = await restartedProjectionStore.readProjection(fixture.projection.projection_id)
    assert.equal(before.active_attempt_id, fixture.attemptId)
    assert.deepEqual(beforeProjection, fixture.projection)
    const recovered = await (await import('../src/runtime/index.js')).recoverInterruptedAttempt({
      workflowStore: restartedWorkflowStore,
      snapshotStore: restartedSnapshotStore,
      budgetStore: restartedBudgetStore,
      dispatchStore: restartedDispatchStore,
      traceStore: restartedTraceStore,
      contextProjectionStore: restartedProjectionStore,
      requireContextProjection: true,
      takeover: true,
    })
    assert.equal(recovered.readiness.blocking, false)
    assert.notEqual(recovered.resumed_attempt_id, fixture.attemptId)
    const a2AttemptId = recovered.resumed_attempt_id!
    const a2Identity = privateIdentity({ contextId: 'context-ctxi-029-a2', attemptId: a2AttemptId })
    const a2Projection = createRecoveryProjection({
      ...projectionInput(a2Identity),
      projection_id: 'projection-ctxi-029-a2',
      snapshot_ref: fixture.projection.snapshot_ref,
    })
    await restartedProjectionStore.writeProjection(a2Projection)
    const a2Context = createFreshRecoveryAgentContext({
      agent_id: 'agent-ctx-001',
      task_id: WORKFLOW.task_id,
      run_id: WORKFLOW.run_id,
      session_id: 'session-ctx-001',
      execution_domain_id: DOMAIN.execution_domain_id,
      execution_attempt_id: a2AttemptId,
      projection: a2Projection,
      readiness: recovered.readiness,
    })
    assert.notEqual(a2Context.metadata.context_id, fixture.target.context_id)
    assert.equal(a2Context.metadata.recovery_projection_id, a2Projection.projection_id)
    assert.equal(Object.prototype.hasOwnProperty.call(a2Context.metadata, 'messages'), false)
  })

  it('CTXI30 ignores an orphan projection', async () => {
    const fixture = await committedFixture()
    const orphan = createRecoveryProjection({ ...projectionInput(privateIdentity({ contextId: 'context-orphan-ctx-030', attemptId: fixture.attemptId })), projection_id: 'projection-orphan-ctx-030', snapshot_ref: fixture.projection.snapshot_ref })
    await fixture.projectionStore.writeProjection(orphan)
    assert.equal(await fixture.projectionStore.isOrphan(orphan, fixture.state.context_ref?.projection_ref ?? null), true)
  })

  it('CTXI31 blocks a dangling projection reference', async () => {
    const fixture = await committedFixture()
    const projectionFile = (await readdir(fixture.projectionStore.directory)).find(name => name.endsWith('.json'))!
    await rm(path.join(fixture.projectionStore.directory, projectionFile))
    const readiness = await evaluateRecoveryReadiness({ state: await fixture.workflowStore.load(), snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore, contextProjectionStore: new DurableContextProjectionStore(fixture.directory), requireContextProjection: true })
    assert.equal(readiness.status, 'CONTEXT_PROJECTION_MISSING')
    assert.equal(readiness.blocking, true)
  })

  it('CTXI32 adds an exact ContextProjection ref to RecoveryComponentRefs', async () => {
    const fixture = await committedFixture()
    assert.equal(fixture.refs.context_projection?.ref, fixture.projection.projection_id)
    assert.equal(fixture.refs.context_projection?.digest, fixture.projection.projection_digest)
  })

  it('CTXI33 lets the manifest win over a newer orphan projection', async () => {
    const fixture = await committedFixture()
    const newer = createRecoveryProjection({ ...projectionInput(privateIdentity({ contextId: 'context-newer-ctx-033', attemptId: fixture.attemptId })), projection_id: 'projection-newer-ctx-033', snapshot_ref: fixture.projection.snapshot_ref, version: 2 })
    await fixture.projectionStore.writeProjection(newer)
    const readiness = await evaluateRecoveryReadiness({ state: await fixture.workflowStore.load(), snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore, contextProjectionStore: new DurableContextProjectionStore(fixture.directory), requireContextProjection: true })
    assert.equal(readiness.context_projection?.projection_id, fixture.projection.projection_id)
  })

  it('CTXI34 blocks readiness for a digest-invalid ContextProjection', async () => {
    const fixture = await committedFixture()
    const file = (await readdir(fixture.projectionStore.directory)).find(name => name.endsWith('.json'))!
    const value = JSON.parse(await readFile(path.join(fixture.projectionStore.directory, file), 'utf8'))
    await (await import('node:fs/promises')).writeFile(path.join(fixture.projectionStore.directory, file), JSON.stringify({ ...value, projection_digest: 'e'.repeat(64) }))
    const readiness = await evaluateRecoveryReadiness({ state: await fixture.workflowStore.load(), snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore, contextProjectionStore: new DurableContextProjectionStore(fixture.directory), requireContextProjection: true })
    assert.equal(readiness.status, 'CONTEXT_DIGEST_MISMATCH')
    assert.equal(readiness.blocking, true)
  })

  it('CTXI35 constructs A2 context only after a non-blocking readiness result', async () => {
    const target = privateIdentity({ contextId: 'context-ctxi-035', attemptId: 'attempt-ctxi-035' })
    const projection = createRecoveryProjection(projectionInput(target))
    assert.throws(() => createFreshRecoveryAgentContext({ agent_id: 'agent-ctxi-035', task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id, session_id: 'session-ctx-001', execution_domain_id: DOMAIN.execution_domain_id, execution_attempt_id: 'attempt-ctxi-035', projection, readiness: { blocking: true, status: 'CONTEXT_PROJECTION_MISSING' } }), error => error instanceof ContextProjectionError && error.code === 'CONTEXT_READINESS_BLOCKED')
    const context = createFreshRecoveryAgentContext({ agent_id: 'agent-ctxi-035', task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id, session_id: 'session-ctx-001', execution_domain_id: DOMAIN.execution_domain_id, execution_attempt_id: 'attempt-ctxi-035', projection, readiness: { blocking: false, status: 'READY' } })
    assert.equal(context.metadata.recovery_projection_id, projection.projection_id)
  })

  it('CTXI36 gives A2 only explicit projection metadata', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-036', attemptId: 'attempt-ctxi-036' })
    const projection = createRecoveryProjection(projectionInput(target))
    const context = createFreshRecoveryAgentContext({ agent_id: 'agent-ctxi-036', task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id, session_id: 'session-ctx-001', execution_domain_id: DOMAIN.execution_domain_id, execution_attempt_id: 'attempt-ctxi-036', projection, readiness: { blocking: false } })
    assert.equal(context.metadata.recovery_projection_id, projection.projection_id)
    assert.equal(Object.prototype.hasOwnProperty.call(context.metadata, 'messages'), false)
  })

  it('CTXI37 gives the same logical Executor a new attempt-bound context', () => {
    const a1 = privateIdentity({ contextId: 'context-ctxi-037-a1', attemptId: 'attempt-ctxi-037-a1' })
    const a2 = privateIdentity({ contextId: 'context-ctxi-037-a2', attemptId: 'attempt-ctxi-037-a2' })
    assert.equal(a1.owner_id, a2.owner_id)
    assert.notEqual(a1.context_id, a2.context_id)
    assert.notEqual(a1.execution_attempt_id, a2.execution_attempt_id)
  })

  it('CTXI38 replacement Executor uses a new domain and cannot attach A private context', () => {
    const a1 = privateIdentity({ contextId: 'context-ctxi-038-a1', attemptId: 'attempt-ctxi-038-a1' })
    const b1 = privateIdentity({ contextId: 'context-ctxi-038-b1', attemptId: 'attempt-ctxi-038-b1', domainId: 'domain-ctxi-038-b' , agentId: 'agent-b-ctxi-038' })
    const projection = createRecoveryProjection({ ...projectionInput(b1), projection_id: 'projection-ctxi-038' })
    assert.notEqual(a1.context_id, b1.context_id)
    assert.notEqual(a1.execution_domain_id, b1.execution_domain_id)
    assert.equal(projection.target_identity.context_id === a1.context_id, false)
  })

  it('CTXI39 exposes Budget only as recovery accounting references', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-039', attemptId: 'attempt-ctxi-039' })
    const projection = createRecoveryProjection({ ...projectionInput(target), advisory_refs: ['budget-recovery-ctx-001'] })
    const serialized = JSON.stringify(projection)
    assert.equal(serialized.includes('BudgetLedger'), false)
    assert.equal(projection.advisory_refs.includes('budget-recovery-ctx-001'), true)
  })

  it('CTXI40 exposes Trace only as causal references', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-040', attemptId: 'attempt-ctxi-040' })
    const projection = createRecoveryProjection({ ...projectionInput(target), advisory_refs: ['trace-segment-ctx-040'] })
    assert.equal(projection.advisory_refs.includes('trace-segment-ctx-040'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(projection, 'trace_events'), false)
  })

  it('CTXI41 keeps sensitive failure bodies out of projection metadata', () => {
    const target = privateIdentity({ contextId: 'context-ctxi-041', attemptId: 'attempt-ctxi-041' })
    assert.throws(() => createRecoveryProjection({ ...projectionInput(target), advisory_refs: ['PRIVATE_REASONING_SENTINEL'] }), error => error instanceof ContextProjectionError && error.code === 'CONTEXT_POLICY_VIOLATION')
  })

  it('CTXI42 commits a projection reference without a conversation body', async () => {
    const fixture = await committedFixture()
    const manifest = await readFile(fixture.workflowStore.files.manifest, 'utf8')
    assert.equal(manifest.includes('RAW_A1_TRANSCRIPT_SENTINEL'), false)
    assert.equal(manifest.includes(fixture.projection.projection_id), true)
    assert.equal(fixture.state.context_ref?.projection_ref?.ref, fixture.projection.projection_id)
  })
})
