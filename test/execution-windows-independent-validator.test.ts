import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createPublicKey, randomUUID } from 'node:crypto'
import os from 'node:os'
import { it } from 'node:test'
import { createWindowsValidatorSession } from '../src/multi-agent/windows-independent-validator-session.js'
import { createIndependentCodingValidatorV1, inspectIndependentCodingSnapshotV1, type IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { createCheckpointDecision } from '../src/runtime/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'

process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const initial = 'export function add(a: number, b: number): number { return a - b }\n'
const fixed = 'export function add(a: number, b: number): number { return a + b }\n'
const runner = "import assert from 'node:assert/strict'; const files=JSON.parse(process.env.MINICODE_CODING_FILES); const add=new Function(files['src/calculator.ts'].replaceAll(': number','').replace('export ','')+';return add')(); assert.equal(add(2,3),5); console.log('INDEPENDENT_BOUNDARY_NODE_PASS')\n"

for (const attack of ['', 'tamper', 'replay', 'cross-task', 'wrong identity', 'disconnect', 'serialized receipt']) {
  it('Windows validator offline boundary (not OS isolation): ' + (attack || 'bound observation and original authority'), async t => {
    const identity = { taskId: randomUUID(), runId: randomUUID(), sessionId: randomUUID() }
    const app = await setupCodingFixture({ workspaceParent: os.tmpdir(), identity,
      codingV2: { sourceFile: 'src/calculator.ts', initial, fixed, runner } })
    t.after(() => app.dispose())
    assert.ok(app.v2Host && app.v2Authorization)
    assert.equal(app.v2Host.request.scope.taskId, identity.taskId)
    assert.equal(app.v2Host.request.scope.runId, identity.runId)
    const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
      domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
      planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
      approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
    const validator = { request: app.v2Host.request, authorization: app.v2Authorization.signed,
      reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
      binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
      integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState }
    let checked = false
    const completion = createControlledCodingV2Completion({ coordinator: app.coordinator, request: app.base,
      checkpointControl: app.control, validator, independentProcessGate: async artifacts => {
        let snapshot: IndependentCodingSnapshot = structuredClone({ request: validator.request, authorization: validator.authorization,
          reviewerKeyId: validator.reviewerKeyId, reviewerPublicKeySpki: app.v2Authorization!.publicKeySpki,
          binding, testBinding: validator.testBinding, policy: app.policy, hostState: validator.readState(), artifacts })
        const session = createWindowsValidatorSession(snapshot, 'OS_PEER_TEST_FIXTURE')
        const packet = session.request('OS_PEER_TEST_FIXTURE')
        if (attack === 'disconnect') { session.fail(); throw new Error('OFFLINE_DISCONNECT') }
        if (attack === 'tamper') snapshot = { ...snapshot,
          artifacts: snapshot.artifacts.map(item => item.kind === 'TEST_COMMAND' ? { ...item, exitCode: 5 } : item) }
        const validation = await inspectIndependentCodingSnapshotV1(snapshot)
        if (attack === 'tamper') { assert.equal(validation.acceptance, 'VALIDATOR_REJECTED'); checked = true; throw new Error('TAMPER_REJECTED') }
        assert.equal(validation.acceptance, 'VALIDATOR_ACCEPTED', validation.reason)
        if (attack === 'serialized receipt') {
          assert.throws(() => createIndependentCodingValidatorV1(validator).consumeAcceptance(validation), /ACCEPTANCE_REQUIRED/)
          const copied = await createIndependentCodingValidatorV1(validator).validate(structuredClone(artifacts))
          assert.equal(copied.acceptance, 'VALIDATOR_REJECTED')
          checked = true; throw new Error('SERIALIZED_RECEIPT_REJECTED')
        }
        const message = { binding: packet.binding, validation }
        if (attack === 'cross-task') message.binding = { ...message.binding, taskId: 'other-task' }
        if (attack === 'wrong identity') {
          assert.throws(() => session.consume('WRONG_OS_PEER_FIXTURE', message), /IDENTITY/)
        } else if (attack === 'cross-task') assert.throws(() => session.consume('OS_PEER_TEST_FIXTURE', message), /BINDING/)
        else {
          session.consume('OS_PEER_TEST_FIXTURE', message)
          assert.throws(() => session.consume('OS_PEER_TEST_FIXTURE', message), /REPLAY/)
        }
        checked = true
        if (attack) throw new Error('OFFLINE_NEGATIVE_VERIFIED')
      } })
    const pending = (await codingFinalPending(app)).pending!
    const decisionRef = 'external-gate-final'
    if (!attack) {
      const checkpointBinding = app.control.binding({ ...app.base, result: pending.result, checkpointId: pending.checkpointId })
      app.records.set(decisionRef, { binding: checkpointBinding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
        issuedAt: app.now, expiresAt: new Date(Date.parse(app.now) + 60000).toISOString(),
        decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
          validation_id: checkpointBinding.validationId, decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
          reason_code: 'OFFLINE_EXTERNAL_GATE', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(checkpointBinding)}` }) })
    }
    const result = await completion.complete(decisionRef)
    if (!attack) {
      assert.equal(result.status, 'TASK_COMPLETED', JSON.stringify(result))
      assert.equal(app.domain.status, 'COMPLETED')
      assert.equal(app.coordinator.readCurrent().status, 'completed')
    } else {
      assert.equal(result.status, 'NOT_COMPLETED')
      assert.notEqual(app.domain.status, 'COMPLETED')
      assert.notEqual(app.coordinator.readCurrent().status, 'completed')
    }
    assert.equal(checked, attack !== 'disconnect')
    if (!attack) assert.equal(result.approval?.validation.acceptance, 'VALIDATOR_ACCEPTED')
  })
}
