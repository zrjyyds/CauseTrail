import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createWindowsLinuxDockerTestExecutor, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL,
  type WindowsLinuxDockerReady, type WindowsLinuxDockerTestInput, type WindowsLinuxDockerTestResult,
  type WindowsLinuxDockerWorkerChannel } from '../src/execution/windows-linux-docker-bridge.js'
import type { CommandExecutionResult } from '../src/execution/types.js'
import { createDockerJointValidatorExecution, inspectTrustedValidatorExecution,
  type DockerJointValidatorExecutorPreparation } from '../src/multi-agent/validator-trusted-execution.js'
import { createDockerTTLBehaviorInput, evaluateDockerTTLBehaviorOutput, inspectDockerTTLCompileOutput,
  prepareDockerTTLValidatorAssets } from '../src/multi-agent/ttl-validator-assets.js'
import type { CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createIndependentCodingValidatorV1, validateAndApproveCodingV1 } from '../src/multi-agent/independent-coding-validator-v1.js'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'
import { createCheckpointDecision } from '../src/runtime/index.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { buildPortableTTLValidatorAssets } from '../scripts/build-joint-validator-test-only.js'
import { TTL_DEFECTIVE_STARTER } from '../src/multi-agent/real-model-coding-trial-task.js'
import { safeTrialFailureError } from '../src/multi-agent/trial-failure-telemetry.js'

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const source = 'export class TTLCache {}\n'
const compiled = `exports.TTLCache=class {
 constructor(clock=Date.now){this.clock=clock;this.entries=new Map()}
 set(key,value,ttl){const now=this.clock(),expires=now+ttl;if(!Number.isFinite(ttl)||ttl<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError();this.entries.set(key,{value,expires})}
 has(key){const e=this.entries.get(key);if(!e)return false;if(this.clock()>=e.expires){this.entries.delete(key);return false}return true}
 get(key){return this.has(key)?this.entries.get(key).value:undefined}
 delete(key){const live=this.has(key);this.entries.delete(key);return live}
}`
const assets = prepareDockerTTLValidatorAssets('export default {}; export const libraries={};')
const imageId = 'sha256:' + 'a'.repeat(64)
const deployment = { distribution: 'OFFLINE_ONLY', nodePath: '/private/node', nodeSha256: 'b'.repeat(64),
  workerPath: '/private/worker.mjs', workerSha256: 'c'.repeat(64) }
const binding: CodingBinding = { taskId: 'docker-validator-task', runId: 'docker-validator-run',
  domainAttemptId: 'domain', planDigest: 'd'.repeat(64), planRevision: 1, handoffDigest: 'e'.repeat(64),
  stepId: 'B', attemptId: 'attempt-b', approvalRef: 'approval' }
const containsError = (value: unknown, expected: unknown): boolean => value === expected
  || value instanceof AggregateError && value.errors.some(error => containsError(error, expected))
  || value instanceof Error && !!value.cause && containsError(value.cause, expected)

async function observations(directory: string, nonce: string, code = compiled) {
  await writeFile(path.join(directory, 'ttl-candidate-worker.mjs'), assets.candidateWorker)
  await writeFile(path.join(directory, 'ttl-candidate-adapter.mjs'), assets.candidateAdapter)
  await writeFile(path.join(directory, 'validator-candidate-input.json'), JSON.stringify(createDockerTTLBehaviorInput(code, nonce)))
  const result = spawnSync(process.execPath, ['ttl-candidate-worker.mjs'], { cwd: directory, windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }, encoding: 'utf8', timeout: 3000, maxBuffer: 131072 })
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '')
  return result.stdout
}

