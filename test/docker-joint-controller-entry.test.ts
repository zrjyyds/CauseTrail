import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { randomUUID, createHash, generateKeyPairSync } from 'node:crypto'
import { readFile, realpath, mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { it, mock } from 'node:test'
import { parseDockerJointControllerArguments, assertInstalledDockerJointControllerEntry,
  runInstalledDockerJointController, safeDockerJointControllerError,
  prepareDockerJointControllerAdmission } from '../src/multi-agent/docker-joint-controller-entry.js'
import { createDockerJointBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import type { TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'

const installationDigest = 'd'.repeat(64), grantId = '27bde83f-3c7c-413d-8541-290af0c2cff4'
const arguments_ = ['run', '--installation', installationDigest, '--task-grant', grantId]

it('fixed Controller CLI accepts only installation digest and TaskGrant identity without caller code or keys', () => {
  const selected = parseDockerJointControllerArguments(arguments_)
  assert.deepEqual(selected, { installationDigest, grantId })
  assert.equal(Object.isFrozen(selected), true)
  for (const args of [[], [...arguments_, '--module', 'untrusted.mjs'], [...arguments_, '--public-key', 'anything'],
    ['run', '--task-grant', grantId, '--installation', installationDigest],
    ['run', '--installation', 'D:\\ordinary.json', '--task-grant', grantId],
    ['run', '--installation', installationDigest, '--task-grant', '../old-run']]) {
    assert.throws(() => parseDockerJointControllerArguments(args), /ARGUMENTS_REJECTED/)
  }
})

it('worktree and wrapper entry are rejected before protected getters and every paid or Docker action', async () => {
  let getterCalls = 0
  const replacement = mock.method(childProcess, 'execFileSync', (() => {
    getterCalls++; throw new Error('TEST_MUST_NOT_REACH_PROTECTED_GETTER')
  }) as typeof childProcess.execFileSync)
  syncBuiltinESMExports()
  try {
    assert.throws(assertInstalledDockerJointControllerEntry, /INSTALLED_ENTRY_REQUIRED/)
    await assert.rejects(runInstalledDockerJointController(arguments_), /INSTALLED_ENTRY_REQUIRED/)
    assert.equal(getterCalls, 0)
  } finally { replacement.mock.restore(); syncBuiltinESMExports() }
})

it('ordinary TaskGrant JSON cannot issue LIVE consent or replace the protected capability', () => {
  for (const authority of [{}, { kind: 'PROTECTED_DOCKER_JOINT_TASK_AUTHORITY', assertCurrent() {} },
    { source: 'FIXED_INSTALLED_SIGNED_TASK_GRANT', task: {}, tokenGrant: {}, maximumUses: 1 }]) {
    assert.throws(() => createDockerJointBoundedTrialConsent(authority as never), /CONTROLLER_DOCKER_TASK_AUTHORITY_REQUIRED/)
  }
})

it('candidate-bound preparation retains distinct initial and approved bytes without consuming or granting authority', async () => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), 'docker-controller-scope-')))
  await mkdir(path.join(workspace, 'src'))
  const initialSource = 'export const value=1\n', candidateSource = 'export const value=2\n', runner = 'export const checked=true\n'
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  await writeFile(path.join(workspace, 'src/ttl-cache.ts'), initialSource)
  await writeFile(path.join(workspace, 'check.mjs'), runner)
  const task: TrialTask = { taskId: 'entry-task', runId: 'entry-run', objective: 'offline scope only', requirements: [], initialSource,
    sourcePath: path.join(workspace, 'src/ttl-cache.ts'), runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: hash(runner) }
  const keys = generateKeyPairSync('ed25519'), planDigest = hash('plan')
  const options = { task, candidate: { source: candidateSource, responseText: candidateSource, sha256: hash(candidateSource),
    taskDigest: sha256Canonical(task), planDigest }, planDigest, planRevision: 1, approvalId: 'offline-approval',
    reviewerKeyId: 'offline-reviewer', reviewerPublicKeySpki: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    nodeOptions: '--import=file:///offline-only.mjs', preloadSha256: installationDigest, installationDigest,
    runGrantDigest: installationDigest, workerDeploymentDigest: installationDigest, imageId: 'sha256:' + 'a'.repeat(64), testManifestDigest: installationDigest }
  const admission = prepareDockerJointControllerAdmission(options)
  assert.equal(admission.readState().state, 'PENDING')
  assert.equal(admission.readState().operations, 0)
  assert.equal(admission.request.scope.files[0]!.sha256, hash(initialSource))
  assert.equal(admission.request.formal!.candidateSha256, hash(candidateSource))
  assert.equal(admission.request.formal!.snapshotSha256, sha256Canonical({ 'src/ttl-cache.ts': candidateSource, 'check.mjs': runner }))
  assert.equal(admission.request.scope.budget.maxExecutions, 1)
  assert.equal(admission.request.scope.budget.maxProviderRequests, 0)
  assert.throws(admission.assertCurrent, /AUTHORIZATION_REQUIRED_OR_CLOSED/)
  assert.throws(() => prepareDockerJointControllerAdmission({ ...options, candidate: { ...options.candidate, source: initialSource } }), /CANDIDATE_REJECTED/)
  await writeFile(task.runnerPath, runner + '// changed\n')
  assert.throws(() => prepareDockerJointControllerAdmission(options), /FROZEN_TASK_REJECTED/)
})

