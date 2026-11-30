import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readWindowsLinuxDockerExecutionReceipt, type WindowsLinuxDockerWorkerDeployment } from '../src/execution/windows-linux-docker-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createCodingV2Admission, signOfflineCodingV2, type CodingV2Scope } from '../src/multi-agent/coding-authorization-v2.js'
import type { CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { codingToolOperationTimeoutMs } from '../src/multi-agent/coding-v2-trusted-host.js'
import { DOCKER_JOINT_CODING_BUDGET } from '../src/multi-agent/docker-joint-time-limits.js'
import { candidateExecutionReceipt, createTrustedDockerCandidateExecution,
  createTrustedDockerCandidateMutation } from '../src/multi-agent/trusted-candidate-execution.js'
import { runBudgetOperation } from '../src/multi-agent/trial-run-lifecycle.js'
import { TrialTokenBudget, type TokenBudgetEvent } from '../src/multi-agent/trial-token-budget.js'
import { tokenFixture } from './trial-token-budget-fixture.js'

const sourceRoot = fileURLToPath(new URL('..', import.meta.url))
const outputs = path.resolve(sourceRoot, '..', 'outputs')
const observerDirectory = path.join(outputs, 'causetrail-cross-domain-observer-closure-20261119-01')
const qualified = path.join(outputs, 'causetrail-linux-observer-esrch-20261122-01')
const worker = path.join(sourceRoot, 'outputs', 'causetrail-tool-time-boundary-20261122-01', 'worker.mjs')
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const linux = (file: string) => '/mnt/' + file[0]!.toLowerCase() + file.slice(2).replaceAll('\\', '/')
const evidenceRoot = path.resolve(process.argv[2] ?? '')
const scenario = process.argv[3]
const workerPath = process.argv[4] ?? ''
assert.ok(process.platform === 'win32' && path.dirname(evidenceRoot) === outputs)
assert.ok(path.basename(evidenceRoot).startsWith('causetrail-tool-time-fixture-'))
assert.ok(scenario === 'success' || scenario === 'command-timeout')
assert.match(workerPath, /^\/home\/zrj\/causetrail\/causetrail-tool-time-fixture-[a-f0-9]{12}\/worker\.mjs$/)
mkdirSync(evidenceRoot)
const save = (name: string, value: unknown) =>
  writeFileSync(path.join(evidenceRoot, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const baseline = JSON.parse(readFileSync(path.join(qualified, 'WORKER_BINDING.json'), 'utf8'))
const deployment: WindowsLinuxDockerWorkerDeployment = { ...baseline.sessionBinding.deployment,
  workerPath, workerSha256: sha(readFileSync(worker)) }
const imageId = deployment.accessContract!.imageId
const runId = randomUUID().replaceAll('-', ''), taskId = 'TOOL_TIMEOUT_TEST_ONLY_' + runId
const inputs = tokenFixture({ maxToolExecutionDurationMs: 120000 })
const task = { ...inputs.task, runId, taskId }
const grant = { ...inputs.grant, runId, taskId, taskDigest: sha256Canonical(task),
  attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' } }
const events: TokenBudgetEvent[] = []
const budget = new TrialTokenBudget({ task, grant, evidenceRef: 'BUDGET_EVENTS.json',
  append: event => { events.push(event) } })
function saveBudget() { save('BUDGET_EVENTS.json', events) }
const config = { schema: 'causetrail.cross-domain-observer.v1', taskId, runId, uid: deployment.accessContract!.uid,
  deployment, scriptSha256: deployment.independentObservation!.scriptSha256,
  directory: linux(path.join(evidenceRoot, 'linux')), socketPath: '/tmp/ctob-' + sha(taskId + '|' + runId).slice(0,32) + '.sock',
  leaseMs: 5000, timeoutMs: 3600000 }
save('SESSION_CONFIG.json', config)
const configPath = path.join(evidenceRoot, 'SESSION_CONFIG.json')
const { startIndependentSession } = await import(pathToFileURL(path.join(observerDirectory, 'Cross-Domain-Guardian.mjs')).href)
const { verifyCrossDomainEvidence, verifyJournalBytes } = await import(pathToFileURL(path.join(observerDirectory, 'Verify-Cross-Domain.mjs')).href)
const workspace = path.join(evidenceRoot, 'workspace')
mkdirSync(workspace)
const normalRunner = 'console.log("TOOL_TIMEOUT_FIXTURE_STDOUT");console.error("TOOL_TIMEOUT_FIXTURE_STDERR");\n'
const slowRunner = 'console.log("TOOL_TIMEOUT_FIXTURE_RUNNING");console.error("TOOL_TIMEOUT_FIXTURE_STDERR");setInterval(()=>{},1000);\n'
const runner = scenario === 'success' ? normalRunner : slowRunner
const candidate = 'export const value=42\n', initial = 'export const value=0\n'
const command = { command: process.execPath, args: ['check.mjs'] as [string], cwd: '.' as const, timeoutMs: 5000, maxOutputBytes: 32768 }
const scope: CodingV2Scope = { taskId, runId, planDigest: sha('fixed-test-only-plan'), planRevision: 1,
  workspace: { root: workspace, identity: sha(workspace) },
  files: [{ path: 'candidate.mjs', access: 'WRITE', sha256: sha(initial) },
    { path: 'check.mjs', access: 'READ', sha256: sha(runner) }],
  tools: ['read_file', 'write_file', 'run_command'],
  command: { program: command.command, programSha256: sha(readFileSync(process.execPath)), nodeOptionsSha256: sha('fixture'),
    preloadSha256: sha('fixture'), runnerSha256: sha(runner), cwd: '.', args: ['check.mjs'],
    transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS', timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes },
  budget: DOCKER_JOINT_CODING_BUDGET }
const keys = generateKeyPairSync('ed25519')
const admission = createCodingV2Admission(scope, 'TOOL_TIMEOUT_TEST_ONLY', keys.publicKey)
admission.authorize(signOfflineCodingV2(admission.request, 'TOOL_TIMEOUT_TEST_ONLY', keys.privateKey, 'APPROVED', 'Isolated fixture'))
const fixed = { mode: 'TEST_ONLY' as const, admission, deployment, imageId, containerProgram: '/usr/local/bin/node',
  installationDigest: sha('test-only-install'), runGrantDigest: sha256Canonical(grant), testManifestDigest: sha('test-only-tests') }
const binding = (stepId: 'A' | 'B'): CodingBinding => ({ taskId, runId, stepId, attemptId: grant.attempts[stepId],
  domainAttemptId: runId, planDigest: scope.planDigest, planRevision: 1, handoffDigest: sha('test-only-handoff'), approvalRef: 'TEST_ONLY' })
const session = startIndependentSession({ configPath, configSha256: sha(readFileSync(configPath)),
  configLinuxPath: linux(configPath), directory: path.join(evidenceRoot, 'session-capture') })
function runTool<T>(name: string, step: 'A' | 'B', execute: (signal: AbortSignal) => Promise<T>,
  classify?: Parameters<typeof runBudgetOperation<T>>[1]['classify']) {
  return runBudgetOperation(budget, { kind: 'TOOL', name, attemptId: grant.attempts[step],
    timeoutMs: codingToolOperationTimeoutMs(name, { command, budget: scope.budget, runBudget: budget }, true),
    execute: signal => execute(AbortSignal.any([signal!, session.signal])), classify })
}
let outcome: unknown
let failure: unknown
try {
  await session.ready
  writeFileSync(path.join(workspace, 'candidate.mjs'), initial, { flag: 'wx' })
  writeFileSync(path.join(workspace, 'check.mjs'), runner, { flag: 'wx' })
  if (scenario === 'success') {
    const mutation = createTrustedDockerCandidateMutation(fixed)
    const written = await runTool('write_file', 'A', signal => admission.execute(binding('A'), 'write_file',
      { path: 'candidate.mjs', content: candidate }, () => mutation.mutate(binding('A'),
        { path: 'candidate.mjs', content: candidate, beforeSha256: sha(initial) }, signal)))
    writeFileSync(path.join(workspace, 'candidate.mjs'), written.content)
    const adapter = createTrustedDockerCandidateExecution({ ...fixed, candidateSha256: sha(candidate) })
    const dispatchedAt = performance.now()
    const result = await runTool('run_command', 'B', async signal => {
      // Isolate a >5s preparation delay without stopping WSL or changing Docker.
      await delay(5200, undefined, { signal })
      return admission.execute(binding('B'), 'run_command', { command: command.command, args: command.args, cwd: '.' },
        () => adapter.bind(binding('B')).execute({ command: command.command, args: ['--input-type=module', '--eval', runner],
          workingDirectory: workspace, taskId, runId, timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes,
          environment: { MINICODE_CODING_FILES: JSON.stringify({ 'candidate.mjs': candidate, 'check.mjs': runner }) },
          beforeDispatch: () => signal.throwIfAborted(), signal, useShell: false }))
    })
    const receipt = candidateExecutionReceipt(result)
    assert.ok(receipt?.dockerJoint)
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.trim(), 'TOOL_TIMEOUT_FIXTURE_STDOUT')
    assert.equal(result.stderr.trim(), 'TOOL_TIMEOUT_FIXTURE_STDERR')
    assert.equal(result.cleanupStatus, 'success')
    outcome = { firstTool: written.bridgeReceipt, secondTool: { receipt, result },
      injectedPreparationDelayMs: 5200, secondToolElapsedMs: performance.now() - dispatchedAt }
  } else {
    const adapter = createTrustedDockerCandidateExecution({ ...fixed, candidateSha256: sha(initial) })
    const result = await runTool('run_command', 'B', signal => admission.execute(binding('B'), 'run_command',
      { command: command.command, args: command.args, cwd: '.' }, () => adapter.bind(binding('B')).execute({
        command: command.command, args: ['--input-type=module', '--eval', runner], workingDirectory: workspace,
        taskId, runId, timeoutMs: command.timeoutMs, maxOutputBytes: command.maxOutputBytes,
        environment: { MINICODE_CODING_FILES: JSON.stringify({ 'candidate.mjs': initial, 'check.mjs': runner }) },
        beforeDispatch: () => signal.throwIfAborted(), signal, useShell: false })), result => ({
        ok: !result.errorCode && result.exitCode === 0, exitCode: result.exitCode,
        timedOut: result.timedOut, code: result.errorCode,
      }))
    const receipt = readWindowsLinuxDockerExecutionReceipt(result)
    assert.ok(receipt?.cleanupConfirmed)
    assert.equal(candidateExecutionReceipt(result), undefined)
    assert.equal(result.timedOut, true)
    assert.equal(result.errorCode, 'COMMAND_TIMEOUT')
    assert.equal(result.exitCode, 137)
    assert.equal(result.stdout.trim(), 'TOOL_TIMEOUT_FIXTURE_RUNNING')
    assert.equal(result.stderr.trim(), 'TOOL_TIMEOUT_FIXTURE_STDERR')
    assert.equal(budget.snapshot().operations.at(-1)?.status, 'TIMED_OUT')
    outcome = { result, receipt }
  }
} catch (error) {
  failure = error
} finally {
  saveBudget()
  const stopped = await session.stop()
  save('SESSION_STOP.json', stopped)
}
if (failure) throw failure
const observed = verifyCrossDomainEvidence(config)
assert.equal(observed.requests.length, scenario === 'success' ? 2 : 1)
const eventsJournal = verifyJournalBytes(readFileSync(path.join(evidenceRoot, 'linux', 'docker-events.jsonl')))
const durations = observed.requests.map((request: { containerId: string; containerExitCode: number }) => {
  const dockerEvents = eventsJournal.events.filter((event: { containerId?: string }) => event.containerId === request.containerId)
  const start = dockerEvents.find((event: { action?: string }) => event.action === 'start')
  const end = dockerEvents.find((event: { action?: string }) => event.action === 'die')
  return { ...request, durationMs: Number(BigInt(end.timeNano) - BigInt(start.timeNano)) / 1e6 }
})
if (scenario === 'success') assert.ok(durations.every((value: { durationMs: number }) => value.durationMs < 5000))
save('TEST_RESULT.json', { status: 'PASS_TEST_ONLY', scenario, taskId, runId, outcome, observed, durations,
  paidCalls: 0, claimsConsumed: 0, installation: 'TEST_ONLY_WORKER_FILE' })
console.log(JSON.stringify({ status: 'PASS_TEST_ONLY', evidenceRoot, scenario, taskId, runId, durations }))