async function fixture(attack = '') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docker-validator-offline-'))
  const candidatePath = path.join(root, 'candidate.ts'); await writeFile(candidatePath, source, { flag: 'wx' })
  const events: string[] = [], preparations: DockerJointValidatorExecutorPreparation[] = []
  const abort = new AbortController()
  let authorized = true
  const options = { mode: 'OFFLINE_PROTOCOL' as const, taskId: binding.taskId, runId: binding.runId,
    candidatePath, candidateSha256: sha(source), installationDigest: '1'.repeat(64), runGrantDigest: '2'.repeat(64),
    admissionRequestDigest: '3'.repeat(64), imageId, runtimeSha256: deployment.nodeSha256,
    containerProgram: '/usr/local/bin/node', assets, signal: abort.signal,
    assertAuthorized: () => { if (!authorized) throw new Error('SYNTHETIC_RUN_REVOKED') },
    createExecutor(preparation: DockerJointValidatorExecutorPreparation) {
      preparations.push(preparation)
      const index = preparations.length
      if (attack === 'ordinary-json-result') return { backend: 'docker' as const, async execute() {
        return { backend: 'docker', exitCode: 0, stdout: '{}', stderr: '', stdoutBytes: 2, stderrBytes: 0,
          stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1, cleanupStatus: 'success' } as CommandExecutionResult
      } }
      const launch = (): WindowsLinuxDockerWorkerChannel => {
        const frames: unknown[] = [], waiters: ((frame: unknown) => void)[] = []
        const push = (frame: unknown) => { const waiter = waiters.shift(); if (waiter) waiter(frame); else frames.push(frame) }
        let input!: WindowsLinuxDockerTestInput, requestDigest = '', ready!: WindowsLinuxDockerReady
        let settle!: (exit: { exitCode: number | null; channelFailure?: Error }) => void
        const exited = new Promise<{ exitCode: number | null; channelFailure?: Error }>(resolve => { settle = resolve })
        const finish = async () => {
          const nonce = input.executionBinding!.nonce
          let stdout = index === 1 ? JSON.stringify({ protocol: 'causetrail-ttl-compiled-v1', nonce,
            candidateSha256: sha(source), compiled, compiledSha256: sha(compiled) })
            : await observations(preparation.workspacePath, nonce)
          if (attack === 'wrong-nonce' && index === 1) stdout = stdout.replace(nonce, randomUUID())
          const result: CommandExecutionResult = { backend: 'docker', containerId: ready.containerId, workspacePath: ready.workspacePath,
            exitCode: attack === 'compile-nonzero' && index === 1 ? 1 : 0, stdout, stderr: '', stdoutBytes: Buffer.byteLength(stdout),
            stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false, timedOut: attack === 'timeout', durationMs: 1,
            cleanupStatus: attack === 'cleanup-failure' ? 'failed' : 'success', sandbox: { profile: 'causetrail-linux-docker-candidate-v1',
              taskId: input.taskId, runId: input.runId, imageId, configurationDigest: 'f'.repeat(64),
              proof: 'OFFLINE_DOCKER_PROTOCOL', formalAcceptance: 'NOT_VERIFIED' } }
          const complete: WindowsLinuxDockerTestResult = { ...result, windowsLinuxBridge: {
            protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, scope: 'TEST_ONLY', proof: 'OFFLINE_BRIDGE_PROTOCOL',
            physicalTransport: 'INJECTED_TEST_ONLY', requestDigest, deploymentDigest: input.deploymentDigest,
            taskId: input.taskId, runId: input.runId, imageId, resultDigest: sha256Canonical(result),
            readyDigest: sha256Canonical(ready), configurationDigest: result.sandbox!.configurationDigest,
            privateWorkspace: ready.workspacePath, workspaceCleanup: 'REMOVED', containerCleanup: result.cleanupStatus,
            executionBindingDigest: sha256Canonical(input.executionBinding), formalAcceptance: 'NOT_VERIFIED', liveEnabled: false } }
          if (attack === 'cleanup-failure') {
            const failed = { ...complete, errorCode: 'SYNTHETIC_CLEANUP_FAILED' }
            failed.windowsLinuxBridge = { ...failed.windowsLinuxBridge, resultDigest: sha256Canonical({ ...result, errorCode: failed.errorCode }) }
            push({ kind: 'RESULT', result: failed })
          } else push({ kind: 'RESULT', result: complete })
          settle({ exitCode: 0, ...(attack === 'late-stderr' ? { channelFailure: new Error('BRIDGE_WORKER_STDERR_REJECTED') } : {}) })
        }
        return { exited, receive: () => frames.length ? Promise.resolve(frames.shift()) : new Promise(resolve => waiters.push(resolve)),
          terminate: () => { events.push('TERMINATE') }, send(raw) {
            const frame = raw as { kind: string; request: WindowsLinuxDockerTestInput; requestDigest: string }
            events.push(frame.kind)
            if (frame.kind === 'INPUT') {
              input = frame.request; requestDigest = frame.requestDigest
              ready = { kind: 'READY', requestDigest, deploymentDigest: input.deploymentDigest, taskId: input.taskId,
                runId: input.runId, imageId, containerId: String(index).repeat(64), workspacePath: preparation.workspacePath,
                createdReadbackDigest: '9'.repeat(64), physicalTransport: 'INJECTED_TEST_ONLY',
                executionBindingDigest: sha256Canonical(input.executionBinding) }
              if (attack === 'revoke-at-ready') authorized = false
              push(ready)
            } else if (frame.kind === 'GO' || frame.kind === 'STOP') void finish()
          } }
      }
      return createWindowsLinuxDockerTestExecutor({ deployment, imageId, files: preparation.files,
        commands: { '/usr/local/bin/node': '/usr/local/bin/node' }, executionBinding: preparation.binding,
        beforeCreate: preparation.beforeCreate, observeFailure: preparation.observeFailure, launch })
    } }
  return { options, root, events, preparations, abort }
}

