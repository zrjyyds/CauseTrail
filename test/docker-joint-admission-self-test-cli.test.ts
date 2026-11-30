import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import childProcess, { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { it, mock } from 'node:test'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { parseDockerJointAdmissionSelfTestArguments, parseDockerJointControllerArguments,
  runInstalledDockerJointAdmissionSelfTest, initializeDockerJointAdmissionSelfTestEvidence } from '../src/multi-agent/docker-joint-controller-entry.js'
import { assertProtectedDockerJointAdmissionSelfTestAuthority, assertProtectedDockerJointControllerAuthority,
  inspectDockerJointAdmissionSelfTestResult, runProtectedDockerJointAdmissionSelfTest,
  type ControllerInstallation } from '../src/multi-agent/controller-installation.js'
import { createDockerJointBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { SELF_TEST_PURPOSE, SELF_TEST_ZERO_BUDGET, createDockerJointAdmissionSelfTestDefinition,
  createDockerJointAdmissionSelfTestRequest, signDockerJointAdmissionSelfTest,
  type DockerJointAdmissionSelfTestBundle } from '../src/multi-agent/docker-joint-admission-self-test.js'

const grantId = 'a622d1b1-5c1c-4841-a5a0-83247d76fd72', installationDigest = 'a'.repeat(64)
const arguments_ = ['admission-self-test', '--installation', installationDigest, '--task-grant', grantId]
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

it('self-test CLI has a fixed command and cannot be interpreted as paid run or accept caller code and keys', () => {
  const selected = parseDockerJointAdmissionSelfTestArguments(arguments_)
  assert.deepEqual(selected, { installationDigest, grantId })
  assert.equal(Object.isFrozen(selected), true)
  assert.throws(() => parseDockerJointControllerArguments(arguments_), /ARGUMENTS_REJECTED/)
  for (const value of [[], ['run', ...arguments_.slice(1)], [...arguments_, '--module', 'untrusted.mjs'],
    [...arguments_, '--public-key', 'untrusted'], [...arguments_, '--budget', '2'],
    ['admission-self-test', '--task-grant', grantId, '--installation', installationDigest],
    ['admission-self-test', '--installation', installationDigest, '--task-grant', '../grant']]) {
    assert.throws(() => parseDockerJointAdmissionSelfTestArguments(value), /ARGUMENTS_REJECTED/)
  }
})

it('uninstalled self-test is rejected before any protected getter or claim activation', async () => {
  let protectedCalls = 0
  const replacement = mock.method(childProcess, 'execFileSync', (() => {
    protectedCalls++; throw new Error('TEST_PROTECTED_SOURCE_MUST_NOT_BE_CALLED')
  }) as typeof childProcess.execFileSync)
  syncBuiltinESMExports()
  try {
    await assert.rejects(runInstalledDockerJointAdmissionSelfTest(arguments_), /INSTALLED_ENTRY_REQUIRED/)
    assert.equal(protectedCalls, 0)
  } finally { replacement.mock.restore(); syncBuiltinESMExports() }
})

it('ordinary self-test JSON and kind strings cannot enter protected consumption or issue LIVE consent', async () => {
  const ordinary = { kind: 'PROTECTED_DOCKER_JOINT_ADMISSION_SELF_TEST_AUTHORITY', purpose: SELF_TEST_PURPOSE, assertCurrent() {} }
  assert.throws(() => assertProtectedDockerJointAdmissionSelfTestAuthority(ordinary as never), /SELF_TEST_AUTHORITY_REQUIRED/)
  await assert.rejects(runProtectedDockerJointAdmissionSelfTest({ taskAuthority: ordinary as never }), /SELF_TEST_AUTHORITY_REQUIRED/)
  assert.throws(() => createDockerJointBoundedTrialConsent(ordinary as never), /TASK_AUTHORITY_REQUIRED/)
  assert.throws(() => assertProtectedDockerJointControllerAuthority(ordinary as never), /PROTECTED.*REQUIRED/)
})

it('self-test Evidence requires a fresh Temp child and never creates or overwrites a Coding workspace', async () => {
  const temp = await realpath(os.tmpdir()), root = path.join(temp, 'admission-self-test-evidence-' + randomUUID())
  const binding = { installationDigest, grantId, taskGrantDigest: 'b'.repeat(64), definitionDigest: 'c'.repeat(64) }
  await assert.rejects(initializeDockerJointAdmissionSelfTestEvidence(temp, binding), /EVIDENCE_PATH_REJECTED/)
  await assert.rejects(initializeDockerJointAdmissionSelfTestEvidence(path.dirname(temp), binding), /EVIDENCE_PATH_REJECTED/)
  await initializeDockerJointAdmissionSelfTestEvidence(root, binding)
  const before = await readFile(path.join(root, 'admission-self-test-inputs.json'))
  assert.deepEqual(await readdir(root), ['admission-self-test-inputs.json'])
  await assert.rejects(initializeDockerJointAdmissionSelfTestEvidence(root, binding), { code: 'EEXIST' })
  assert.deepEqual(await readFile(path.join(root, 'admission-self-test-inputs.json')), before)
  assert.equal(JSON.parse(before.toString()).formalAcceptance, 'NOT_VERIFIED')
})

function localFixture() {
  // Ephemeral offline key: a pure signature fixture, never a production issuer.
  const keys = generateKeyPairSync('ed25519'), publicKeySpki = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const installation: ControllerInstallation = { protocol: 'causetrail-controller-installation-v1', versionId: 'offline-self-test',
    root: 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-offline-self-test', controllerEntry: 'controller.mjs',
    files: [{ path: 'controller.mjs', bytes: 1, sha256: hash('x') }] }
  const fixed = createDockerJointAdmissionSelfTestDefinition({ grantId, taskId: 'OFFLINE_SELF_TEST', runId: 'offline-self-test-run',
    installationDigest: sha256Canonical(installation), independentReadbackDigest: 'b'.repeat(64), runRoot: 'C:\\offline-self-test-never-created',
    nonce: 'c'.repeat(32) })
  const issuer = { keyId: 'offline-self-test-key', publicKeySpki, publicKeySha256: hash(keys.publicKey.export({ type: 'spki', format: 'der' })) }
  const taskGrant = { schema: 'causetrail.docker-joint.admission-self-test-task-grant.v1' as const, purpose: SELF_TEST_PURPOSE,
    environment: 'PRODUCTION' as const, approvalId: 'd'.repeat(32), keyId: 'maintenance-offline', hostId: 'e'.repeat(32),
    grantId, taskId: fixed.taskId, runId: fixed.runId, installationDigest: fixed.installationDigest,
    issuedAt: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
    maximumUses: 1 as const, decision: 'APPROVE' as const, derivation: 'ONE_FIXED_NONPAYING_ADMISSION_SELF_TEST_V1' as const,
    pins: { 'self-test.json': sha256Canonical(fixed), 'budget.json': sha256Canonical(SELF_TEST_ZERO_BUDGET) }, issuer }
  const bundle: DockerJointAdmissionSelfTestBundle = { taskGrant, taskGrantDigest: sha256Canonical(taskGrant), installation,
    selfTest: fixed, budget: SELF_TEST_ZERO_BUDGET, runRoot: fixed.runRoot, reviewerKeyId: issuer.keyId, reviewerPublicKeySpki: publicKeySpki }
  const request = createDockerJointAdmissionSelfTestRequest(bundle, { pid: 1234, startTimeTicks: '638980000000000000', sessionId: 1,
    windowsSid: 'S-1-5-21-4275230604-61085315-700931950-1001' })
  const authorization = signDockerJointAdmissionSelfTest(bundle, request, keys.privateKey)
  return { bundle, request, authorization, result: { status: 'SELF_TEST_ISSUED', requestSha256: sha256Canonical(request), authorization } }
}

it('valid independent self-test signature yields data-only receipt and cannot become Run authority or LIVE consent', () => {
  const { bundle, request, result } = localFixture()
  const receipt = inspectDockerJointAdmissionSelfTestResult(bundle, request, result)
  assert.equal(receipt.status, 'ADMISSION_SELF_TEST_VERIFIED')
  assert.equal(receipt.purpose, SELF_TEST_PURPOSE)
  assert.equal(receipt.authorityGranted, false)
  assert.equal(receipt.modelsCalled + receipt.dockerCommands + receipt.hostToolsExecuted, 0)
  assert.equal(receipt.checkpointExecuted || receipt.coordinatorExecuted, false)
  assert.equal(receipt.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(Object.isFrozen(receipt), true)
  assert.equal('authorization' in receipt || 'runAuthority' in receipt || 'admission' in receipt, false)
  assert.throws(() => createDockerJointBoundedTrialConsent(receipt as never), /TASK_AUTHORITY_REQUIRED/)
  assert.throws(() => assertProtectedDockerJointControllerAuthority(receipt as never), /PROTECTED.*REQUIRED/)
})

it('forged PASS, changed signature, cross-request and mixed execution results cannot pass self-test receipt verification', () => {
  const { bundle, request, result, authorization } = localFixture()
  for (const value of [{ status: 'PASS' }, { ...result, status: 'ISSUED' },
    { ...result, requestSha256: 'f'.repeat(64) }, { ...result, runAuthority: {} },
    { ...result, authorization: { ...authorization, signatureBase64: Buffer.alloc(64).toString('base64') } },
    { ...result, authorization: { ...authorization, payload: { ...authorization.payload, runId: 'different-run' } } },
    { ...result, authorization: { ...authorization, payload: { ...authorization.payload, purpose: 'DOCKER_JOINT_E2E_V1' } } }]) {
    assert.throws(() => inspectDockerJointAdmissionSelfTestResult(bundle, request, value))
  }
  assert.throws(() => inspectDockerJointAdmissionSelfTestResult(bundle, { ...request, candidateSource: 'console.log("PASS")' } as never, result))
})

it('compiled fixed CLI dispatches self-test and rejects worktree before protected authority without a paid-run fallback', async () => {
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const output = path.resolve(source, '../outputs/causetrail-admission-self-test-20261108/self-test-cli-build-' + randomUUID())
  const built = spawnSync(process.execPath, ['scripts/build-docker-joint-controller.mjs', output],
    { cwd: source, encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 })
  assert.equal(built.error, undefined)
  assert.equal(built.status, 0, built.stderr)
  const entry = path.join(output, 'controller.mjs'), bytes = await readFile(entry)
  const record = JSON.parse(await readFile(path.join(output, 'CONTROLLER_BUILD.json'), 'utf8'))
  assert.equal(record.sha256, hash(bytes))
  assert.equal(record.entryMode, 'FIXED_INSTALLED_CLI')
  const ran = spawnSync(process.execPath, [entry, ...arguments_],
    { cwd: source, encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 65536 })
  const evidence = path.join(output, 'self-test-start-rejection')
  await mkdir(evidence)
  await writeFile(path.join(evidence, 'stdout.raw'), ran.stdout, { flag: 'wx' })
  await writeFile(path.join(evidence, 'stderr.raw'), ran.stderr, { flag: 'wx' })
  await writeFile(path.join(evidence, 'RESULT.json'), canonicalJson({ exitCode: ran.status, signal: ran.signal,
    stdoutSha256: hash(ran.stdout), stderrSha256: hash(ran.stderr), controllerSha256: hash(bytes),
    scope: 'OFFLINE_UNINSTALLED_CLI_REJECTION_ONLY', formalAcceptance: 'NOT_VERIFIED' }), { flag: 'wx' })
  assert.equal(ran.error, undefined)
  assert.equal(ran.status, 1)
  assert.equal(ran.stdout, '')
  const rejected = JSON.parse(ran.stderr)
  assert.equal(rejected.error, 'DOCKER_JOINT_CONTROLLER_INSTALLED_ENTRY_REQUIRED')
  assert.equal(rejected.formalAcceptance, 'NOT_VERIFIED')
})
