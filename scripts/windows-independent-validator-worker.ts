import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectIndependentCodingSnapshotV1, type IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import { authenticatedWindowsPipeClient, type WindowsPipePrincipals } from '../src/multi-agent/windows-coding-v2-native-transport.js'
import { emitPipeDiagnostic, safePipeError, type PipeTelemetry } from '../src/multi-agent/windows-pipe-telemetry.js'

const [pipe, controllerSid, validatorSid, snapshotPath, scenario = 'positive', taskId, runId, requestId] = process.argv.slice(2)
const telemetry: PipeTelemetry = { context: { taskId, runId, requestId }, emit: event => process.stderr.write(JSON.stringify(event) + '\n') }
async function runWorker() {
const principals: WindowsPipePrincipals = { reviewerSid: controllerSid, executorSid: validatorSid }
const input = createInterface({ input: process.stdin })
const start = await new Promise<string>(resolve => input.once('line', resolve))
input.close()
if (start !== 'START_AUTHENTICATED_VALIDATOR') throw new Error('CONTROLLER_START_REQUIRED')
const exchange = async (message: unknown) => {
  emitPipeDiagnostic(telemetry, 'WORKER_RPC_BEGIN', { operation: (message as { operation: 'REQUEST' | 'RESULT' }).operation })
  const body = JSON.stringify(message)
  emitPipeDiagnostic(telemetry, 'WORKER_RPC_SERIALIZED', { operation: (message as { operation: 'REQUEST' | 'RESULT' }).operation })
  return JSON.parse(await authenticatedWindowsPipeClient(pipe, principals, body, false, telemetry))
}
const packet = await exchange({ operation: 'REQUEST' })
if (scenario === 'disconnect') process.exit(0)
const snapshot: IndependentCodingSnapshot = JSON.parse(await readFile(snapshotPath, 'utf8'))
if (sha256Canonical(snapshot) !== packet.binding.snapshotDigest || sha256Canonical(snapshot.artifacts) !== packet.binding.evidenceDigest
  || snapshot.binding.taskId !== packet.binding.taskId || snapshot.binding.runId !== packet.binding.runId
  || snapshot.binding.planDigest !== packet.binding.planDigest) throw new Error('WORKER_SNAPSHOT_BINDING_REJECTED')
const altered = { ...structuredClone(snapshot),
  artifacts: snapshot.artifacts.map(item => item.kind === 'TEST_COMMAND' ? { ...item, exitCode: 9 } : item) }
const tamper = await inspectIndependentCodingSnapshotV1(altered)
if (tamper.acceptance !== 'VALIDATOR_REJECTED') throw new Error('WORKER_TAMPER_NOT_REJECTED')
const validation = await inspectIndependentCodingSnapshotV1(snapshot)
emitPipeDiagnostic(telemetry, validation.acceptance === 'VALIDATOR_ACCEPTED' ? 'WORKER_VALIDATION_ACCEPTED' : 'WORKER_VALIDATION_REJECTED',
  validation.acceptance === 'VALIDATOR_ACCEPTED' ? {} : safePipeError(new Error(validation.reason)))
const response = await exchange({ operation: 'RESULT', binding: packet.binding, validation, tamperRejected: true })
if (response.status !== 'CONSUMED') throw new Error('CONTROLLER_RESULT_NOT_CONSUMED')
console.log('VALIDATOR_WORKER_COMPLETED')
}
await runWorker().catch(error => {
  emitPipeDiagnostic(telemetry, 'WORKER_UNCAUGHT_ERROR', safePipeError(error))
  throw new Error('WORKER_FAILED_SEE_SAFE_DIAGNOSTICS')
})
