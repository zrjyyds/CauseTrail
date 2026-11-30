import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { candidateContentSha } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { genericTSProjectSchema } from '../src/multi-agent/generic-ts-validator.js'
import { byteSha } from './causetrail-experiment-diagnosis.js'

const outputs = path.resolve(import.meta.dirname, '../../outputs')
const [proofPath, expectedProof, ...extra] = process.argv.slice(2)
assert.ok(proofPath && path.isAbsolute(proofPath) && /^[a-f0-9]{64}$/.test(expectedProof ?? '') && !extra.length)
const bytes = await readFile(proofPath)
assert.equal(byteSha(bytes), expectedProof)
const proof = JSON.parse(bytes.toString())
const parentRunId = '1c5902e91b104a3393ae76f26ca44f16'
assert.equal(proof.runId, parentRunId)
assert.equal(proof.attemptId, 'p2-3-exec-production-1c5902e91b10')
assert.equal(proof.replay.compilerDiagnostic, 'GENERIC_TS_IMPORT_REJECTED')
assert.equal(proof.replay.exitCode, 1)
assert.equal(proof.replay.executedCandidate, false)
assert.deepEqual(proof.originalContainerExits, [0, 0, 0, 1])
const local = path.join('C:\\Users\\anan\\AppData\\Local\\CauseTrail\\runs', parentRunId)
const failed = path.join(outputs, 'causetrail-p2-3-final-workbench-20261128-01')
const readPinned = async (name: string, filename: string) => {
  const pin = proof.pins.find((row: { name: string }) => row.name === name)
  assert.equal(pin?.path, filename)
  const value = await readFile(filename)
  assert.equal(byteSha(value), pin.sha256)
  return JSON.parse(value.toString())
}
const readback = await readPinned('readback', path.join(failed, 'owner-workflow-evidence/RUN_READBACK.json'))
assert.equal(readback.runId, parentRunId)
assert.equal(readback.attemptId, proof.attemptId)
assert.equal(readback.status, 'BLOCKED')
assert.equal(readback.formalAcceptance, 'NOT_VERIFIED')
assert.equal(readback.unknownRequests, 0)
const controller = await readPinned('controller', path.join(local, 'controller-result.json'))
assert.equal(controller.retryAllowed, false)
assert.equal(controller.result.reason, 'VALIDATOR_DOCKER_PHASE_REJECTED')
assert.equal(controller.result.candidateSha256, proof.candidateSha256)
const initialFiles = await readPinned('candidate', path.join(local, 'evidence/automatic-candidate.json'))
assert.equal(candidateContentSha('', initialFiles), proof.candidateSha256)

// Bind the existing independent tests without placing their expected results in the objective.
const originalTask = await readFile(path.join(failed, 'grant-request/run-input/task.json'))
const original = JSON.parse(originalTask.toString('utf8'))
assert.deepEqual(original.manifest, Object.keys(initialFiles).sort())
assert.equal(original.runId, parentRunId)
const project = genericTSProjectSchema.parse(original.project)
const runPackageBytes = await readFile(path.join(failed, 'grant-request/RUN_PACKAGE.json'))
const request = JSON.parse(await readFile(path.join(failed, 'grant-request/REQUEST_INDEX.json'), 'utf8'))
assert.equal(byteSha(runPackageBytes), request.runPackage.sha256)
const runPackage = JSON.parse(runPackageBytes.toString('utf8'))
const taskPin = runPackage.files.find((row: { path: string }) => row.path === 'task.json')
assert.equal(byteSha(originalTask), taskPin?.sha256)
const workbench = JSON.parse(await readFile(path.join(failed, 'WORKBENCH_TASK.json'), 'utf8'))
assert.equal(workbench.runId, parentRunId)
const objective = original.objective + ' The previous candidate passed the development source check but the independent compiler '
  + 'rejected a named local import in a byte-matched offline replay (GENERIC_TS_IMPORT_REJECTED). '
  + 'Bring the import syntax into the supported extensionless relative form and preserve the intended behavior and named exports.'
const successor = { schema: 'causetrail.workbench-project-task.v1', workspace: workbench.workspace,
  objective, project, initialFiles, recovery: { parentRunId, parentAttemptId: proof.attemptId, candidateSha256: proof.candidateSha256,
    evidence: { path: proofPath, sha256: expectedProof }, reason: 'GENERIC_TS_IMPORT_REJECTED' } }
const target = path.join(path.dirname(proofPath), 'RECOVERY_TASK.json')
await writeFile(target, JSON.stringify(successor), { flag: 'wx' })
console.log(JSON.stringify({ status: 'RECOVERY_INPUT_PREPARED', target, sha256: byteSha(JSON.stringify(successor)),
  parentRunId, modelRequests: 0, runStarted: false }))
