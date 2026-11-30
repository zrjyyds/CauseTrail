import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createPublicKey, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createCheckpointDecision } from '../src/runtime/index.js'
import { CheckpointControlDecisionBridge } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'
import { trustedLookup } from './trusted-authorization-fixture.js'
import type { CodingArtifact } from '../src/multi-agent/coding-execution-evidence.js'
import { createTrialFailureEvidence, safeTrialFailureError } from '../src/multi-agent/trial-failure-telemetry.js'

process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const initial = 'export function add(a: number, b: number): number { return a - b }\n'
const fixed = 'export function add(a: number, b: number): number { return a + b }\n'
const runner = "import assert from 'node:assert/strict'; const files=JSON.parse(process.env.MINICODE_CODING_FILES); const source=files['src/calculator.ts']; const add=new Function(source.replaceAll(': number','').replace('export ','')+';return add')(); assert.equal(add(2,3),5); console.log('COMPLETION_TEST_PASS')\n"

async function setup(t: TestContext, attack = '', completionOptions: {
  independentProcessGate?: (artifacts: readonly CodingArtifact[]) => Promise<void>
  observeFailure?: (error: unknown) => void
} = {}) {
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/calculator.ts', initial, fixed, runner } })
  t.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  let expired = false, mutated = false, lookedUp = false
  const control = new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(app.records, async ref => {
    lookedUp = true
    if (attack === 'async file change' && !mutated) {
      await writeFile(app.sourcePath, initial)
      mutated = true
    }
    if (attack === 'async expiry') expired = true
    return app.records.get(ref)
  }), () => new Date(app.now))
  if (attack === 'post approval file change') {
    const apply = control.apply.bind(control)
    control.apply = async request => {
      const result = await apply(request)
      assert.equal(result.checkpointApproved, true)
      await writeFile(app.sourcePath, initial)
      return result
    }
  }
  if (attack === 'completion file change' || attack === 'completion expiry') {
    const complete = app.domain.complete.bind(app.domain)
    app.domain.complete = async () => {
      if (attack === 'completion file change') await writeFile(app.sourcePath, initial)
      else { await Promise.resolve(); expired = true }
      return complete()
    }
  }
  const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
    domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
    planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
    approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  const validator = { request: app.v2Host.request, authorization: app.v2Authorization.signed,
    reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
    binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
    integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState,
    clock: () => expired ? new Date(app.v2Host!.request.expiresAt) : new Date() }
  const options = { coordinator: app.coordinator, request: app.base, checkpointControl: control, validator, ...completionOptions }
  const completion = createControlledCodingV2Completion(options)
  return { app, completion, options, control, expire: () => { expired = true }, lookedUp: () => lookedUp }
}

