import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { canonicalJson } from '../src/integration/supervisor-contract-v1/semantics.js'
import { activateProtectedDockerJointControllerAdmission, assertDockerJointControllerRuntimeSource,
  assertProtectedDockerJointControllerAuthority, assertProtectedDockerJointInstallationAuthority,
  pinControllerRunContract, prepareControllerProtectedRunStateRequest,
  prepareDockerJointControllerAuthorizationScope, prepareDockerJointControllerRunGrant,
  readProtectedDockerJointControllerAuthority, readProtectedDockerJointInstallationAuthority,
  type ProtectedDockerJointControllerAuthority, type ProtectedDockerJointInstallationAuthority,
} from '../src/multi-agent/controller-installation.js'

const hash = 'a'.repeat(64), sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
function fixture(runId = 'one') {
  const now = Date.now(), issuedAt = new Date(now - 10000).toISOString(), expiresAt = new Date(now + 120000).toISOString()
  const binding = { protocol: 'causetrail-controller-run-binding-v1' as const, installationDigest: hash,
    taskId: 'task-' + runId, runId, taskDigest: hash, runRoot: 'D:\\Runs\\' + runId }
  const contract = pinControllerRunContract(binding, { authorization: runId, tokenGrant: { runId }, policy: {} })
  const grantId = runId === 'one' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222'
  const scoped = prepareDockerJointControllerAuthorizationScope({ binding, contract, grantId,
    independentReadbackDigest: hash, securityScopeDigest: hash, runtimeDigest: hash,
    workerDeploymentDigest: hash, validatorAssetManifestDigest: 'b'.repeat(64), testManifestDigest: 'c'.repeat(64) })
  const admission = { digest: 'd'.repeat(64), hostId: '33333333-3333-4333-8333-333333333333',
    nonce: '44444444-4444-4444-8444-444444444444', purpose: 'DOCKER_JOINT_E2E_V1',
    scope: { taskId: binding.taskId, runId }, formal: { docker: { runGrantDigest: scoped.runGrantDigest } } }
  const request = prepareControllerProtectedRunStateRequest({ binding, contract, request: { grantId,
    authorizationId: 'authorization-' + runId, independentReadbackDigest: hash, securityScopeDigest: hash,
    runtimeDigest: hash, workerDeploymentDigest: hash, requestDigest: admission.digest, issuedAt, expiresAt }, now }).request
  const scopeBytes = Buffer.from(scoped.bytes), admissionBytes = Buffer.from(canonicalJson(admission))
  const payload = { schema: 'causetrail.docker-joint.run-grant.v1' as const, purpose: 'DOCKER_JOINT_E2E_V1' as const,
    environment: 'PRODUCTION' as const, approvalId: '1'.repeat(32), keyId: 'maintenance-offline', hostId: '2'.repeat(32),
    scopeDigest: scoped.runGrantDigest, admissionSha256: sha(admissionBytes), issuedAt, expiresAt, maximumUses: 1 as const,
    decision: 'APPROVE' as const, requester: { pid: 123, startTimeTicks: '639000000000000000', sessionId: 1,
      windowsSid: 'S-1-5-21-4275230604-61085315-700931950-1001' as const }, request }
  return { payload, scoped, scopeBytes, admissionBytes, now }
}

it('pre-request scope has no request nonce cycle and keeps inventory and behavior digests distinct', () => {
  const app = fixture(), result = prepareDockerJointControllerRunGrant(app)
  assert.equal(result.status, 'DOCKER_JOINT_RUN_GRANT_REVIEW_INPUT')
  assert.equal(result.liveEnabled, false)
  assert.equal(sha(app.scopeBytes), app.payload.scopeDigest)
  for (const key of ['nonce', 'requestDigest', 'authorizationId']) assert.equal(Object.hasOwn(app.scoped.scope, key), false)
  assert.notEqual(app.scoped.scope.validatorAssetManifestDigest, app.scoped.scope.testManifestDigest)
})

it('two Runs reuse one installation but keep different one-use scope identities', () => {
  const a = fixture(), b = fixture('two')
  assert.equal(a.payload.request.installationDigest, b.payload.request.installationDigest)
  assert.notEqual(a.payload.scopeDigest, b.payload.scopeDigest)
  assert.notEqual(a.payload.request.grantId, b.payload.request.grantId)
  assert.equal(a.payload.maximumUses, 1)
  assert.equal(b.payload.maximumUses, 1)
  assert.throws(() => prepareDockerJointControllerRunGrant({ ...a, payload: { ...a.payload, request: b.payload.request } }), /SCOPE_REJECTED/)
})

