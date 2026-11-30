import assert from 'node:assert/strict'
import { createPublicKey, randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { appendFileSync } from 'node:fs'
import { emitPipeDiagnostic, safePipeError, type PipeTelemetry } from '../src/multi-agent/windows-pipe-telemetry.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createCheckpointDecision } from '../src/runtime/index.js'
import { CheckpointControlDecisionBridge } from '../src/multi-agent/checkpoint-control-decision-bridge.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import type { IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import { createWindowsValidatorDeliveryGate, createWindowsValidatorSession } from '../src/multi-agent/windows-independent-validator-session.js'
import { authenticatedWindowsPipeClient, startAuthenticatedWindowsPipe } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import { codingFinalPending, setupCodingFixture } from '../test/coding-e2e-fixture.js'
import { trustedLookup } from '../test/trusted-authorization-fixture.js'

const [runDirectory, runtimeDirectory, scenario = 'positive'] = process.argv.slice(2)
const root = 'C:\\MiniCodeValidatorE2ETest'
if (process.platform !== 'win32' || path.dirname(runDirectory) !== path.join(root, 'controller')
  || path.dirname(runtimeDirectory) !== path.join(root, 'runtime')) throw new Error('DEPLOYED_TEST_ONLY_DIRECTORIES_REQUIRED')
if (process.execPath !== path.join(runtimeDirectory, 'node.exe')) throw new Error('CONTROLLER_WORKER_NODE_PATH_MISMATCH')
const validatorSid = 'S-1-5-21-4275230604-61085315-700931950-1034'
const controllerSid = 'S-1-5-21-4275230604-61085315-700931950-1001'
const principals = { reviewerSid: controllerSid, executorSid: validatorSid }
const initial = 'export function add(left: number, right: number): number { return left - right }\n'
const fixed = 'export function add(left: number, right: number): number { return left + right }\n'
const runner = "import assert from 'node:assert/strict'; const files=JSON.parse(process.env.MINICODE_CODING_FILES); const source=files['src/calculator.ts']; const add=new Function(source.replaceAll(': number','').replace('export ','')+';return add')(); assert.equal(add(2,3),5); console.log('WINDOWS_VALIDATOR_REAL_NODE_PASS')\n"
const app = await setupCodingFixture({ preserveWorkspace: true, workspaceParent: path.join(root, 'workspace'),
  identity: { taskId: 'windows-validator-task-' + randomUUID(), runId: 'windows-validator-run-' + randomUUID(), sessionId: randomUUID() },
  codingV2: { sourceFile: 'src/calculator.ts', initial, fixed, runner } })
assert.ok(app.v2Host && app.v2Authorization)
const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
  domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
  planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
  approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
const validator = { request: app.v2Host.request, authorization: app.v2Authorization.signed,
  reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
  binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
  integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState }
const control = new CheckpointControlDecisionBridge(app.handoffBridge, trustedLookup(app.records), () => new Date(app.now))
const evidencePath = path.join(root, 'evidence', path.basename(runDirectory) + '.json')
const pipe = '\\\\.\\pipe\\minicode-validator-' + randomUUID()
const report: Record<string, unknown> = { status: 'BLOCKED', preflightReused: true, taskId: binding.taskId, runId: binding.runId,
  workspaceRoot: app.workspaceRoot, realModelRequests: 0, preflight: 'identity-process-preflight-535abe04a21d4723bc65a3711e541f94.json' }
let transport: Awaited<ReturnType<typeof startAuthenticatedWindowsPipe>> | undefined
try {
  const completion = createControlledCodingV2Completion({ coordinator: app.coordinator, request: app.base, checkpointControl: control, validator,
    independentProcessGate: async artifacts => {
      const snapshot: IndependentCodingSnapshot = { request: validator.request, authorization: validator.authorization,
        reviewerKeyId: validator.reviewerKeyId, reviewerPublicKeySpki: app.v2Authorization!.publicKeySpki,
        binding, testBinding: validator.testBinding, policy: app.policy, hostState: validator.readState(), artifacts }
      await writeFile(evidencePath, JSON.stringify(snapshot), { flag: 'wx' })
      const session = createWindowsValidatorSession(snapshot, validatorSid)
      const telemetry: PipeTelemetry = { context: { taskId: binding.taskId, runId: binding.runId, requestId: session.binding.requestId },
        emit: event => appendFileSync(path.join(runDirectory, 'controller-ipc-diagnostics.jsonl'), JSON.stringify(event) + '\n') }
      const delivery = createWindowsValidatorDeliveryGate()
      const returned = delivery.completed, reject = delivery.fail
      const timer = setTimeout(() => { session.fail(); reject(new Error('WINDOWS_VALIDATOR_RESULT_TIMEOUT')) }, 25000)
      const exitWatch = setInterval(() => {
        void readFile(path.join(runDirectory, 'worker-exited.json'), 'utf8').then(text => {
          const exited = JSON.parse(text)
          const token = report.workerToken as { pid: number } | undefined
          if (!token || exited.pid !== token.pid || exited.terminated !== true || !Number.isInteger(exited.exitCode)) {
            session.fail(); reject(new Error('WINDOWS_VALIDATOR_EXIT_RECORD_REJECTED')); return
          }
          delivery.workerExited(exited.exitCode)
        }).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { session.fail(); reject(new Error('WINDOWS_VALIDATOR_EXIT_RECORD_REJECTED')) }
        })
      }, 100)
      try {
        transport = await startAuthenticatedWindowsPipe(pipe, principals, async (body, actualSid) => {
          const token = JSON.parse(await readFile(path.join(runDirectory, 'worker-token.json'), 'utf8'))
          if (token.sid !== validatorSid || token.elevated !== false || !Number.isSafeInteger(token.pid) || token.pid <= 0) {
            throw new Error('CONTROLLER_OS_TOKEN_REQUIRED')
          }
          report.workerToken = token
          report.authenticatedPeerSid = actualSid
          const message = JSON.parse(body)
          if (message.operation === 'REQUEST') {
            emitPipeDiagnostic(telemetry, 'REQUEST_RECEIVED')
            const response = JSON.stringify(session.request(actualSid))
            emitPipeDiagnostic(telemetry, 'REQUEST_REPLY_SERIALIZED')
            return response
          }
          emitPipeDiagnostic(telemetry, 'RESULT_RECEIVED')
          if (message.operation !== 'RESULT' || message.tamperRejected !== true) throw new Error('WORKER_RESULT_REQUIRED')
          session.consume(actualSid, message)
          assert.throws(() => session.consume(actualSid, message), /REPLAY/)
          const other = createWindowsValidatorSession({ ...snapshot, binding: { ...snapshot.binding, taskId: randomUUID() } }, validatorSid)
          other.request(validatorSid)
          assert.throws(() => other.consume(actualSid, message), /BINDING/)
          report.replayRejected = true
          report.crossTaskRejected = true
          report.tamperRejectedByWorker = true
          report.trustedResultBinding = session.binding
          delivery.resultConsumed()
          const response = JSON.stringify({ status: 'CONSUMED' })
          emitPipeDiagnostic(telemetry, 'RESULT_REPLY_SERIALIZED')
          return response
        }, error => { session.fail(); reject(error ?? new Error('VALIDATOR_IPC_LOST')) }, telemetry)
        const denial = JSON.parse(await authenticatedWindowsPipeClient(pipe, principals, JSON.stringify({ operation: 'REQUEST' })))
        const wrongIdentityRejected = denial.ok === false && denial.error === 'PIPE_PEER_SID_REJECTED'
        assert.equal(wrongIdentityRejected, true, 'WRONG_OS_IDENTITY_MUST_BE_REJECTED')
        report.wrongIdentityRejected = true
        const launchPath = path.join(runDirectory, 'launch.json')
        await writeFile(launchPath + '.pending', JSON.stringify({ pipe, controllerSid, validatorSid,
          evidencePath, runtimeDirectory, binding: session.binding }), { flag: 'wx' })
        await rename(launchPath + '.pending', launchPath)
        await returned
      } finally { clearTimeout(timer); clearInterval(exitWatch) }
    } })
  const pending = (await codingFinalPending(app)).pending!
  const decisionRef = 'windows-validator-final-' + randomUUID()
  const checkpointBinding = control.binding({ ...app.base, result: pending.result, checkpointId: pending.checkpointId })
  app.records.set(decisionRef, { binding: checkpointBinding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
    issuedAt: app.now, expiresAt: new Date(Date.parse(app.now) + 60000).toISOString(),
    decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
      validation_id: checkpointBinding.validationId, decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id,
      reason_code: 'WINDOWS_INDEPENDENT_VALIDATOR', logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(checkpointBinding)}` }) })
  const result = await completion.complete(decisionRef)
  report.completion = result
  report.hostState = app.v2Host.readState()
  report.coordinator = app.coordinator.readCurrent().status
  report.domain = app.domain.status
  report.finalSourceSha256 = sha256Canonical(await app.source())
  if (scenario === 'disconnect') {
    report.validatorFailureFailClosed = result.status === 'NOT_COMPLETED' && app.coordinator.readCurrent().status !== 'completed'
      && app.domain.status !== 'COMPLETED' && result.approval?.checkpoint !== 'CHECKPOINT_APPROVED'
      && result.reason === 'WINDOWS_VALIDATOR_EXITED_WITHOUT_RESULT'
      && typeof report.authenticatedPeerSid === 'string'
    report.status = report.validatorFailureFailClosed ? 'FAILURE_NEGATIVE_PASSED' : 'FAILED'
  } else report.status = result.status === 'TASK_COMPLETED' ? 'POSITIVE_CHAIN_COMPLETED_NEGATIVES_PENDING' : 'BLOCKED'
} catch (error) {
  report.error = safePipeError(error)
} finally {
  await writeFile(path.join(runDirectory, 'execution.json'), JSON.stringify(report, null, 2), { flag: 'wx' })
  transport?.close()
  await app.dispose()
}
if (report.status === 'BLOCKED' || report.status === 'FAILED') process.exitCode = 1