it('Docker Validator assets separate compiler from candidate execution and expected answers', () => {
  assert.doesNotMatch(assets.compileRunner, /new Function|eval\(/)
  assert.doesNotMatch(assets.candidateWorker, /new Function|eval\(/)
  assert.match(assets.candidateAdapter, /new Function/)
  assert.equal(assets.contract.files.length, 4)
  assert.equal(assets.contract.bridgeCompilerBytes, 0)
  assert.equal(assets.contract.assetAuthority, 'PROTECTED_READONLY_DEPLOYMENT_REQUIRED')
  const input = createDockerTTLBehaviorInput(compiled, randomUUID())
  assert.equal(input.cases.length, 10)
  assert.ok(input.cases.every(test => !('expected' in test)))
})

it('fixed host behavior judge accepts real synthetic behavior and rejects off-by-one, fake PASS and wrong nonce', async () => {
  const { root } = await fixture(), nonce = randomUUID()
  const stdout = await observations(root, nonce)
  assert.equal(evaluateDockerTTLBehaviorOutput(stdout, nonce).checks, 10)
  assert.throws(() => evaluateDockerTTLBehaviorOutput(stdout, randomUUID()), /BEHAVIOR_REJECTED/)
  assert.throws(() => evaluateDockerTTLBehaviorOutput('{"passed":10,"failed":0}', nonce), /BEHAVIOR_REJECTED/)
  const wrong = await observations(root, nonce, compiled.replace('this.clock()>=e.expires', 'this.clock()>e.expires'))
  assert.throws(() => evaluateDockerTTLBehaviorOutput(wrong, nonce), /BEHAVIOR_REJECTED/)
})

it('compile output requires exact nonce, candidate bytes, compiled hash and schema', () => {
  const nonce = randomUUID(), output = { protocol: 'causetrail-ttl-compiled-v1', nonce, candidateSha256: sha(source), compiled, compiledSha256: sha(compiled) }
  assert.equal(inspectDockerTTLCompileOutput(JSON.stringify(output), nonce, sha(source)).compiledSha256, sha(compiled))
  for (const changes of [{ nonce: randomUUID() }, { candidateSha256: '4'.repeat(64) }, { compiledSha256: '5'.repeat(64) }, { pass: true }]) {
    assert.throws(() => inspectDockerTTLCompileOutput(JSON.stringify({ ...output, ...changes }), nonce, sha(source)), /COMPILER_OUTPUT_REJECTED/)
  }
})

it('two private Bridge receipts bind roles, same Task/Run, separate containers and one-time Validator consumption', async () => {
  const app = await fixture(), gate = createDockerJointValidatorExecution(app.options)
  const receipt = await gate.run(binding, sha(source))
  assert.equal(receipt.mode, 'OFFLINE_PROTOCOL'); assert.equal(receipt.dockerJoint!.checks, 10)
  assert.deepEqual(app.preparations.map(item => item.binding.role), ['VALIDATOR_COMPILE', 'VALIDATOR_CANDIDATE'])
  assert.ok(app.preparations.every(item => item.binding.taskId === binding.taskId && item.binding.runId === binding.runId))
  assert.notEqual(receipt.dockerJoint!.compile.containerId, receipt.dockerJoint!.candidate.containerId)
  assert.notEqual(receipt.dockerJoint!.compile.workspacePath, receipt.dockerJoint!.candidate.workspacePath)
  assert.equal(receipt.dockerJoint!.controlRootCleanup, 'REMOVED')
  await assert.rejects(lstat(receipt.workspacePath), { code: 'ENOENT' })
  for (const log of Object.values(receipt.dockerJoint!.logs)) {
    assert.equal(log.stdoutSha256, sha(log.stdout)); assert.equal(log.stderrSha256, sha(log.stderr))
  }
  assert.equal(JSON.parse(receipt.dockerJoint!.logs.compile.stdout).nonce, receipt.challenge.nonce)
  assert.equal(JSON.parse(receipt.dockerJoint!.logs.candidate.stdout).nonce, receipt.challenge.nonce)
  assert.ok(app.preparations[0]!.files.every(file => !file.path.includes('compiler')))
  assert.ok(app.preparations[1]!.files.every(file => !file.path.includes('trusted')))
  assert.equal(inspectTrustedValidatorExecution(gate).profile, 'DOCKER_JOINT_E2E_V1')
  assert.throws(() => gate.assertCurrent(binding, sha(source), structuredClone(receipt)), /PRIVATE_RECEIPT/)
  assert.throws(() => gate.assertCurrent({ ...binding, runId: 'other-run' }, sha(source), receipt), /PRIVATE_RECEIPT/)
  gate.consume(binding, sha(source), receipt)
  assert.throws(() => gate.consume(binding, sha(source), receipt), /RECEIPT_REPLAY/)
  await assert.rejects(gate.run(binding, sha(source)), /EXECUTION_REPLAY/)
})

for (const attack of ['ordinary-json-result', 'compile-nonzero', 'wrong-nonce', 'timeout', 'cleanup-failure', 'late-stderr', 'revoke-at-ready']) {
  it(`Docker Validator refuses ${attack} before candidate phase`, async () => {
    const app = await fixture(attack), gate = createDockerJointValidatorExecution(app.options)
    await assert.rejects(gate.run(binding, sha(source)))
    assert.equal(app.preparations.length, 1)
    if (attack === 'revoke-at-ready') assert.equal(app.events.includes('GO'), false)
  })
}

it('FORMAL refuses callbacks or claimed authority without protected execution provenance', async () => {
  const app = await fixture()
  assert.throws(() => createDockerJointValidatorExecution({ ...app.options, mode: 'FORMAL' }), /PROTECTED_EXECUTION_SOURCE_REQUIRED/)
  assert.throws(() => createDockerJointValidatorExecution({ ...app.options, mode: 'FORMAL', createExecutor: undefined,
    protectedAuthority: { kind: 'PROTECTED_DOCKER_JOINT_CONTROLLER_AUTHORITY', assertCurrent() {} } }), /PROTECTED.*(REQUIRED|REJECTED)/)
  assert.equal(app.preparations.length, 0)
})

it('candidate bytes and cancelled authorization fail before any Bridge launch', async () => {
  const app = await fixture(), gate = createDockerJointValidatorExecution(app.options)
  gate.prepare(binding, sha(source)); await writeFile(app.options.candidatePath, 'changed')
  await assert.rejects(gate.run(binding, sha(source)), /CANDIDATE_BINDING/)
  assert.equal(app.preparations.length, 0)
  const cancelled = await fixture(); cancelled.abort.abort(new Error('SYNTHETIC_CANCEL'))
  await assert.rejects(createDockerJointValidatorExecution(cancelled.options).run(binding, sha(source)), /SYNTHETIC_CANCEL/)
  assert.equal(cancelled.preparations.length, 0)
  assert.equal(sha(await readFile(app.options.candidatePath)), sha('changed'))
})

it('Docker Validator lifetime cancellation reaches the active executor and unproven cleanup refuses close', async () => {
  const app = await fixture()
  let dispatched!: () => void, activeSignal: AbortSignal | undefined, workspacePath = ''
  const started = new Promise<void>(resolve => { dispatched = resolve })
  const gate = createDockerJointValidatorExecution({ ...app.options, createExecutor(preparation) {
    workspacePath = preparation.workspacePath
    preparation.beforeCreate()
    return { backend: 'docker', async execute(request) {
      activeSignal = request.signal
      dispatched()
      await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }))
      throw new Error('SYNTHETIC_EXECUTOR_WITHOUT_CLEANUP_RECEIPT')
    } }
  } })
  const running = gate.run(binding, sha(source))
  await started
  const cancellation = new Error('SYNTHETIC_GATE_CANCEL')
  gate.cancel!(cancellation)
  assert.equal(activeSignal?.aborted, true)
  await assert.rejects(running, error => containsError(error, cancellation))
  await assert.rejects(gate.closeAsync!(), /VALIDATOR_DOCKER_CLEANUP_NOT_CONFIRMED/)
  await assert.rejects(lstat(path.dirname(workspacePath)), { code: 'ENOENT' })
  assert.equal(await readFile(app.options.candidatePath, 'utf8'), source)
})

