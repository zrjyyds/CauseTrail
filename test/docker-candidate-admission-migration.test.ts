import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, realpath, writeFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { createCodingV2Admission, signOfflineCodingV2 } from '../src/multi-agent/coding-authorization-v2.js'
import { prepareDockerCandidateExecution, candidateExecutionReceipt } from '../src/multi-agent/trusted-candidate-execution.js'
import { bridgeSha256, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, type WindowsLinuxDockerWorkerDeployment,
  type WindowsLinuxDockerTestInput, type WindowsLinuxDockerReady, type WindowsLinuxDockerTestResult } from '../src/execution/windows-linux-docker-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import type { CommandExecutionResult } from '../src/execution/types.js'
import { createControllerInstallation, bindControllerRun, pinControllerRunContract } from '../src/multi-agent/controller-installation.js'
import { createControllerInstallationRecord, createControllerRunSecurityScope, prepareDailyControllerRun,
  claimDailyControllerRun, readDailyControllerRunSession, DAILY_CONTROLLER_SID } from '../src/multi-agent/controller-reuse-readiness.js'
import { tokenFixture } from './trial-token-budget-fixture.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'

const hash = bridgeSha256('synthetic-control-pins'), imageId = 'sha256:' + hash
const deployment: WindowsLinuxDockerWorkerDeployment = {
  distribution: 'Ubuntu', dockerAccess: 'USER_SOCKET', nodePath: '/tmp/control/node', nodeSha256: hash,
  workerPath: '/tmp/control/worker.mjs', workerSha256: hash,
  accessContract: { protocol: 'causetrail-linux-docker-access-v1', linuxUser: 'zrj', uid: 1000, gid: 1000,
    requiredGroups: [986], endpoint: 'unix:///var/run/docker.sock', daemonId: 'offline-engine-id', daemonVersion: '29.9.3',
    architecture: 'amd64', imageId, dockerCliSha256: hash, runtimeDependencies: [] },
}

