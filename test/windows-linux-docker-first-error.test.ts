import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { bridgeSha256, createWindowsLinuxDockerTestExecutor, readWindowsLinuxDockerExecutionReceipt,
  WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, type DockerJointExecutionBinding, type WindowsLinuxDockerFailureContext,
  type WindowsLinuxDockerReady, type WindowsLinuxDockerTestInput, type WindowsLinuxDockerTestResult,
  type WindowsLinuxDockerWorkerChannel } from '../src/execution/windows-linux-docker-bridge.js'
import type { CommandExecutionResult } from '../src/execution/types.js'

const hash = 'd'.repeat(64), imageId = 'sha256:' + 'a'.repeat(64), containerId = 'b'.repeat(64)
const deployment = { distribution: 'OFFLINE_ONLY', nodePath: '/tmp/pinned/node', nodeSha256: hash,
  workerPath: '/tmp/pinned/worker.mjs', workerSha256: hash }

async function fixture(mode: 'IPC' | 'CLEANUP_FAILED' | 'LATE_SUCCESS' | 'CLEANED' = 'IPC', observerFailure?: Error) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'bridge-first-error-')))
  const workspace = path.join(root, 'workspace'); await mkdir(workspace)
  const content = 'export const value=1\n'
  await writeFile(path.join(workspace, 'candidate.mjs'), content)
  const binding: DockerJointExecutionBinding = { protocol: 'DOCKER_JOINT_E2E_V1', role: 'VALIDATOR_CANDIDATE',
    taskId: 'first-error-task', runId: 'first-error-run', attemptId: 'first-error-attempt-B',
    installationDigest: hash, runGrantDigest: hash, admissionRequestDigest: hash,
    candidateSha256: bridgeSha256(content), testManifestDigest: hash, workspaceDigest: sha256Canonical(workspace), nonce: randomUUID() }
  const abort = new AbortController(), events: string[] = [], observed: { error: unknown; context: WindowsLinuxDockerFailureContext }[] = []
  let input: WindowsLinuxDockerTestInput, requestDigest = '', ready: WindowsLinuxDockerReady
  let result: WindowsLinuxDockerTestResult | undefined, channelFailure: Error | undefined, stopped = false
  const ipcFailure = new Error('BRIDGE_SYNTHETIC_IPC_EPIPE')
  let started!: () => void, settleExit!: (value: { exitCode: number; channelFailure?: Error }) => void
  const running = new Promise<void>(resolve => { started = resolve })
  const frames: unknown[] = [], waiters: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = []
  const push = (frame: unknown) => { const waiter = waiters.shift(); if (waiter) waiter.resolve(frame); else frames.push(frame) }
  const channel: WindowsLinuxDockerWorkerChannel = {
    exited: new Promise(resolve => { settleExit = resolve }),
    receive() { if (channelFailure) return Promise.reject(channelFailure)
      if (frames.length) return Promise.resolve(frames.shift())
      return new Promise((resolve, reject) => waiters.push({ resolve, reject })) },
    terminate() { events.push('TERMINATE') },
    send(raw) {
      const frame = raw as { kind: 'INPUT' | 'GO' | 'STOP'; request: WindowsLinuxDockerTestInput; requestDigest: string }
      events.push(frame.kind)
      if (frame.kind === 'INPUT') {
        input = frame.request; requestDigest = frame.requestDigest
        ready = { kind: 'READY', requestDigest, deploymentDigest: input.deploymentDigest, taskId: input.taskId,
          runId: input.runId, imageId, containerId, workspacePath: workspace, createdReadbackDigest: hash,
          physicalTransport: 'INJECTED_TEST_ONLY', executionBindingDigest: sha256Canonical(binding) }
        push(ready)
      } else if (frame.kind === 'GO') started()
      else if (!stopped) {
        stopped = true; events.push('REMOTE_CLEANUP')
        if (mode === 'IPC') {
          channelFailure = ipcFailure
          for (const waiter of waiters.splice(0)) waiter.reject(ipcFailure)
          settleExit({ exitCode: 1, channelFailure: ipcFailure })
          return
        }
        const command: CommandExecutionResult = { backend: 'docker', exitCode: mode === 'LATE_SUCCESS' ? 0 : 1,
          stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false,
          timedOut: false, durationMs: 1, containerId, workspacePath: workspace,
          cleanupStatus: mode === 'CLEANUP_FAILED' ? 'failed' : 'success',
          ...(mode === 'LATE_SUCCESS' ? {} : { errorCode: 'COMMAND_FAILED' as const }) }
        result = { ...command, windowsLinuxBridge: { protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, scope: 'TEST_ONLY',
          proof: 'OFFLINE_BRIDGE_PROTOCOL', physicalTransport: 'INJECTED_TEST_ONLY', requestDigest,
          deploymentDigest: input.deploymentDigest, taskId: input.taskId, runId: input.runId, imageId,
          resultDigest: sha256Canonical(command), readyDigest: sha256Canonical(ready), configurationDigest: null,
          privateWorkspace: workspace, workspaceCleanup: mode === 'CLEANUP_FAILED' ? 'FAILED' : 'REMOVED',
          containerCleanup: command.cleanupStatus, executionBindingDigest: sha256Canonical(binding),
          formalAcceptance: 'NOT_VERIFIED', liveEnabled: false } }
        push({ kind: 'RESULT', result }); settleExit({ exitCode: 0 })
      }
    },
  }
  const executor = createWindowsLinuxDockerTestExecutor({ deployment, imageId, commands: { node: '/usr/local/bin/node' },
    files: [{ path: 'candidate.mjs', sha256: bridgeSha256(content) }], executionBinding: binding,
    beforeCreate() {}, launch: () => channel, observeFailure(error, context) {
      events.push('FREEZE'); observed.push({ error, context }); if (observerFailure) throw observerFailure
    } })
  const execute = () => executor.execute({ command: 'node', args: ['candidate.mjs'], taskId: binding.taskId,
    runId: binding.runId, workingDirectory: workspace, signal: abort.signal, timeoutMs: 1000, maxOutputBytes: 4096,
    beforeDispatch() {} })
  return { abort, binding, events, observed, running, execute, ipcFailure, result: () => result }
}

