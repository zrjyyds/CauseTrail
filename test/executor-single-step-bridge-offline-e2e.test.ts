import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setup, NOW } from './executor-single-step-fixture.js'
import { StaticTaskBudgetAllocation } from '../src/multi-agent/static-task-budget-allocation.js'
import { SupervisorHandoffBridge } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CheckpointRuntime, DeterministicEvidenceValidator, createCheckpointContract,
  createEvidenceRef, createValidationRequest, createBudgetUsage, addBudgetUsage, RuntimeContextFactory, ExecutionDomainRegistry } from '../src/runtime/index.js'
import type { SingleStepResult } from '../src/multi-agent/executor-single-step-bridge.js'

function taskAllocation(zeroExecutor = false, id = zeroExecutor ? 'ack-zero' : 'memory-single') {
  const supervisorContext = new RuntimeContextFactory({ namespace: 'formal-handoff' }).create({
    task_id: `task-${id}`, run_id: `run-${id}`, session_id: `session-${id}`, agent_id: `supervisor-${id}`, agent_role: 'supervisor' })
  const supervisorAllocation = createBudgetUsage({ turns: 1, input_tokens: 20000, output_tokens: 2048,
    provider_attempts: 1, agent_attempts: 1 })
  const executorAllocation = zeroExecutor ? createBudgetUsage() : createBudgetUsage({ turns: 1, tool_calls: 1,
    input_tokens: 20000, output_tokens: 2000, provider_attempts: 2, agent_attempts: 1 })
  return StaticTaskBudgetAllocation.create({ supervisorContext, executorId: `executor-${id}`, authorizationId: `authorization-${id}`,
    issuedAt: NOW, supervisorAllocation, executorAllocation, taskCap: addBudgetUsage(supervisorAllocation, executorAllocation) })
}

// A tool_called criterion proves invocation, not the returned bytes. Keep the
// content check independent, under control authority, with a real Checkpoint.
async function validateMemory(app: Awaited<ReturnType<typeof setup>>, result: SingleStepResult, observationFailure = false) {
  const observation = await app.trustedMemoryObservation(result)
  assert.ok(result.evidence)
  const { evidenceDigest, ...core } = result.evidence
  assert.equal(evidenceDigest, sha256Canonical(core))
  const tool = result.evidence.tools[0]
  assert.ok(tool)
  assert.equal(tool.outputDigest, sha256Canonical(tool.output))
  const binding = { execution_domain_id: app.domain.record.execution_domain_id,
    handoff_id: app.domain.handoff.handoff_id, handoff_revision: app.domain.handoff.handoff_revision,
    handoff_contract_digest: app.domain.handoff.contract_digest }
  const assertions = [{ criterion_id: 'memory-value', description: 'Exact MEMORY_VALUE_42 bytes', check: 'REFERENCE_IDENTITY' as const,
    evidence_type: 'STATE_ASSERTION' as const, expected_content_identity: sha256Canonical('MEMORY_VALUE_42') }]
  const checkpoint = new CheckpointRuntime({ execution_domain: app.domain, handoff: app.domain.handoff,
    control_authority_id: app.candidate.handoff.source_agent_id,
    contract: createCheckpointContract({ ...binding, checkpoint_id: 'memory-value-check', checkpoint_type: 'MANDATORY',
      trigger: { code: 'MEMORY_OBSERVED' }, created_by: app.candidate.handoff.source_agent_id, logical_sequence: 1,
      required_evidence: [{ criterion_id: 'memory-value', evidence_type: 'STATE_ASSERTION' }],
      acceptance_criteria_ref: { checkpoint_criteria: assertions } }) })
  await checkpoint.reach()
  const ref = createEvidenceRef({ ...binding, checkpoint_id: 'memory-value-check', evidence_id: 'memory-observation',
    produced_by: 'offline-memory-observer', evidence_type: 'STATE_ASSERTION', content_identity: sha256Canonical(observation.output),
    assertion_supported: ['memory-value'], logical_sequence: 2 })
  await checkpoint.submitEvidence(ref)
  const validator = new DeterministicEvidenceValidator({ identity: 'memory-content-validator',
    observe_evidence: observed => {
      if (observationFailure) throw new Error('SIMULATED_OBSERVATION_FAILURE')
      return observed.evidence_id === ref.evidence_id ? { content_identity: sha256Canonical(observation.output) } : undefined
    } })
  const validated = await checkpoint.validate(createValidationRequest({ ...binding, checkpoint_id: 'memory-value-check',
    validation_id: 'memory-content-validation', validator_identity: validator.identity,
    assertions,
    evidence_refs: [ref], context_projection: { step_id: 'A', attempt_id: app.request.attemptId },
    requested_by: app.candidate.handoff.source_agent_id, logical_sequence: 3 }), validator)
  assert.notEqual(checkpoint.status, 'APPROVED')
  assert.equal(app.domain.status, 'WAITING_FOR_CHECKPOINT')
  return validated
}