it('Docker Validator bounded challenge allows two phases beyond the old minute while retaining 15-second command limits', async () => {
  const app = await fixture(), startedAt = Date.now(), timeouts: number[] = []
  let now = startedAt
  const gate = createDockerJointValidatorExecution({ ...app.options, clock: () => new Date(now), validForMs: 120000,
    createExecutor(preparation) {
      const executor = app.options.createExecutor(preparation)
      return { backend: executor.backend, async execute(request) {
        timeouts.push(request.timeoutMs!)
        const result = await executor.execute(request)
        now += 40000
        return result
      } }
    } })
  const challenge = gate.prepare(binding, sha(source)), receipt = await gate.run(binding, sha(source))
  assert.equal(Date.parse(challenge.expiresAt) - Date.parse(challenge.issuedAt), 120000)
  assert.equal(now - startedAt, 80000)
  assert.deepEqual(timeouts, [15000, 15000])
  gate.assertCurrent(binding, sha(source), receipt)
  gate.consume(binding, sha(source), receipt)
  assert.throws(() => gate.consume(binding, sha(source), receipt), /RECEIPT_REPLAY/)
  await gate.closeAsync!()
  assert.throws(() => createDockerJointValidatorExecution({ ...app.options, validForMs: 600001 }), /DEFINITION_REJECTED/)
})