const first = (error: unknown) => { assert.ok(error instanceof AggregateError); return error.errors[0] }

it('Bridge keeps the original Validator deadline before STOP and later IPC exit cannot replace it', async () => {
  const app = await fixture(), deadline = new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  const pending = app.execute(); await app.running; app.abort.abort(deadline)
  await assert.rejects(pending, error => {
    assert.equal(first(error), deadline); assert.ok((error as AggregateError).errors.includes(app.ipcFailure)); return true
  })
  assert.equal(app.observed.length, 1); assert.equal(app.observed[0]!.error, deadline)
  assert.ok(app.events.indexOf('FREEZE') < app.events.indexOf('STOP'))
  assert.ok(app.events.indexOf('FREEZE') < app.events.indexOf('REMOTE_CLEANUP'))
  assert.equal(app.observed[0]!.context.phase, 'RUNNING')
  assert.equal(app.observed[0]!.context.taskId, app.binding.taskId)
  assert.equal(app.observed[0]!.context.runId, app.binding.runId)
  assert.equal(app.observed[0]!.context.attemptId, app.binding.attemptId)
  assert.equal(app.observed[0]!.context.candidateSha256, app.binding.candidateSha256)
  assert.equal(app.observed[0]!.context.testManifestDigest, app.binding.testManifestDigest)
  assert.equal(app.observed[0]!.context.executionBindingDigest, sha256Canonical(app.binding))
})

it('Bridge retains deadline and the actual failed cleanup result without issuing private provenance', async () => {
  const app = await fixture('CLEANUP_FAILED'), deadline = new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  const pending = app.execute(); await app.running; app.abort.abort(deadline)
  await assert.rejects(pending, error => {
    assert.equal(first(error), deadline)
    assert.equal(((error as Error).cause as WindowsLinuxDockerFailureContext).cleanupStatus, 'FAILED')
    assert.ok((error as AggregateError).errors.some(value => value instanceof Error && value.cause === app.result()))
    return true
  })
  assert.equal(readWindowsLinuxDockerExecutionReceipt(app.result()!), undefined)
})

it('Bridge distinguishes caller cancellation from deadline and freezes once under repeated abort', async () => {
  const app = await fixture('CLEANED'), cancellation = new Error('VALIDATOR_DOCKER_CANCELLED')
  const pending = app.execute(); await app.running
  app.abort.abort(cancellation); app.abort.abort(new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED'))
  await assert.rejects(pending, error => { assert.equal(first(error), cancellation); return true })
  assert.equal(app.observed.length, 1); assert.equal(app.observed[0]!.error, cancellation)
})

it('Bridge rejects a late successful RESULT after deadline and cannot turn it into a trusted execution receipt', async () => {
  const app = await fixture('LATE_SUCCESS'), deadline = new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  const pending = app.execute(); await app.running; app.abort.abort(deadline)
  await assert.rejects(pending, error => { assert.equal(first(error), deadline); return true })
  assert.equal(app.observed.length, 1)
  assert.equal(readWindowsLinuxDockerExecutionReceipt(app.result()!), undefined)
})

it('Bridge evidence callback failure preserves the original deadline and still stops and rejects execution', async () => {
  const evidenceFailure = new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED')
  const app = await fixture('CLEANED', evidenceFailure), deadline = new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  const pending = app.execute(); await app.running; app.abort.abort(deadline)
  await assert.rejects(pending, error => {
    assert.equal(first(error), deadline); assert.ok((error as AggregateError).errors.includes(evidenceFailure)); return true
  })
  assert.ok(app.events.includes('REMOTE_CLEANUP')); assert.equal(app.observed.length, 1)
  assert.equal(readWindowsLinuxDockerExecutionReceipt(app.result()!), undefined)
})

it('Bridge watchdog freezes its own bounded execution deadline before cooperative remote cleanup', async test => {
  const app = await fixture('CLEANED')
  test.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = app.execute(); await app.running
  test.mock.timers.tick(30999); assert.equal(app.observed.length, 0)
  test.mock.timers.tick(1)
  await assert.rejects(pending, error => {
    assert.ok(first(error) instanceof Error)
    assert.equal((first(error) as Error).message, 'BRIDGE_EXECUTION_DEADLINE_EXCEEDED'); return true
  })
  assert.ok(app.events.indexOf('FREEZE') < app.events.indexOf('REMOTE_CLEANUP'))
})
