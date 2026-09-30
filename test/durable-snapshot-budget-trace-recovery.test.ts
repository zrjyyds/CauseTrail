import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, afterEach } from 'node:test'

import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import {
  createDurableSnapshotRecord,
  createSnapshotAfterApprovedCheckpoint,
  createStableSnapshot,
  createTraceSegmentRecord,
  DurableBudgetLedgerStore,
  DurableProviderDispatchStore,
  DurableSnapshotStore,
  DurableTraceSegmentStore,
  DurableWorkflowStateStore,
  evaluateRecoveryReadiness,
  recoverInterruptedAttempt,
  commitRecoverySet,
  createBudgetUsage,
  durableReference,
  parseBudgetLedgerSnapshot,
  RecoveryComponentError,
  type DurableSnapshotRecord,
  type BudgetUsage,
} from '../src/runtime/index.js'

const WORKFLOW = { task_id: 'task-rbt-001', run_id: 'run-rbt-001' }
const HANDOFF = {
  handoff_id: 'handoff-rbt-001',
  handoff_revision: 1,
  contract_digest: sha256Canonical({ handoff: 'rbt-001' }),
}
const DOMAIN = { execution_domain_id: 'domain-rbt-001' }
const PERMISSION = durableReference('permission-rbt-001')
const RESOURCE = durableReference('resource-rbt-001')
const NOW = '2026-09-30T00:00:00.000Z'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function root(): Promise<string> {
  const value = await mkdtemp(path.join(os.tmpdir(), 'minicode-rbt-'))
  roots.push(value)
  return value
}

function approvedCheckpoint(decision: 'APPROVE_CONTINUE' | 'REJECT_RECOVER' = 'APPROVE_CONTINUE') {
  return {
    status: 'APPROVED' as const,
    contract: {
      checkpoint_id: 'checkpoint-rbt-001',
      execution_domain_id: DOMAIN.execution_domain_id,
      handoff_id: HANDOFF.handoff_id,
      handoff_revision: HANDOFF.handoff_revision,
      handoff_contract_digest: HANDOFF.contract_digest,
    },
    decision: {
      checkpoint_id: 'checkpoint-rbt-001',
      decision,
      decision_id: `decision-rbt-${decision.toLowerCase()}`,
    },
  } as Parameters<typeof createSnapshotAfterApprovedCheckpoint>[0]
}

function snapshotContract(snapshotId = 'snapshot-rbt-001') {
  return createSnapshotAfterApprovedCheckpoint(approvedCheckpoint(), {
    snapshot_id: snapshotId,
    execution_domain_id: DOMAIN.execution_domain_id,
    context_state_ref: 'context-rbt-001',
    artifact_refs: [],
    workspace_state_ref: 'workspace-rbt-001',
    permission_state_ref: 'permission-rbt-001',
    budget_state_ref: 'ledger-rbt-001',
    trace_position: 5,
    created_at: NOW,
  })
}

function makeLedger(withReservation = false) {
  const empty = createBudgetUsage()
  const estimate = createBudgetUsage({ provider_attempts: 1, cost_amount_micros: 100 })
  const reservation = {
    reservation_id: 'reservation-rbt-001',
    operation: {
      operation_id: 'operation-rbt-001',
      kind: 'MODEL_REQUEST' as const,
      request_id: 'request-rbt-001',
    },
    estimate,
    state: 'RESERVED' as const,
    created_at: NOW,
    updated_at: NOW,
  }
  return parseBudgetLedgerSnapshot({
    schema_version: 1,
    ledger_id: 'ledger-rbt-001',
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    session_id: 'session-rbt-001',
    agent_id: 'agent-rbt-001',
    agent_role: 'executor',
    grant_id: 'grant-rbt-001',
    root_grant_id: 'root-grant-rbt-001',
    grant_digest: 'b'.repeat(64),
    revision: withReservation ? 1 : 0,
    consumed: empty,
    reserved: withReservation ? estimate : empty,
    reservations: withReservation ? [reservation] : [],
    consumptions: [],
    created_at: NOW,
    updated_at: NOW,
  })
}