async function fixture(id = 'a', attack = '') {
  const runRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'daily-docker-admission-')))
  const root = path.join(runRoot, 'workspace'); await mkdir(root)
  const content = 'console.log("SYNTHETIC_ONLY")\n', runner = 'runner.mjs'
  await writeFile(path.join(root, runner), content)
  let now = new Date(), launches = 0
  const events: string[] = [], keys = generateKeyPairSync('ed25519')
  const binding = { taskId: 'daily-task-' + id, runId: 'daily-run-' + id, planDigest: hash, planRevision: 1,
    domainAttemptId: 'domain-' + id, handoffDigest: hash, stepId: 'test', attemptId: 'attempt', approvalRef: 'review' }
  const admission = createCodingV2Admission({ taskId: binding.taskId, runId: binding.runId, planDigest: hash, planRevision: 1,
    workspace: { root, identity: hash }, files: [{ path: runner, access: 'READ', sha256: bridgeSha256(content) }],
    tools: ['read_file', 'run_command'], command: { program: process.execPath, programSha256: hash,
      nodeOptionsSha256: hash, preloadSha256: hash, args: [runner], cwd: '.', runnerSha256: bridgeSha256(content),
      transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS', timeoutMs: 1000, maxOutputBytes: 4096 },
    budget: { maxOperations: 2, maxMutations: 1, maxExecutions: 1, maxTestRuns: 1, maxRepairs: 0,
      maxFileBytes: 4096, maxDurationMs: 60000, maxProviderRequests: 0 } }, 'offline-review', keys.publicKey, () => now)
  const signed = signOfflineCodingV2(admission.request, 'offline-review', keys.privateKey, 'APPROVED', 'offline exact scope', now)
  const launch = () => {
    launches++; events.push('LAUNCH')
    const frames: unknown[] = []
    let input: WindowsLinuxDockerTestInput, ready: WindowsLinuxDockerReady, requestDigest: string
    const pushResult = (stopped = false) => {
      const configurationDigest = hash
      const command: CommandExecutionResult = { backend: 'docker', exitCode: attack === 'nonzero' ? 17 : 0,
        stdout: 'SYNTHETIC_ONLY\n', stderr: '', stdoutBytes: 15, stderrBytes: 0, timedOut: false,
        stdoutTruncated: false, stderrTruncated: false, durationMs: 1, containerId: hash, workspacePath: root,
        cleanupStatus: 'success', ...(stopped ? { errorCode: 'SANDBOX_UNAVAILABLE' as const } : {}),
        sandbox: { profile: 'causetrail-linux-docker-candidate-v1', taskId: input.taskId, runId: input.runId,
          imageId, configurationDigest, proof: 'OFFLINE_DOCKER_PROTOCOL', formalAcceptance: 'NOT_VERIFIED' } }
      const result: WindowsLinuxDockerTestResult = { ...command, windowsLinuxBridge: {
        protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, scope: 'TEST_ONLY', proof: 'OFFLINE_BRIDGE_PROTOCOL',
        physicalTransport: 'INJECTED_TEST_ONLY', requestDigest, deploymentDigest: sha256Canonical(deployment),
        taskId: input.taskId, runId: attack === 'cross-result' ? 'other' : input.runId, imageId,
        resultDigest: sha256Canonical(command), readyDigest: sha256Canonical(ready), configurationDigest,
        privateWorkspace: root, workspaceCleanup: 'REMOVED', containerCleanup: 'success',
        accessReadback: { contractDigest: sha256Canonical(deployment.accessContract), readbackDigest: hash,
          uid: 1000, gid: 1000, groups: [986], stdinIsTTY: false },
        formalAcceptance: 'NOT_VERIFIED', liveEnabled: false } }
      frames.push({ kind: 'RESULT', result })
    }
    return { exited: Promise.resolve({ exitCode: 0 }),
      async receive() { assert.ok(frames.length, 'synthetic transport has no queued frame'); return frames.shift() },
      terminate() { events.push('TERMINATE') },
      send(raw: unknown) {
        const frame = raw as { kind: string; request: WindowsLinuxDockerTestInput; requestDigest: string }
        events.push(frame.kind)
        if (frame.kind === 'INPUT') {
          input = frame.request; requestDigest = frame.requestDigest
          ready = { kind: 'READY', taskId: input.taskId, runId: input.runId, requestDigest,
            deploymentDigest: sha256Canonical(deployment), imageId, containerId: hash, workspacePath: root,
            createdReadbackDigest: hash, physicalTransport: 'INJECTED_TEST_ONLY' }
          frames.push(ready)
        } else if (frame.kind === 'GO' || frame.kind === 'STOP') pushResult(frame.kind === 'STOP')
      } }
  }
  const options = { admission, deployment, imageId, containerProgram: '/usr/local/bin/node',
    files: [{ path: runner, sha256: bridgeSha256(content) }], mode: 'TEST_ONLY' as const, launch }
  const prepared = prepareDockerCandidateExecution(options)
  const request = { taskId: binding.taskId, runId: binding.runId, command: process.execPath, args: [runner],
    workingDirectory: root, timeoutMs: 1000, maxOutputBytes: 4096,
    beforeDispatch() { events.push('GUARD'); if (attack === 'revoke-at-go') admission.invalidate() } }
  return { root, runRoot, prepared, options, binding, request, admission, signed, events, launches: () => launches,
    authorize: () => admission.authorize(signed), expire: () => { now = new Date(Date.parse(admission.request.expiresAt) + 1) } }
}

