import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { randomUUID, generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it, mock } from 'node:test'
import { createWindowsLinuxDockerTestExecutor, bridgeSha256, inspectWindowsLinuxDockerTestInput,
  assertWindowsLinuxDockerExecutionReceipt, readWindowsLinuxDockerExecutionReceipt, launchWindowsLinuxDockerTestWorker,
  type DockerJointExecutionBinding, type WindowsLinuxDockerTestInput, type WindowsLinuxDockerReady,
  type WindowsLinuxDockerTestResult, type WindowsLinuxDockerWorkerDeployment, type WindowsLinuxDockerWorkerChannel } from '../src/execution/windows-linux-docker-bridge.js'
import { executeWindowsLinuxDockerTestRequest } from '../src/execution/windows-linux-docker-worker.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createStdioDockerFixture } from './windows-linux-docker-stdio-fixture.js'
import type { DockerCliResult, DockerCliRunner } from '../src/execution/types.js'
import { createCodingV2Admission, signOfflineCodingV2 } from '../src/multi-agent/coding-authorization-v2.js'
import { createTrustedDockerCandidateMutation, assertTrustedDockerCandidateMutation,
  inspectTrustedDockerCandidateMutation, inspectTrustedDockerCandidateExecution,
  createTrustedDockerCandidateExecution, candidateExecutionReceipt, assertTrustedDockerCandidateReceipt,
  isTrustedDockerCandidateReceipt } from '../src/multi-agent/trusted-candidate-execution.js'
import { createCodingWorkspaceTools } from '../src/multi-agent/coding-workspace-tools.js'
import { createCodingEvidenceAuthority, bindCodingV2EvidenceAuthority, isTrustedCodingArtifact,
  withCodingBinding } from '../src/multi-agent/coding-execution-evidence.js'

const hash = 'd'.repeat(64), imageId = 'sha256:' + 'a'.repeat(64)
const deployment: WindowsLinuxDockerWorkerDeployment = { distribution: 'TEST_ONLY_LINUX', nodePath: '/tmp/pinned/node',
  nodeSha256: hash, workerPath: '/tmp/pinned/worker.mjs', workerSha256: hash, dockerAccess: 'USER_SOCKET',
  accessContract: { protocol: 'causetrail-linux-docker-access-v1', linuxUser: 'zrj', uid: 1000, gid: 1000,
    requiredGroups: [986], endpoint: 'unix:///var/run/docker.sock', daemonId: 'SYNTHETIC_ENGINE', daemonVersion: '29.9.3',
    architecture: 'amd64', imageId, dockerCliSha256: hash, runtimeDependencies: [] } }
const output = (stdout = ''): DockerCliResult => ({ stdout, stderr: '', stdoutBytes: Buffer.byteLength(stdout), stderrBytes: 0,
  exitCode: 0, stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 1 })
const beforeSource = 'export const value=1\n', afterSource = 'export const value=2\n'

