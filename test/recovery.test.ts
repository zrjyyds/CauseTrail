import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  INTEGRATION_SCHEMA_VERSION,
  type ArtifactRef,
  type BudgetLimits,
} from '../src/integration/supervisor-contract-v1/index.js'
import {
  ArtifactLineageRegistry,
  FailureRegistry,
  RecoveryRuntime,
  SnapshotRecoveryError,
  SnapshotRegistry,
  createArtifactLineageRecord,
  createFailureRecord,
  createHandoffContract,
  createRecoveryDecision,
  createReplacementExecutorHandoff,
  createSnapshotAfterApprovedCheckpoint,
  parseStableSnapshot,
  parseArtifactLineageRecord,
  RuntimeContextFactory,
  TraceCollector,
  type SnapshotContract,
} from '../src/runtime/index.js'

const NOW = '2026-09-30T00:00:00.000Z'
const HANDOFF_DIGEST = 'a'.repeat(64)

function artifact(
  artifactId: string,
  suffix: string = artifactId,
): ArtifactRef {
  const hash = suffix.includes('b') ? 'b'.repeat(64) : 'c'.repeat(64)
  return {
    schema_version: INTEGRATION_SCHEMA_VERSION,
    artifact_id: artifactId,
    task_id: 'task-recovery-001',
    run_id: 'run-recovery-001',
    kind: 'CODE_DIFF',
    relative_path: `${artifactId}.txt`,
    sha256: hash,
    size_bytes: suffix.length,
    media_type: 'text/plain',
    created_at: NOW,
    producer: 'MINICODE',
  }
}

function budgetLimits(): BudgetLimits {
  return {
    max_turns: 5,
    max_tool_calls: 5,
    max_input_tokens: 500,
    max_output_tokens: 500,
    max_provider_attempts: 5,
    max_agent_attempts: 5,
    max_revisions: 5,
  }
}

function sourceHandoff() {
  return {
    schema_version: 'minicode-execution-domain/v1' as const,
    handoff_id: 'handoff-recovery-source',
    assignment_id: 'assignment-recovery-001',
    handoff_revision: 0,
    task_id: 'task-recovery-001',
    parent_task_id: 'task-recovery-001',
    source_agent_id: 'agent-supervisor-001',
    target_agent_id: 'agent-executor-a',
    target_role: 'executor' as const,
    objective: 'Produce the assigned code artifact.',
    constraints: ['Use only the admitted execution scope.'],
    inputs: [{ name: 'fixture', value: 'phase-9.4.3' }],
    artifact_refs: [],
    allowed_tools: ['read_file'],
    resource_scope_ref: 'resource-recovery-source',
    budget_ref: 'grant-recovery-source',
    budget_limit: budgetLimits(),
    expected_outputs: ['A validated code artifact.'],
    acceptance_criteria: [{
      id: 'criterion-artifact',
      description: 'The code artifact is valid.',
    }],
    mandatory_checkpoints: ['checkpoint-recovery-source'],
    context_refs: ['context-recovery-source'],
    dependency_refs: [],
  }
}

function approvedCheckpointReference(handoffContractDigest = HANDOFF_DIGEST) {
  return {
    status: 'APPROVED' as const,
    contract: {
      checkpoint_id: 'checkpoint-recovery-approved',
      execution_domain_id: 'domain-recovery-source',
      handoff_id: 'handoff-recovery-source',
      handoff_revision: 0,
      handoff_contract_digest: handoffContractDigest,
    },
    decision: {
      checkpoint_id: 'checkpoint-recovery-approved',
      decision: 'APPROVE_CONTINUE' as const,
      decision_id: 'decision-recovery-approved',
    },
  } as Parameters<typeof createSnapshotAfterApprovedCheckpoint>[0]
}

function snapshotInput(artifactRefs: readonly ArtifactRef[] = []) {
  return {
    snapshot_id: 'snapshot-recovery-001',
    execution_domain_id: 'domain-recovery-source',
    context_state_ref: 'context-state-recovery-001',
    artifact_refs: artifactRefs,
    workspace_state_ref: 'workspace-state-recovery-001',
    permission_state_ref: 'permission-state-recovery-001',
    budget_state_ref: 'budget-state-recovery-001',
    trace_position: 12,
    created_at: NOW,
  }
}

function lineageRecord(
  artifactId: string,
  dependsOn: readonly string[] = [],
) {
  return createArtifactLineageRecord({
    artifact_ref: artifact(artifactId),
    produced_by: 'agent-executor-a',
    produced_in_execution_domain: 'domain-recovery-source',
    created_at: NOW,
    depends_on: dependsOn,
  })
}