it('two independently authorized Runs use the same pinned Worker with isolated budget and no formal receipt', async () => {
  const a = await fixture('a'), b = await fixture('b')
  a.authorize(); b.authorize()
  const first = await a.prepared.execute(a.binding, a.request)
  assert.equal(a.admission.readState().executions, 1)
  assert.equal(b.admission.readState().executions, 0)
  const second = await b.prepared.execute(b.binding, b.request)
  assert.notEqual(first.windowsLinuxBridge.runId, second.windowsLinuxBridge.runId)
  assert.notEqual(first.windowsLinuxBridge.requestDigest, second.windowsLinuxBridge.requestDigest)
  assert.equal(first.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(candidateExecutionReceipt(first), undefined)
  assert.deepEqual(a.events, ['LAUNCH', 'INPUT', 'GUARD', 'GO', 'TERMINATE'])
  assert.equal(a.admission.readState().executions, b.admission.readState().executions)
})

it('missing or expired signed admission stops before any Worker/resource launch', async () => {
  for (const expired of [false, true]) {
    const app = await fixture()
    if (expired) { app.authorize(); app.expire() }
    await assert.rejects(app.prepared.execute(app.binding, app.request))
    assert.equal(app.launches(), 0)
  }
})

it('cross Run, command, workspace and budget substitutions stop before launch', async () => {
  for (const changes of [{ runId: 'other' }, { command: '/bin/sh' }, { args: ['other.mjs'] },
    { workingDirectory: os.tmpdir() }, { timeoutMs: 2000 }, { maxOutputBytes: 8192 }, { useShell: true }]) {
    const app = await fixture(); app.authorize()
    await assert.rejects(app.prepared.execute(app.binding, { ...app.request, ...changes }), /REQUEST_SCOPE_REJECTED/)
    assert.equal(app.launches(), 0)
  }
})

it('single execution budget is consumed once and a retry cannot create another container', async () => {
  const app = await fixture(); app.authorize()
  await app.prepared.execute(app.binding, app.request)
  await assert.rejects(app.prepared.execute(app.binding, app.request), /EXECUTION_LIMIT/)
  assert.equal(app.launches(), 1)
})

it('revocation after READY prevents GO and keeps the original failure', async () => {
  const app = await fixture('a', 'revoke-at-go'); app.authorize()
  await assert.rejects(app.prepared.execute(app.binding, app.request), /DISPATCH_STOPPED/)
  assert.equal(app.events.includes('GO'), false)
  assert.equal(app.events.includes('STOP'), true)
})

it('nonzero and cross Run receipts never become accepted execution', async () => {
  for (const attack of ['nonzero', 'cross-result']) {
    const app = await fixture('a', attack); app.authorize()
    await assert.rejects(app.prepared.execute(app.binding, app.request))
    assert.equal(app.admission.readState().state, 'CLOSED')
  }
})

it('ordinary deployment JSON, copied admission and FORMAL mode cannot mint production capability', async () => {
  const app = await fixture()
  assert.throws(() => prepareDockerCandidateExecution({ ...app.options, mode: 'FORMAL' }), /PROTECTED_EXECUTION_SOURCE_REQUIRED/)
  assert.throws(() => prepareDockerCandidateExecution({ ...app.options, admission: { ...app.admission } }), /ADMISSION_REQUIRED/)
  assert.throws(() => prepareDockerCandidateExecution({ ...app.options,
    deployment: { ...deployment, dockerAccess: 'SUDO_DOCKER_TEST_ONLY' } }), /ACCESS_CONTRACT_REQUIRED/)
  assert.equal(app.launches(), 0)
})

it('shared installation -> two durable Run claims -> Admission -> byte Bridge keeps all Run state separate', async () => {
  const sharedRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'joint-daily-contract-')))
  const installationRoot = path.join(sharedRoot, 'installation'), claimsRoot = path.join(sharedRoot, 'claims')
  await mkdir(installationRoot); await mkdir(claimsRoot)
  await writeFile(path.join(installationRoot, 'controller.mjs'), 'export const version=1\n')
  const installation = await createControllerInstallation({ root: installationRoot, versionId: 'stable',
    controllerEntry: 'controller.mjs', files: ['controller.mjs'] })
  const installationDigest = sha256Canonical(installation)
  const record = await createControllerInstallationRecord({ installation, installationDigest, evidence: {
    reviewApprovalDigest: hash, maintenanceGrantDigest: hash, dispatchDigest: hash, independentReadbackDigest: hash,
    accessPolicyDigest: hash, integrityDigest: hash, moduleGraphDigest: hash } })
  const runs = await Promise.all(['joint-a', 'joint-b'].map(async name => {
    const app = await fixture(name); app.authorize()
    const paths = { workspaceRoot: app.root, evidenceRoot: path.join(app.runRoot, 'evidence'),
      logsRoot: path.join(app.runRoot, 'logs'), stateRoot: path.join(app.runRoot, 'state') }
    for (const target of [paths.evidenceRoot, paths.logsRoot, paths.stateRoot]) await mkdir(target)
    const { task: base, grant } = tokenFixture()
    const task = { ...base, taskId: app.binding.taskId, runId: app.binding.runId,
      sourcePath: path.join(app.root, 'candidate.mjs'), runnerPath: path.join(app.root, 'runner.mjs'),
      runnerSha256: app.admission.request.scope.command.runnerSha256 }
    Object.assign(grant, { taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task),
      attempts: { A: task.runId + '-attempt-A', B: task.runId + '-attempt-B' } })
    const binding = await bindControllerRun({ installation, installationDigest, task, runRoot: app.runRoot, existingRuns: [] })
    const authorization = { taskId: task.taskId, runId: task.runId, scope: 'OFFLINE_CONTRACT' }, policy = { tools: ['run_command'] }
    const contract = pinControllerRunContract(binding, { authorization, policy, tokenGrant: grant })
    const observedSecurity = { agents: { SUPERVISOR: 'supervisor-' + name, EXECUTOR: 'executor-' + name },
      sandbox: { backend: 'linux-docker' as const, imageDigest: imageId, configurationDigest: hash },
      validator: { testDefinitionDigest: hash, executionPolicyDigest: hash, acceptanceRuleDigest: hash }, paths }
    const securityScope = createControllerRunSecurityScope({ binding, task, tokenGrant: grant,
      providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, toolPolicy: policy, ...observedSecurity })
    const preparation = await prepareDailyControllerRun({ installation, installationDigest, record,
      recordDigest: sha256Canonical(record), binding, contract, task, existingRuns: [], authorization, tokenGrant: grant,
      policy, securityScope, securityScopeDigest: sha256Canonical(securityScope), observedSecurity,
      providerConfiguration: CONFIRMED_TRIAL_PROVIDERS, runtime: { protocol: 'causetrail-daily-controller-runtime-v1',
        windows: { sid: DAILY_CONTROLLER_SID, elevated: false, integrity: 'S-1-16-8192' }, dockerAccess: 'USER_SOCKET',
        workerDeploymentDigest: sha256Canonical(deployment), claimsRoot, validatorAcceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED' } })
    const controllerSession = await claimDailyControllerRun({ preparation, admission: app.admission })
    const executor = prepareDockerCandidateExecution({ ...app.options, controllerSession })
    return { ...app, controllerSession, executor, paths }
  }))
  assert.equal(readDailyControllerRunSession(runs[0].controllerSession).installationDigest,
    readDailyControllerRunSession(runs[1].controllerSession).installationDigest)
  const result = await runs[0].executor.execute(runs[0].binding, runs[0].request)
  await writeFile(path.join(runs[0].paths.evidenceRoot, 'injected-result.json'), JSON.stringify(result))
  assert.equal(runs[0].admission.readState().executions, 1)
  assert.equal(runs[1].admission.readState().executions, 0)
  assert.deepEqual(await readdir(runs[1].paths.evidenceRoot), [])
  await runs[1].executor.execute(runs[1].binding, runs[1].request)
  assert.equal(runs[0].launches(), 1); assert.equal(runs[1].launches(), 1)
  assert.notEqual(readDailyControllerRunSession(runs[0].controllerSession).claimPath,
    readDailyControllerRunSession(runs[1].controllerSession).claimPath)
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED')
})
