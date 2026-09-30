import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  INTEGRATION_SCHEMA_VERSION,
  type ArtifactRef,
} from '../src/integration/supervisor-contract-v1/index.js'
import {
  CheckpointBarrierViolationError,
  CheckpointDecisionReplayConflictError,
  CheckpointRuntime,
  CheckpointValidationError,
  CheckpointValidationRegistry,
  DeterministicEvidenceValidator,
  RuntimeContextFactory,
  TraceCollector,
  createCheckpointContract,
  createCheckpointDecision,
  createEvidenceRef,
  createValidationRequest,
  evidenceContentIdentity,
  type CheckpointContract,
  type CreateEvidenceRefInput,
  type CreateValidationRequestInput,
} from '../src/runtime/index.js'

const NOW = '2026-09-29T00:00:00.000Z'
const VALIDATOR_ID = 'validator-service-001'

function trace(): TraceCollector {
  const context = new RuntimeContextFactory({ namespace: 'phase942-tests' }).create({
    task_id: 'task-phase942-001',
    run_id: 'run-phase942-001',
    session_id: 'session-phase942-001',
    agent_id: 'agent-supervisor-001',
    agent_role: 'supervisor',
  })
  return new TraceCollector(context.run, { clock: () => new Date(NOW) })
}

function contract(
  overrides: Partial<Parameters<typeof createCheckpointContract>[0]> = {},
): CheckpointContract {
  return createCheckpointContract({
    checkpoint_id: 'checkpoint-001',
    checkpoint_type: 'MANDATORY',
    execution_domain_id: 'domain-001',
    handoff_id: 'handoff-001',
    handoff_revision: 0,
    trigger: {
      code: 'TESTS_COMPLETED',
      owner: 'executor-001',
      causal_event_ref: 'event-executor-001',
    },
    required_evidence: [{
      criterion_id: 'criterion-tests',
      evidence_type: 'TEST_RESULT',
    }],
    acceptance_criteria_ref: {
      checkpoint_criteria: [{
        criterion_id: 'criterion-tests',
        description: 'The structured test result passes.',
        evidence_type: 'TEST_RESULT',
      }],
    },
    created_by: 'supervisor-001',
    logical_sequence: 0,
    ...overrides,
  })
}

function evidence(
  overrides: Partial<CreateEvidenceRefInput> = {},
) {
  return createEvidenceRef({
    evidence_id: 'evidence-001',
    evidence_type: 'TEST_RESULT',
    produced_by: 'executor-001',
    execution_domain_id: 'domain-001',
    checkpoint_id: 'checkpoint-001',
    handoff_id: 'handoff-001',
    handoff_revision: 0,
    content_identity: 'test-result:v1',
    assertion_supported: ['criterion-tests'],
    logical_sequence: 1,
    ...overrides,
  })
}

function validationRequest(
  overrides: Partial<CreateValidationRequestInput> = {},
) {
  return createValidationRequest({
    validation_id: 'validation-001',
    checkpoint_id: 'checkpoint-001',
    execution_domain_id: 'domain-001',
    handoff_id: 'handoff-001',
    handoff_revision: 0,
    validator_identity: VALIDATOR_ID,
    assertions: [{
      criterion_id: 'criterion-tests',
      description: 'The structured test result passes.',
      evidence_type: 'TEST_RESULT',
    }],
    evidence_refs: [evidence()],
    artifact_refs: [],
    context_projection: {
      task_id: 'task-phase942-001',
      checkpoint_id: 'checkpoint-001',
    },
    requested_by: 'supervisor-001',
    logical_sequence: 2,
    ...overrides,
  })
}

function validator(): DeterministicEvidenceValidator {
  return new DeterministicEvidenceValidator({
    identity: VALIDATOR_ID,
    observe_evidence: current => ({
      content_identity: current.content_identity,
      ...(current.evidence_type === 'TEST_RESULT'
        ? { test_result: { exit_code: 0, passed: 1, failed: 0 } }
        : {}),
    }),
  })
}

function decision(
  overrides: Partial<Parameters<typeof createCheckpointDecision>[0]> = {},
) {
  return createCheckpointDecision({
    decision_id: 'decision-001',
    idempotency_key: 'decision-key-001',
    checkpoint_id: 'checkpoint-001',
    validation_id: 'validation-001',
    decision: 'APPROVE_CONTINUE',
    decided_by: 'supervisor-001',
    reason_code: 'VALIDATION_PASSED',
    logical_sequence: 3,
    ...overrides,
  })
}