describe('Phase 9.4.3 Snapshot, failure attribution, and recovery', () => {
  it('requires approved Checkpoint state and preserves immutable Snapshot identity', () => {
    const snapshot = createSnapshotAfterApprovedCheckpoint(
      approvedCheckpointReference(),
      snapshotInput([artifact('artifact-recovery-a')]),
    )

    assert.equal(snapshot.snapshot_kind, 'APPROVED_CHECKPOINT')
    assert.equal(snapshot.source_decision_id, 'decision-recovery-approved')
    assert.ok(Object.isFrozen(snapshot))
    assert.ok(Object.isFrozen(snapshot.artifact_refs))
    assert.equal(parseStableSnapshot(JSON.parse(JSON.stringify(snapshot))).snapshot_digest, snapshot.snapshot_digest)
    assert.throws(() => createSnapshotAfterApprovedCheckpoint(
      approvedCheckpointReference(),
      { ...snapshotInput(), execution_domain_id: 'domain-other' },
    ), /ExecutionDomain/)

    assert.throws(
      () => parseStableSnapshot({
        ...snapshot,
        workspace_state_ref: 'workspace-state-tampered',
      }),
      error => error instanceof SnapshotRecoveryError && error.code === 'SNAPSHOT_REPLAY_CONFLICT',
    )

    assert.throws(
      () => createSnapshotAfterApprovedCheckpoint(
        { ...approvedCheckpointReference(), status: 'WAITING_FOR_EVIDENCE' },
        snapshotInput(),
      ),
      error => error instanceof SnapshotRecoveryError && error.code === 'SNAPSHOT_APPROVAL_REQUIRED',
    )
  })

  it('invalidates only descendants in the affected Artifact lineage branch', () => {
    const lineage = new ArtifactLineageRegistry()
    lineage.register(lineageRecord('artifact-lineage-a'))
    lineage.register(lineageRecord('artifact-lineage-b', ['artifact-lineage-a']))
    lineage.register(lineageRecord('artifact-lineage-c', ['artifact-lineage-b']))
    lineage.register(lineageRecord('artifact-lineage-unrelated'))
    for (const record of lineage.read()) {
      assert.deepEqual(parseArtifactLineageRecord(JSON.parse(JSON.stringify(record))), record)
    }

    lineage.markValid('artifact-lineage-a')
    lineage.markValid('artifact-lineage-b')
    lineage.markValid('artifact-lineage-c')
    lineage.markValid('artifact-lineage-unrelated')

    const changed = lineage.invalidate('artifact-lineage-a')
    assert.deepEqual(
      changed.map(record => [record.artifact_id, record.validation_status]),
      [
        ['artifact-lineage-a', 'INVALID'],
        ['artifact-lineage-b', 'REQUIRES_REVALIDATION'],
        ['artifact-lineage-c', 'REQUIRES_REVALIDATION'],
      ],
    )
    assert.equal(lineage.get('artifact-lineage-unrelated')?.validation_status, 'VALID')
    assert.throws(
      () => lineage.markValid('artifact-lineage-b'),
      /not VALID/,
    )

    lineage.markValid('artifact-lineage-a')
    lineage.markValid('artifact-lineage-b')
    assert.equal(lineage.markValid('artifact-lineage-c').validation_status, 'VALID')
    for (const record of lineage.read()) {
      assert.deepEqual(parseArtifactLineageRecord(JSON.parse(JSON.stringify(record))), record)
      assert.throws(() => parseArtifactLineageRecord({ ...record, artifact_id: 'tampered' }))
    }
  })

  it('records failure ownership, creates a bounded replacement Handoff, and keeps Trace correlation', async () => {
    const context = new RuntimeContextFactory({ namespace: 'phase943-tests' }).create({
      task_id: 'task-recovery-001',
      run_id: 'run-recovery-001',
      session_id: 'session-recovery-001',
      agent_id: 'agent-supervisor-001',
      agent_role: 'supervisor',
    })
    const trace = new TraceCollector(context.run, { clock: () => new Date(NOW) })
    const runtime = new RecoveryRuntime({
      trace,
      actor: context.identity,
      execution_domain_id: 'domain-recovery-source',
      handoff_id: 'handoff-recovery-source',
      handoff_revision: 0,
      execution_attempt_id: 'attempt-recovery-source',
    })
    const admittedSourceHandoff = createHandoffContract(sourceHandoff())
    const snapshot = createSnapshotAfterApprovedCheckpoint(
      approvedCheckpointReference(admittedSourceHandoff.contract_digest),
      snapshotInput([artifact('artifact-recovery-a')]),
    )
    await runtime.snapshots.admit(snapshot)
    runtime.lineage.register(lineageRecord('artifact-recovery-a'))
    runtime.lineage.markValid('artifact-recovery-a')

    const failure = createFailureRecord({
      failure_id: 'failure-recovery-source',
      failure_class: 'EXECUTOR_FAILURE',
      owner: { authority: 'EXECUTOR', identity: 'agent-executor-a' },
      execution_domain_id: 'domain-recovery-source',
      agent_id: 'agent-executor-a',
      handoff_id: 'handoff-recovery-source',
      handoff_revision: 0,
      handoff_contract_digest: admittedSourceHandoff.contract_digest,
      execution_attempt_id: 'attempt-recovery-source',
      checkpoint_id: 'checkpoint-recovery-approved',
      related_artifact_refs: [artifact('artifact-recovery-a')],
      retryable: false,
      recoverable: true,
      last_stable_snapshot_id: snapshot.snapshot_id,
      cause_reference: 'event-executor-crash',
      safe_summary: 'Executor stopped before the next checkpoint decision.',
      occurred_at: NOW,
      sequence: 13,
    })
    await runtime.failures.record(failure)

    const decision = await runtime.decisions.decide(createRecoveryDecision({
      recovery_id: 'recovery-replace-001',
      recovery_attempt_id: 'recovery-attempt-001',
      source_failure_id: failure.failure_id,
      source_execution_domain_id: failure.execution_domain_id,
      source_agent_id: failure.agent_id,
      source_snapshot_id: snapshot.snapshot_id,
      action: 'SPAWN_REPLACEMENT_EXECUTOR',
      owner: { authority: 'SUPERVISOR', identity: 'agent-supervisor-001' },
      validated_artifact_refs: [artifact('artifact-recovery-a')],
      replacement_handoff_id: 'handoff-recovery-replacement',
      replacement_agent_id: 'agent-executor-b',
      reason: 'Executor A is unavailable; resume from the last stable Snapshot.',
      created_at: NOW,
      sequence: 14,
    }))

    const replacement = createReplacementExecutorHandoff({
      decision,
      failure,
      source_snapshot: snapshot,
      source_handoff: admittedSourceHandoff,
      supervisor_agent_id: 'agent-supervisor-001',
      target_agent_id: 'agent-executor-b',
      budget_ref: 'grant-recovery-replacement',
      budget_limit: budgetLimits(),
      resource_scope_ref: 'resource-recovery-replacement',
    })
    assert.equal(replacement.handoff_revision, 1)
    assert.equal(replacement.source_agent_id, 'agent-supervisor-001')
    assert.equal(replacement.target_agent_id, 'agent-executor-b')
    assert.equal(replacement.previous_contract_digest, admittedSourceHandoff.contract_digest)
    assert.equal(replacement.supersedes_handoff_id, 'handoff-recovery-source')
    assert.deepEqual(replacement.artifact_refs.map(item => item.artifact_id), ['artifact-recovery-a'])
    assert.ok(replacement.context_refs.includes(snapshot.snapshot_id))
    assert.ok(replacement.inputs.some(item => item.name === 'failure_record' && item.ref === failure.failure_id))

    const eventTypes = trace.read().map(event => event.event_type)
    assert.ok(eventTypes.includes('SNAPSHOT_CREATED'))
    assert.ok(eventTypes.includes('FAILURE_RECORDED'))
    assert.ok(eventTypes.includes('RECOVERY_DECIDED'))
    const recoveryEvent = trace.read().find(event => event.event_type === 'RECOVERY_DECIDED')
    assert.equal(recoveryEvent?.recovery_id, decision.recovery_id)
    assert.equal(recoveryEvent?.failure_id, failure.failure_id)
  })

  it('rejects recovery choices that lack a safe replay identity or stable base', () => {
    assert.throws(
      () => createRecoveryDecision({
        recovery_id: 'recovery-invalid-snapshot',
        recovery_attempt_id: 'recovery-attempt-invalid',
        source_failure_id: 'failure-invalid',
        action: 'RESTORE_LAST_SNAPSHOT',
        owner: { authority: 'SUPERVISOR', identity: 'agent-supervisor-001' },
        reason: 'Missing base.',
        created_at: NOW,
        sequence: 1,
      }),
      error => error instanceof SnapshotRecoveryError && error.code === 'RECOVERY_SNAPSHOT_REQUIRED',
    )
    assert.throws(
      () => createRecoveryDecision({
        recovery_id: 'recovery-invalid-operation',
        recovery_attempt_id: 'recovery-attempt-invalid-operation',
        source_failure_id: 'failure-invalid',
        source_execution_domain_id: 'domain-recovery-source',
        action: 'RETRY_CURRENT_STEP',
        owner: { authority: 'EXECUTOR', identity: 'agent-executor-a' },
        reason: 'Missing operation identity.',
        created_at: NOW,
        sequence: 1,
      }),
      error => error instanceof SnapshotRecoveryError && error.code === 'RECOVERY_OPERATION_ID_REQUIRED',
    )
  })
})
