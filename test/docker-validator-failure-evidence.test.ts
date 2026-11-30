import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { createTrialFailureEvidence, safeTrialFailureError,
  type TrialControllerEvidenceBinding, type TrialValidatorFailureContext } from '../src/multi-agent/trial-failure-telemetry.js'

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const controller: TrialControllerEvidenceBinding = { taskId: 'validator-task', runId: 'validator-run', initialAttemptId: 'attempt-A',
  installationDigest: '1'.repeat(64), grantId: '11111111-1111-4111-8111-111111111111', taskGrantDigest: '2'.repeat(64),
  nodeSha256: '3'.repeat(64), entrySha256: '4'.repeat(64) }
const context: TrialValidatorFailureContext = { source: 'TRUSTED_DOCKER_VALIDATOR', taskId: controller.taskId,
  runId: controller.runId, attemptId: 'attempt-B', executionId: '22222222-2222-4222-8222-222222222222',
  installationDigest: controller.installationDigest, bindingDigest: '5'.repeat(64), candidateSha256: '6'.repeat(64),
  testManifestDigest: '7'.repeat(64), runtimeSha256: '8'.repeat(64), phase: 'VALIDATOR_COMPILE',
  controlRootCleanup: 'PENDING', phaseCleanup: 'NOT_CONFIRMED' }
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'validator-first-error-evidence-'))
  const evidence = createTrialFailureEvidence(root, { taskDigest: '9'.repeat(64), sourceSha256: 'a'.repeat(64), runnerSha256: 'b'.repeat(64) }, controller)
  evidence.controllerStage('START_VERIFIED'); evidence.controllerStage('DERIVE_VERIFIED')
  return { root, directory: path.join(root, 'failure-evidence'), evidence }
}

it('Validator first failure is durable before cleanup and independent settlement preserves its original bytes', async () => {
  const { directory, evidence } = await fixture()
  const firstError = new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  const first = evidence.freezeControllerFailure(firstError, context)!
  const firstBytes = await readFile(path.join(directory, first.file)), firstRecord = JSON.parse(firstBytes.toString('utf8'))
  assert.equal(hash(firstBytes), first.sha256)
  assert.equal(firstRecord.error.firstUnderlyingError, firstError.message)
  assert.deepEqual(firstRecord.validator, context)
  assert.equal(firstRecord.authorization.derive, 'CONFIRMED_BY_PROTECTED_GETTER')
  assert.equal(firstRecord.authorization.replayAllowed, false)
  const cleanup = new Error('BRIDGE_CLEANUP_NOT_CONFIRMED')
  const settled = evidence.settleValidatorFailure(new AggregateError([firstError, cleanup], 'VALIDATOR_DOCKER_EXECUTION_AND_CONTROL_CLEANUP_FAILED'),
    { ...context, phase: 'CONTROL_CLEANUP', controlRootCleanup: 'REMOVED', phaseCleanup: 'NOT_CONFIRMED' })
  assert.equal(settled.file, 'validator-failure-settlement.json')
  const settlementBytes = await readFile(path.join(directory, settled.file)), record = JSON.parse(settlementBytes.toString('utf8'))
  assert.equal(hash(settlementBytes), settled.sha256)
  assert.equal(record.firstFailure.sha256, first.sha256)
  assert.equal(record.error.firstUnderlyingError, firstError.message)
  assert.ok(record.error.errorChain.includes('BRIDGE_CLEANUP_NOT_CONFIRMED'))
  assert.equal(record.validator.phaseCleanup, 'NOT_CONFIRMED')
  evidence.freezeControllerFailure(cleanup, context)
  assert.deepEqual(evidence.settleValidatorFailure(cleanup, context), settled)
  assert.deepEqual(await readFile(path.join(directory, first.file)), firstBytes)
  assert.deepEqual(await readFile(path.join(directory, settled.file)), settlementBytes)
  assert.equal(evidence.finish('NOT_COMPLETED').validatorFailureSettlement!.sha256, settled.sha256)
})