async function fixture(attack = '', cancel?: AbortController) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docker-joint-binding-')))
  const workspace = path.join(root, 'workspace'); await mkdir(workspace); await mkdir(path.join(workspace, 'src'))
  await writeFile(path.join(workspace, 'src/ttl-cache.ts'), beforeSource)
  const events: string[] = []
  let lastInput: WindowsLinuxDockerTestInput | undefined, finalResult: WindowsLinuxDockerTestResult | undefined
  const binding: DockerJointExecutionBinding = { protocol: 'DOCKER_JOINT_E2E_V1', role: 'CANDIDATE', taskId: 'joint-task',
    runId: 'joint-run', attemptId: 'joint-attempt-B', installationDigest: hash, runGrantDigest: hash,
    admissionRequestDigest: hash, candidateSha256: bridgeSha256(beforeSource), testManifestDigest: hash,
    workspaceDigest: sha256Canonical(workspace), nonce: randomUUID() }
  const launch = (selected: WindowsLinuxDockerWorkerDeployment): WindowsLinuxDockerWorkerChannel => {
    events.push('LAUNCH')
    const base = createStdioDockerFixture(path.join(root, randomUUID() + '.jsonl'), 0)
    let linuxWorkspace = '', started = false
    const runner: DockerCliRunner = async (args, cliOptions) => {
      const command = args[0] === '--host' ? args.slice(2) : args
      events.push(command[0]!)
      if (command[0] === 'version') return output(JSON.stringify({ Os: 'linux', Version: '29.9.3', Arch: 'amd64' }))
      if (command[0] === 'info' && command.at(-1) === '{{json .}}') return output(JSON.stringify({
        ID: 'SYNTHETIC_ENGINE', SecurityOptions: ['name=seccomp,profile=builtin'] }))
      if (command[0] === 'create') {
        const mount = command.find(value => value.includes('dst=/workspace'))!
        linuxWorkspace = /src=([^,]+)/.exec(mount)![1]!
      }
      if (command[0] === 'start') started = true
      if (command[0] === 'wait') {
        if (attack === 'apply' || attack === 'oversize-output') {
          const control = (await readdir(linuxWorkspace)).find(name => name.startsWith('causetrail-control-'))!
          const payload = await readFile(path.join(linuxWorkspace, control, 'payload.txt'), 'utf8')
          await writeFile(path.join(linuxWorkspace, 'src/ttl-cache.ts'), attack === 'oversize-output' ? 'x'.repeat(131073) : payload)
        }
      }
      if (command[0] === 'logs') return output(attack === 'forged-stdout' ? 'PASS\n' : '')
      return base(args, cliOptions)
    }
    const abort = new AbortController(), frames: unknown[] = [], waiters: ((frame: unknown) => void)[] = []
    let authorize: ((frame: { kind: 'GO' | 'STOP'; requestDigest: string; readyDigest?: string }) => void) | undefined
    let settle!: (exit: { exitCode: number | null; channelFailure?: Error }) => void
    const exited = new Promise<{ exitCode: number | null; channelFailure?: Error }>(resolve => { settle = resolve })
    const push = (frame: unknown) => { const waiter = waiters.shift(); if (waiter) waiter(frame); else frames.push(frame) }
    return { exited, receive: () => frames.length ? Promise.resolve(frames.shift()) : new Promise(resolve => waiters.push(resolve)),
      terminate() { events.push('TERMINATE'); abort.abort() },
      send(raw) {
        const frame = raw as { kind: 'INPUT' | 'GO' | 'STOP'; request: WindowsLinuxDockerTestInput; requestDigest: string; readyDigest?: string }
        events.push(frame.kind)
        if (frame.kind === 'INPUT') {
          lastInput = frame.request
          void executeWindowsLinuxDockerTestRequest(frame.request, { runner, accessContract: selected.accessContract,
            validatorAssets: selected.validatorAssets, dockerAccess: 'USER_SOCKET', signal: abort.signal,
            testIdentity: { uid: 1000, gid: 1000, groups: [986], pid: 12, ppid: 11, stdinIsTTY: false },
            onReady: async ready => {
              const pending = new Promise<{ kind: 'GO' | 'STOP'; requestDigest: string; readyDigest?: string }>(resolve => { authorize = resolve })
              if (attack === 'cancel-go') cancel?.abort(new Error('CANCELLED_DURING_MUTATION_READY'))
              push(attack === 'cross-role' ? { ...ready, executionBindingDigest: hash } : ready)
              return pending
            },
          }).then(result => {
            finalResult = result
            push({ kind: 'RESULT', result }); events.push(started ? 'EXIT_STARTED' : 'EXIT_NOT_STARTED'); settle({ exitCode: 0 })
          }, error => { push({ kind: 'FAILED', error }); settle({ exitCode: 1 }) })
        } else {
          if (frame.kind === 'STOP') abort.abort()
          authorize?.({ kind: frame.kind, requestDigest: frame.requestDigest, readyDigest: frame.readyDigest })
        }
      } }
  }
  const pins = [{ path: 'src/ttl-cache.ts', sha256: bridgeSha256(beforeSource) }]
  const executor = createWindowsLinuxDockerTestExecutor({ deployment, files: pins, imageId,
    commands: { node: '/usr/local/bin/node' }, executionBinding: binding, launch,
    beforeCreate() { events.push('ADMISSION'); if (attack === 'deny-create') throw new Error('DENIED_BEFORE_CREATE') } })
  const request = { taskId: binding.taskId, runId: binding.runId, command: 'node', args: ['src/ttl-cache.ts'],
    workingDirectory: workspace, timeoutMs: 1000, maxOutputBytes: 4096, beforeDispatch() {
      events.push('LEASE'); if (attack === 'deny-go') throw new Error('LEASE_EXPIRED')
    } }
  return { root, workspace, binding, pins, executor, request, launch, events, input: () => lastInput, result: () => finalResult }
}