it('Docker Validator extended challenge still expires and freezes before cleanup without starting the next phase', async () => {
  const app = await fixture(), startedAt = Date.now()
  let now = startedAt, frozenBeforeCleanup = false
  const gate = createDockerJointValidatorExecution({ ...app.options, clock: () => new Date(now), validForMs: 120000,
    createExecutor(preparation) {
      const executor = app.options.createExecutor(preparation)
      return { backend: executor.backend, async execute(request) {
        const result = await executor.execute(request)
        now += 120000
        return result
      } }
    },
    observeFailure(error) {
      assert.ok(error instanceof Error)
      assert.match(error.message, /CHALLENGE_EXPIRED/)
      frozenBeforeCleanup = existsSync(path.dirname(app.preparations[0]!.workspacePath))
    } })
  await assert.rejects(gate.run(binding, sha(source)), /CHALLENGE_EXPIRED/)
  assert.equal(frozenBeforeCleanup, true)
  assert.equal(app.preparations.length, 1)
  await gate.closeAsync!()
  assert.equal(existsSync(path.dirname(app.preparations[0]!.workspacePath)), false)
})

it('Docker Validator cancellation freezes the control reason before executor cleanup and preserves evidence failures', async () => {
  const app = await fixture()
  let dispatched!: () => void, workspacePath = '', frozenBeforeCleanup = false
  const started = new Promise<void>(resolve => { dispatched = resolve })
  const firstError = new Error('SYNTHETIC_EXECUTOR_FIRST_ERROR'), evidenceError = new Error('SYNTHETIC_EVIDENCE_WRITE_FAILED')
  const cancellation = new Error('SYNTHETIC_PARENT_CANCEL')
  const gate = createDockerJointValidatorExecution({ ...app.options,
    createExecutor(preparation) {
      workspacePath = preparation.workspacePath; preparation.beforeCreate()
      return { backend: 'docker', async execute(request) {
        dispatched()
        await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }))
        throw firstError
      } }
    },
    observeFailure(error) {
      assert.equal(error, cancellation)
      frozenBeforeCleanup = existsSync(path.dirname(workspacePath))
      throw evidenceError
    } })
  const running = gate.run(binding, sha(source))
  await started
  gate.cancel!(cancellation)
  await assert.rejects(running, error => {
    assert.ok(error instanceof AggregateError)
    assert.ok(containsError(error, cancellation))
    assert.ok(containsError(error, firstError))
    assert.ok(containsError(error, evidenceError))
    return true
  })
  assert.equal(frozenBeforeCleanup, true)
  assert.equal(existsSync(path.dirname(workspacePath)), false)
  await assert.rejects(gate.closeAsync!(), /CLEANUP_NOT_CONFIRMED/)
})

