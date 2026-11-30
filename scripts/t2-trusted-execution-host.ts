import assert from 'node:assert/strict'
import { createPublicKey } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { bindTrustedCandidateApplication, createTrustedCandidateExecution, type TrustedCandidateExecution,
  type CandidateExecutionDispatch, type CandidateExecutionLaunch } from '../src/multi-agent/trusted-candidate-execution.js'
import type { TrialWorkerExit, TrialWorkerCleanup } from '../src/multi-agent/trial-worker-supervision.js'
import type { CommandExecutionResult } from '../src/execution/types.js'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import { createTrialProviders, generateTrialCandidate, TRIAL_MODELS, type TrialTask,
  type TrialCandidate } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { createApprovedCandidateAuthority, type CandidateApproval } from '../src/multi-agent/approved-candidate-application.js'
import { ExecutorSingleStepBridge, getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { startAuthenticatedWindowsPipe } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import { safePipeError } from '../src/multi-agent/windows-pipe-telemetry.js'
import { assertCodingReparseBoundary } from '../src/multi-agent/pinned-coding-files.js'
import { setupCodingFixture, codingFinalPending } from '../test/coding-e2e-fixture.js'

const root = 'C:\\Program Files\\MiniCodeT2CandidateTest-V2\\versions\\rerun-v2-3c826f7984244ba4adc084075be75005'
const runId = '3c826f7984244ba4adc084075be75005'
const taskId = 'MINICODE_MAINLINE_T2_TRUSTED_EXECUTION_V1'
const controllerSid = 'S-1-5-21-4275230604-61085315-700931950-1035'
const candidateSid = 'S-1-5-21-4275230604-61085315-700931950-1036'
const executorSid = 'S-1-5-21-4275230604-61085315-700931950-1033'
async function main() {
const lines = createInterface({ input: process.stdin })
const pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>()
const send = (value: unknown) => process.stdout.write('T2CONTROL\t' + JSON.stringify(value) + '\n')
lines.on('line', line => {
  try {
    const frame = JSON.parse(line)
    if (frame.kind === 'ERROR') {
      for (const waiter of pending.values()) waiter.reject(new Error('WINDOWS_SUPERVISOR: ' + frame.stage + ':' + frame.code))
      pending.clear()
    } else {
      const key = frame.executionId + ':' + frame.kind, waiter = pending.get(key)
      if (!waiter) throw new Error('UNEXPECTED_SUPERVISOR_FRAME')
      pending.delete(key); waiter.resolve(frame.value)
    }
  } catch (error) { for (const waiter of pending.values()) waiter.reject(error as Error); pending.clear() }
})
function receive<Value>(executionId: string, kind: string): Promise<Value> {
  const value = new Promise<Value>((resolve, reject) => pending.set(executionId + ':' + kind, { resolve, reject }))
  void value.catch(() => undefined)
  return value
}
async function execute() {
let broker: Awaited<ReturnType<typeof startAuthenticatedWindowsPipe>> | undefined
let providers: ReturnType<typeof createTrialProviders> | undefined
let cleanup: (() => Promise<void>) | undefined
let workspace = ''
let failure: unknown
try {
const bootstrap = receive<{ controllerSid: string }>('bootstrap', 'INIT')
send({ kind: 'HOST_BOOTSTRAP', pid: process.pid, tempRoot: os.tmpdir(), program: process.execPath })
assert.equal((await bootstrap).controllerSid, controllerSid)
const manifest = JSON.parse(readFileSync(path.join(root, 'code', 'assets.json'), 'utf8'))
assert.equal(manifest.taskId, taskId)
assert.equal(manifest.runId, runId)
assert.equal(manifest.versionRoot, root)
assert.deepEqual(manifest.attempts, { A: 't2-rerun-v2-' + runId + '-A', B: 't2-rerun-v2-' + runId + '-B' })
assert.equal(path.resolve(process.execPath), path.join(root, 'code', 'node.exe'))
for (const asset of manifest.files) {
  const content = readFileSync(path.join(root, 'code', asset.path))
  assert.equal(content.length, asset.length)
  assert.equal(codingSha256(content), asset.sha256)
}
assert.equal(codingSha256(readFileSync(fileURLToPath(import.meta.url))), manifest.files.find((item: any) => item.path === 'src/multi-agent/t2-host.mjs').sha256)

const pipeName = '\\\\.\\pipe\\minicode-t2-' + runId
let brokerCalls = 0
broker = await startAuthenticatedWindowsPipe(pipeName, { reviewerSid: controllerSid, executorSid }, async () => {
  brokerCalls++; throw new Error('NO_BROKER_METHODS_IN_TEST_ENDPOINT')
}, error => { send({ kind: 'BROKER_ENDPOINT_LOST', ...safePipeError(error) }) }, {
  context: { taskId, runId, requestId: 't2-broker-startup' },
  emit: detail => { send({ kind: 'PIPE_DIAGNOSTIC', detail }) },
})
send({ kind: 'BROKER_READY', pipeName, securityDescriptor: broker.securityDescriptor })

const initial = 'export function add(a, b) { return a - b }\n'
const fixed = 'export function add(a, b) { return a + b }\n'
assert.equal(manifest.candidateSha256, codingSha256(fixed))
const runner = "import assert from 'node:assert/strict';const source=JSON.parse(process.env.MINICODE_CODING_FILES)['input/calculator.mjs'];const add=new Function(source.replace('export ','')+';return add')();assert.equal(add(2,3),5);console.log('T2_FIXED_CANDIDATE_PASS')\n"
const budget = { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0 as const,
  maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 as const }
const command = { program: process.execPath, args: ['check.mjs'] as [string], cwd: '.' as const, timeoutMs: 15000, maxOutputBytes: 8192 }
assert.deepEqual(manifest.command, command)
assert.deepEqual(manifest.budget, budget)
const attempts = { A: 't2-rerun-v2-' + runId + '-A', B: 't2-rerun-v2-' + runId + '-B' }
const transport: typeof fetch = async (_target, init) => new Response(JSON.stringify({ id: 'T2-FIXED-NO-MODEL',
  model: JSON.parse(String(init?.body)).model, status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: JSON.stringify({ source: fixed }) }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
const preparedProviders = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: {
  SUPERVISOR: { baseUrl: 'https://supervisor.invalid/v1', model: TRIAL_MODELS.SUPERVISOR, credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY' },
  EXECUTOR: { baseUrl: 'https://executor.invalid/v1', model: TRIAL_MODELS.EXECUTOR, credentialRef: 'env:MINICODE_EXECUTOR_API_KEY' } },
transports: { SUPERVISOR: transport, EXECUTOR: transport }, readCredential: () => 'TEST_ONLY_NOT_A_REAL_CREDENTIAL', claimRequest: () => undefined })
providers = preparedProviders
let authority!: ReturnType<typeof createApprovedCandidateAuthority>, approval!: CandidateApproval, candidate!: TrialCandidate
let executionAdapter!: TrustedCandidateExecution
  const createdWorkspaceParent = mkdtempSync(path.join(os.tmpdir(), 'minicode-t2-' + runId + '-'))
  assertCodingReparseBoundary(path.dirname(createdWorkspaceParent), [path.basename(createdWorkspaceParent)])
  const workspaceParent = realpathSync.native(createdWorkspaceParent)
  const app: Awaited<ReturnType<typeof setupCodingFixture>> = await setupCodingFixture({ workspaceParent, identity: { taskId, runId, sessionId: 't2-rerun-v2-' + runId },
    preserveWorkspace: true, commandTimeoutMs: command.timeoutMs, attemptIds: attempts, registerCleanup: value => { cleanup = value },
    codingV2: { sourceFile: 'input/calculator.mjs', initial, fixed, runner },
    beforeCodingAuthorization: async prepared => {
      workspace = prepared.workspaceRoot
      const task: TrialTask = { taskId, runId, objective: prepared.proposal.plan.objective, requirements: ['Fixed TEST_ONLY addition'],
        initialSource: initial, sourcePath: prepared.sourcePath, runnerPath: prepared.testPath, runnerSha256: codingSha256(runner) }
      candidate = await generateTrialCandidate(task, prepared.proposal, preparedProviders)
      assert.equal(candidate.sha256, codingSha256(fixed))
      authority = createApprovedCandidateAuthority({ task, proposal: prepared.proposal, providers: preparedProviders, kind: 'TEST_ONLY', budget, command })
      approval = authority.review(candidate, { decision: 'APPROVE', reviewedBy: 'FIXED_TEST_ONLY_NO_FEE_APPROVAL', reviewDigest: authority.preview(candidate).reviewDigest })!
      send({ kind: 'CANDIDATE_APPROVED', taskId, runId, attemptId: attempts.B, candidateSha256: candidate.sha256 })
    },
    bridgeFactory: input => {
      assert.ok(input.v2Host)
      assert.ok(input.coding)
      const application = authority.bind(approval, { request: input.base, hostRequest: input.v2Host.request, coding: input.coding, attempts })
      bindTrustedCandidateApplication(executionAdapter, application, input.coding)
      return new ExecutorSingleStepBridge(input.handoffBridge, input.router, undefined, input.coding, application)
    },
    candidateExecution: workspaceRoot => ({ mode: 'TEST_ONLY_ISOLATED', adapter: executionAdapter = createTrustedCandidateExecution({
      program: process.execPath, programSha256: codingSha256(readFileSync(process.execPath)), workspaceRoot, expectedSid: candidateSid,
      forbiddenSids: [controllerSid, executorSid, 'S-1-5-21-4275230604-61085315-700931950-1032', 'S-1-5-21-4275230604-61085315-700931950-1034'],
      proof: 'WINDOWS_EXTERNAL_TOKEN', launch: async (dispatch: CandidateExecutionDispatch): Promise<CandidateExecutionLaunch> => {
        assert.equal(dispatch.binding.taskId, taskId); assert.equal(dispatch.binding.runId, runId)
        assert.equal(dispatch.binding.attemptId, attempts.B)
        assert.equal(codingSha256(JSON.parse(dispatch.environment.MINICODE_CODING_FILES!)['input/calculator.mjs']), candidate.sha256)
        assert.equal(dispatch.approvedCandidate?.candidateSha256, candidate.sha256)
        assert.equal(dispatch.approvedCandidate?.hostRequestDigest, app.v2Host!.request.digest)
        const observed = receive<CandidateExecutionLaunch['observation']>(dispatch.executionId, 'OBSERVED')
        const result = receive<CommandExecutionResult>(dispatch.executionId, 'RESULT')
        const exited = receive<TrialWorkerExit>(dispatch.executionId, 'EXIT')
        const cleaned = receive<TrialWorkerCleanup & { handlesClosed: boolean; descendantsRemaining: number }>(dispatch.executionId, 'CLEANUP')
        send({ kind: 'LAUNCH', dispatch, candidateSha256: candidate.sha256, scope: app.v2Host!.request.scope,
          authorizationId: app.v2Host!.readState().authorizationId, brokerPipe: pipeName })
        const observation = await observed
        let cleanupRequested = false
        return { observation, result, process: { token: { pid: observation.pid, sid: observation.sid, elevated: observation.elevated },
          exited, start: async () => { send({ kind: 'START', executionId: dispatch.executionId }) },
          cleanup: async () => { if (!cleanupRequested) { cleanupRequested = true; send({ kind: 'CLEANUP', executionId: dispatch.executionId }) }; return cleaned } },
        confirmCleanup: async () => cleaned }
      } }) }) })
  assert.ok(app.v2Host && app.v2Authorization)
  const binding = { taskId, runId, domainAttemptId: app.domain.record.execution_attempt_id,
    planDigest: app.candidate.planDigest, planRevision: app.candidate.planRevision,
    handoffDigest: app.domain.handoff.contract_digest, approvalRef: app.base.approvalRef,
    stepId: 'A', attemptId: attempts.A }
  createControlledCodingV2Completion({ coordinator: app.coordinator, request: app.base,
    checkpointControl: app.control, validator: { request: app.v2Host.request,
      authorization: app.v2Authorization.signed, reviewerKeyId: 'offline-coding-v2-reviewer',
      reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki), binding,
      testBinding: { ...binding, stepId: 'B', attemptId: attempts.B },
      integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState } })
  const final = await codingFinalPending(app)
  const artifacts = getSingleStepCodingEvidence(final.pending!.result, app.domain)
  const execution = artifacts.find(item => item.kind === 'TEST_COMMAND')!
  assert.equal(execution.candidateExecution?.proof, 'WINDOWS_EXTERNAL_TOKEN')
  assert.equal(execution.exitCode, 0)
  assert.match(execution.stdout, /T2_FIXED_CANDIDATE_PASS/)
  assert.match(execution.stdout, /OS_ACCESS_DENIED_5/)
  assert.equal(brokerCalls, 0)
  writeFileSync(path.join(root, 'evidence', 'host-result.json'), JSON.stringify({ taskId, runId, candidateSha256: candidate.sha256,
    proof: 'WINDOWS_EXTERNAL_TOKEN', status: 'NORMAL_CASE_PASSED_PENDING_EXTERNAL_REVIEW', artifacts, brokerCalls,
    brokerSecurityDescriptor: broker.securityDescriptor, workspace }, null, 2), { flag: 'wx' })
  send({ kind: 'HOST_DONE', status: 'NORMAL_CASE_PASSED_PENDING_EXTERNAL_REVIEW', workspace })
} catch (error) {
  failure = error
  send({ kind: 'HOST_FAILED', code: error instanceof Error && error.message === 'TRIAL_CONFIGURATION_REJECTED'
    ? error.message : safePipeError(error).errorCode, workspace, phase: 'BOOTSTRAP_BROKER_OR_FINALIZATION' })
  process.exitCode = 1
} finally {
  try { await cleanup?.() } finally {
    try { await providers?.dispose() } finally {
      try { broker?.close(); await broker?.terminated } finally {
        lines.close(); process.stdin.pause()
        if (failure) process.stderr.write('T2_HOST_FAILED_NO_RETRY\n')
      }
    }
  }
}
}
await execute().catch(error => {
  send({ kind: 'HOST_FAILED', code: safePipeError(error).errorCode, workspace: '', phase: 'BOOTSTRAP_BROKER_OR_FINALIZATION' })
  process.exitCode = 1
  lines.close(); process.stdin.pause()
})
}
await main()
