import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { it } from 'node:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { createCodingV2Admission, signOfflineCodingV2, type CodingV2Scope } from '../src/multi-agent/coding-authorization-v2.js'
import { DOCKER_JOINT_CODING_BUDGET } from '../src/multi-agent/docker-joint-time-limits.js'
import { runBudgetOperation, runHumanApproval } from '../src/multi-agent/trial-run-lifecycle.js'
import { createTrialFailureEvidence } from '../src/multi-agent/trial-failure-telemetry.js'
import { codingToolOperationTimeoutMs } from '../src/multi-agent/coding-v2-trusted-host.js'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import { tokenFixture } from './trial-token-budget-fixture.js'

const h = 'a'.repeat(64)
function setup(parentMs = 300000, durationMs = 1200000) {
  const start = Date.now(), keys = generateKeyPairSync('ed25519')
  let now = start
  const scope: CodingV2Scope = { taskId: 'timeout-task', runId: 'timeout-run', planDigest: h, planRevision: 1,
    workspace: { root: path.resolve(os.tmpdir()), identity: h },
    files: [{ path: 'src/value.ts', access: 'WRITE', sha256: h }, { path: 'check.mjs', access: 'READ', sha256: h }],
    tools: ['read_file', 'write_file', 'run_command'], command: { program: process.execPath, programSha256: h,
      nodeOptionsSha256: h, preloadSha256: h, args: ['check.mjs'], cwd: '.', runnerSha256: h,
      transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS', timeoutMs: 5000, maxOutputBytes: 32768 },
    budget: { ...DOCKER_JOINT_CODING_BUDGET, maxDurationMs: durationMs } }
  const admission = createCodingV2Admission(scope, 'OFFLINE_TIMEOUT', keys.publicKey, () => new Date(now), undefined,
    new Date(start + parentMs).toISOString())
  admission.authorize(signOfflineCodingV2(admission.request, 'OFFLINE_TIMEOUT', keys.privateKey, 'APPROVED', 'Offline timeout contract only', new Date(now)))
  const binding = { taskId: scope.taskId, runId: scope.runId, planDigest: h, planRevision: 1,
    domainAttemptId: 'offline-domain', stepId: 'A', attemptId: 'offline-attempt', handoffDigest: h, approvalRef: 'offline-approval' }
  return { start, scope, admission, binding, keys, set: (offset: number) => { now = start + offset } }
}

it('bounded exact scope permits two operations beyond the old minute and still refuses a third execution', async () => {
  const f = setup(); f.set(90000)
  f.admission.assertDispatchLease()
  assert.equal(await f.admission.execute(f.binding, 'write_file', { path: 'src/value.ts', content: 'updated' }, async () => 'written'), 'written')
  assert.equal(await f.admission.execute(f.binding, 'run_command', { command: process.execPath, args: ['check.mjs'], cwd: '.' }, async () => 'tested'), 'tested')
  assert.equal(f.admission.readState().operations, 2)
  assert.equal(f.admission.readState().mutations, 1)
  assert.equal(f.admission.readState().executions, 1)
  await assert.rejects(f.admission.execute(f.binding, 'run_command', { command: process.execPath, args: ['check.mjs'], cwd: '.' }, async () => 'replayed'), /EXECUTION_LIMIT/)
})

it('parent expiry clamps the actual signed exact lease and expired dispatch remains closed', () => {
  const f = setup(120000)
  assert.equal(Date.parse(f.admission.request.expiresAt), f.start + 120000)
  assert.equal(f.admission.request.scope.budget.maxDurationMs, 1200000)
  f.set(120001)
  assert.throws(f.admission.assertDispatchLease, /LEASE_EXPIRED|EXPIRED/)
  assert.throws(f.admission.assertCurrent, /AUTHORIZATION_REQUIRED_OR_CLOSED/)
  assert.equal(f.admission.readState().operations, 0)
  assert.throws(() => createCodingV2Admission(f.scope, 'OFFLINE_TIMEOUT', f.keys.publicKey,
    () => new Date(f.start), undefined, new Date(f.start).toISOString()), /PARENT_AUTHORIZATION_EXPIRED/)
})

it('a shorter remaining active scope cannot be renewed by its larger absolute parent expiry', () => {
  const f = setup(3600000, 90000)
  assert.equal(Date.parse(f.admission.request.expiresAt), f.start + 90000)
  f.set(90001); assert.throws(f.admission.assertDispatchLease, /LEASE_EXPIRED|EXPIRED/)
})

it('human Checkpoint can wait beyond one minute without consuming active budget or renewing exact expiry', async () => {
  let utc = Date.now(), mono = 0
  const originalExpiry = new Date(utc + 300000).toISOString()
  const f = tokenFixture({ maxRunDurationMs: 1000 }, { utc: () => utc, monotonic: () => mono })
  assert.equal(await runHumanApproval(f.budget, 'CHECKPOINT_TASK_FINAL', async () => {
    utc += 90000; mono += 90000; return 'APPROVE_CONTINUE'
  }, originalExpiry), 'APPROVE_CONTINUE')
  const snapshot = f.budget.snapshot()
  assert.equal(snapshot.activeExecutionDurationMs, 0)
  assert.equal(snapshot.humanApprovalWaitDurationMs, 90000)
  assert.equal(originalExpiry, new Date(utc + 210000).toISOString())
})

it('Checkpoint expiry aborts the actual wait and cannot approve or extend its parent', async test => {
  test.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const f = tokenFixture()
  let signal: AbortSignal | undefined
  const wait = runHumanApproval(f.budget, 'CHECKPOINT_TASK_FINAL', async observed => {
    signal = observed; return new Promise<string>(() => {})
  }, new Date(Date.now() + 90000).toISOString())
  const rejection = assert.rejects(wait, /APPROVAL_AUTHORIZATION_EXPIRED/)
  test.mock.timers.tick(90000); await rejection
  assert.equal(signal!.aborted, true)
  f.budget.finish(false); assert.notEqual(f.budget.snapshot().status, 'COMPLETED')
})

it('execution timeout freezes the first error before cancellation and cleanup failure cannot replace it', async test => {
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const f = tokenFixture(), events: string[] = []
  const root = await mkdtemp(path.join(os.tmpdir(), 'docker-timeout-freeze-'))
  const evidence = createTrialFailureEvidence(root, { taskDigest: h, sourceSha256: h, runnerSha256: h }, {
    taskId: f.task.taskId, runId: f.task.runId, initialAttemptId: f.point.attemptId, installationDigest: h,
    grantId: f.grant.grantId, taskGrantDigest: h, nodeSha256: h, entrySha256: h })
  evidence.controllerStage('DERIVE_VERIFIED')
  const pending = runBudgetOperation(f.budget, { kind: 'COORDINATOR', name: 'FINAL_COMPLETION', attemptId: f.point.attemptId,
    timeoutMs: 90000, execute: async () => new Promise(() => {}),
    observeFailure(error) { evidence.freezeControllerFailure(error); events.push('frozen') },
    async cancel() { events.push('cleanup'); throw new Error('CLEANUP_TEST_FAILURE') } })
  const rejection = assert.rejects(pending, /TRIAL_COORDINATOR_DEADLINE_EXCEEDED/)
  test.mock.timers.tick(90000); await rejection
  assert.deepEqual(events, ['frozen', 'cleanup'])
  const saved = JSON.parse(await readFile(path.join(root, 'failure-evidence/controller-first-failure.json'), 'utf8'))
  assert.equal(saved.error.firstUnderlyingError, 'TRIAL_COORDINATOR_DEADLINE_EXCEEDED')
  assert.equal(saved.authorization.derive, 'CONFIRMED_BY_PROTECTED_GETTER')
  assert.equal(saved.authorization.replayAllowed, false)
  assert.equal(f.budget.snapshot().operations[0]!.status, 'TIMED_OUT')
  f.budget.finish(true); assert.notEqual(f.budget.snapshot().status, 'COMPLETED')
})

it('Docker tool grants cover preparation without enlarging the command or non-Docker budgets', () => {
  const { budget: runBudget } = tokenFixture({ maxToolExecutionDurationMs: 120000 })
  const { budget, command } = setup().scope
  const options = { budget, command: { command: command.program, args: ['check.mjs'] as [string],
    cwd: '.' as const, timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes }, runBudget }
  assert.equal(codingToolOperationTimeoutMs('run_command', options, true), 120000)
  assert.equal(codingToolOperationTimeoutMs('run_command', options, false), 5000)
  assert.equal(codingToolOperationTimeoutMs('run_command', { ...options, budget: { ...budget, maxDurationMs: 10000 } }, true), 10000)
})

it('outer budget aborts a stalled Docker preparation and runs cleanup', async test => {
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const f = tokenFixture({ maxToolExecutionDurationMs: 120000 })
  const { budget } = setup().scope
  const options = { budget, command: { command: process.execPath, args: ['check.mjs'] as [string],
    cwd: '.' as const, timeoutMs: 5000, maxOutputBytes: 32768 }, runBudget: f.budget }
  let signal: AbortSignal | undefined
  let cleaned = false
  const pending = runBudgetOperation(f.budget, { kind: 'TOOL', name: 'run_command', attemptId: f.point.attemptId,
    timeoutMs: codingToolOperationTimeoutMs('run_command', options, true), execute: async value => {
      signal = value
      return new Promise(() => {})
    }, async cancel() { cleaned = true } })
  const rejection = assert.rejects(pending, /TRIAL_TOOL_DEADLINE_EXCEEDED/)
  test.mock.timers.tick(5000)
  assert.equal(signal!.aborted, false)
  test.mock.timers.tick(115000)
  await rejection
  assert.equal(signal!.aborted, true)
  assert.equal(cleaned, true)
  assert.equal(f.budget.snapshot().operations[0]!.status, 'TIMED_OUT')
})

it('fixed Docker assembly uses parent clipping and separate human wait instead of the historical minute wrapper', async () => {
  const entry = await readFile('src/multi-agent/docker-joint-controller-entry.ts', 'utf8')
  assert.match(entry, /remainingActiveMs: Math\.min\(runBudget\.remainingActiveMs\(\), runBudget\.absoluteRemainingMs\(\)\)/)
  assert.match(entry, /Date\.parse\(state\.taskGrant\.expiresAt\)/)
  const session = await readFile('src/multi-agent/trial-coding-application-session.ts', 'utf8')
  assert.match(session, /checkpointDecision = automatic \? 'APPROVE_CONTINUE' : dockerJoint[\s\S]*?\? await runHumanApproval/)
  assert.match(session, /DOCKER_JOINT_COMPLETION_MARGIN_MS/)
  assert.match(session, /observeFailure: options\.observeFailure/)
})