it('review input rejects changed bytes, re-pinned noncanonical scope, wrong admission and expiry', () => {
  const app = fixture()
  assert.throws(() => prepareDockerJointControllerRunGrant({ ...app, scopeBytes: Buffer.from('{}') }), /BYTES_REJECTED/)
  const scopeBytes = Buffer.concat([app.scopeBytes, Buffer.from('\n')])
  assert.throws(() => prepareDockerJointControllerRunGrant({ ...app, scopeBytes,
    payload: { ...app.payload, scopeDigest: sha(scopeBytes) } }), /CANONICAL_REQUIRED/)
  const admissionBytes = Buffer.from(canonicalJson({ ...JSON.parse(app.admissionBytes.toString()), digest: hash }))
  assert.throws(() => prepareDockerJointControllerRunGrant({ ...app, admissionBytes,
    payload: { ...app.payload, admissionSha256: sha(admissionBytes) } }), /ADMISSION_REJECTED/)
  assert.throws(() => prepareDockerJointControllerRunGrant({ ...app, now: Date.parse(app.payload.expiresAt) }), /EXPIRED/)
})

it('ordinary JSON and copied methods cannot manufacture either protected capability', () => {
  const installation = { kind: 'PROTECTED_DOCKER_JOINT_INSTALLATION_AUTHORITY', assertCurrent() {} } as ProtectedDockerJointInstallationAuthority
  const run = { kind: 'PROTECTED_DOCKER_JOINT_CONTROLLER_AUTHORITY', assertCurrent() {} } as ProtectedDockerJointControllerAuthority
  assert.throws(() => assertProtectedDockerJointInstallationAuthority(installation), /INSTALLATION_REQUIRED/)
  assert.throws(() => readProtectedDockerJointInstallationAuthority(installation), /INSTALLATION_REQUIRED/)
  assert.throws(() => assertProtectedDockerJointControllerAuthority(run), /AUTHORITY_REQUIRED/)
  assert.throws(() => readProtectedDockerJointControllerAuthority(run), /AUTHORITY_REQUIRED/)
  const app = fixture()
  assert.throws(() => activateProtectedDockerJointControllerAdmission({ installationAuthority: installation,
    expected: { grantId: app.payload.request.grantId, taskId: app.payload.request.taskId, runId: app.payload.request.runId,
      installationDigest: app.payload.request.installationDigest, runGrantDigest: app.payload.scopeDigest,
      requestDigest: app.payload.request.requestDigest } }), /INSTALLATION_REQUIRED/)
})

it('mutable worktree and injected Node startup cannot satisfy installed Controller provenance', () => {
  const inventory = { protocol: 'causetrail-controller-installation-v1' as const, versionId: 'offline-v1',
    root: 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-offline-v1',
    controllerEntry: 'controller.mjs', files: [{ path: 'controller.mjs', bytes: 1, sha256: hash },
      { path: 'node.exe', bytes: 1, sha256: hash }] }
  assert.throws(() => assertDockerJointControllerRuntimeSource(inventory), /INJECTED_RUNTIME_REJECTED|INSTALLED_CONTROLLER_SOURCE_REQUIRED/)
  const previous = process.env.NODE_OPTIONS
  try {
    process.env.NODE_OPTIONS = '--import=untrusted-preload.mjs'
    assert.throws(() => assertDockerJointControllerRuntimeSource(inventory), /INJECTED_RUNTIME_REJECTED/)
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = previous
  }
})

it('PowerShell review verifies real ephemeral RSA bytes and rejects undeployed authority before side effects', async t => {
  if (process.platform !== 'win32') { t.skip('Windows PowerShell offline fixture'); return }
  const root = await mkdtemp(path.join(os.tmpdir(), 'docker-joint-review-'))
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
  const key = publicKey.export({ format: 'jwk' }), modulus = Buffer.from(key.n!, 'base64url').toString('base64'), exponent = Buffer.from(key.e!, 'base64url').toString('base64')
  const publicKeySha256 = sha(Buffer.from('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + modulus + '\n' + exponent))
  const payload = fixture().payload, bytes = Buffer.from(canonicalJson(payload))
  const filename = path.join(root, 'fixture.json')
  await writeFile(filename, JSON.stringify({ policy: { keyId: payload.keyId, hostId: payload.hostId,
    publicKey: { modulus, exponent }, publicKeySha256 }, envelope: { schema: 'causetrail.maintenance.grant.v1',
    payloadBase64: bytes.toString('base64'), signatureBase64: sign('sha256', bytes, privateKey).toString('base64') } }))
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.resolve('test/controller-docker-joint-authority.ps1'), '-FixturePath', filename],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const report = JSON.parse(result.stdout)
  assert.equal(report.failed, 0)
  assert.equal(report.passed, 14)
})
