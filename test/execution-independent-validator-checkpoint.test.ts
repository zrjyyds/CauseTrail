import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createPublicKey } from 'node:crypto'
import { it } from 'node:test'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'
import { getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { createIndependentCodingValidatorV1, validateAndApproveCodingV1 } from '../src/multi-agent/independent-coding-validator-v1.js'

const guard = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
process.env.MINICODE_P0_B_TEST_GUARD = guard
const initial = 'export function add(a: number, b: number): number { return a - b }\n'
const fixed = 'export function add(a: number, b: number): number { return a + b }\n'
const runner = "import assert from 'node:assert/strict'; const files=JSON.parse(process.env.MINICODE_CODING_FILES); const source=files['src/calculator.ts']; const add=new Function(source.replaceAll(': number','').replace('export ','')+';return add')(); assert.equal(add(2,3),5); console.log('REAL_CHECKPOINT_VALIDATOR_TEST_PASS')\n"

for (const missing of [false, true]) it('Validator V1 -> existing final Checkpoint: ' + (missing ? 'missing evidence holds completion' : 'accepted evidence permits completion'), async t => {
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/calculator.ts', initial, fixed, runner } })
  t.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  const pending = (await codingFinalPending(app)).pending!
  const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
    domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
    planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
    approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  const validator = createIndependentCodingValidatorV1({ request: app.v2Host.request, authorization: app.v2Authorization.signed,
    reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
    binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
    integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState })
  const artifacts = getSingleStepCodingEvidence(pending.result, app.domain)
  const budgetBefore = app.v2Host.readState()
  let approvalCalls = 0
  const decision = await validateAndApproveCodingV1(validator, missing ? artifacts.filter(item => item.kind === 'FILE_CHANGE') : artifacts, async () => {
    approvalCalls++
    assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
    return app.approve(pending.result, pending.checkpointId)
  })
  if (missing) {
    assert.equal(decision.validation.acceptance, 'VALIDATOR_REJECTED')
    assert.equal(decision.checkpoint, 'NOT_CONFIRMED')
    assert.throws(() => validator.consumeAcceptance(decision.validation), /ACCEPTANCE_REQUIRED/)
    const held = await app.coordinator.run()
    assert.equal(held.status, 'reviewing')
    assert.equal(held.finalTaskApproved, false)
    assert.equal(approvalCalls, 0)
    assert.deepEqual(app.v2Host.readState(), budgetBefore)
    return
  }
  assert.equal(decision.validation.execution, 'EXECUTION_COMPLETED')
  assert.equal(decision.validation.test, 'TEST_COMMAND_PASSED')
  assert.equal(decision.validation.acceptance, 'VALIDATOR_ACCEPTED', decision.reason)
  assert.equal(decision.checkpoint, 'CHECKPOINT_APPROVED')
  assert.equal(approvalCalls, 1)
  const done = await app.coordinator.run()
  assert.equal(done.status, 'completed')
  assert.equal(done.finalTaskApproved, true)
  assert.equal(await app.source(), fixed)
  assert.deepEqual(app.v2Host.readState(), budgetBefore)
  t.diagnostic(JSON.stringify({ decision, checkpoint: pending.checkpointId, status: done.status, artifacts }))
})