it('Docker Validator challenge deadline actually cancels the active process and freezes before cleanup', async test => {
  const app = await fixture(), now = Date.now()
  test.mock.timers.enable({ apis: ['setTimeout'] })
  let dispatched!: () => void, workspacePath = '', signal: AbortSignal | undefined, commandTimeout = 0, observed: unknown
  const started = new Promise<void>(resolve => { dispatched = resolve })
  const gate = createDockerJointValidatorExecution({ ...app.options, clock: () => new Date(now), validForMs: 50,
    createExecutor(preparation) {
      workspacePath = preparation.workspacePath; preparation.beforeCreate()
      return { backend: 'docker', async execute(request) {
        signal = request.signal; commandTimeout = request.timeoutMs!; dispatched()
        await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }))
        throw request.signal!.reason
      } }
    },
    observeFailure(error) {
      observed = error
      assert.equal(existsSync(path.dirname(workspacePath)), true)
    } })
  const running = gate.run(binding, sha(source))
  await started
  assert.equal(commandTimeout, 50)
  test.mock.timers.tick(49); assert.equal(signal!.aborted, false)
  test.mock.timers.tick(1); assert.equal(signal!.aborted, true)
  await assert.rejects(running, error => safeTrialFailureError(error).firstUnderlyingError === 'VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  assert.equal(observed, signal!.reason)
  assert.equal(existsSync(path.dirname(workspacePath)), false)
  await assert.rejects(gate.closeAsync!(), /CLEANUP_NOT_CONFIRMED/)
})

it('Docker formal scope cannot downgrade independent execution or obtain Checkpoint from ordinary JSON', async test => {
  process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/ttl-cache.ts', initial: 'initial', fixed: source, runner: 'fixed-runner' } })
  test.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  const request = { ...app.v2Host.request, formal: { version: 1 as const, executionMode: 'DOCKER_JOINT_E2E_V1' as const,
    taskId: app.context.run.task_id, runId: app.context.run.run_id, attemptId: 'attempt-b', approvalId: 'docker-approval',
    candidateSha256: sha(source), runnerSha256: sha('fixed-runner'), snapshotSha256: 'a'.repeat(64),
    docker: { installationDigest: '1'.repeat(64), runGrantDigest: '2'.repeat(64), workerDeploymentDigest: '3'.repeat(64),
      imageId, testManifestDigest: assets.testManifestDigest } } }
  const options = { request, authorization: app.v2Authorization.signed,
    reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
    binding, integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState,
    acceptanceScope: 'LEGACY_EVIDENCE_REVIEW' as const }
  let approvals = 0
  const denied = await validateAndApproveCodingV1(createIndependentCodingValidatorV1(options), [], async () => {
    approvals++; throw new Error('MUST_NOT_APPROVE')
  })
  assert.equal(denied.validation.acceptanceScope, 'INDEPENDENT_TEST_EXECUTION_REQUIRED')
  assert.equal(denied.validation.mode, 'DOCKER_JOINT_E2E_V1')
  assert.equal(denied.validation.reason, 'VALIDATOR_INDEPENDENT_TEST_EXECUTION_REQUIRED')
  assert.equal(denied.checkpoint, 'NOT_CONFIRMED'); assert.equal(approvals, 0)
  assert.throws(() => createIndependentCodingValidatorV1({ ...options,
    trustedTestExecution: { run: async () => ({ mode: 'FORMAL', exitCode: 0 }) } as never }), /CAPABILITY_REQUIRED/)
})

