import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  INTEGRATION_SCHEMA_VERSION,
  type ArtifactRef,
  type BudgetLimits,
} from '../src/integration/supervisor-contract-v1/index.js'
import {
  CheckpointValidationRegistry,
  RecoveryRuntime,
  RuntimeContextFactory,
  TraceCollector,
  createArtifactLineageRecord,
  createCheckpointContract,
  createFailureRecord,
  createHandoffContract,
  createRecoveryDecision,
  createReplacementExecutorHandoff,
  createSnapshotAfterApprovedCheckpoint,
  createValidationResult,
  type FailureClass,
} from '../src/runtime/index.js'

const NOW = '2026-09-30T00:00:00.000Z'

function artifact(id: string, suffix = id): ArtifactRef {
  return {
    schema_version: INTEGRATION_SCHEMA_VERSION,
    artifact_id: id,
    task_id: 'task-matrix-001',
    run_id: 'run-matrix-001',
    kind: 'CODE_DIFF',
    relative_path: `${id}.txt`,
    sha256: suffix.includes('b') ? 'b'.repeat(64) : 'c'.repeat(64),
    size_bytes: suffix.length,
    media_type: 'text/plain',
    created_at: NOW,
    producer: 'MINICODE',
  }
}

function limits(): BudgetLimits {
  return {
    max_turns: 6,
    max_tool_calls: 6,
    max_input_tokens: 600,
    max_output_tokens: 600,
    max_provider_attempts: 6,
    max_agent_attempts: 6,
    max_revisions: 6,
  }
}

function sourceHandoffCore() {
  return {
    schema_version: 'minicode-execution-domain/v1' as const,
    handoff_id: 'handoff-matrix-source',
    assignment_id: 'assignment-matrix-001',
    handoff_revision: 0,
    task_id: 'task-matrix-001',
    parent_task_id: 'task-matrix-001',
    source_agent_id: 'agent-matrix-supervisor',
    target_agent_id: 'agent-matrix-executor-a',
    target_role: 'executor' as const,
    objective: 'Execute the bounded offline scenario.',
    constraints: ['Use only the admitted scope.'],
    inputs: [{ name: 'fixture', value: 'phase-9.4.4' }],
    artifact_refs: [],
    allowed_tools: ['read_file'],
    resource_scope_ref: 'resource-matrix-source',
    budget_ref: 'grant-matrix-source',
    budget_limit: limits(),
    expected_outputs: ['A bounded scenario result.'],
    acceptance_criteria: [{
      id: 'criterion-matrix',
      description: 'The offline scenario preserves its contract invariants.',
    }],
    mandatory_checkpoints: ['checkpoint-matrix-required'],
    context_refs: ['context-matrix-source'],
    dependency_refs: [],
  }
}

async function fixture() {
  const context = new RuntimeContextFactory({ namespace: 'phase944-tests' }).create({
    task_id: 'task-matrix-001',
    run_id: 'run-matrix-001',
    session_id: 'session-matrix-001',
    agent_id: 'agent-matrix-supervisor',
    agent_role: 'supervisor',
  })
  const trace = new TraceCollector(context.run, { clock: () => new Date(NOW) })
  const handoff = createHandoffContract(sourceHandoffCore())
  const recovery = new RecoveryRuntime({
    trace,
    actor: context.identity,
    execution_domain_id: 'domain-matrix-source',
    handoff_id: handoff.handoff_id,
    handoff_revision: handoff.handoff_revision,
    execution_attempt_id: 'attempt-matrix-source',
  })
  const baseArtifact = artifact('artifact-matrix-base')
  recovery.lineage.register(createArtifactLineageRecord({
    artifact_ref: baseArtifact,
    produced_by: handoff.target_agent_id!,
    produced_in_execution_domain: 'domain-matrix-source',
    created_at: NOW,
  }))
  recovery.lineage.markValid(baseArtifact.artifact_id)
  const checkpoint = {
    status: 'APPROVED' as const,
    contract: {
      checkpoint_id: 'checkpoint-matrix-approved',
      execution_domain_id: 'domain-matrix-source',
      handoff_id: handoff.handoff_id,
      handoff_revision: handoff.handoff_revision,
      handoff_contract_digest: handoff.contract_digest,
    },
    decision: {
      checkpoint_id: 'checkpoint-matrix-approved',
      decision: 'APPROVE_CONTINUE' as const,
      decision_id: 'decision-matrix-approved',
    },
  } as Parameters<typeof createSnapshotAfterApprovedCheckpoint>[0]
  const snapshot = createSnapshotAfterApprovedCheckpoint(checkpoint, {
    snapshot_id: 'snapshot-matrix-approved',
    execution_domain_id: 'domain-matrix-source',
    context_state_ref: 'context-state-matrix',
    artifact_refs: [baseArtifact],
    workspace_state_ref: 'workspace-state-matrix',
    permission_state_ref: 'permission-state-matrix',
    budget_state_ref: 'budget-state-matrix',
    trace_position: 10,
    created_at: NOW,
  })
  await recovery.snapshots.admit(snapshot)
  return { context, trace, handoff, recovery, snapshot, baseArtifact }
}