it('Validator evidence rejects cross Run, changed execution and sensitive extensions without creating a misleading record', async () => {
  const { directory, evidence } = await fixture()
  const error = new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  for (const changed of [{ ...context, taskId: 'other-task' }, { ...context, runId: 'other-run' },
    { ...context, installationDigest: '0'.repeat(64) }, { ...context, token: 'synthetic-secret' },
    { ...context, phase: 'private/path' }]) {
    assert.throws(() => evidence.freezeControllerFailure(error, changed as TrialValidatorFailureContext), /EVIDENCE_CONTEXT_REJECTED/)
  }
  assert.equal(existsSync(path.join(directory, 'controller-first-failure.json')), false)
  assert.throws(() => evidence.settleValidatorFailure(error, context), /EVIDENCE_STATE_REJECTED/)
  evidence.freezeControllerFailure(error, context)
  for (const changed of [{ ...context, executionId: '33333333-3333-4333-8333-333333333333' },
    { ...context, candidateSha256: '0'.repeat(64) }, { ...context, bindingDigest: '0'.repeat(64) },
    { ...context, testManifestDigest: '0'.repeat(64) }, { ...context, attemptId: 'other-attempt' }]) {
    assert.throws(() => evidence.settleValidatorFailure(error, changed), /EVIDENCE_CONTEXT_REJECTED/)
  }
  assert.equal(existsSync(path.join(directory, 'validator-failure-settlement.json')), false)
})

it('Validator context accessors are rejected without invoking them and Bridge context projection excludes secrets', async () => {
  const { evidence } = await fixture()
  let getterCalls = 0
  const hostile = { ...context }
  Object.defineProperty(hostile, 'runId', { enumerable: true, get() { getterCalls++; throw new Error('synthetic-secret') } })
  assert.throws(() => evidence.freezeControllerFailure(new Error('VALIDATOR_TEST_FAILED'), hostile), /EVIDENCE_CONTEXT_REJECTED/)
  assert.equal(getterCalls, 0)
  const bridge = { source: 'TRUSTED_DOCKER_BRIDGE', taskId: controller.taskId, runId: controller.runId, attemptId: context.attemptId,
    requestDigest: 'c'.repeat(64), deploymentDigest: 'd'.repeat(64), executionBindingDigest: context.bindingDigest,
    candidateSha256: context.candidateSha256, testManifestDigest: context.testManifestDigest, role: 'VALIDATOR_COMPILE',
    phase: 'CLEANUP', cleanupStatus: 'FAILED', containerId: 'e'.repeat(64), token: 'synthetic-secret',
    path: 'C:\\synthetic-private', stdout: 'synthetic-secret' }
  Object.defineProperty(bridge, 'secretGetter', { enumerable: true, get() { getterCalls++; throw new Error('synthetic-secret') } })
  const projected = safeTrialFailureError(new AggregateError([new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED'),
    new Error('BRIDGE_CLEANUP_NOT_CONFIRMED')], 'BRIDGE_EXECUTION_AND_CLEANUP_FAILED', { cause: bridge }))
  const detail = projected.details.find(value => value.source === 'TRUSTED_DOCKER_BRIDGE')!
  assert.equal(detail.taskId, context.taskId); assert.equal(detail.runId, context.runId)
  assert.equal(detail.attemptId, context.attemptId); assert.equal(detail.executionBindingDigest, context.bindingDigest)
  assert.equal(detail.phase, 'CLEANUP'); assert.equal(detail.cleanupStatus, 'FAILED')
  assert.equal(detail.candidateSha256, context.candidateSha256); assert.equal(detail.testManifestDigest, context.testManifestDigest)
  assert.equal(projected.firstUnderlyingError, 'VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  assert.equal(JSON.stringify(projected).includes('synthetic-secret'), false)
  assert.equal(JSON.stringify(projected).includes('synthetic-private'), false)
  assert.equal(getterCalls, 0)
})

it('Validator settlement write failure rejects without replacing the first frozen error or a preexisting file', async () => {
  const { directory, evidence } = await fixture()
  const firstError = new Error('VALIDATOR_TEST_CHALLENGE_DEADLINE_EXCEEDED')
  const first = evidence.freezeControllerFailure(firstError, context)!, firstBytes = await readFile(path.join(directory, first.file))
  const target = path.join(directory, 'validator-failure-settlement.json')
  await writeFile(target, 'EXISTING_FAILURE_ARTIFACT', { flag: 'wx' })
  assert.throws(() => evidence.settleValidatorFailure(new Error('BRIDGE_CLEANUP_NOT_CONFIRMED'), context), { code: 'EEXIST' })
  assert.deepEqual(await readFile(path.join(directory, first.file)), firstBytes)
  assert.equal(await readFile(target, 'utf8'), 'EXISTING_FAILURE_ARTIFACT')
  const fresh = await fixture()
  await mkdir(path.join(fresh.directory, 'controller-first-failure.json'))
  assert.throws(() => fresh.evidence.freezeControllerFailure(firstError, context))
  assert.throws(() => fresh.evidence.settleValidatorFailure(firstError, context), /EVIDENCE_STATE_REJECTED/)
})