for (const attack of ['', 'wrong-nonce', 'cleanup-failure']) {
  it(`same Task/Run Bridge -> Docker Validator -> Checkpoint -> Coordinator OFFLINE_PROTOCOL: ${attack || 'accepted'}`, async test => {
    process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
    const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/ttl-cache.ts',
      initial: 'export class TTLCache { /* offline initial */ }\n', fixed: source,
      runner: "console.log('OFFLINE_CANDIDATE_SELF_CHECK_ONLY')\n" } })
    test.after(() => app.dispose())
    assert.ok(app.v2Host && app.v2Authorization)
    const remote = await fixture(attack)
    const observed: unknown[] = []
    const gate = createDockerJointValidatorExecution({ ...remote.options, taskId: app.context.run.task_id,
      runId: app.context.run.run_id, candidatePath: app.sourcePath })
    const codingBinding: CodingBinding = { taskId: app.context.run.task_id, runId: app.context.run.run_id,
      domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
      planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
      approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
    const completion = createControlledCodingV2Completion({ coordinator: app.coordinator, request: app.base,
      checkpointControl: app.control, observeFailure: error => { observed.push(error) }, validator: {
        request: app.v2Host.request, authorization: app.v2Authorization.signed,
        reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
        binding: codingBinding, testBinding: { ...codingBinding, stepId: 'B', attemptId: 'coding-attempt-B' },
        integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState,
        acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED', trustedTestExecution: gate,
        trustedTestDefinitionDigest: assets.testManifestDigest,
      } })
    const pending = (await codingFinalPending(app)).pending!
    const decisionRef = 'offline-protocol-final-decision', request = { ...app.base, result: pending.result, checkpointId: pending.checkpointId }
    const controlBinding = app.control.binding(request)
    app.records.set(decisionRef, { binding: controlBinding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: app.now, expiresAt: app.v2Host.request.expiresAt,
      decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
        validation_id: controlBinding.validationId, decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
        reason_code: 'OFFLINE_PROTOCOL_COMPLETION', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(controlBinding)}` }) })
    const result = await completion.complete(decisionRef)
    if (attack) {
      assert.equal(result.status, 'NOT_COMPLETED')
      assert.equal(result.approval?.checkpoint, 'NOT_CONFIRMED')
      assert.equal(result.approval?.validation.acceptance, 'VALIDATOR_REJECTED')
      assert.notEqual(app.checkpoint(pending.result, pending.checkpointId)?.status, 'APPROVED')
      assert.notEqual(app.domain.status, 'COMPLETED')
      assert.notEqual(app.coordinator.readCurrent().status, 'completed')
      assert.equal(observed.length, 1)
      assert.equal(remote.preparations.length, 1)
      // A bad nonce can still have confirmed cleanup; failed cleanup cannot.
      if (attack === 'cleanup-failure') await assert.rejects(gate.closeAsync!(), /CLEANUP_NOT_CONFIRMED/)
      else await gate.closeAsync!()
    } else {
      assert.equal(result.status, 'TASK_COMPLETED', result.reason)
      assert.equal(result.approval?.checkpoint, 'CHECKPOINT_APPROVED')
      assert.equal(app.domain.status, 'COMPLETED')
      assert.equal(app.coordinator.readCurrent().status, 'completed')
      const receipt = result.approval!.validation.trustedTestExecution!
      assert.equal(receipt.taskId, app.context.run.task_id)
      assert.equal(receipt.runId, app.context.run.run_id)
      assert.equal(receipt.candidateSha256, sha(source))
      assert.equal(receipt.testDefinitionDigest, assets.testManifestDigest)
      assert.equal(receipt.mode, 'OFFLINE_PROTOCOL')
      assert.equal(receipt.formalAcceptance, 'NOT_VERIFIED')
      assert.equal(receipt.liveEnabled, false)
      assert.equal(remote.preparations.length, 2)
      assert.equal(observed.length, 0)
      await assert.rejects(gate.run({ ...codingBinding, stepId: 'B', attemptId: 'coding-attempt-B' }, sha(source)), /REPLAY_REJECTED/)
      await gate.closeAsync!()
    }
    assert.equal((await completion.complete(decisionRef)).status, 'NOT_COMPLETED')
    test.diagnostic(JSON.stringify({ scope: 'PASS_OFFLINE_PROTOCOL_ONLY', attack: attack || 'none',
      taskId: app.context.run.task_id, runId: app.context.run.run_id, result: result.status,
      compilerAndCandidateChannels: remote.preparations.length, realDockerContainers: 0, realModelRequests: 0, formalAcceptance: 'NOT_VERIFIED' }))
  })
}

it('actual sealed compiler only compiles the defective starter and fixed host rejects its exact-expiry behavior', async test => {
  const root = await mkdtemp(path.resolve('../outputs/causetrail-docker-joint-v1-20261106/validator-local-compiler-'))
  const assetRoot = path.join(root, 'validator-assets')
  const portable = await buildPortableTTLValidatorAssets(assetRoot)
  const actual = prepareDockerTTLValidatorAssets(portable.compiler), nonce = randomUUID()
  await writeFile(path.join(assetRoot, 'ttl-compile.mjs'), actual.compileRunner, { flag: 'wx' })
  await writeFile(path.join(assetRoot, 'ttl-candidate-worker.mjs'), actual.candidateWorker, { flag: 'wx' })
  await writeFile(path.join(assetRoot, 'ttl-candidate-adapter.mjs'), actual.candidateAdapter, { flag: 'wx' })
  await mkdir(path.join(root, 'src'))
  await writeFile(path.join(root, 'src/ttl-cache.ts'), TTL_DEFECTIVE_STARTER, { flag: 'wx' })
  await writeFile(path.join(root, 'validator-challenge.json'), JSON.stringify({ protocol: 'causetrail-ttl-compile-challenge-v1',
    nonce, candidateSha256: sha(TTL_DEFECTIVE_STARTER) }), { flag: 'wx' })
  const result = spawnSync(process.execPath, [path.join(assetRoot, 'ttl-compile.mjs')], { cwd: root,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }, windowsHide: true,
    encoding: 'utf8', timeout: 15000, maxBuffer: 262144 })
  await writeFile(path.join(root, 'compile.stdout'), result.stdout, { flag: 'wx' })
  await writeFile(path.join(root, 'compile.stderr'), result.stderr, { flag: 'wx' })
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '')
  const output = inspectDockerTTLCompileOutput(result.stdout, nonce, sha(TTL_DEFECTIVE_STARTER))
  const stdout = await observations(root, nonce, output.compiled)
  await writeFile(path.join(root, 'behavior.stdout'), stdout, { flag: 'wx' })
  assert.throws(() => evaluateDockerTTLBehaviorOutput(stdout, nonce), /BEHAVIOR_REJECTED/)
  await writeFile(path.join(root, 'docker-validator-assets.json'), JSON.stringify(actual.contract, null, 2) + '\n', { flag: 'wx' })
  test.diagnostic(JSON.stringify({ scope: 'LOCAL_COMPILE_AND_SYNTHETIC_BEHAVIOR_NOT_DOCKER_OR_FORMAL', root,
    compilerSha256: sha(portable.compiler), compileRunnerSha256: sha(actual.compileRunner),
    candidateWorkerSha256: sha(actual.candidateWorker), testManifestDigest: actual.testManifestDigest,
    sourceSha256: sha(TTL_DEFECTIVE_STARTER), compiledSha256: output.compiledSha256,
    behavior: 'EXPECTED_REJECTION_OF_EXACT_EXPIRY_DEFECT' }))
})