async function failure(
  env: Awaited<ReturnType<typeof fixture>>,
  input: {
    id: string
    failure_class: FailureClass
    owner: string
    summary: string
    retryable: boolean
    recoverable: boolean
    operation_id?: string
    artifact_refs?: readonly ArtifactRef[]
    snapshot_id?: string
    execution_domain_id?: string
    agent_id?: string
    cause_reference?: string
  },
) {
  const record = createFailureRecord({
    failure_id: input.id,
    failure_class: input.failure_class,
    owner: { authority: input.owner, identity: input.owner.toLowerCase() },
    ...(input.execution_domain_id === undefined
      ? { execution_domain_id: 'domain-matrix-source' }
      : { execution_domain_id: input.execution_domain_id }),
    ...(input.agent_id === undefined
      ? { agent_id: 'agent-matrix-executor-a' }
      : { agent_id: input.agent_id }),
    handoff_id: env.handoff.handoff_id,
    handoff_revision: env.handoff.handoff_revision,
    handoff_contract_digest: env.handoff.contract_digest,
    execution_attempt_id: 'attempt-matrix-source',
    ...(input.operation_id === undefined ? {} : { operation_id: input.operation_id }),
    related_artifact_refs: input.artifact_refs ?? [],
    retryable: input.retryable,
    recoverable: input.recoverable,
    ...(input.snapshot_id === undefined
      ? {}
      : { last_stable_snapshot_id: input.snapshot_id }),
    ...(input.cause_reference === undefined
      ? {}
      : { cause_reference: input.cause_reference }),
    safe_summary: input.summary,
    occurred_at: NOW,
    sequence: 20,
  })
  await env.recovery.failures.record(record)
  return record
}

async function decision(
  env: Awaited<ReturnType<typeof fixture>>,
  input: Parameters<typeof createRecoveryDecision>[0],
) {
  return env.recovery.decisions.decide(createRecoveryDecision(input))
}

function recoveryBase(
  env: Awaited<ReturnType<typeof fixture>>,
  recoveryId: string,
  attemptId: string,
  failureId: string,
) {
  return {
    recovery_id: recoveryId,
    recovery_attempt_id: attemptId,
    source_failure_id: failureId,
    source_execution_domain_id: 'domain-matrix-source',
    source_agent_id: 'agent-matrix-executor-a',
    owner: { authority: 'SUPERVISOR', identity: env.context.identity.agent_id },
    reason: `Offline recovery decision for ${failureId}.`,
    created_at: NOW,
    sequence: 21,
  }
}