function artifact(overrides: Partial<ArtifactRef> = {}): ArtifactRef {
  return {
    schema_version: INTEGRATION_SCHEMA_VERSION,
    artifact_id: 'artifact-001',
    task_id: 'task-phase942-001',
    run_id: 'run-phase942-001',
    kind: 'TEST_RESULT',
    relative_path: 'reports/tests.json',
    sha256: 'a'.repeat(64),
    size_bytes: 12,
    media_type: 'application/json',
    created_at: NOW,
    producer: 'MINICODE',
    ...overrides,
  }
}

describe('Phase 9.4.2 Checkpoint and Validation foundation', () => {
  it('keeps the Executor behind the barrier until Supervisor approval and traces references', async () => {
    const runtimeTrace = trace()
    const checkpoint = new CheckpointRuntime({
      contract: contract(),
      trace: runtimeTrace,
      control_authority_id: 'supervisor-001',
    })

    await checkpoint.reach()
    assert.equal(checkpoint.status, 'WAITING_FOR_EVIDENCE')
    assert.equal(checkpoint.barrier.state, 'ACTIVE')
    assert.throws(
      () => checkpoint.assertProtectedContinuationAllowed('executor-next-step'),
      error => error instanceof CheckpointBarrierViolationError,
    )

    const submitted = evidence()
    assert.equal((await checkpoint.submitEvidence(submitted)).kind, 'NEW')
    assert.equal((await checkpoint.submitEvidence(submitted)).kind, 'DUPLICATE')
    assert.equal(checkpoint.status, 'READY_FOR_VALIDATION')

    const request = validationRequest({ evidence_refs: [submitted] })
    const result = await checkpoint.validate(
      request,
      validator(),
    )
    assert.equal(result.status, 'PASS')
    assert.equal(checkpoint.status, 'VALIDATING')
    assert.equal(checkpoint.barrier.state, 'ACTIVE')

    const appliedDecision = await checkpoint.applyDecision(decision({
      validation_id: result.validation_id,
    }))
    assert.equal(appliedDecision.decision, 'APPROVE_CONTINUE')
    assert.equal(checkpoint.status, 'APPROVED')
    assert.equal(checkpoint.barrier.state, 'RELEASED')
    checkpoint.assertProtectedContinuationAllowed('executor-next-step')
    assert.equal(await checkpoint.applyDecision(appliedDecision), appliedDecision)

    const traceEvents = runtimeTrace.read()
    assert.ok(traceEvents.some(event => (
      event.event_type === 'CHECKPOINT_CREATED'
      && event.checkpoint_id === checkpoint.contract.checkpoint_id
      && event.supervisor_identity === 'supervisor-001'
    )))
    assert.ok(traceEvents.some(event => event.event_type === 'CHECKPOINT_REACHED'))
    assert.ok(traceEvents.some(event => (
      event.event_type === 'EVIDENCE_SUBMITTED'
      && event.evidence_ref_ids?.includes(submitted.evidence_id)
    )))
    assert.ok(traceEvents.some(event => (
      event.event_type === 'VALIDATION_COMPLETED'
      && event.validation_id === result.validation_id
      && event.validator_identity === VALIDATOR_ID
    )))
    assert.ok(traceEvents.some(event => (
      event.event_type === 'CHECKPOINT_DECIDED'
      && event.decision_id === appliedDecision.decision_id
      && event.supervisor_identity === 'supervisor-001'
    )))
    assert.ok(traceEvents.some(event => (
      event.status === 'BLOCKED'
      && event.error_metadata?.code === 'CHECKPOINT_BARRIER_VIOLATION'
    )))

    await assert.rejects(
      checkpoint.applyDecision(decision({
        decision_id: 'decision-conflict',
        idempotency_key: 'decision-key-001',
        decision: 'ABORT',
        reason_code: 'CONFLICT',
      })),
      error => error instanceof CheckpointDecisionReplayConflictError,
    )
  })

  it('keeps FAIL and INCONCLUSIVE distinct and permits a later evidence request', async () => {
    const failedCheckpoint = new CheckpointRuntime({
      contract: contract({
        checkpoint_id: 'checkpoint-fail-001',
        acceptance_criteria_ref: {
          checkpoint_criteria: [{
            criterion_id: 'criterion-tests',
            description: 'The structured test result passes.',
            evidence_type: 'TEST_RESULT',
            expected_content_identity: 'test-result:v2',
          }],
        },
      }),
      control_authority_id: 'supervisor-001',
    })
    await failedCheckpoint.reach()
    const failedEvidence = evidence({ checkpoint_id: 'checkpoint-fail-001' })
    await failedCheckpoint.submitEvidence(failedEvidence)
    const failedRequest = validationRequest({
      checkpoint_id: 'checkpoint-fail-001',
      validation_id: 'validation-fail-001',
      evidence_refs: [failedEvidence],
      assertions: [{
        criterion_id: 'criterion-tests',
        description: 'The structured test result passes.',
        evidence_type: 'TEST_RESULT',
        expected_content_identity: 'test-result:v2',
      }],
    })
    const failedResult = await failedCheckpoint.validate(
      failedRequest,
      validator(),
    )
    assert.equal(failedResult.status, 'FAIL')
    assert.equal(failedCheckpoint.status, 'VALIDATING')
    await failedCheckpoint.applyDecision(decision({
      checkpoint_id: 'checkpoint-fail-001',
      validation_id: failedResult.validation_id,
      decision: 'REJECT_RETRY',
    }))
    assert.equal(failedCheckpoint.status, 'REJECTED')

    const inconclusiveCheckpoint = new CheckpointRuntime({
      contract: contract({ checkpoint_id: 'checkpoint-inconclusive-001' }),
      control_authority_id: 'supervisor-001',
    })
    await inconclusiveCheckpoint.reach()
    const firstEvidence = evidence({ checkpoint_id: 'checkpoint-inconclusive-001' })
    await inconclusiveCheckpoint.submitEvidence(firstEvidence)
    const inconclusiveRequest = validationRequest({
        checkpoint_id: 'checkpoint-inconclusive-001',
        validation_id: 'validation-inconclusive-001',
        evidence_refs: [firstEvidence],
        assertions: [{
          criterion_id: 'criterion-tests',
          description: 'The structured test result passes.',
          evidence_type: 'TEST_RESULT',
        }],
      })
    const inconclusiveResult = await inconclusiveCheckpoint.validate(
      inconclusiveRequest,
      new DeterministicEvidenceValidator({ identity: VALIDATOR_ID }),
    )
    assert.equal(inconclusiveResult.status, 'INCONCLUSIVE')
    await inconclusiveCheckpoint.applyDecision(decision({
      checkpoint_id: 'checkpoint-inconclusive-001',
      validation_id: inconclusiveResult.validation_id,
      decision: 'REQUEST_MORE_EVIDENCE',
      decision_id: 'decision-more-evidence',
      idempotency_key: 'decision-more-evidence-key',
      reason_code: 'CHECKPOINT_EVIDENCE_MISSING',
    }))
    assert.equal(inconclusiveCheckpoint.status, 'WAITING_FOR_EVIDENCE')

    const secondEvidence = evidence({
      evidence_id: 'evidence-test-002',
      checkpoint_id: 'checkpoint-inconclusive-001',
      evidence_type: 'TEST_RESULT',
      content_identity: 'test-result:v2',
    })
    await inconclusiveCheckpoint.submitEvidence(secondEvidence)
    const recoveredRequest = validationRequest({
      checkpoint_id: 'checkpoint-inconclusive-001',
      validation_id: 'validation-recovered-001',
      evidence_refs: [secondEvidence],
      assertions: [{
        criterion_id: 'criterion-tests',
        description: 'The structured test result passes.',
        evidence_type: 'TEST_RESULT',
      }],
      logical_sequence: 4,
    })
    const recoveredResult = await inconclusiveCheckpoint.validate(
      recoveredRequest,
      validator(),
    )
    assert.equal(recoveredResult.status, 'PASS')
    await inconclusiveCheckpoint.applyDecision(decision({
      checkpoint_id: 'checkpoint-inconclusive-001',
      validation_id: recoveredResult.validation_id,
      decision_id: 'decision-approve-after-evidence',
      idempotency_key: 'decision-approve-after-evidence-key',
    }))
    assert.equal(inconclusiveCheckpoint.status, 'APPROVED')
  })

  it('rejects stale artifact evidence and Handoff revision drift', async () => {
    const v1 = artifact()
    const v2 = artifact({
      sha256: 'b'.repeat(64),
    })
    const checkpointContract = contract({
      checkpoint_id: 'checkpoint-artifact-001',
      handoff_revision: 1,
      handoff_contract_digest: 'handoff-digest-v1',
      required_evidence: [{
        criterion_id: 'criterion-tests',
        evidence_type: 'ARTIFACT',
      }],
      acceptance_criteria_ref: {
        checkpoint_criteria: [{
          criterion_id: 'criterion-tests',
          description: 'The artifact is current.',
          evidence_type: 'ARTIFACT',
          expected_content_identity: evidenceContentIdentity(v1),
        }],
      },
    })
    let currentRevision = 1
    const checkpoint = new CheckpointRuntime({
      contract: checkpointContract,
      control_authority_id: 'supervisor-001',
      current_artifact_refs: [v1],
      current_handoff: () => ({
        handoff_id: 'handoff-001',
        handoff_revision: currentRevision,
        contract_digest: 'handoff-digest-v1',
      }),
    })
    await checkpoint.reach()
    const artifactEvidence = evidence({
      evidence_id: 'evidence-artifact-001',
      checkpoint_id: 'checkpoint-artifact-001',
      handoff_revision: 1,
      evidence_type: 'ARTIFACT',
      artifact_ref: v1,
      content_identity: evidenceContentIdentity(v1),
    })
    await checkpoint.submitEvidence(artifactEvidence)
    const request = validationRequest({
      checkpoint_id: 'checkpoint-artifact-001',
      validation_id: 'validation-artifact-001',
      handoff_revision: 1,
      evidence_refs: [artifactEvidence],
      artifact_refs: [v1],
      handoff_contract_digest: 'handoff-digest-v1',
      assertions: [{
        criterion_id: 'criterion-tests',
        description: 'The artifact is current.',
        evidence_type: 'ARTIFACT',
        expected_content_identity: evidenceContentIdentity(v1),
      }],
    })
    await checkpoint.startValidation(request)
    const result = validator().validate(request)
    checkpoint.observeCurrentArtifactRefs([v2])
    await assert.rejects(
      checkpoint.applyValidationResult(result),
      error => error instanceof CheckpointValidationError
        && error.code === 'CHECKPOINT_STALE_EVIDENCE',
    )

    currentRevision = 2
    await assert.rejects(
      checkpoint.submitEvidence(artifactEvidence),
      error => error instanceof CheckpointValidationError
        && error.code === 'HANDOFF_REVISION_MISMATCH',
    )
  })

  it('deduplicates Dynamic Checkpoints and rejects conflicting immutable identities', () => {
    const registry = new CheckpointValidationRegistry()
    const dynamic = contract({
      checkpoint_id: 'checkpoint-dynamic-001',
      checkpoint_type: 'DYNAMIC',
      trigger: {
        code: 'ENVIRONMENT_DRIFT',
        owner: 'runtime-001',
        causal_event_ref: 'event-drift-001',
      },
      required_evidence: [],
    })
    const first = registry.admit(dynamic)
    const duplicate = registry.admit(createCheckpointContract({
      ...dynamic,
      checkpoint_id: 'checkpoint-dynamic-002',
    }))
    assert.equal(first.kind, 'ADMITTED')
    assert.equal(duplicate.kind, 'DUPLICATE')
    assert.equal(duplicate.checkpoint, first.checkpoint)

    const conflict = contract({
      checkpoint_id: 'checkpoint-dynamic-001',
      checkpoint_type: 'DYNAMIC',
      trigger: {
        code: 'BUDGET_THRESHOLD',
        owner: 'runtime-001',
        causal_event_ref: 'event-budget-001',
      },
      required_evidence: [],
    })
    assert.throws(
      () => registry.admit(conflict),
      error => error instanceof CheckpointValidationError
        && error.code === 'CHECKPOINT_REPLAY_CONFLICT',
    )
  })
})
