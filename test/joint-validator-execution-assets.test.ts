import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { prepareJointValidatorTestOnlyFixture } from '../scripts/joint-validator-test-only-fixture.js'
import { runTestOnlyWindowsValidatorTrial } from '../src/multi-agent/same-process-trial-launcher.js'
import { createSupervisedTrialTransport, type TrialWorkerIO, type TrialWorkerExit } from '../src/multi-agent/trial-worker-supervision.js'
import { inspectIndependentCodingSnapshotV1 } from '../src/multi-agent/independent-coding-validator-v1.js'
import { NATIVE_VALIDATOR_FILES, JOINT_VALIDATOR_SID, assertNativeValidatorLaunch } from '../src/multi-agent/trial-native-validator.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'

for (const scenario of ['normal', 'wrong peer', 'wrong token', 'missing result', 'checkpoint refused'] as const) {
  it(`fixed joint execution assets OFFLINE: ${scenario}`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'joint-validator-assets-'))
    const runId = '075a045f24e645da9ef7833b79208a1f'
    const fixture = await prepareJointValidatorTestOnlyFixture({ root, taskId: 'TEST_ONLY_FIXED_ASSETS', runId,
      guard: fileURLToPath(new URL('./coding-v2-network-guard.mjs', import.meta.url)), observe: () => undefined,
      reviewCandidate: async preview => ({ decision: 'APPROVE', reviewDigest: preview.reviewDigest,
        candidateSha256: preview.candidateSha256, confirmedBy: 'OFFLINE_TEST' }),
      checkpointDecision: phase => scenario === 'checkpoint refused' && phase === 'TASK_FINAL' ? 'ESCALATE' : 'APPROVE_CONTINUE' })
    let dispatch!: Parameters<TrialWorkerIO['serve']>[0], exit!: (record: TrialWorkerExit) => void
    const exited = new Promise<TrialWorkerExit>(resolve => { exit = resolve })
    let launches = 0, cleanups = 0
    const io: TrialWorkerIO = {
      async serve(handler) { dispatch = handler; return { async close() {} } }, observe() {},
      async launch(_signal, request) {
        launches++
        assertNativeValidatorLaunch({ root: 'C:\\Program Files\\MiniCodeJointController\\versions\\fixture',
          taskId: fixture.task.taskId, runId, taskDigest: sha256Canonical(fixture.task), attemptId: `${runId}-attempt-B`,
          assets: NATIVE_VALIDATOR_FILES.map(file => ({ file, bytes: 1, sha256: 'b'.repeat(64) })) }, request)
        assert.equal(request.snapshot.request.scope.command.program, process.execPath)
        return { token: { pid: 42, sid: scenario === 'wrong token' ? 'S-1-5-21-1-2-3-1001' : JOINT_VALIDATOR_SID, elevated: false }, exited,
          async start() {
            const packet = JSON.parse(await dispatch(JSON.stringify({ operation: 'REQUEST' }), scenario === 'wrong peer' ? 'S-1-5-18' : JOINT_VALIDATOR_SID))
            assert.equal(packet.binding.snapshotDigest, sha256Canonical(request.snapshot))
            assert.equal(request.snapshot.testBinding?.attemptId, `${runId}-attempt-B`)
            if (scenario !== 'missing result') await dispatch(JSON.stringify({ operation: 'RESULT', binding: packet.binding,
              validation: await inspectIndependentCodingSnapshotV1(packet.snapshot), tamperRejected: true }), JOINT_VALIDATOR_SID)
            exit({ pid: 42, exitCode: 0, terminated: true, cause: 'NATURAL' })
          }, async cleanup() { cleanups++; return { pid: 42, terminated: true, forced: false } } }
      },
    }
    try {
      const result = await runTestOnlyWindowsValidatorTrial({ ...fixture.trial, windowsValidatorPreparation: {
        mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: JOINT_VALIDATOR_SID, timeoutMs: 1000,
        transport: createSupervisedTrialTransport(JOINT_VALIDATOR_SID, io) } })
      assert.equal(result.status, scenario === 'normal' ? 'TASK_COMPLETED' : 'NOT_COMPLETED')
      assert.equal(result.validationMode, 'OFFLINE_INJECTED_WINDOWS_VALIDATOR')
      assert.equal(launches, 1)
      assert.equal(cleanups, 1)
      assert.equal(fixture.execution.dispatches.length, 1)
      assert.equal(fixture.execution.dispatches[0].binding.attemptId, `${runId}-attempt-B`)
      assert.equal(fixture.trial.providers.snapshot().mode, 'MOCK_PREFLIGHT')
    } finally { await fixture.trial.providers.dispose() }
  })
}

it('fixed joint execution assets reject reusing a fixture', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'joint-validator-reuse-'))
  const options = { root, taskId: 'FIXTURE', runId: 'FRESH_RUN', guard: 'unused', reviewCandidate: async () => ({}),
    checkpointDecision: () => 'ESCALATE' as const, observe: () => undefined }
  const first = await prepareJointValidatorTestOnlyFixture(options)
  await first.trial.providers.dispose()
  await assert.rejects(prepareJointValidatorTestOnlyFixture(options), { code: 'EEXIST' })
})

it('fixed joint execution assets synchronize native asset sets and reject consumed Run5', async () => {
  const supervisor = await readFile('scripts/trial-windows-validator-host.ps1', 'utf8')
  assert.equal(NATIVE_VALIDATOR_FILES.length, 8)
  for (const file of NATIVE_VALIDATOR_FILES) assert.ok(supervisor.includes(`'${file}'`))
  assert.match(await readFile('scripts/build-t2-trusted-execution.mjs', 'utf8'), /5914b6aca80f46b9acc7b8e688075457/)
})