for (const attack of ['', 'missing decision', 'checkpoint escalation', 'async file change', 'async expiry',
  'expired before validation', 'post approval file change', 'completion file change', 'completion expiry']) {
  it('controlled Coding V2 completion: ' + (attack || 'real Checkpoint and Coordinator success'), async t => {
    const { app, completion, control, expire, lookedUp } = await setup(t, attack)
    const pending = (await codingFinalPending(app)).pending!
    const state = app.v2Host!.readState(), calls = app.requests.length
    const decisionRef = 'controlled-final-approval'
    const binding = control.binding({ ...app.base, result: pending.result, checkpointId: pending.checkpointId })
    if (attack !== 'missing decision') app.records.set(decisionRef, {
      binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: app.now, expiresAt: new Date(Date.parse(app.now) + 60000).toISOString(),
      decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
        validation_id: binding.validationId, decision: attack === 'checkpoint escalation' ? 'ESCALATE' : 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
        reason_code: 'CONTROLLED_CODING_COMPLETION', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(binding)}` }),
    })
    if (attack === 'expired before validation') expire()
    const result = await completion.complete(decisionRef)
    if (!attack) {
      assert.equal(result.status, 'TASK_COMPLETED', JSON.stringify(result))
      assert.equal(result.approval?.checkpoint, 'CHECKPOINT_APPROVED')
      assert.equal(app.coordinator.readCurrent().status, 'completed')
      assert.equal(app.domain.status, 'COMPLETED')
      assert.equal(await app.source(), fixed)
    } else {
      assert.equal(result.status, 'NOT_COMPLETED', JSON.stringify(result))
      assert.notEqual(app.coordinator.readCurrent().status, 'completed')
      assert.notEqual(app.domain.status, 'COMPLETED')
      if (attack.startsWith('async')) {
        assert.equal(lookedUp(), true)
        assert.equal(result.approval?.validation.acceptance, 'VALIDATOR_ACCEPTED')
      }
      if (attack === 'missing decision') await app.approve(pending.result, pending.checkpointId)
      await app.coordinator.run()
      assert.notEqual(app.coordinator.readCurrent().status, 'completed')
      assert.notEqual(app.domain.status, 'COMPLETED')
    }
    assert.equal((await completion.complete(decisionRef)).status, 'NOT_COMPLETED')
    assert.deepEqual(app.v2Host!.readState(), state)
    assert.equal(app.requests.length, calls)
    t.diagnostic(JSON.stringify(result))
  })
}

it('adopted domain rejects direct legacy final approval and Executor completion claims', async t => {
  const { app, options } = await setup(t)
  assert.throws(() => createControlledCodingV2Completion(options), /BEFORE_EXECUTION/)
  const pending = (await codingFinalPending(app)).pending!
  await app.approve(pending.result, pending.checkpointId)
  const done = await app.coordinator.run()
  assert.notEqual(done.status, 'completed')
  assert.notEqual(app.domain.status, 'COMPLETED')
  assert.equal(done.finalTaskApproved, false)
  await assert.rejects(app.domain.complete())
})

for (const phase of ['independent gate', 'validator state', 'checkpoint apply'] as const) {
  for (const evidenceFailure of [false, true]) it(`completion preserves first error before rejection: ${phase}, evidence failure=${evidenceFailure}`, async t => {
    const original = Object.assign(new Error('synthetic private failure'), { code: 'EPIPE', errno: -32, syscall: 'write' })
    const failure = new Error('VALIDATOR_SYNTHETIC_INTEGRATION_FAILURE', { cause: original })
    const persistenceFailure = new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED')
    const observed: unknown[] = []
    const { app, completion, control } = await setup(t, '', {
      ...(phase === 'independent gate' ? { independentProcessGate: async () => { throw failure } } : {}),
      observeFailure(error) {
        observed.push(error)
        evidence.freezeControllerFailure(error)
        if (evidenceFailure) throw persistenceFailure
      },
    })
    const root = await mkdtemp(path.join(os.tmpdir(), 'completion-evidence-offline-'))
    t.after(async () => {
      assert.equal(path.dirname(root), os.tmpdir())
      assert.ok(path.basename(root).startsWith('completion-evidence-offline-'))
      await rm(root, { recursive: true })
    })
    const evidence = createTrialFailureEvidence(root, { taskDigest: 'a'.repeat(64), sourceSha256: 'b'.repeat(64), runnerSha256: 'c'.repeat(64) }, {
      taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
      initialAttemptId: 'offline-attempt-A', installationDigest: 'd'.repeat(64), grantId: randomUUID(),
      taskGrantDigest: 'e'.repeat(64), nodeSha256: 'f'.repeat(64), entrySha256: '1'.repeat(64),
    })
    const pending = (await codingFinalPending(app)).pending!
    if (phase === 'validator state') app.v2Host!.close()
    if (phase === 'checkpoint apply') control.apply = async () => { throw failure }
    // A closed host is a real existing rejection path; its exception must also
    // reach the same durable observer rather than being reconstructed from text.
    if (evidenceFailure) {
      await assert.rejects(completion.complete('offline-fault-decision'), error => {
        const safe = safeTrialFailureError(error)
        assert.ok(safe.errorChain.includes('TRIAL_EVIDENCE_PERSISTENCE_FAILED'))
        if (phase !== 'validator state') assert.equal(safe.firstUnderlyingError, 'EPIPE')
        return true
      })
    } else {
      const result = await completion.complete('offline-fault-decision')
      assert.equal(result.status, 'NOT_COMPLETED')
    }
    assert.equal(observed.length, 1)
    if (phase !== 'validator state') assert.equal(observed[0], failure)
    const frozen = JSON.parse(await readFile(path.join(root, 'failure-evidence/controller-first-failure.json'), 'utf8'))
    assert.equal(frozen.binding.taskId, app.domain.context.run.task_id)
    assert.equal(frozen.binding.runId, app.domain.context.run.run_id)
    assert.deepEqual(frozen.error, safeTrialFailureError(observed[0]))
    assert.equal(frozen.formalAcceptance, 'NOT_VERIFIED')
    assert.equal(JSON.stringify(frozen).includes('synthetic private failure'), false)
    assert.notEqual(app.domain.status, 'COMPLETED')
    assert.notEqual(app.coordinator.readCurrent().status, 'completed')
    assert.equal(app.coordinator.readCurrent().pending?.checkpointId, pending.checkpointId)
    assert.equal((await completion.complete('offline-retry')).status, 'NOT_COMPLETED')
    assert.equal(observed.length, 1)
  })
}

it('completion cannot be attached retroactively to an already executed workflow', async t => {
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/calculator.ts', initial, fixed, runner } })
  t.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  await codingFinalPending(app)
  const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
    domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
    planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
    approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  const options = { coordinator: app.coordinator, request: app.base, checkpointControl: app.control, validator: {
    request: app.v2Host.request, authorization: app.v2Authorization.signed,
    reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
    binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
    integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState } }
  assert.throws(() => createControlledCodingV2Completion(options), /BEFORE_EXECUTION/)
})