describe('Formal Supervisor proposal to admitted single-step memory execution', () => {
  it('joins Responses planning, independent review, Handoff, Runtime and exact evidence without final approval', async () => {
    const owner = taskAllocation()
    const app = await setup({ planningMode: 'single-step', taskBudget: owner })
    assert.equal(app.planningCalls, 1)
    assert.equal(app.proposal.executionAuthorized, false)
    assert.equal(app.proposal.semanticReview, 'PENDING_REVIEW')
    assert.equal(app.proposal.evidence.validation, 'PASSED')
    assert.ok(app.proposal.evidence.traceEventIds.length)
    assert.equal(app.proposal.evidence.reservationIds.length, 1)
    assert.equal(app.candidate.plan.steps.length, 1)
    assert.deepEqual(app.candidate.handoff.expected_outputs, ['MEMORY_VALUE_42'])
    assert.deepEqual(app.candidate.plan, app.proposal.plan)
    const result = await app.bridge.execute(app.request)
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(app.provider.calls().length, 2)
    assert.deepEqual(app.provider.calls()[0].tool_names, ['read_file'])
    assert.equal(app.calls.read, 1)
    assert.equal(app.calls.list, 0)
    assert.equal(result.evidence?.taskId, app.context.run.task_id)
    assert.equal(result.evidence?.runId, app.context.run.run_id)
    assert.equal(result.evidence?.planDigest, app.candidate.planDigest)
    assert.equal(result.evidence?.handoffDigest, app.domain.handoff.contract_digest)
    const traceIds = new Set(app.domain.trace.read().map(event => event.event_id))
    assert.ok(result.evidence?.traceEventIds.every(id => traceIds.has(id)))
    assert.equal((await validateMemory(app, result)).status, 'PASS')
    assert.equal(result.supervisorApproval, 'NOT_PERFORMED')
    assert.equal(result.checkpointApproved, false)
    await assert.rejects(app.domain.complete())
    assert.strictEqual(await app.bridge.execute(app.request), result)
    assert.equal(app.calls.read, 1)
    assert.equal(app.provider.calls().length, 2)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.deepEqual(ledger.reserved, createBudgetUsage())
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.equal(ledger.consumed.tool_calls, 1)
    const taskBudget = await owner.snapshot()
    assert.equal(taskBudget.supervisor?.consumed.provider_attempts, 1)
    assert.equal(taskBudget.executor?.consumed.provider_attempts, 2)
    assert.equal(taskBudget.consumed.provider_attempts, 3)
    assert.deepEqual(taskBudget.accountingExceeded, [])
    assert.deepEqual(taskBudget.roleAccountingExceeded, { supervisor: [], executor: [] })
  })

  it('rejects wrong tool content independently even when tool_called and the Executor completion claim pass', async () => {
    const app = await setup({ planningMode: 'single-step', toolOutput: 'WRONG_MEMORY_VALUE' })
    const result = await app.bridge.execute(app.request)
    assert.ok(result.ok) // The approved baseline only asserts tool_called.
    const validation = await validateMemory(app, result)
    assert.equal(validation.status, 'FAIL')
    assert.equal(validation.assertion_results[0].reason_code, 'ASSERTION_NOT_SATISFIED')
    assert.equal(result.checkpointApproved, false)
  })

  it('keeps a formally planned ACK with no tools/resources and zero Executor turns non-executable', async () => {
    const app = await setup({ planningMode: 'ack', taskBudget: taskAllocation(true) })
    assert.equal(app.proposal.executionAuthorized, false)
    assert.deepEqual(app.candidate.handoff.allowed_tools, [])
    assert.deepEqual(app.candidate.stepResourceTargets.A, [])
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'STEP_BUDGET_INSUFFICIENT')
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read, 0)
    assert.equal(result.checkpointApproved, false)
  })

  for (const mode of ['illegal', 'outside', 'tool-failure', 'model-failure', 'claim'] as const) {
    it(`retains failure and no blind replay across the complete planning chain: ${mode}`, async () => {
      const app = await setup({ planningMode: 'single-step', mode })
      const result = await app.bridge.execute(app.request)
      assert.equal(result.ok, false)
      assert.equal(result.checkpointApproved, false)
      const count = app.provider.calls().length
      const tools = app.calls.read
      assert.strictEqual(await app.bridge.execute(app.request), result)
      assert.equal(app.provider.calls().length, count)
      assert.equal(app.calls.read, tools)
      assert.equal(app.calls.list, 0)
      assert.deepEqual((await app.domain.budget.getLedgerSnapshot()).reserved, createBudgetUsage())
    })
  }

  it('rechecks trusted review after planning and before dispatch', async () => {
    const app = await setup({ planningMode: 'single-step' })
    app.approvals.clear()
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'APPROVAL_UNAVAILABLE_OR_REVOKED')
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read, 0)
  })

  it('cancels before dispatch without spending Executor budget or reviving on a repeated request', async () => {
    const app = await setup({ planningMode: 'single-step' })
    await app.domain.cancel()
    for (let i = 0; i < 2; i++) assert.equal((await app.bridge.execute(app.request)).ok, false)
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read, 0)
    assert.deepEqual((await app.domain.budget.getLedgerSnapshot()).consumed, createBudgetUsage())
  })

  it('cancels after model dispatch but before the tool and retains settled model accounting', async () => {
    const app: Awaited<ReturnType<typeof setup>> = await setup({ planningMode: 'single-step', beforeModelResult: async () => { await app.domain.cancel() } })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(result.checkpointApproved, false)
    assert.equal(app.provider.calls().length, 1)
    assert.equal(app.calls.read, 0)
    assert.deepEqual((await app.domain.budget.getLedgerSnapshot()).reserved, createBudgetUsage())
    assert.equal(app.domain.status, 'CANCELLED')
  })

  it('preserves a cancelled in-flight memory tool observation without validating it as completion', async () => {
    const app: Awaited<ReturnType<typeof setup>> = await setup({ planningMode: 'single-step', toolRun: async () => {
      await app.domain.cancel()
      return { ok: true, output: 'MEMORY_VALUE_42' }
    } })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(result.checkpointApproved, false)
    assert.equal(result.deterministicValidation, 'NOT_RUN')
    assert.equal(app.calls.read, 1)
    assert.equal(app.provider.calls().length, 1)
    assert.equal((await app.domain.budget.getLedgerSnapshot()).consumed.tool_calls, 1)
    assert.equal(app.domain.status, 'CANCELLED')
  })

  it('freezes the reviewed proposal and refuses a substituted candidate', async () => {
    const app = await setup({ planningMode: 'single-step' })
    assert.throws(() => { app.candidate.plan.steps[0].description = 'Silently replaced' }, TypeError)
    const changed = structuredClone(app.candidate)
    changed.plan.steps[0].description = 'Silently replaced'
    const result = await app.bridge.execute({ ...app.request, candidate: changed })
    assert.equal(result.ok, false)
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read, 0)
  })

  it('keeps independent validator observation failure inconclusive and Checkpoint unapproved', async () => {
    const app = await setup({ planningMode: 'single-step' })
    const result = await app.bridge.execute(app.request)
    const validation = await validateMemory(app, result, true)
    assert.equal(validation.status, 'INCONCLUSIVE')
    assert.equal(validation.failure_classification, 'VALIDATOR_FAILURE')
    await assert.rejects(app.domain.complete())
  })

  it('refuses completion evidence when trace recording becomes unavailable during execution', async () => {
    const app: Awaited<ReturnType<typeof setup>> = await setup({ planningMode: 'single-step', beforeModelResult: async () => { await app.domain.trace.close() } })
    const result = await app.bridge.execute(app.request)
    assert.equal(result.ok, false)
    assert.equal(result.evidenceComplete, false)
    assert.equal(result.checkpointApproved, false)
    assert.equal(app.domain.trace.health().incomplete, true)
    await assert.rejects(app.domain.complete())
  })

  it('detects a modified exported evidence object before making a content assertion', async () => {
    const app = await setup({ planningMode: 'single-step' })
    const result = await app.bridge.execute(app.request)
    const altered = structuredClone(result)
    assert.ok(altered.evidence)
    const forgedTool = { ...altered.evidence.tools[0], output: 'FORGED_VALUE' }
    const forged: SingleStepResult = { ...altered, evidence: { ...altered.evidence, tools: [forgedTool] } }
    await assert.rejects(validateMemory(app, forged), assert.AssertionError)
    assert.equal(result.checkpointApproved, false)
  })

  for (const fault of ['grant-id', 'binding-digest', 'cross-task', 'resource', 'tool'] as const) {
    it(`revalidates a real Planning Service proposal at the Handoff boundary: ${fault}`, async () => {
      const app = await setup({ planningMode: 'single-step' })
      const proposal = structuredClone(app.proposal)
      if (fault === 'grant-id') proposal.binding.grantId = 'wrong-grant'
      if (fault === 'binding-digest') proposal.binding.baselineDigest = '0'.repeat(64)
      if (fault === 'cross-task') proposal.binding.identity.task_id = 'another-task'
      if (fault === 'resource') proposal.stepResources[0].resourceIds = ['unapproved-resource']
      if (fault === 'tool') proposal.plan.steps[0].allowedTools = ['list_files']
      const registry = new ExecutionDomainRegistry()
      const bridge = new SupervisorHandoffBridge({ ...app.handoffOptions, registry })
      const rejected = await bridge.createCandidate(proposal, { handoffId: 'handoff-rejected', assignmentId: 'assignment-rejected' })
      assert.equal(rejected.ok, false)
      if (rejected.ok) assert.fail('Invalid proposal admitted')
      assert.equal(rejected.code, fault === 'resource' ? 'RESOURCE_AUTHORITY_EXCEEDED'
        : fault === 'tool' ? 'PLAN_UNKNOWN_TOOL' : 'PLAN_BASELINE_BINDING_MISMATCH')
      assert.equal(registry.getByHandoffId('handoff-rejected'), undefined)
      assert.equal(app.provider.calls().length, 0)
      assert.equal(app.calls.read, 0)
    })
  }

  for (const review of ['absent', 'rejected'] as const) {
    it(`requires independent review before a fresh domain exists: ${review}`, async () => {
      const app = await setup({ planningMode: 'single-step' })
      const registry = new ExecutionDomainRegistry()
      const bridge = new SupervisorHandoffBridge({ ...app.handoffOptions, registry })
      const prepared = await bridge.createCandidate(app.proposal, { handoffId: 'handoff-new', assignmentId: 'assignment-new' })
      assert.ok(prepared.ok)
      if (review === 'absent') app.approvals.clear()
      else {
        const previous = app.approvals.get(app.request.approvalRef)!
        assert.ok(previous.decision.decision === 'APPROVED')
        app.approvals.set(app.request.approvalRef, { ...previous, decision: { ...previous.decision,
          decision: 'REJECTED', request_id: prepared.candidate.approvalRequestId } })
      }
      const rejected = await bridge.admitCandidate(prepared.candidate, app.request.approvalRef)
      assert.equal(rejected.ok, false)
      if (rejected.ok) assert.fail('Unreviewed domain admitted')
      assert.equal(rejected.code, review === 'absent' ? 'APPROVAL_UNAVAILABLE_OR_REVOKED' : 'APPROVAL_BINDING_MISMATCH')
      assert.equal(registry.getByHandoffId('handoff-new'), undefined)
      assert.equal(app.calls.read, 0)
      assert.equal(app.provider.calls().length, 0)
    })
  }

  it('rejects a missing Executor Grant in the formal Handoff constructor', async () => {
    const app = await setup({ planningMode: 'single-step' })
    const missingGrant = { ...app.handoffOptions, registry: new ExecutionDomainRegistry() }
    Reflect.deleteProperty(missingGrant, 'executorBudgetGrant')
    assert.throws(() => new SupervisorHandoffBridge(missingGrant))
    assert.equal(app.provider.calls().length, 0)
    assert.equal(app.calls.read, 0)
  })

  function rehash(result: SingleStepResult, mutate: (evidence: NonNullable<SingleStepResult['evidence']>) => NonNullable<SingleStepResult['evidence']>) {
    assert.ok(result.evidence)
    const changed = mutate(structuredClone(result.evidence))
    const { evidenceDigest: _digest, ...core } = changed
    return { ...result, evidence: { ...core, evidenceDigest: sha256Canonical(core) } }
  }

  it('rejects wrong actual content replaced with correct exported content and recomputed hashes', async () => {
    const app = await setup({ planningMode: 'single-step', toolOutput: 'ACTUAL_WRONG_CONTENT' })
    const result = await app.bridge.execute(app.request)
    const forged = rehash(result, evidence => ({ ...evidence, tools: [{ ...evidence.tools[0],
      output: 'MEMORY_VALUE_42', outputDigest: sha256Canonical('MEMORY_VALUE_42') }] }))
    await assert.rejects(validateMemory(app, forged), /Result not issued/)
    assert.equal((await validateMemory(app, result)).status, 'FAIL')
    assert.equal(result.checkpointApproved, false)
  })

  it('rejects another task real result while allowing its own independently bound content check', async () => {
    const targetOwner = taskAllocation(false, 'provenance-target')
    const sourceOwner = taskAllocation(false, 'provenance-source')
    const target = await setup({ planningMode: 'single-step', taskBudget: targetOwner, toolOutput: 'TARGET_WRONG' })
    const source = await setup({ planningMode: 'single-step', taskBudget: sourceOwner })
    const wrong = await target.bridge.execute(target.request)
    const good = await source.bridge.execute(source.request)
    assert.notEqual(wrong.evidence?.taskId, good.evidence?.taskId)
    await assert.rejects(validateMemory(target, good), /Result not issued/)
    assert.equal((await validateMemory(source, good)).status, 'PASS')
    assert.equal((await validateMemory(target, wrong)).status, 'FAIL')
    assert.notEqual((await targetOwner.snapshot()).executor?.ledger_id, (await sourceOwner.snapshot()).executor?.ledger_id)
    assert.equal(wrong.checkpointApproved, false)
  })

  for (const field of ['taskId', 'runId', 'executorId', 'domainAttemptId', 'stepId', 'attemptId',
    'planDigest', 'planRevision', 'handoffDigest', 'handoffRevision', 'ledgerId', 'traceEventIds', 'reservationIds', 'tools'] as const) {
    it(`rejects rehashed exported association replacement: ${field}`, async () => {
      const app = await setup({ planningMode: 'single-step' })
      const result = await app.bridge.execute(app.request)
      const forged = rehash(result, evidence => ({ ...evidence, [field]: field === 'planRevision' || field === 'handoffRevision' ? 99
        : field === 'traceEventIds' || field === 'reservationIds' ? ['invented-record']
          : field === 'tools' ? [] : 'foreign-association' }))
      await assert.rejects(validateMemory(app, forged), /Result not issued/)
      assert.equal(app.calls.read, 1)
      assert.equal(result.checkpointApproved, false)
    })
  }

  it('rejects foreign evidence even when every exported identity is rewritten to the target', async () => {
    const target = await setup({ planningMode: 'single-step', toolOutput: 'TARGET_WRONG' })
    const source = await setup({ planningMode: 'single-step' })
    const wrong = await target.bridge.execute(target.request)
    const good = await source.bridge.execute(source.request)
    assert.ok(wrong.evidence)
    const forged = rehash(good, evidence => ({ ...wrong.evidence!, tools: evidence.tools }))
    await assert.rejects(validateMemory(target, forged), /Result not issued/)
    assert.equal(target.calls.read, 1)
    assert.equal(source.calls.read, 1)
  })

  it('rejects an unchanged deep copy because a digest is not formal issuance provenance', async () => {
    const app = await setup({ planningMode: 'single-step' })
    const result = await app.bridge.execute(app.request)
    await assert.rejects(validateMemory(app, structuredClone(result)), /Result not issued/)
    assert.equal((await validateMemory(app, result)).status, 'PASS')
  })

  it('keeps trusted output immune to mutation of a ToolResult alias', async () => {
    const alias = { ok: true, output: 'MEMORY_VALUE_42' }
    const app = await setup({ planningMode: 'single-step', toolRun: async () => alias })
    const result = await app.bridge.execute(app.request)
    alias.output = 'MUTATED_AFTER_EXECUTION'
    const observation = await app.trustedMemoryObservation(result)
    assert.ok(Object.isFrozen(observation))
    assert.equal(Reflect.set(observation, 'output', 'FORGED'), false)
    assert.equal(observation.output, 'MEMORY_VALUE_42')
    assert.equal((await validateMemory(app, result)).status, 'PASS')
  })

  for (const failure of ['no-tool', 'exception', 'incomplete', 'cancelled'] as const) {
    it(`does not issue a content PASS without a complete successful trusted observation: ${failure}`, async () => {
      const app: Awaited<ReturnType<typeof setup>> = await setup({ planningMode: 'single-step',
        ...(failure === 'no-tool' ? { mode: 'claim' as const } : {}),
        ...(failure === 'exception' ? { toolRun: async () => { throw new Error('OFFLINE_TOOL_THROW') } } : {}),
        ...(failure === 'incomplete' ? { noUsage: true } : {}),
        ...(failure === 'cancelled' ? { toolRun: async () => { await app.domain.cancel(); return { ok: true, output: 'MEMORY_VALUE_42' } } } : {}) })
      const result = await app.bridge.execute(app.request)
      await assert.rejects(validateMemory(app, result))
      assert.equal(result.checkpointApproved, false)
      assert.equal(app.calls.read, failure === 'no-tool' ? 0 : 1)
    })
  }

  it('reuses the issued result and private observation on an idempotent request without new tool work', async () => {
    const app = await setup({ planningMode: 'single-step' })
    const first = await app.bridge.execute(app.request)
    const second = await app.bridge.execute(app.request)
    assert.strictEqual(second, first)
    assert.strictEqual(await app.trustedMemoryObservation(first), await app.trustedMemoryObservation(second))
    assert.equal(app.calls.read, 1)
    assert.equal((await validateMemory(app, second)).status, 'PASS')
    assert.equal(second.supervisorApproval, 'NOT_PERFORMED')
    assert.equal(second.checkpointApproved, false)
  })
})