describe('Phase 9.4.4 offline SupervisorExecutor scenario matrix', () => {
  const scenarios: ReadonlyArray<Readonly<{
    id: string
    name: string
    run: (env: Awaited<ReturnType<typeof fixture>>) => Promise<void>
  }>> = [
    {
      id: 'F01',
      name: 'model request failure stays retryable at the Provider boundary',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f01',
          failure_class: 'MODEL_FAILURE',
          owner: 'PROVIDER',
          summary: 'Model request failed before an accepted result.',
          retryable: true,
          recoverable: true,
          operation_id: 'model-operation-f01',
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f01', 'attempt-f01', record.failure_id),
          action: 'RETRY_CURRENT_STEP',
          operation_id: 'model-operation-f01',
        })
        assert.equal(recovery.action, 'RETRY_CURRENT_STEP')
        assert.equal(record.related_artifact_refs.length, 0)
      },
    },
    {
      id: 'F02',
      name: 'permission denial fails closed without an artifact',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f02',
          failure_class: 'TOOL_PERMISSION_FAILURE',
          owner: 'PERMISSION',
          summary: 'Tool permission was denied before execution.',
          retryable: false,
          recoverable: true,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f02', 'attempt-f02', record.failure_id),
          action: 'ABORT_BRANCH',
        })
        assert.equal(recovery.action, 'ABORT_BRANCH')
        assert.equal(record.related_artifact_refs.length, 0)
      },
    },
    {
      id: 'F03',
      name: 'tool execution failure requires operation identity before retry',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f03',
          failure_class: 'TOOL_EXECUTION_FAILURE',
          owner: 'TOOL_RUNTIME',
          summary: 'Authorized tool execution failed after dispatch.',
          retryable: true,
          recoverable: true,
          operation_id: 'tool-operation-f03',
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f03', 'attempt-f03', record.failure_id),
          action: 'RETRY_CURRENT_STEP',
          operation_id: 'tool-operation-f03',
        })
        assert.equal(recovery.operation_id, 'tool-operation-f03')
      },
    },
    {
      id: 'F04',
      name: 'artifact created before crash remains untrusted until revalidation',
      run: async env => {
        const candidate = artifact('artifact-f04')
        const record = await failure(env, {
          id: 'failure-f04',
          failure_class: 'EXECUTOR_FAILURE',
          owner: 'EXECUTOR',
          summary: 'Executor stopped after producing a candidate artifact.',
          retryable: false,
          recoverable: true,
          artifact_refs: [candidate],
          snapshot_id: env.snapshot.snapshot_id,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f04', 'attempt-f04', record.failure_id),
          source_snapshot_id: env.snapshot.snapshot_id,
          action: 'REVALIDATE_EXISTING_ARTIFACT',
          artifact_refs: [candidate],
        })
        assert.equal(env.recovery.lineage.get(candidate.artifact_id), undefined)
        assert.equal(recovery.artifact_refs[0]?.artifact_id, candidate.artifact_id)
      },
    },
    {
      id: 'F05',
      name: 'Validator rejection does not become Executor success',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f05',
          failure_class: 'VALIDATION_FAILURE',
          owner: 'VALIDATOR',
          summary: 'Validator rejected the candidate artifact.',
          retryable: false,
          recoverable: true,
          artifact_refs: [env.baseArtifact],
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f05', 'attempt-f05', record.failure_id),
          action: 'RETRY_CURRENT_STEP',
          operation_id: 'checkpoint-step-f05',
        })
        assert.equal(recovery.action, 'RETRY_CURRENT_STEP')
      },
    },
    {
      id: 'F06',
      name: 'Validator service failure remains a validation-layer failure',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f06',
          failure_class: 'VALIDATION_FAILURE',
          owner: 'VALIDATOR',
          summary: 'Validator failed before returning a valid result.',
          retryable: true,
          recoverable: true,
          operation_id: 'validator-operation-f06',
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f06', 'attempt-f06', record.failure_id),
          action: 'RETRY_CURRENT_STEP',
          operation_id: 'validator-operation-f06',
        })
        assert.equal(record.failure_class, 'VALIDATION_FAILURE')
        assert.equal(recovery.operation_id, 'validator-operation-f06')
      },
    },
    {
      id: 'F07',
      name: 'Supervisor failure recovers from the last stable Snapshot',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f07',
          failure_class: 'SUPERVISOR_FAILURE',
          owner: 'SUPERVISOR',
          summary: 'Supervisor control state stopped while the Executor was active.',
          retryable: true,
          recoverable: true,
          snapshot_id: env.snapshot.snapshot_id,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f07', 'attempt-f07', record.failure_id),
          source_snapshot_id: env.snapshot.snapshot_id,
          action: 'RESTORE_LAST_SNAPSHOT',
        })
        assert.equal(recovery.source_snapshot_id, env.snapshot.snapshot_id)
      },
    },
    {
      id: 'F08',
      name: 'approval without a recorded Snapshot becomes a Snapshot failure',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f08',
          failure_class: 'SNAPSHOT_FAILURE',
          owner: 'SNAPSHOT',
          summary: 'Approval was observed before stable Snapshot recording completed.',
          retryable: false,
          recoverable: true,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f08', 'attempt-f08', record.failure_id),
          action: 'ABORT_BRANCH',
        })
        assert.equal(record.last_stable_snapshot_id, undefined)
        assert.equal(recovery.action, 'ABORT_BRANCH')
      },
    },
    {
      id: 'F09',
      name: 'replacement Executor receives a new identity and Handoff revision',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f09',
          failure_class: 'EXECUTOR_FAILURE',
          owner: 'EXECUTOR',
          summary: 'Executor A is unavailable for continued execution.',
          retryable: false,
          recoverable: true,
          snapshot_id: env.snapshot.snapshot_id,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f09', 'attempt-f09', record.failure_id),
          source_snapshot_id: env.snapshot.snapshot_id,
          action: 'SPAWN_REPLACEMENT_EXECUTOR',
          validated_artifact_refs: [env.baseArtifact],
          replacement_handoff_id: 'handoff-matrix-replacement',
          replacement_agent_id: 'agent-matrix-executor-b',
        })
        const replacement = createReplacementExecutorHandoff({
          decision: recovery,
          failure: record,
          source_snapshot: env.snapshot,
          source_handoff: env.handoff,
          supervisor_agent_id: env.context.identity.agent_id,
          target_agent_id: 'agent-matrix-executor-b',
          budget_ref: 'grant-matrix-replacement',
          budget_limit: limits(),
          resource_scope_ref: 'resource-matrix-replacement',
        })
        assert.equal(replacement.handoff_revision, 1)
        assert.notEqual(replacement.target_agent_id, env.handoff.target_agent_id)
        assert.equal(replacement.source_agent_id, env.context.identity.agent_id)
      },
    },
    {
      id: 'F10',
      name: 'an independently valid artifact remains valid across a failure',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f10',
          failure_class: 'EXECUTOR_FAILURE',
          owner: 'EXECUTOR',
          summary: 'A later Executor step failed after a valid artifact.',
          retryable: false,
          recoverable: true,
          artifact_refs: [env.baseArtifact],
          snapshot_id: env.snapshot.snapshot_id,
        })
        await decision(env, {
          ...recoveryBase(env, 'recovery-f10', 'attempt-f10', record.failure_id),
          source_snapshot_id: env.snapshot.snapshot_id,
          action: 'REVALIDATE_EXISTING_ARTIFACT',
          artifact_refs: [env.baseArtifact],
        })
        assert.equal(env.recovery.lineage.get(env.baseArtifact.artifact_id)?.validation_status, 'VALID')
      },
    },
    {
      id: 'F11',
      name: 'upstream invalidation marks descendants for revalidation only',
      run: async env => {
        const middle = artifact('artifact-f11-b')
        const leaf = artifact('artifact-f11-c')
        const unrelated = artifact('artifact-f11-unrelated')
        env.recovery.lineage.register(createArtifactLineageRecord({
          artifact_ref: middle,
          produced_by: 'agent-matrix-executor-a',
          produced_in_execution_domain: 'domain-matrix-source',
          created_at: NOW,
          depends_on: [env.baseArtifact.artifact_id],
        }))
        env.recovery.lineage.register(createArtifactLineageRecord({
          artifact_ref: leaf,
          produced_by: 'agent-matrix-executor-a',
          produced_in_execution_domain: 'domain-matrix-source',
          created_at: NOW,
          depends_on: [middle.artifact_id],
        }))
        env.recovery.lineage.register(createArtifactLineageRecord({
          artifact_ref: unrelated,
          produced_by: 'agent-matrix-executor-a',
          produced_in_execution_domain: 'domain-matrix-source',
          created_at: NOW,
        }))
        env.recovery.lineage.markValid(middle.artifact_id)
        env.recovery.lineage.markValid(leaf.artifact_id)
        env.recovery.lineage.markValid(unrelated.artifact_id)
        env.recovery.lineage.invalidate(env.baseArtifact.artifact_id)
        assert.equal(env.recovery.lineage.get(middle.artifact_id)?.validation_status, 'REQUIRES_REVALIDATION')
        assert.equal(env.recovery.lineage.get(leaf.artifact_id)?.validation_status, 'REQUIRES_REVALIDATION')
        assert.equal(env.recovery.lineage.get(unrelated.artifact_id)?.validation_status, 'VALID')
      },
    },
    {
      id: 'F12',
      name: 'budget exhaustion blocks continuation and uses a stable base',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f12',
          failure_class: 'BUDGET_EXHAUSTED',
          owner: 'BUDGET',
          summary: 'The admitted child budget was exhausted during execution.',
          retryable: false,
          recoverable: true,
          snapshot_id: env.snapshot.snapshot_id,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f12', 'attempt-f12', record.failure_id),
          source_snapshot_id: env.snapshot.snapshot_id,
          action: 'RESTORE_LAST_SNAPSHOT',
        })
        assert.equal(record.failure_class, 'BUDGET_EXHAUSTED')
        assert.equal(recovery.source_snapshot_id, env.snapshot.snapshot_id)
      },
    },
    {
      id: 'F13',
      name: 'dynamic Checkpoint records a trigger and deduplicates replay',
      run: async env => {
        const checkpoints = new CheckpointValidationRegistry()
        const contract = createCheckpointContract({
          checkpoint_id: 'checkpoint-f13-dynamic',
          checkpoint_type: 'DYNAMIC',
          execution_domain_id: 'domain-matrix-source',
          handoff_id: env.handoff.handoff_id,
          handoff_revision: env.handoff.handoff_revision,
          handoff_contract_digest: env.handoff.contract_digest,
          trigger: {
            code: 'UNEXPECTED_RISK',
            owner: 'agent-matrix-executor-a',
            causal_event_ref: 'event-f13-risk',
          },
          acceptance_criteria_ref: {
            checkpoint_criteria: [{
              criterion_id: 'criterion-matrix',
              description: 'The dynamic risk has an explicit decision.',
            }],
          },
          created_by: env.context.identity.agent_id,
          logical_sequence: 13,
        })
        const first = checkpoints.admit(contract, {
          trace: env.trace,
          control_authority_id: env.context.identity.agent_id,
        })
        const duplicate = checkpoints.admit(contract, {
          trace: env.trace,
          control_authority_id: env.context.identity.agent_id,
        })
        await first.checkpoint.reach()
        assert.equal(duplicate.kind, 'DUPLICATE')
        assert.equal(first.checkpoint.contract.trigger.code, 'UNEXPECTED_RISK')
        assert.ok(env.trace.read().some(event => event.event_type === 'CHECKPOINT_REACHED'))
      },
    },
    {
      id: 'F14',
      name: 'external environment failure stays separate from Executor logic',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f14',
          failure_class: 'EXTERNAL_ENVIRONMENT_FAILURE',
          owner: 'EXTERNAL_ENVIRONMENT',
          summary: 'The external filesystem or service was unavailable.',
          retryable: true,
          recoverable: true,
          operation_id: 'environment-operation-f14',
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f14', 'attempt-f14', record.failure_id),
          action: 'RETRY_CURRENT_STEP',
          operation_id: 'environment-operation-f14',
        })
        assert.equal(record.failure_class, 'EXTERNAL_ENVIRONMENT_FAILURE')
        assert.equal(recovery.action, 'RETRY_CURRENT_STEP')
      },
    },
    {
      id: 'F15',
      name: 'duplicate delivery preserves one immutable failure record',
      run: async env => {
        const record = createFailureRecord({
          failure_id: 'failure-f15',
          failure_class: 'HANDOFF_CONTRACT_FAILURE',
          owner: { authority: 'CONTRACT', identity: 'handoff-admission' },
          retryable: false,
          recoverable: false,
          safe_summary: 'Duplicate Handoff delivery was rejected as a replay.',
          occurred_at: NOW,
          sequence: 15,
        })
        const first = await env.recovery.failures.record(record)
        const second = await env.recovery.failures.record(record)
        assert.equal(first.failure_digest, second.failure_digest)
        assert.equal(env.recovery.failures.read().length, 1)
      },
    },
    {
      id: 'F16',
      name: 'stale Handoff revision is represented as a contract failure',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f16',
          failure_class: 'HANDOFF_CONTRACT_FAILURE',
          owner: 'CONTRACT',
          summary: 'Executor received a stale Handoff revision.',
          retryable: false,
          recoverable: true,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f16', 'attempt-f16', record.failure_id),
          action: 'ABORT_BRANCH',
        })
        assert.equal(record.failure_class, 'HANDOFF_CONTRACT_FAILURE')
        assert.equal(recovery.preserves_failure_history, true)
      },
    },
    {
      id: 'F17',
      name: 'INCONCLUSIVE validation remains untrusted for the recovery gate',
      run: async env => {
        const result = createValidationResult({
          validation_id: 'validation-f17',
          checkpoint_id: 'checkpoint-f17',
          execution_domain_id: 'domain-matrix-source',
          handoff_id: env.handoff.handoff_id,
          handoff_revision: env.handoff.handoff_revision,
          validator_identity: 'validator-matrix',
          status: 'INCONCLUSIVE',
          assertion_results: [{
            criterion_id: 'criterion-matrix',
            status: 'INCONCLUSIVE',
            evidence_ref_ids: [],
            reason_code: 'CHECKPOINT_EVIDENCE_MISSING',
            bounded_reason: 'The current evidence is insufficient.',
          }],
          evidence_refs: [],
          failure_classification: 'VALIDATION_INCONCLUSIVE',
          reason_code: 'VALIDATION_INCONCLUSIVE',
          logical_sequence: 17,
        })
        assert.equal(result.status, 'INCONCLUSIVE')
        assert.notEqual(result.status, 'PASS')
        const record = await failure(env, {
          id: 'failure-f17',
          failure_class: 'VALIDATION_FAILURE',
          owner: 'VALIDATOR',
          summary: 'Validation remained inconclusive.',
          retryable: true,
          recoverable: true,
          snapshot_id: env.snapshot.snapshot_id,
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f17', 'attempt-f17', record.failure_id),
          source_snapshot_id: env.snapshot.snapshot_id,
          action: 'ABORT_BRANCH',
        })
        assert.equal(recovery.action, 'ABORT_BRANCH')
      },
    },
    {
      id: 'F18',
      name: 'recovery failure creates another attributed record without erasing history',
      run: async env => {
        const record = await failure(env, {
          id: 'failure-f18',
          failure_class: 'RECOVERY_FAILURE',
          owner: 'RECOVERY',
          summary: 'The selected recovery attempt failed.',
          retryable: false,
          recoverable: false,
          snapshot_id: env.snapshot.snapshot_id,
          cause_reference: 'recovery-attempt-f18',
        })
        const recovery = await decision(env, {
          ...recoveryBase(env, 'recovery-f18', 'attempt-f18', record.failure_id),
          action: 'ABORT_BRANCH',
        })
        assert.equal(recovery.preserves_failure_history, true)
        assert.equal(env.recovery.failures.get(record.failure_id)?.failure_class, 'RECOVERY_FAILURE')
      },
    },
  ]

  for (const scenario of scenarios) {
    it(`${scenario.id} ${scenario.name}`, async () => {
      await scenario.run(await fixture())
    })
  }

  it('replays identical Snapshot and Recovery records idempotently and rejects collisions', async () => {
    const env = await fixture()
    const snapshot = env.snapshot
    const duplicateSnapshot = await env.recovery.snapshots.admit(snapshot)
    assert.equal(duplicateSnapshot.kind, 'DUPLICATE')

    const record = await failure(env, {
      id: 'failure-replay',
      failure_class: 'MODEL_FAILURE',
      owner: 'PROVIDER',
      summary: 'Replay identity test.',
      retryable: true,
      recoverable: true,
      operation_id: 'operation-replay',
    })
    const input = {
      ...recoveryBase(env, 'recovery-replay', 'attempt-replay', record.failure_id),
      action: 'RETRY_CURRENT_STEP' as const,
      operation_id: 'operation-replay',
    }
    const first = await decision(env, input)
    const duplicate = await decision(env, input)
    assert.equal(duplicate.decision_digest, first.decision_digest)
    await assert.rejects(
      env.recovery.decisions.decide({ ...input, reason: 'conflicting replay' }),
      /reused with different content/,
    )
  })
})