it('first underlying failure survives cleanup aggregation and unknown text is excluded from console evidence', () => {
  const failure = new AggregateError([new Error('DOCKER_JOINT_PREPARATION_FAILED', { cause: new Error('VALIDATOR_TEST_CANDIDATE_BINDING_REJECTED') }),
    new Error('DOCKER_JOINT_CONTROLLER_CLEANUP_UNCONFIRMED')], 'DOCKER_JOINT_CONTROLLER_EXECUTION_AND_CLEANUP_FAILED')
  const summary = safeDockerJointControllerError(failure)
  assert.equal(summary.firstUnderlyingError, 'VALIDATOR_TEST_CANDIDATE_BINDING_REJECTED')
  assert.ok(summary.errorChain.includes('DOCKER_JOINT_CONTROLLER_CLEANUP_UNCONFIRMED'))
  assert.equal(summary.formalAcceptance, 'NOT_VERIFIED')
  const unknown = safeDockerJointControllerError(new Error('password=synthetic-never-log-this'))
  assert.equal(JSON.stringify(unknown).includes('synthetic-never-log-this'), false)
})

it('compiled fixed entry actually runs its CLI and rejects an uninstalled launch without importing a wrapper', async () => {
  const source = await realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))
  const taskOutput = path.resolve(source, '../outputs/causetrail-docker-joint-closure-20261107')
  const output = path.join(taskOutput, 'entry-test-build-' + randomUUID())
  const built = spawnSync(process.execPath, [path.join(source, 'scripts/build-docker-joint-controller.mjs'), output],
    { cwd: source, encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 })
  assert.equal(built.error, undefined)
  assert.equal(built.status, 0, built.stderr)
  const record = JSON.parse(await readFile(path.join(output, 'CONTROLLER_BUILD.json'), 'utf8'))
  const entry = path.join(output, 'controller.mjs'), bytes = await readFile(entry)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), record.sha256)
  assert.equal(record.entryMode, 'FIXED_INSTALLED_CLI')
  assert.equal(record.runtimeStarted, false)
  assert.equal(record.singleModuleAuthorityGraph, true)
  const ran = spawnSync(process.execPath, [entry, ...arguments_], {
    cwd: source, encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 65536,
  })
  assert.equal(ran.error, undefined)
  assert.equal(ran.status, 1)
  assert.equal(ran.stdout, '')
  const receipt = JSON.parse(ran.stderr)
  assert.equal(receipt.error, 'DOCKER_JOINT_CONTROLLER_INSTALLED_ENTRY_REQUIRED')
  assert.equal(receipt.formalAcceptance, 'NOT_VERIFIED')
})