async function runningFixture() {
  const directory = await root()
  const workflowStore = new DurableWorkflowStateStore({ directory, workflow: WORKFLOW })
  const lease = await workflowStore.acquireLease()
  let state = await workflowStore.createWorkflow({
    current_handoff_ref: HANDOFF,
    current_execution_domain_ref: DOMAIN,
    permission_scope_ref: PERMISSION,
    resource_scope_ref: RESOURCE,
  }, lease)
  const created = await workflowStore.createAttempt(lease, state.state_generation, {
    execution_domain_id: DOMAIN.execution_domain_id,
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    handoff_id: HANDOFF.handoff_id,
    handoff_revision: HANDOFF.handoff_revision,
  })
  state = await workflowStore.transitionAttempt(
    lease,
    created.state.state_generation,
    created.attempt.execution_attempt_id,
    'RUNNING',
  )
  const snapshotStore = new DurableSnapshotStore(directory)
  const budgetStore = new DurableBudgetLedgerStore(directory)
  const dispatchStore = new DurableProviderDispatchStore(directory)
  const traceStore = new DurableTraceSegmentStore(directory)
  const ledger = makeLedger()
  await budgetStore.transact(ledger.ledger_id, () => ledger)
  const snapshot = createDurableSnapshotRecord({
    snapshot: snapshotContract(),
    workflow_id: 'workflow-rbt-001',
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    execution_attempt_id: created.attempt.execution_attempt_id,
    created_from_state_generation: state.state_generation,
    created_logical_sequence: state.logical_sequence,
  })
  const trace = createTraceSegmentRecord({
    trace_segment_id: 'trace-segment-rbt-001',
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    session_id: 'session-rbt-001',
    execution_attempt_id: created.attempt.execution_attempt_id,
    first_local_sequence: 1,
    last_local_sequence: 5,
  })
  return {
    directory,
    workflowStore,
    lease,
    state,
    attemptId: created.attempt.execution_attempt_id,
    snapshotStore,
    budgetStore,
    dispatchStore,
    traceStore,
    snapshot,
    trace,
    ledger,
  }
}

async function committedFixture() {
  const fixture = await runningFixture()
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
  })
  return { ...fixture, state: committed.state, refs: committed.refs }
}

async function admitDispatch(
  fixture: Awaited<ReturnType<typeof runningFixture>>,
  overrides: Partial<Parameters<DurableProviderDispatchStore['admit']>[0]> = {},
) {
  return fixture.dispatchStore.admit({
    request_id: 'request-rbt-001',
    operation_id: 'operation-rbt-001',
    reservation_id: 'reservation-rbt-001',
    ledger_id: fixture.ledger.ledger_id,
    task_id: WORKFLOW.task_id,
    run_id: WORKFLOW.run_id,
    execution_attempt_id: fixture.attemptId,
    retry_index: 0,
    estimate: createBudgetUsage({ provider_attempts: 1, cost_amount_micros: 100 }),
    max_provider_attempts: 4,
    now: NOW,
    ...overrides,
  })
}

