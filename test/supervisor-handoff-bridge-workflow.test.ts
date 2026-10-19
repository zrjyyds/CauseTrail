import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { SupervisorHandoffBridge, type SupervisorHandoffBridgeOptions, type WorkflowCheckpointPolicy } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { ExecutionDomainRegistry } from '../src/runtime/index.js'
import { setup } from './executor-single-step-fixture.js'

type ChangeControl = (options: SupervisorHandoffBridgeOptions) => SupervisorHandoffBridgeOptions
const assignment = { handoffId: 'workflow-handoff', assignmentId: 'workflow-assignment' }

async function fixture(changeControl: ChangeControl = options => options) {
  const app = await setup()
  const workflow = { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-B' }, finalCheckpointId: 'checkpoint-task-final' }
  const checkpoints = [...Object.values(workflow.stepCheckpoints), workflow.finalCheckpointId]
  const options = changeControl({ ...app.handoffOptions, registry: new ExecutionDomainRegistry(), workflow,
    mandatoryCheckpoints: checkpoints,
    checkpointReviewPolicy: checkpoints.map(checkpointId => ({ checkpointId, semanticReview: 'NOT_REQUIRED', adoption: 'AUTOMATIC' })) })
  return { ...app, workflow, options, bridge: new SupervisorHandoffBridge(options) }
}

describe('Control-owned workflow Checkpoint policy binding', () => {
  it('binds a frozen copy of both step Checkpoints and final Checkpoint to the issued Handoff', async () => {
    const app = await fixture()
    const expected = structuredClone(app.workflow)
    app.workflow.stepCheckpoints.A = 'mutated-after-construction'
    app.workflow.finalCheckpointId = 'mutated-after-construction-final'
    const result = await app.bridge.createCandidate(app.proposal, assignment)
    assert.ok(result.ok)
    const approved = app.bridge.getApprovedWorkflow(result.candidate)
    assert.deepEqual(approved, expected)
    assert.equal(approved, result.candidate.workflow)
    assert.ok(Object.isFrozen(approved))
    assert.ok(Object.isFrozen(approved!.stepCheckpoints))
    assert.ok(result.candidate.handoff.context_refs.includes(`workflow-checkpoints-${sha256Canonical(expected)}`))
    assert.equal(result.candidate.executionAuthorized, false)
    assert.equal(app.options.registry.getByHandoffId(assignment.handoffId), undefined)
  })

  it('preserves the entire legacy Handoff digest when no workflow is configured', async () => {
    const app = await setup()
    assert.equal(app.handoffBridge.getApprovedWorkflow(app.candidate), undefined)
    assert.equal(Object.hasOwn(app.candidate, 'workflow'), false)
    assert.ok(app.candidate.handoff.context_refs.every(ref => !ref.startsWith('workflow-checkpoints-')))
    const bridge = new SupervisorHandoffBridge({ ...app.handoffOptions, registry: new ExecutionDomainRegistry() })
    const result = await bridge.createCandidate(app.proposal, {
      handoffId: app.candidate.handoff.handoff_id, assignmentId: app.candidate.handoff.assignment_id })
    assert.ok(result.ok)
    assert.deepEqual(result.candidate.handoff, app.candidate.handoff)
    assert.equal(result.candidate.approvalRequestId, app.candidate.approvalRequestId)
  })

  const invalid: readonly [string, ChangeControl][] = [
    ['missing a step mapping', options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint-A' }, finalCheckpointId: 'checkpoint-task-final' } })],
    ['an extra step mapping', options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-B', C: 'checkpoint-C' }, finalCheckpointId: 'checkpoint-task-final' } })],
    ['a mapping for a different step', options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint-A', C: 'checkpoint-B' }, finalCheckpointId: 'checkpoint-task-final' } })],
    ['duplicate step Checkpoint IDs', options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-A' }, finalCheckpointId: 'checkpoint-task-final' } })],
    ['a final Checkpoint reused by a step', options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-B' }, finalCheckpointId: 'checkpoint-A' } })],
    ['an empty final Checkpoint ID', options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-B' }, finalCheckpointId: '' } })],
    ['an invalid step Checkpoint ID', options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint A', B: 'checkpoint-B' }, finalCheckpointId: 'checkpoint-task-final' } })],
    ['a missing mandatory Checkpoint', options => ({ ...options, mandatoryCheckpoints: ['checkpoint-A', 'checkpoint-B'],
      checkpointReviewPolicy: options.checkpointReviewPolicy!.filter(policy => policy.checkpointId !== 'checkpoint-task-final') })],
    ['an extra mandatory Checkpoint', options => ({ ...options,
      mandatoryCheckpoints: [...options.mandatoryCheckpoints, 'checkpoint-extra'] })],
    ['duplicate mandatory Checkpoints', options => ({ ...options,
      mandatoryCheckpoints: [...options.mandatoryCheckpoints, 'checkpoint-A'] })],
    ['a missing review policy', options => ({ ...options,
      checkpointReviewPolicy: options.checkpointReviewPolicy!.filter(policy => policy.checkpointId !== 'checkpoint-task-final') })],
    ['a null workflow', options => ({ ...options, workflow: null as unknown as WorkflowCheckpointPolicy })],
    ['an array of step mappings', options => ({ ...options,
      workflow: { stepCheckpoints: ['checkpoint-A', 'checkpoint-B'] as unknown as Readonly<Record<string, string>>, finalCheckpointId: 'checkpoint-task-final' } })],
    ['unknown workflow fields', options => ({ ...options,
      workflow: Object.assign({}, options.workflow!, { stepOnly: true }) })],
  ]
  for (const [name, changeControl] of invalid) {
    it(`rejects ${name} before issuing the candidate`, async () => {
      const app = await fixture(changeControl)
      const result = await app.bridge.createCandidate(app.proposal, assignment)
      assert.ok(!result.ok)
      assert.equal(result.stage, 'AUTHORITY')
      assert.equal(result.code, 'WORKFLOW_CHECKPOINT_POLICY_INVALID')
      assert.equal(app.options.registry.getByHandoffId(assignment.handoffId), undefined)
    })
  }

  it('requires exactly two validated plan steps for the workflow', async () => {
    const app = await fixture()
    const proposal = { ...app.proposal, plan: { ...app.proposal.plan, steps: [app.proposal.plan.steps[0]] },
      stepResources: [app.proposal.stepResources[0]] }
    const result = await app.bridge.createCandidate(proposal, assignment)
    assert.ok(!result.ok)
    assert.equal(result.code, 'WORKFLOW_CHECKPOINT_POLICY_INVALID')
  })

  it('keeps dependency validation in PlanValidator', async () => {
    const app = await fixture()
    app.proposal.plan.steps[0].dependsOn = ['B']
    const result = await app.bridge.createCandidate(app.proposal, assignment)
    assert.ok(!result.ok)
    assert.equal(result.code, 'PLAN_DEPENDENCY_CYCLE')
  })

  it('changes the Handoff and approval binding when control changes the step mapping', async () => {
    const first = await fixture()
    const second = await fixture(options => ({ ...options,
      workflow: { stepCheckpoints: { A: 'checkpoint-B', B: 'checkpoint-A' }, finalCheckpointId: 'checkpoint-task-final' } }))
    const original = await first.bridge.createCandidate(first.proposal, assignment)
    const changed = await second.bridge.createCandidate(second.proposal, assignment)
    assert.ok(original.ok && changed.ok)
    assert.notEqual(original.candidate.handoff.contract_digest, changed.candidate.handoff.contract_digest)
    assert.notEqual(original.candidate.approvalRequestId, changed.candidate.approvalRequestId)
    assert.throws(() => first.bridge.getApprovedWorkflow(changed.candidate), { code: 'CANDIDATE_NOT_ISSUED_BY_CONTROL' })
  })

  it('refuses copied or caller-modified candidates even with matching workflow digests', async () => {
    const app = await fixture()
    const result = await app.bridge.createCandidate(app.proposal, assignment)
    assert.ok(result.ok)
    assert.throws(() => app.bridge.getApprovedWorkflow(structuredClone(result.candidate)), { code: 'CANDIDATE_NOT_ISSUED_BY_CONTROL' })
    assert.throws(() => app.bridge.getApprovedWorkflow({ ...result.candidate, workflow: app.workflow }), { code: 'CANDIDATE_NOT_ISSUED_BY_CONTROL' })
  })

  it('does not let a model plan enable workflow mode on an ordinary control bridge', async () => {
    const app = await setup()
    Object.assign(app.proposal.plan, { workflow: { stepCheckpoints: { A: 'checkpoint-A', B: 'checkpoint-B' }, finalCheckpointId: 'checkpoint-final' } })
    const result = await app.handoffBridge.createCandidate(app.proposal, assignment)
    assert.ok(!result.ok)
    assert.equal(app.handoffBridge.getApprovedWorkflow(app.candidate), undefined)
  })
})
