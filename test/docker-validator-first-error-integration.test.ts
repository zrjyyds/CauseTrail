import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createWindowsLinuxDockerTestExecutor, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
  type WindowsLinuxDockerReady, type WindowsLinuxDockerTestInput, type WindowsLinuxDockerWorkerChannel } from '../src/execution/windows-linux-docker-bridge.js'
import type { CommandExecutionResult } from '../src/execution/types.js'
import type { CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createDockerJointValidatorExecution } from '../src/multi-agent/validator-trusted-execution.js'
import { createTrialFailureEvidence, safeTrialFailureError } from '../src/multi-agent/trial-failure-telemetry.js'
import { prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const source = 'export class TTLCache {}\n', imageId = 'sha256:' + 'a'.repeat(64)
const assets = prepareDockerTTLValidatorAssets('export default {}; export const libraries={};')
const deployment = { distribution: 'OFFLINE_ONLY', nodePath: '/private/node', nodeSha256: 'b'.repeat(64),
  workerPath: '/private/worker.mjs', workerSha256: 'c'.repeat(64) }
const binding: CodingBinding = { taskId: 'failure-task', runId: 'failure-run', domainAttemptId: 'domain',
  planDigest: 'd'.repeat(64), planRevision: 1, handoffDigest: 'e'.repeat(64), stepId: 'B', attemptId: 'attempt-b', approvalRef: 'approval' }

// Real Validator, Bridge and durable Evidence; only the remote IPC endpoint is
// injected. These checks establish no Windows/Docker/FORMAL execution provenance.
async function fixture(mode: 'ipc' | 'cleanup-failed' | 'late-success' | 'initial-ipc' | 'observer-failed' | 'settlement-failed' = 'ipc') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'validator-first-error-'))
  const candidatePath = path.join(root, 'candidate.ts'), marker = path.join(root, 'synthetic-remote-scene')
  await writeFile(candidatePath, source); await writeFile(marker, 'OFFLINE_REMOTE_SCENE')
  const evidence = createTrialFailureEvidence(root, { taskDigest: sha('task'), sourceSha256: sha(source), runnerSha256: sha('runner') },
    { taskId: binding.taskId, runId: binding.runId, initialAttemptId: 'attempt-a', installationDigest: '1'.repeat(64),
      grantId: randomUUID(), taskGrantDigest: '2'.repeat(64), nodeSha256: 'b'.repeat(64), entrySha256: '3'.repeat(64) })
  evidence.controllerStage('START_VERIFIED'); evidence.controllerStage('DERIVE_VERIFIED')
  const firstFile = path.join(root, 'failure-evidence/controller-first-failure.json')
  const settlementFile = path.join(root, 'failure-evidence/validator-failure-settlement.json')
  const events: string[] = [], abort = new AbortController(), observed: unknown[] = []
  const ipcError = Object.assign(new Error('BRIDGE_WORKER_STDIN_FAILED'), { code: 'EPIPE', syscall: 'write', errno: -32 })
  let started!: () => void, executionId: string | undefined
  const dispatched = new Promise<void>(resolve => { started = resolve })
  const gate = createDockerJointValidatorExecution({ mode: 'OFFLINE_PROTOCOL', taskId: binding.taskId, runId: binding.runId,
    candidatePath, candidateSha256: sha(source), installationDigest: '1'.repeat(64), runGrantDigest: '2'.repeat(64),
    admissionRequestDigest: '3'.repeat(64), imageId, runtimeSha256: deployment.nodeSha256,
    containerProgram: '/usr/local/bin/node', assets, signal: abort.signal, validForMs: 50,
    observeFailure(error, context) {
      events.push('FREEZE'); observed.push(error); assert.equal(existsSync(marker), true)
      assert.equal(context?.attemptId, binding.attemptId); executionId = context!.executionId
      if (mode === 'observer-failed') throw new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED')
      evidence.freezeControllerFailure(error, context)
    },
    observeFailureSettlement(error, context) {
      events.push('SETTLE'); assert.equal(context.controlRootCleanup, 'REMOVED')
      if (mode === 'settlement-failed') throw new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED')
      if (mode !== 'observer-failed') evidence.settleValidatorFailure(error, context)
    },
    createExecutor(preparation) {
      const launch = (): WindowsLinuxDockerWorkerChannel => {
        const frames: unknown[] = [], waiters: { resolve: (frame: unknown) => void; reject: (error: Error) => void }[] = []
        let input!: WindowsLinuxDockerTestInput, requestDigest = '', ready!: WindowsLinuxDockerReady, stopped = false, broken = false
        let exit!: (value: { exitCode: number; channelFailure?: Error }) => void
        const exited = new Promise<{ exitCode: number; channelFailure?: Error }>(resolve => { exit = resolve })
        const push = (frame: unknown) => { const waiting = waiters.shift(); if (waiting) waiting.resolve(frame); else frames.push(frame) }
        const disconnect = () => { broken = true; for (const waiting of waiters.splice(0)) waiting.reject(ipcError); exit({ exitCode: 7, channelFailure: ipcError }) }
        return { exited, receive: () => broken ? Promise.reject(ipcError) : frames.length ? Promise.resolve(frames.shift())
          : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
          terminate() { events.push('TERMINATE'); if (mode === 'cleanup-failed') throw new Error('BRIDGE_TERMINATION_FAILED') },
          send(raw) {
            const frame = raw as { kind: string; request: WindowsLinuxDockerTestInput; requestDigest: string }
            if (frame.kind === 'INPUT') {
              input = frame.request; requestDigest = frame.requestDigest
              ready = { kind: 'READY', requestDigest, deploymentDigest: input.deploymentDigest,
                taskId: input.taskId, runId: input.runId, imageId, containerId: '4'.repeat(64), workspacePath: preparation.workspacePath,
                createdReadbackDigest: '5'.repeat(64), physicalTransport: 'INJECTED_TEST_ONLY', executionBindingDigest: sha256Canonical(input.executionBinding) }
              push(ready)
            } else if (frame.kind === 'GO') { started(); if (mode === 'initial-ipc') disconnect() }
            else if (frame.kind === 'STOP' && !stopped) {
              stopped = true; events.push('STOP')
              if (mode !== 'observer-failed') {
                const first = JSON.parse(readFileSync(firstFile, 'utf8'))
                assert.equal(first.validator.executionId, executionId)
                assert.equal(first.authorization.derive, 'CONFIRMED_BY_PROTECTED_GETTER')
              }
              unlinkSync(marker)
              if (mode === 'cleanup-failed' || mode === 'late-success') {
                const result: CommandExecutionResult = { backend: 'docker', exitCode: 0, stdout: 'PASS', stderr: '', stdoutBytes: 4,
                  stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1,
                  containerId: ready.containerId, workspacePath: ready.workspacePath,
                  ...(mode === 'cleanup-failed' ? { errorCode: 'CLEANUP_FAILED' as const } : {}),
                  cleanupStatus: mode === 'cleanup-failed' ? 'failed' : 'success' }
                push({ kind: 'RESULT', result: { ...result, windowsLinuxBridge: { protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
                  scope: 'TEST_ONLY', proof: 'OFFLINE_BRIDGE_PROTOCOL', physicalTransport: 'INJECTED_TEST_ONLY',
                  requestDigest, deploymentDigest: input.deploymentDigest, taskId: input.taskId, runId: input.runId, imageId,
                  resultDigest: sha256Canonical(result), readyDigest: sha256Canonical(ready), configurationDigest: null,
                  privateWorkspace: ready.workspacePath, workspaceCleanup: mode === 'cleanup-failed' ? 'FAILED' : 'REMOVED',
                  containerCleanup: result.cleanupStatus, executionBindingDigest: sha256Canonical(input.executionBinding),
                  formalAcceptance: 'NOT_VERIFIED', liveEnabled: false } } })
                exit({ exitCode: 0 })
              } else disconnect()
            }
          } }
      }
      return createWindowsLinuxDockerTestExecutor({ deployment, files: preparation.files, imageId,
        commands: { '/usr/local/bin/node': '/usr/local/bin/node' }, executionBinding: preparation.binding,
        beforeCreate: preparation.beforeCreate, observeFailure: preparation.observeFailure, launch })
    } })
  return { gate, dispatched, events, observed, root, firstFile, settlementFile, abort, ipcError }
}