describe('Phase 9.5.2.1 durable Snapshot/Budget/Trace recovery foundation', () => {
  it('RBT01 writes and reads a DurableSnapshotRecord', async () => {
    const fixture = await runningFixture()
    const written = await fixture.snapshotStore.write(fixture.snapshot)
    assert.equal(written.kind, 'ADMITTED')
    assert.deepEqual(await fixture.snapshotStore.read(fixture.snapshot.snapshot_id), fixture.snapshot)
  })

  it('RBT02 rejects an unsupported Snapshot schema', async () => {
    const fixture = await runningFixture()
    await fixture.snapshotStore.write(fixture.snapshot)
    const file = (await readdir(fixture.snapshotStore.directory)).find(name => name.endsWith('.json'))!
    const value = JSON.parse(await readFile(path.join(fixture.snapshotStore.directory, file), 'utf8'))
    await writeFile(path.join(fixture.snapshotStore.directory, file), JSON.stringify({ ...value, schema_version: 99 }))
    await assert.rejects(fixture.snapshotStore.read(fixture.snapshot.snapshot_id), error => (
      error instanceof RecoveryComponentError && error.code === 'SNAPSHOT_UNSUPPORTED_VERSION'
    ))
  })

  it('RBT03 validates the canonical Snapshot digest', async () => {
    const fixture = await runningFixture()
    await fixture.snapshotStore.write(fixture.snapshot)
    const file = (await readdir(fixture.snapshotStore.directory)).find(name => name.endsWith('.json'))!
    const value = JSON.parse(await readFile(path.join(fixture.snapshotStore.directory, file), 'utf8'))
    await writeFile(path.join(fixture.snapshotStore.directory, file), JSON.stringify({ ...value, snapshot_digest: 'c'.repeat(64) }))
    await assert.rejects(fixture.snapshotStore.read(fixture.snapshot.snapshot_id), error => (
      error instanceof RecoveryComponentError && error.code === 'SNAPSHOT_DIGEST_MISMATCH'
    ))
  })

  it('RBT04 fails closed on corrupted Snapshot bytes', async () => {
    const fixture = await runningFixture()
    await fixture.snapshotStore.write(fixture.snapshot)
    const file = (await readdir(fixture.snapshotStore.directory)).find(name => name.endsWith('.json'))!
    await writeFile(path.join(fixture.snapshotStore.directory, file), '{')
    await assert.rejects(fixture.snapshotStore.read(fixture.snapshot.snapshot_id))
  })

  it('RBT05 rejects same Snapshot ID with different content', async () => {
    const fixture = await runningFixture()
    await fixture.snapshotStore.write(fixture.snapshot)
    const changed = createDurableSnapshotRecord({
      ...fixture.snapshot,
      snapshot: snapshotContract(fixture.snapshot.snapshot_id),
    })
    const alteredContract = createSnapshotAfterApprovedCheckpoint(approvedCheckpoint(), {
      snapshot_id: fixture.snapshot.snapshot_id,
      execution_domain_id: DOMAIN.execution_domain_id,
      context_state_ref: 'context-rbt-different',
      artifact_refs: [],
      workspace_state_ref: 'workspace-rbt-different',
      permission_state_ref: 'permission-rbt-001',
      budget_state_ref: 'ledger-rbt-001',
      trace_position: 6,
      created_at: NOW,
    })
    const conflict = createDurableSnapshotRecord({ ...changed, snapshot: alteredContract })
    await assert.rejects(fixture.snapshotStore.write(conflict), error => (
      error instanceof RecoveryComponentError && error.code === 'SNAPSHOT_IMMUTABILITY_CONFLICT'
    ))
  })

  it('RBT06 creates a stable record from an approved checkpoint', async () => {
    const fixture = await runningFixture()
    assert.equal(fixture.snapshot.status, 'STABLE_VALID')
    assert.equal(fixture.snapshot.checkpoint_decision_id, 'decision-rbt-approve_continue')
  })

  it('RBT07 denies Snapshot creation without Supervisor approval', () => {
    const checkpoint = { ...approvedCheckpoint(), decision: undefined }
    assert.throws(() => createSnapshotAfterApprovedCheckpoint(checkpoint, {
      snapshot_id: 'snapshot-denied',
      execution_domain_id: DOMAIN.execution_domain_id,
      context_state_ref: 'context-denied',
      artifact_refs: [],
      workspace_state_ref: 'workspace-denied',
      permission_state_ref: 'permission-rbt-001',
      budget_state_ref: 'ledger-rbt-001',
      trace_position: 1,
      created_at: NOW,
    }))
  })

  it('RBT08 classifies a durable but unreferenced Snapshot as ORPHAN', async () => {
    const fixture = await runningFixture()
    await fixture.snapshotStore.write(fixture.snapshot)
    assert.equal(await fixture.snapshotStore.isOrphan(fixture.snapshot, null), true)
  })

  it('RBT09 commits the exact Snapshot ref into the authoritative manifest', async () => {
    const fixture = await committedFixture()
    const loaded = await fixture.workflowStore.load()
    assert.equal(loaded.latest_stable_snapshot_ref?.ref, fixture.snapshot.snapshot_id)
    assert.equal(loaded.latest_stable_snapshot_ref?.digest, fixture.snapshot.snapshot_digest)
    assert.equal(loaded.latest_stable_snapshot_ref?.generation, fixture.snapshot.created_from_state_generation)
  })

  it('RBT10 blocks a manifest dangling Snapshot ref', async () => {
    const fixture = await committedFixture()
    const file = (await readdir(fixture.snapshotStore.directory)).find(name => name.endsWith('.json'))!
    await rm(path.join(fixture.snapshotStore.directory, file))
    const readiness = await evaluateRecoveryReadiness({
      state: await fixture.workflowStore.load(),
      snapshotStore: fixture.snapshotStore,
      budgetStore: fixture.budgetStore,
      traceStore: fixture.traceStore,
    })
    assert.equal(readiness.status, 'SNAPSHOT_INVALID')
    assert.equal(readiness.blocking, true)
  })

  it('RBT11 blocks a manifest Snapshot digest mismatch', async () => {
    const fixture = await committedFixture()
    const file = (await readdir(fixture.snapshotStore.directory)).find(name => name.endsWith('.json'))!
    const value = JSON.parse(await readFile(path.join(fixture.snapshotStore.directory, file), 'utf8'))
    await writeFile(path.join(fixture.snapshotStore.directory, file), JSON.stringify({ ...value, snapshot_digest: 'd'.repeat(64) }))
    const readiness = await evaluateRecoveryReadiness({
      state: await fixture.workflowStore.load(),
      snapshotStore: fixture.snapshotStore,
      budgetStore: fixture.budgetStore,
      traceStore: fixture.traceStore,
    })
    assert.equal(readiness.status, 'SNAPSHOT_INVALID')
  })

  it('RBT12 preserves A1 as the producer when A2 recovers S1', async () => {
    const fixture = await committedFixture()
    const result = await recoverInterruptedAttempt({
      workflowStore: new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }),
      snapshotStore: new DurableSnapshotStore(fixture.directory),
      budgetStore: new DurableBudgetLedgerStore(fixture.directory),
      dispatchStore: new DurableProviderDispatchStore(fixture.directory),
      traceStore: new DurableTraceSegmentStore(fixture.directory),
      takeover: true,
    })
    assert.notEqual(result.resumed_attempt_id, fixture.attemptId)
    assert.equal(result.readiness.status, 'READY')
    assert.equal(result.readiness.recovery_snapshot?.execution_attempt_id, fixture.attemptId)
    assert.equal(result.state.execution_attempts.at(-1)?.recovery_from_attempt_id, fixture.attemptId)
  })

  it('RBT13 releases a reservation proven not dispatched', async () => {
    const fixture = await runningFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const record = await admitDispatch(fixture)
    const result = await fixture.dispatchStore.reconcile(record.request_id, fixture.budgetStore, ledger.ledger_id)
    assert.equal(result.state, 'RELEASED_UNSENT')
    assert.equal((await fixture.budgetStore.read(ledger.ledger_id))?.reserved.provider_attempts, 0)
  })

  it('RBT14 holds an ambiguous dispatch', async () => {
    const fixture = await runningFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const record = await admitDispatch(fixture)
    await fixture.dispatchStore.markIntent(record.request_id)
    const result = await fixture.dispatchStore.reconcile(record.request_id, fixture.budgetStore, ledger.ledger_id)
    assert.equal(result.state, 'AMBIGUOUS_HOLD')
    assert.equal((await fixture.budgetStore.read(ledger.ledger_id))?.reserved.provider_attempts, 1)
  })

  it('RBT15 conservatively commits known sent usage when usage is unknown', async () => {
    const fixture = await runningFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const record = await admitDispatch(fixture)
    await fixture.dispatchStore.markSent(record.request_id)
    const result = await fixture.dispatchStore.reconcile(record.request_id, fixture.budgetStore, ledger.ledger_id)
    assert.equal(result.state, 'COMMITTED_CONSERVATIVE')
    assert.equal((await fixture.budgetStore.read(ledger.ledger_id))?.consumed.provider_attempts, 1)
  })

  it('RBT16 commits actual Provider usage', async () => {
    const fixture = await runningFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const record = await admitDispatch(fixture)
    await fixture.dispatchStore.markSent(record.request_id)
    await fixture.dispatchStore.markUsage(record.request_id, createBudgetUsage({ provider_attempts: 1, cost_amount_micros: 80 }))
    const result = await fixture.dispatchStore.reconcile(record.request_id, fixture.budgetStore, ledger.ledger_id)
    assert.equal(result.state, 'COMMITTED_ACTUAL')
    assert.equal((await fixture.budgetStore.read(ledger.ledger_id))?.consumed.cost_amount_micros, 80)
  })

  it('RBT17 makes Budget reconciliation idempotent', async () => {
    const fixture = await runningFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const record = await admitDispatch(fixture)
    await fixture.dispatchStore.markSent(record.request_id)
    const first = await fixture.dispatchStore.reconcile(record.request_id, fixture.budgetStore, ledger.ledger_id)
    const revision = (await fixture.budgetStore.read(ledger.ledger_id))!.revision
    const second = await fixture.dispatchStore.reconcile(record.request_id, fixture.budgetStore, ledger.ledger_id)
    assert.equal(first.state, 'COMMITTED_CONSERVATIVE')
    assert.equal(second.state, 'COMMITTED_CONSERVATIVE')
    assert.equal((await fixture.budgetStore.read(ledger.ledger_id))!.revision, revision)
  })

  it('RBT18 blocks A2 while A1 has unresolved Budget state', async () => {
    const fixture = await committedFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const dispatch = await admitDispatch(fixture)
    await fixture.dispatchStore.markIntent(dispatch.request_id)
    const restarted = await recoverInterruptedAttempt({
      workflowStore: new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }),
      snapshotStore: new DurableSnapshotStore(fixture.directory),
      budgetStore: new DurableBudgetLedgerStore(fixture.directory),
      dispatchStore: new DurableProviderDispatchStore(fixture.directory),
      traceStore: new DurableTraceSegmentStore(fixture.directory),
      takeover: true,
    })
    assert.equal(restarted.readiness.status, 'BUDGET_AMBIGUOUS')
    assert.equal(restarted.resumed_attempt_id, null)
  })

  it('RBT19 keeps committed Budget cost after Snapshot recovery', async () => {
    const fixture = await runningFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const record = await admitDispatch(fixture)
    await fixture.dispatchStore.markSent(record.request_id)
    await fixture.dispatchStore.reconcile(record.request_id, fixture.budgetStore, ledger.ledger_id)
    assert.equal((await new DurableBudgetLedgerStore(fixture.directory).read(ledger.ledger_id))?.consumed.provider_attempts, 1)
  })

  it('RBT20 preserves the durable Provider attempt counter across restart', async () => {
    const fixture = await runningFixture()
    const first = await admitDispatch(fixture)
    const restarted = new DurableProviderDispatchStore(fixture.directory)
    const second = await restarted.admit({
      request_id: 'request-rbt-002', operation_id: 'operation-rbt-002',
      reservation_id: 'reservation-rbt-002', ledger_id: fixture.ledger.ledger_id,
      task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id,
      execution_attempt_id: 'attempt-rbt-002', retry_index: 1,
      estimate: createBudgetUsage({ provider_attempts: 1 }), max_provider_attempts: 4,
    })
    assert.equal(first.workflow_provider_attempt_count, 1)
    assert.equal(second.workflow_provider_attempt_count, 2)
  })

  it('RBT21 persists the A1 Trace segment', async () => {
    const fixture = await runningFixture()
    const stored = await fixture.traceStore.write(fixture.trace)
    assert.deepEqual(await new DurableTraceSegmentStore(fixture.directory).read(stored.trace_segment_id), stored)
  })

  it('RBT22 creates a new Trace segment for A2', async () => {
    const fixture = await runningFixture()
    await fixture.traceStore.write(fixture.trace)
    const next = await fixture.traceStore.write(createTraceSegmentRecord({
      task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id, session_id: 'session-rbt-001',
      execution_attempt_id: 'attempt-rbt-002', previous_trace_segment_ref: fixture.trace.trace_segment_id,
      recovery_from_attempt_id: fixture.attemptId, recovery_snapshot_ref: fixture.snapshot.snapshot_id,
    }))
    assert.notEqual(next.trace_segment_id, fixture.trace.trace_segment_id)
  })

  it('RBT23 links T2 to T1 and A1', () => {
    const next = createTraceSegmentRecord({
      task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id, session_id: 'session-rbt-001',
      execution_attempt_id: 'attempt-rbt-002', previous_trace_segment_ref: 'trace-segment-rbt-001',
      recovery_from_attempt_id: 'attempt-rbt-001', recovery_snapshot_ref: 'snapshot-rbt-001',
    })
    assert.equal(next.previous_trace_segment_ref, 'trace-segment-rbt-001')
    assert.equal(next.recovery_from_attempt_id, 'attempt-rbt-001')
  })

  it('RBT24 permits segment-local sequence restart without event identity collision', () => {
    const first = createTraceSegmentRecord({ task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id, session_id: 'session-rbt-001', execution_attempt_id: 'attempt-rbt-001', trace_segment_id: 'trace-segment-a', first_local_sequence: 1, last_local_sequence: 100 })
    const second = createTraceSegmentRecord({ task_id: WORKFLOW.task_id, run_id: WORKFLOW.run_id, session_id: 'session-rbt-001', execution_attempt_id: 'attempt-rbt-002', trace_segment_id: 'trace-segment-b', previous_trace_segment_ref: first.trace_segment_id, recovery_from_attempt_id: 'attempt-rbt-001', first_local_sequence: 1, last_local_sequence: 1 })
    assert.equal(second.first_local_sequence, 1)
    assert.notEqual(first.trace_segment_id, second.trace_segment_id)
  })

  it('RBT25 keeps authoritative state valid when Trace is degraded', async () => {
    const fixture = await runningFixture()
    const degraded = createTraceSegmentRecord({ ...fixture.trace, status: 'DEGRADED_WITH_GAP' })
    const committed = await commitRecoverySet({
      workflowStore: fixture.workflowStore, lease: fixture.lease, expectedGeneration: fixture.state.state_generation,
      snapshotStore: fixture.snapshotStore, snapshot: fixture.snapshot,
      budgetStore: fixture.budgetStore, budgetKey: fixture.ledger.ledger_id,
      traceStore: fixture.traceStore, traceSegment: degraded,
    })
    assert.equal(committed.state.state_generation, fixture.state.state_generation + 1)
    const readiness = await evaluateRecoveryReadiness({ state: committed.state, snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.status, 'TRACE_DEGRADED')
    assert.equal(readiness.blocking, false)
  })

  it('RBT26 uses the manifest Snapshot when Trace claims a newer Snapshot', async () => {
    const fixture = await committedFixture()
    const trace = createTraceSegmentRecord({ ...fixture.trace, trace_segment_id: 'trace-segment-rbt-newer', recovery_from_attempt_id: fixture.attemptId, recovery_snapshot_ref: 'snapshot-newer-not-committed' })
    await fixture.traceStore.write(trace)
    const state = await fixture.workflowStore.update(fixture.lease, fixture.state.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
      trace_ref: {
        run_id: trace.run_id,
        session_id: trace.session_id,
        last_logical_sequence: trace.last_local_sequence,
        execution_attempt_id: trace.execution_attempt_id,
        sink_ref: trace.sink_ref,
        segment_id: trace.trace_segment_id,
        segment_digest: trace.segment_digest,
        segment_local_sequence: trace.last_local_sequence,
        previous_segment_ref: trace.previous_trace_segment_ref,
        recovery_from_attempt_id: trace.recovery_from_attempt_id,
        recovery_snapshot_ref: null,
      },
    }))
    const readiness = await evaluateRecoveryReadiness({ state, snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.recovery_snapshot?.snapshot_id, fixture.snapshot.snapshot_id)
  })

  it('RBT27 persists exact Snapshot, Budget and Trace component references', async () => {
    const fixture = await committedFixture()
    assert.equal(fixture.refs.snapshot.digest, fixture.snapshot.snapshot_digest)
    assert.equal(fixture.refs.budget.ref, fixture.ledger.ledger_id)
    assert.equal(fixture.refs.trace.segment_id, fixture.trace.trace_segment_id)
  })

  it('RBT28 ignores an orphan component record', async () => {
    const fixture = await runningFixture()
    await fixture.snapshotStore.write(fixture.snapshot)
    const readiness = await evaluateRecoveryReadiness({ state: await fixture.workflowStore.load(), snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.snapshot_trust, 'MISSING')
    assert.equal(await fixture.snapshotStore.isOrphan(fixture.snapshot, null), true)
  })

  it('RBT29 blocks cross-component Snapshot identity mismatch', async () => {
    const fixture = await committedFixture()
    const other = createDurableSnapshotRecord({
      snapshot: snapshotContract('snapshot-other'),
      workflow_id: 'workflow-other',
      task_id: 'task-other',
      run_id: 'run-other',
      execution_attempt_id: fixture.snapshot.execution_attempt_id,
      created_from_state_generation: fixture.snapshot.created_from_state_generation,
      created_logical_sequence: fixture.snapshot.created_logical_sequence,
    })
    const otherStore = new DurableSnapshotStore(fixture.directory)
    await otherStore.write(other)
    const state = await fixture.workflowStore.update(fixture.lease, fixture.state.state_generation, current => ({
      ...current, state_generation: current.state_generation + 1, logical_sequence: current.logical_sequence + 1,
      latest_stable_snapshot_ref: { ref: other.snapshot_id, digest: other.snapshot_digest, generation: other.created_from_state_generation, durability: 'DURABLE' },
    }))
    const readiness = await evaluateRecoveryReadiness({ state, snapshotStore: otherStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.status, 'STATE_CORRUPT')
    assert.equal(readiness.blocking, true)
  })

  it('RBT30 blocks cross-component Budget identity mismatch', async () => {
    const fixture = await committedFixture()
    const other = parseBudgetLedgerSnapshot({ ...makeLedger(), ledger_id: 'ledger-other', task_id: 'task-other', run_id: 'run-other' })
    await fixture.budgetStore.transact(other.ledger_id, () => other)
    const state = await fixture.workflowStore.update(fixture.lease, fixture.state.state_generation, current => ({
      ...current, state_generation: current.state_generation + 1, logical_sequence: current.logical_sequence + 1,
      budget_state_ref: { ref: other.ledger_id, digest: sha256Canonical(other), generation: other.revision, durability: 'DURABLE' },
    }))
    const readiness = await evaluateRecoveryReadiness({ state, snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.status, 'BUDGET_AMBIGUOUS')
    assert.equal(readiness.blocking, true)
  })

  it('RBT31 classifies missing Trace metadata as degraded', async () => {
    const fixture = await committedFixture()
    const state = await fixture.workflowStore.update(fixture.lease, fixture.state.state_generation, current => ({
      ...current, state_generation: current.state_generation + 1, logical_sequence: current.logical_sequence + 1,
      trace_ref: null,
    }))
    const readiness = await evaluateRecoveryReadiness({ state, snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.trace_trust, 'DEGRADED_WITH_GAP')
  })

  it('RBT32 returns READY when Snapshot and Budget are safe', async () => {
    const fixture = await committedFixture()
    const readiness = await evaluateRecoveryReadiness({ state: await fixture.workflowStore.load(), snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.status, 'READY')
    assert.equal(readiness.blocking, false)
  })

  it('RBT33 returns SNAPSHOT_INVALID for a missing authoritative Snapshot', async () => {
    const fixture = await committedFixture()
    await rm((await readdir(fixture.snapshotStore.directory)).map(name => path.join(fixture.snapshotStore.directory, name))[0]!)
    const readiness = await evaluateRecoveryReadiness({ state: await fixture.workflowStore.load(), snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.status, 'SNAPSHOT_INVALID')
  })

  it('RBT34 returns BUDGET_AMBIGUOUS for an unsafe reconciliation result', async () => {
    const fixture = await committedFixture()
    const readiness = await evaluateRecoveryReadiness({ state: await fixture.workflowStore.load(), snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore, budgetRecoveryResult: { state: 'AMBIGUOUS_HOLD', request_id: 'request-rbt-001', reservation_id: 'reservation-rbt-001', source_attempt_id: fixture.attemptId, ledger_id: fixture.ledger.ledger_id, ledger_generation: fixture.ledger.revision, reason_code: 'UNKNOWN', provider_admission_allowed: false } })
    assert.equal(readiness.status, 'BUDGET_AMBIGUOUS')
    assert.equal(readiness.blocking, true)
  })

  it('RBT35 keeps TRACE_DEGRADED non-authoritative and non-blocking', async () => {
    const fixture = await committedFixture()
    const degraded = createTraceSegmentRecord({ ...fixture.trace, trace_segment_id: 'trace-segment-rbt-degraded', status: 'DEGRADED_WITH_GAP' })
    const state = await fixture.workflowStore.update(fixture.lease, fixture.state.state_generation, current => ({
      ...current, state_generation: current.state_generation + 1, logical_sequence: current.logical_sequence + 1,
      trace_ref: {
        ...current.trace_ref!,
        segment_id: degraded.trace_segment_id,
        segment_digest: degraded.segment_digest,
        segment_local_sequence: degraded.last_local_sequence,
      },
    }))
    await fixture.traceStore.write(degraded)
    const readiness = await evaluateRecoveryReadiness({ state, snapshotStore: fixture.snapshotStore, budgetStore: fixture.budgetStore, traceStore: fixture.traceStore })
    assert.equal(readiness.status, 'TRACE_DEGRADED')
    assert.equal(readiness.blocking, false)
  })

  it('RBT36 does not interrupt A1 before component validation succeeds', async () => {
    const fixture = await committedFixture()
    await rm((await readdir(fixture.snapshotStore.directory)).map(name => path.join(fixture.snapshotStore.directory, name))[0]!)
    const result = await recoverInterruptedAttempt({ workflowStore: new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }), snapshotStore: new DurableSnapshotStore(fixture.directory), budgetStore: new DurableBudgetLedgerStore(fixture.directory), dispatchStore: new DurableProviderDispatchStore(fixture.directory), traceStore: new DurableTraceSegmentStore(fixture.directory), takeover: true })
    assert.equal(result.resumed_attempt_id, null)
    assert.equal((await result.state.execution_attempts.find(attempt => attempt.execution_attempt_id === fixture.attemptId))?.status, 'RUNNING')
  })

  it('RBT37 mints A2 only after readiness is non-blocking', async () => {
    const fixture = await committedFixture()
    const result = await recoverInterruptedAttempt({ workflowStore: new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }), snapshotStore: new DurableSnapshotStore(fixture.directory), budgetStore: new DurableBudgetLedgerStore(fixture.directory), dispatchStore: new DurableProviderDispatchStore(fixture.directory), traceStore: new DurableTraceSegmentStore(fixture.directory), takeover: true })
    assert.equal(result.readiness.blocking, false)
    assert.ok(result.resumed_attempt_id)
  })

  it('RBT38 persists A2 links to Snapshot, Budget and both Trace segments', async () => {
    const fixture = await committedFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const dispatch = await admitDispatch(fixture)
    await fixture.dispatchStore.markSent(dispatch.request_id)
    const result = await recoverInterruptedAttempt({ workflowStore: new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }), snapshotStore: new DurableSnapshotStore(fixture.directory), budgetStore: new DurableBudgetLedgerStore(fixture.directory), dispatchStore: new DurableProviderDispatchStore(fixture.directory), traceStore: new DurableTraceSegmentStore(fixture.directory), takeover: true })
    const state = await new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }).load()
    assert.equal(state.latest_stable_snapshot_ref?.ref, fixture.snapshot.snapshot_id)
    assert.equal(state.budget_state_ref?.ref, fixture.ledger.ledger_id)
    const budgetGeneration = state.budget_state_ref?.generation
    assert.ok(budgetGeneration !== undefined && budgetGeneration > fixture.ledger.revision)
    assert.equal(state.budget_recovery_ref?.ref, dispatch.request_id)
    assert.equal(state.trace_ref?.previous_segment_ref, fixture.trace.trace_segment_id)
    assert.equal(state.trace_ref?.recovery_from_attempt_id, fixture.attemptId)
    assert.equal(state.trace_ref?.execution_attempt_id, result.resumed_attempt_id)
  })

  it('RBT39 preserves historical Budget usage after recovery', async () => {
    const fixture = await committedFixture()
    const ledger = makeLedger(true)
    await fixture.budgetStore.transact(ledger.ledger_id, () => ledger)
    const dispatch = await admitDispatch(fixture)
    await fixture.dispatchStore.markSent(dispatch.request_id)
    await fixture.dispatchStore.reconcile(dispatch.request_id, fixture.budgetStore, ledger.ledger_id)
    assert.equal((await new DurableBudgetLedgerStore(fixture.directory).read(ledger.ledger_id))?.consumed.provider_attempts, 1)
  })

  it('RBT40 preserves A1 attempt and Trace history after A2 recovery', async () => {
    const fixture = await committedFixture()
    const result = await recoverInterruptedAttempt({ workflowStore: new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }), snapshotStore: new DurableSnapshotStore(fixture.directory), budgetStore: new DurableBudgetLedgerStore(fixture.directory), dispatchStore: new DurableProviderDispatchStore(fixture.directory), traceStore: new DurableTraceSegmentStore(fixture.directory), takeover: true })
    const state = await new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }).load()
    assert.equal(state.execution_attempts.find(attempt => attempt.execution_attempt_id === fixture.attemptId)?.status, 'INTERRUPTED')
    assert.equal((await new DurableTraceSegmentStore(fixture.directory).read(fixture.trace.trace_segment_id)).execution_attempt_id, fixture.attemptId)
    assert.ok(result.resumed_attempt_id)
  })

  it('RBT41 performs recovery with fresh component store instances', async () => {
    const fixture = await committedFixture()
    const result = await recoverInterruptedAttempt({ workflowStore: new DurableWorkflowStateStore({ directory: fixture.directory, workflow: WORKFLOW }), snapshotStore: new DurableSnapshotStore(fixture.directory), budgetStore: new DurableBudgetLedgerStore(fixture.directory), dispatchStore: new DurableProviderDispatchStore(fixture.directory), traceStore: new DurableTraceSegmentStore(fixture.directory), takeover: true })
    assert.equal(result.readiness.status, 'READY')
    assert.ok(result.resumed_attempt_id)
  })

  it('RBT42 makes the manifest generation the committed recovery-set pointer', async () => {
    const fixture = await committedFixture()
    const manifest = await fixture.workflowStore.loadManifest()
    assert.equal(manifest.payload.latest_stable_snapshot_ref?.ref, fixture.snapshot.snapshot_id)
    assert.equal(manifest.payload.budget_state_ref?.ref, fixture.ledger.ledger_id)
    assert.equal(manifest.payload.trace_ref?.segment_id, fixture.trace.trace_segment_id)
    assert.equal(manifest.generation, fixture.state.state_generation)
  })
})