it('DockerJoint control binding survives INPUT READY RESULT and only exact result has private provenance', async () => {
  const app = await fixture()
  const result = await app.executor.execute(app.request)
  assert.equal(app.input()!.executionBinding!.nonce, app.binding.nonce)
  assert.equal(result.windowsLinuxBridge.executionBindingDigest, sha256Canonical(app.binding))
  assertWindowsLinuxDockerExecutionReceipt(result, app.binding)
  assert.equal(readWindowsLinuxDockerExecutionReceipt(result)!.cleanupConfirmed, true)
  assert.equal(readWindowsLinuxDockerExecutionReceipt(result)!.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(readWindowsLinuxDockerExecutionReceipt(structuredClone(result)), undefined)
  assert.throws(() => assertWindowsLinuxDockerExecutionReceipt(result, { ...app.binding, role: 'VALIDATOR_CANDIDATE' }), /PRIVATE_EXECUTION/)
  await assert.rejects(app.executor.execute(app.request), /JOINT_REQUEST_REJECTED/)
})

it('create denial launches nothing; GO lease denial and cross-role READY never start a candidate', async () => {
  for (const attack of ['deny-create', 'deny-go', 'cross-role']) {
    const app = await fixture(attack)
    await assert.rejects(app.executor.execute(app.request))
    assert.equal(app.events.includes('start'), false)
    if (attack === 'deny-create') assert.equal(app.events.includes('LAUNCH'), false)
    else assert.equal(app.result()!.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
  }
})

async function mutationFixture(attack: string, cancel?: AbortController) {
  const app = await fixture(attack, cancel), keys = generateKeyPairSync('ed25519')
  await writeFile(path.join(app.workspace, 'check.mjs'), 'export const offline=true\n')
  const scope = { taskId: app.binding.taskId, runId: app.binding.runId, planDigest: hash, planRevision: 1,
    workspace: { root: app.workspace, identity: hash }, files: [{ path: 'src/ttl-cache.ts', access: 'WRITE' as const, sha256: bridgeSha256(beforeSource) },
      { path: 'check.mjs', access: 'READ' as const, sha256: bridgeSha256('export const offline=true\n') }],
    tools: ['read_file', 'write_file', 'run_command'] as ('read_file' | 'write_file' | 'run_command')[],
    command: { program: process.execPath, programSha256: hash, nodeOptionsSha256: bridgeSha256(''), preloadSha256: hash,
      args: ['check.mjs'] as [string], cwd: '.' as const, runnerSha256: bridgeSha256('export const offline=true\n'), transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS' as const,
      timeoutMs: 1000, maxOutputBytes: 4096 }, budget: { maxOperations: 2, maxMutations: 1, maxExecutions: 1,
      maxTestRuns: 1, maxRepairs: 0 as const, maxFileBytes: 131072, maxDurationMs: 60000, maxProviderRequests: 0 as const } }
  const admission = createCodingV2Admission(scope, 'offline-key', keys.publicKey)
  admission.authorize(signOfflineCodingV2(admission.request, 'offline-key', keys.privateKey, 'APPROVED', 'offline only'))
  const options = { mode: 'TEST_ONLY' as const, admission, deployment, imageId, containerProgram: '/usr/local/bin/node',
    installationDigest: hash, runGrantDigest: hash, testManifestDigest: hash, launch: app.launch }
  const mutation = createTrustedDockerCandidateMutation(options)
  const binding = { taskId: scope.taskId, runId: scope.runId, domainAttemptId: 'domain', planDigest: hash,
    planRevision: 1, handoffDigest: hash, stepId: 'A', attemptId: app.binding.attemptId, approvalRef: 'review' }
  return { ...app, admission, mutation, options, codingBinding: binding }
}

it('fixed apply protocol returns post-container bytes, keeps original host file unchanged and consumes no second admission', async () => {
  const app = await mutationFixture('apply')
  assertTrustedDockerCandidateMutation(app.mutation)
  const changed = await app.mutation.mutate(app.codingBinding, { path: 'src/ttl-cache.ts', beforeSha256: bridgeSha256(beforeSource), content: afterSource })
  assert.equal(changed.content, afterSource)
  assert.equal(changed.afterSha256, bridgeSha256(afterSource))
  assert.equal(changed.bridgeReceipt.role, 'CANDIDATE')
  assert.equal(changed.bridgeReceipt.cleanupConfirmed, true)
  assert.equal(changed.bridgeReceipt.scope, 'TEST_ONLY')
  assert.equal(changed.bridgeReceipt.resultDigest, sha256Canonical(app.result()))
  assert.equal(await readFile(path.join(app.workspace, 'src/ttl-cache.ts'), 'utf8'), beforeSource)
  assert.equal(app.admission.readState().mutations, 0, 'outer write_file owns admission')
  assert.equal(app.result()!.stdout, '')
  assert.equal(app.result()!.windowsLinuxBridge.outputFiles![0]!.content, afterSource)
  assert.throws(() => assertTrustedDockerCandidateMutation({ ...app.mutation }), /CAPABILITY_REQUIRED/)
  assert.throws(() => createTrustedDockerCandidateMutation({ ...app.options, mode: 'FORMAL' }), /PROTECTED_EXECUTION_SOURCE/)
})

it('forged PASS stdout cannot replace returned file bytes and oversized mutation output is rejected', async () => {
  for (const attack of ['forged-stdout', 'oversize-output']) {
    const app = await mutationFixture(attack)
    await assert.rejects(app.mutation.mutate(app.codingBinding, { path: 'src/ttl-cache.ts', beforeSha256: bridgeSha256(beforeSource), content: afterSource }), /MUTATION_RESULT_REJECTED/)
  }
})

it('mutation cancellation before launch or at READY sends no GO and waits for cleanup', async () => {
  for (const phase of ['before-launch', 'cancel-go']) {
    const cancel = new AbortController(), app = await mutationFixture(phase, cancel)
    if (phase === 'before-launch') cancel.abort(new Error('CANCELLED_BEFORE_MUTATION'))
    await assert.rejects(app.mutation.mutate(app.codingBinding, {
      path: 'src/ttl-cache.ts', beforeSha256: bridgeSha256(beforeSource), content: afterSource,
    }, cancel.signal))
    assert.equal(app.events.includes('GO'), false)
    assert.equal(app.events.includes('start'), false)
    if (phase === 'before-launch') assert.equal(app.events.includes('LAUNCH'), false)
    else assert.equal(app.result()!.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
  }
})

it('readonly large compiler is loaded only from the pinned Linux asset reference for compile role', async () => {
  const app = await fixture()
  const assetsRoot = path.join(app.root, 'trusted-assets'); await mkdir(assetsRoot)
  const compiler = 'x'.repeat(131073)
  await writeFile(path.join(assetsRoot, 'compiler.mjs'), compiler)
  const assets = { root: assetsRoot, manifestDigest: hash, files: [{ path: 'compiler.mjs', sha256: bridgeSha256(compiler), bytes: Buffer.byteLength(compiler) }] }
  const input: WindowsLinuxDockerTestInput = { protocol: 'causetrail-windows-linux-docker-test-only-v1', scope: 'TEST_ONLY',
    taskId: app.binding.taskId, runId: app.binding.runId, deploymentDigest: hash, requestId: randomUUID(), imageId,
    command: '/usr/local/bin/node', args: ['candidate'], timeoutMs: 1000, maxOutputBytes: 4096, environment: {},
    files: [{ path: 'src/ttl-cache.ts', content: beforeSource, sha256: bridgeSha256(beforeSource) }],
    executionBinding: { ...app.binding, role: 'VALIDATOR_COMPILE' } }
  const base = createStdioDockerFixture(path.join(app.root, 'large-assets-fixture.jsonl'), 0)
  let compilerObserved = false
  const accepted = await executeWindowsLinuxDockerTestRequest(input, { validatorAssets: { ...assets, manifestDigest: 'e'.repeat(64) },
    runner: async (args, options) => {
      const command = args[0] === '--host' ? args.slice(2) : args
      if (command[0] === 'create') {
        const workspace = /src=([^,]+)/.exec(command.find(value => value.includes('dst=/workspace'))!)![1]!
        assert.equal(await readFile(path.join(workspace, 'causetrail-trusted-validator/compiler.mjs'), 'utf8'), compiler)
        compilerObserved = true
      }
      if (command[0] === 'logs') return output()
      return base(args, options)
    }, onReady: async ready => ({ kind: 'GO', requestDigest: ready.requestDigest, readyDigest: sha256Canonical(ready) }) })
  assert.equal(compilerObserved, true)
  assert.equal(accepted.exitCode, 0)
  assert.equal(accepted.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
  let calls = 0
  const rejected = await executeWindowsLinuxDockerTestRequest(input, { validatorAssets: { ...assets, files: [{ ...assets.files[0]!, sha256: '0'.repeat(64) }] },
    runner: async () => { calls++; return output() }, onReady: async ready => ({ kind: 'GO', requestDigest: ready.requestDigest, readyDigest: sha256Canonical(ready) }) })
  assert.equal(calls, 0)
  assert.match(rejected.diagnostic!, /BRIDGE_VALIDATOR_ASSET_BYTES_REJECTED/)
  assert.equal(rejected.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
  assert.throws(() => inspectWindowsLinuxDockerTestInput({ ...input, files: [{ path: 'compiler.mjs', content: compiler, sha256: bridgeSha256(compiler) }] }), /INPUT_FILE/)
  const noSource = await executeWindowsLinuxDockerTestRequest(input, { runner: async () => output(), onReady: async ready => ({ kind: 'GO', requestDigest: ready.requestDigest }) })
  assert.match(noSource.diagnostic!, /BRIDGE_VALIDATOR_ASSET_SOURCE_REQUIRED/)
})

it('Candidate receipt survives tool settlement and still requires live admission and private provenance', async () => {
  const app = await mutationFixture('candidate-check')
  const candidate = createTrustedDockerCandidateExecution({ ...app.options, candidateSha256: bridgeSha256(beforeSource) })
  assert.deepEqual(inspectTrustedDockerCandidateMutation(app.mutation), { mode: 'TEST_ONLY', requestDigest: app.admission.request.digest })
  assert.deepEqual(inspectTrustedDockerCandidateExecution(candidate), { mode: 'TEST_ONLY', requestDigest: app.admission.request.digest })
  const runner = 'export const offline=true\n', operation = new AbortController()
  const result = await candidate.bind({ ...app.codingBinding, stepId: 'B' }).execute({
    command: process.execPath, args: ['--input-type=module', '--eval', runner], workingDirectory: app.workspace,
    taskId: app.binding.taskId, runId: app.binding.runId, timeoutMs: 1000, maxOutputBytes: 4096,
    environment: { MINICODE_CODING_FILES: JSON.stringify({ 'src/ttl-cache.ts': beforeSource, 'check.mjs': runner }) },
    signal: operation.signal, beforeDispatch() {},
  })
  const receipt = candidateExecutionReceipt(result)!
  assert.equal(receipt.dockerJoint!.scope, 'TEST_ONLY')
  const expected = { taskId: app.binding.taskId, runId: app.binding.runId,
    installationDigest: hash, runGrantDigest: hash, admissionRequestDigest: app.admission.request.digest,
    candidateSha256: bridgeSha256(beforeSource), testManifestDigest: hash, workerDeploymentDigest: sha256Canonical(deployment), imageId }
  // The tool lifecycle closes its command signal before independent validation starts.
  operation.abort()
  assertTrustedDockerCandidateReceipt(receipt, expected)
  assert.throws(() => assertTrustedDockerCandidateReceipt(receipt, { ...expected, candidateSha256: sha256Canonical('different candidate') }), /PRIVATE_CANDIDATE/)
  assert.throws(() => assertTrustedDockerCandidateReceipt(structuredClone(receipt), expected), /PRIVATE_CANDIDATE/)
  ;(app.options as { mode: string }).mode = 'FORMAL'
  assert.equal(inspectTrustedDockerCandidateExecution(candidate).mode, 'TEST_ONLY')
  assert.equal(inspectTrustedDockerCandidateMutation(app.mutation).mode, 'TEST_ONLY')
  assert.throws(() => createTrustedDockerCandidateExecution({ ...app.options, mode: 'FORMAL' }), /PROTECTED_EXECUTION_SOURCE/)
  assert.equal(candidateExecutionReceipt({ backend: 'docker', exitCode: 0 } as never), undefined)
  assert.throws(() => assertTrustedDockerCandidateReceipt({ proof: 'DOCKER_JOINT_AUTHORITY' } as never, {
    taskId: 'joint-task', runId: 'joint-run', installationDigest: hash, runGrantDigest: hash, admissionRequestDigest: hash,
    candidateSha256: hash, testManifestDigest: hash, workerDeploymentDigest: hash, imageId }), /PRIVATE_CANDIDATE_RECEIPT/)
  assert.equal(app.events.filter(event => event === 'LAUNCH').length, 1, 'rejected FORMAL creation launches nothing else')
  app.admission.invalidate()
  assert.throws(() => assertTrustedDockerCandidateReceipt(receipt, expected), /CODING_V2_AUTHORIZATION_REQUIRED_OR_CLOSED/)
})

it('workspace tool reaches the new candidate adapter and injected Bridge with Task Run signal and private evidence intact', async () => {
  for (const phase of ['candidate-check', 'cancel-go']) {
    const cancel = new AbortController(), app = await mutationFixture(phase, cancel)
    const authority = createCodingEvidenceAuthority()
    bindCodingV2EvidenceAuthority(authority, app.admission)
    const candidate = createTrustedDockerCandidateExecution({ ...app.options, candidateSha256: bridgeSha256(beforeSource) })
    const tools = await createCodingWorkspaceTools({ admission: app.admission, workspaceRoot: app.workspace,
      writableFiles: ['src/ttl-cache.ts'], observedFiles: ['src/ttl-cache.ts', 'check.mjs'], authority,
      command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 1000, maxOutputBytes: 4096 },
      candidateExecution: { mode: 'TEST_ONLY_ISOLATED', adapter: candidate } })
    try {
      const run = () => withCodingBinding({ ...app.codingBinding, stepId: 'B' }, () => tools.definitions.find(tool => tool.name === 'run_command')!.run(
        { command: process.execPath, args: ['check.mjs'], cwd: '.' }, { cwd: app.workspace,
          command_options: { backend: 'docker', signal: cancel.signal, timeoutMs: 1000, maxOutputBytes: 4096, environment: {} } }))
      if (phase === 'cancel-go') {
        const result = await run()
        assert.equal(result.ok, false)
        assert.match(result.output, /CODING_COMMAND_OUTCOME_UNKNOWN/)
        const artifact = result.codingEvidence?.[0]
        assert.ok(artifact?.kind === 'TEST_COMMAND')
        assert.equal(artifact.executionOutcome, 'UNKNOWN')
        assert.equal(artifact.candidateExecution, undefined)
        assert.equal(app.admission.readState().state, 'CLOSED')
        assert.equal(cancel.signal.aborted, true)
        assert.equal(app.events.includes('GO'), false, 'caller cancellation reaches the actual Bridge at READY')
        assert.equal(app.events.includes('start'), false)
        assert.equal(app.result()!.windowsLinuxBridge.workspaceCleanup, 'REMOVED')
      } else {
        const result = await run()
        assert.equal(result.ok, true)
        const artifact = result.codingEvidence?.[0]
        assert.ok(artifact?.kind === 'TEST_COMMAND')
        assert.equal(isTrustedCodingArtifact(artifact, authority), true)
        assert.equal(artifact.executionOutcome, 'RETURNED')
        assert.equal(artifact.candidateExecution, candidateExecutionReceipt(app.result()!), 'Evidence Authority preserves the private original receipt')
        assert.equal(isTrustedDockerCandidateReceipt(artifact.candidateExecution), true)
        assert.equal(isTrustedDockerCandidateReceipt(structuredClone(artifact.candidateExecution)), false)
        assert.equal(artifact.candidateExecution!.dockerJoint!.scope, 'TEST_ONLY')
        assert.equal(artifact.candidateExecution!.dockerJoint!.formalAcceptance, 'NOT_VERIFIED')
        assert.equal(artifact.authorization!.requestDigest, app.admission.request.digest)
        assert.equal(app.admission.readState().executions, 1, 'outer tool consumes authorization exactly once')
        assert.equal(app.admission.readState().operations, 1)
      }
      assert.equal(app.input()!.taskId, app.codingBinding.taskId)
      assert.equal(app.input()!.runId, app.codingBinding.runId)
      assert.equal(app.input()!.executionBinding!.admissionRequestDigest, app.admission.request.digest)
    } finally { tools.close() }
  }
})

it('mixed WSL stderr records the full stream hash and actual close status even after RESULT', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: new PassThrough(), exitCode: null as number | null, kill() { return true } })
  const replacement = mock.method(childProcess, 'spawn', (() => child) as unknown as typeof childProcess.spawn)
  syncBuiltinESMExports()
  try {
    const channel = launchWindowsLinuxDockerTestWorker(deployment)
    child.stdout.write(JSON.stringify({ kind: 'RESULT', result: {} }) + '\n')
    assert.equal((await channel.receive() as { kind: string }).kind, 'RESULT')
    const parts = [Buffer.from('SYNTHETIC_WSL_WARNING'), Buffer.from('\nSYNTHETIC_SECOND_SOURCE')]
    for (const part of parts) child.stderr.write(part)
    child.exitCode = 7; child.emit('close', 7)
    const exit = await channel.exited
    assert.equal(exit.exitCode, 7)
    assert.equal(exit.channelFailure!.message, 'BRIDGE_WORKER_STDERR_REJECTED')
    assert.deepEqual(exit.channelFailure!.cause, { streamSource: 'MIXED_WSL_PROCESS_STDERR_NOT_ATTRIBUTED',
      bytes: Buffer.concat(parts).length, sha256: bridgeSha256(Buffer.concat(parts)), exitCode: 7, streamClosed: true })
  } finally { replacement.mock.restore(); syncBuiltinESMExports() }
})