for (const mode of ['ipc', 'cleanup-failed', 'late-success'] as const) {
  it(`Validator first error integration freezes deadline before real Bridge STOP and retains ${mode}`, async test => {
    const app = await fixture(mode)
    test.mock.timers.enable({ apis: ['setTimeout'] })
    const running = app.gate.run(binding, sha(source))
    await app.dispatched
    test.mock.timers.tick(50)
    const error = await running.catch(error => error)
    const summary = safeTrialFailureError(error)
    assert.equal(summary.firstUnderlyingError, 'VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
    assert.equal(app.observed.length, 1); assert.deepEqual(app.events.slice(0, 2), ['FREEZE', 'STOP'])
    const firstBytes = await readFile(app.firstFile), first = JSON.parse(firstBytes.toString())
    assert.equal(first.validator.candidateSha256, sha(source)); assert.equal(first.validator.testManifestDigest, assets.testManifestDigest)
    assert.equal(first.validator.phase, 'VALIDATOR_COMPILE'); assert.equal(first.validator.phaseCleanup, 'NOT_CONFIRMED')
    const settled = JSON.parse(await readFile(app.settlementFile, 'utf8'))
    assert.equal(settled.firstFailure.sha256, sha(firstBytes)); assert.equal(settled.validator.executionId, first.validator.executionId)
    assert.equal(settled.error.firstUnderlyingError, 'VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
    assert.ok(settled.error.details.some((detail: { source?: string }) => detail.source === 'TRUSTED_DOCKER_BRIDGE'))
    app.gate.cancel!(new Error('VALIDATOR_LATE_CALLER_CANCELLED'))
    assert.ok((await readFile(app.firstFile)).equals(firstBytes))
    await assert.rejects(app.gate.closeAsync!(), /CLEANUP_NOT_CONFIRMED/)
    await assert.rejects(app.gate.run(binding, sha(source)), /EXECUTION_REPLAY/)
  })
}

it('Validator first error integration distinguishes caller cancellation and preserves preexisting IPC failure', async test => {
  const app = await fixture()
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const running = app.gate.run(binding, sha(source)); await app.dispatched
  app.abort.abort(new Error('VALIDATOR_CALLER_CANCELLED')); test.mock.timers.tick(50)
  assert.equal(safeTrialFailureError(await running.catch(error => error)).firstUnderlyingError, 'VALIDATOR_CALLER_CANCELLED')
  assert.equal(app.observed.length, 1); assert.deepEqual(app.events.slice(0, 2), ['FREEZE', 'STOP'])
  const ipc = await fixture('initial-ipc'), failed = ipc.gate.run(binding, sha(source))
  await ipc.dispatched
  assert.equal(safeTrialFailureError(await failed.catch(error => error)).firstUnderlyingError, 'BRIDGE_WORKER_STDIN_FAILED')
  assert.equal(ipc.observed[0], ipc.ipcError); assert.deepEqual(ipc.events.slice(0, 2), ['FREEZE', 'STOP'])
})

for (const mode of ['observer-failed', 'settlement-failed'] as const) {
  it(`Validator first error integration fails closed when ${mode} without suppressing cancellation`, async test => {
    const app = await fixture(mode)
    test.mock.timers.enable({ apis: ['setTimeout'] })
    const running = app.gate.run(binding, sha(source)); await app.dispatched; test.mock.timers.tick(50)
    const error = await running.catch(error => error), summary = safeTrialFailureError(error)
    assert.equal(summary.firstUnderlyingError, 'VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
    assert.ok(summary.errorChain.includes('TRIAL_EVIDENCE_PERSISTENCE_FAILED'))
    assert.equal(app.observed.length, 1); assert.ok(app.events.includes('STOP')); assert.ok(app.events.includes('TERMINATE'))
    assert.equal(existsSync(app.settlementFile), false)
    await assert.rejects(app.gate.closeAsync!(), /CLEANUP_NOT_CONFIRMED/)
  })
}
