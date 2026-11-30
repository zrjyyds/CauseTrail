import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile, access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { codingV2SigningBytes } from '../src/multi-agent/coding-authorization-v2.js'
import { verifyDockerJointAdmissionSelfTestTaskGrantSignature, verifyDockerJointTaskGrantSignature } from '../src/multi-agent/docker-joint-delegated-issuer.js'
import { SELF_TEST_CANDIDATE, SELF_TEST_ZERO_BUDGET, SELF_TEST_PURPOSE, SELF_TEST_DOMAIN,
  createDockerJointAdmissionSelfTestDefinition, createDockerJointAdmissionSelfTestRequest,
  inspectDockerJointAdmissionSelfTestBundle, signDockerJointAdmissionSelfTest,
  verifyDockerJointAdmissionSelfTestAuthorization, remainingDockerJointAdmissionSelfTestMs,
  type DockerJointAdmissionSelfTestBundle } from '../src/multi-agent/docker-joint-admission-self-test.js'

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const rsa = generateKeyPairSync('rsa', { modulusLength: 3072 }), ed = generateKeyPairSync('ed25519')
const jwk = rsa.publicKey.export({ format: 'jwk' }), publicKey = {
  modulus: Buffer.from(jwk.n!, 'base64url').toString('base64'), exponent: Buffer.from(jwk.e!, 'base64url').toString('base64') }
const identity = { pid: 123, startTimeTicks: '639000000000000000', sessionId: 1,
  windowsSid: 'S-1-5-21-4275230604-61085315-700931950-1001' as const }
const envelope = (grant: unknown) => { const bytes = Buffer.from(canonicalJson(grant)); return {
  schema: 'causetrail.maintenance.grant.v1', payloadBase64: bytes.toString('base64'), signatureBase64: sign('sha256', bytes, rsa.privateKey).toString('base64') } }
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-self-test-offline-')), grantId = randomUUID(), now = Date.now()
  const installation = { protocol: 'causetrail-controller-installation-v1' as const, versionId: 'offline-self-test', root: path.dirname(process.execPath),
    controllerEntry: 'controller.mjs', files: [{ path: 'node.exe', bytes: readFileSync(process.execPath).length, sha256: hash(readFileSync(process.execPath)) },
      { path: 'controller.mjs', bytes: 1, sha256: 'a'.repeat(64) }] }
  const readback = 'b'.repeat(64), installationDigest = sha256Canonical(installation)
  const definition = createDockerJointAdmissionSelfTestDefinition({ grantId, taskId: 'SELF_TEST_TASK', runId: 'SELF_TEST_RUN', installationDigest,
    independentReadbackDigest: readback, runRoot: root, nonce: 'c'.repeat(32) })
  const issuer = { keyId: 'offline-self-test-issuer', publicKeySpki: ed.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publicKeySha256: hash(ed.publicKey.export({ type: 'spki', format: 'der' })) }
  const grant = { schema: 'causetrail.docker-joint.admission-self-test-task-grant.v1' as const, purpose: SELF_TEST_PURPOSE,
    environment: 'PRODUCTION' as const, approvalId: '1'.repeat(32), keyId: 'maintenance-offline', hostId: '2'.repeat(32),
    grantId, taskId: definition.taskId, runId: definition.runId, installationDigest,
    issuedAt: new Date(now - 10000).toISOString(), expiresAt: new Date(now + 120000).toISOString(), maximumUses: 1 as const, decision: 'APPROVE' as const,
    derivation: 'ONE_FIXED_NONPAYING_ADMISSION_SELF_TEST_V1' as const,
    pins: { 'self-test.json': sha256Canonical(definition), 'budget.json': sha256Canonical(SELF_TEST_ZERO_BUDGET) }, issuer }
  const signed = envelope(grant), policy = { keyId: grant.keyId, hostId: grant.hostId, publicKey,
    publicKeySha256: hash('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + publicKey.modulus + '\n' + publicKey.exponent), issuer,
    maintenanceSid: identity.windowsSid, dailySid: identity.windowsSid, approverSid: 'OFFLINE_APPROVER' }
  const bundle: DockerJointAdmissionSelfTestBundle = { taskGrant: grant, taskGrantDigest: sha256Canonical(signed), installation,
    selfTest: definition, budget: SELF_TEST_ZERO_BUDGET, runRoot: root, reviewerKeyId: issuer.keyId, reviewerPublicKeySpki: issuer.publicKeySpki }
  const request = createDockerJointAdmissionSelfTestRequest(bundle, identity)
  const grantRoot = path.join(root, 'grants', grantId), requestRoot = path.join(root, 'requests', grantId), receipts = path.join(root, 'receipts')
  for (const directory of [grantRoot, requestRoot, receipts, path.join(root, 'state')]) await mkdir(directory, { recursive: true })
  await Promise.all([writeFile(path.join(grantRoot, 'task-grant.json'), canonicalJson(signed)),
    writeFile(path.join(grantRoot, 'self-test.json'), canonicalJson(definition)), writeFile(path.join(grantRoot, 'budget.json'), canonicalJson(SELF_TEST_ZERO_BUDGET)),
    writeFile(path.join(requestRoot, 'start.json'), canonicalJson({ protocol: 'causetrail.docker-joint.task-start.v1', grantId, taskGrantDigest: bundle.taskGrantDigest, requester: identity })),
    writeFile(path.join(requestRoot, 'request.json'), canonicalJson(request))])
  await writeFile(path.join(root, 'fixture.json'), JSON.stringify({ scope: 'OFFLINE_TEMP_PROVENANCE_ONLY', grantId, installation, readback, policy,
    config: { receiptsRoot: receipts }, delegation: { selfTestEnabled: true, issuer, taskGrantRoot: path.join(root, 'grants'),
      requestRoot: path.join(root, 'requests'), issuerNodePath: process.execPath, issuerNodeSha256: hash(readFileSync(process.execPath)),
      issuerScriptPath: path.resolve('test/docker-joint-self-test-issuer-fixture.mjs') },
    offlineTemporaryPrivateKey: ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }))
  const run = (operation: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const occurrence = operation + '-' + randomUUID(), startedAt = new Date().toISOString()
    const child = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-File', path.resolve('test/docker-joint-self-test-claim.ps1'), '-FixtureRoot', root, '-Operation', operation], { windowsHide: true })
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    child.stdout.on('data', bytes => { stdout.push(Buffer.from(bytes)) }); child.stderr.on('data', bytes => { stderr.push(Buffer.from(bytes)) })
    child.once('error', reject); child.once('close', code => {
      const out = Buffer.concat(stdout), err = Buffer.concat(stderr)
      void Promise.all([writeFile(path.join(root, occurrence + '.stdout.raw'), out, { flag: 'wx' }),
        writeFile(path.join(root, occurrence + '.stderr.raw'), err, { flag: 'wx' }),
        writeFile(path.join(root, occurrence + '.receipt.json'), JSON.stringify({ scope: 'OFFLINE_TEMP_PROVENANCE_ONLY', startedAt,
          endedAt: new Date().toISOString(), operation, exitCode: code, stdoutSha256: hash(out), stderrSha256: hash(err) }), { flag: 'wx' })])
        .then(() => resolve({ code, stdout: out.toString('utf8'), stderr: err.toString('utf8') }), reject)
    })
  })
  return { root, grantRoot, grantId, signed, policy, bundle, request, run, receipts,
    startClaim: path.join(root, 'state', grantId + '.docker-joint.start.claim.json'),
    deriveClaim: path.join(root, 'state', grantId + '.docker-joint.claim.json') }
}

it('independent RSA self-test grant and separate-domain Ed receipt verify without CodingV2 authority', async () => {
  const app = await fixture()
  assert.deepEqual(verifyDockerJointAdmissionSelfTestTaskGrantSignature(app.signed, app.policy), app.bundle.taskGrant)
  const authorization = signDockerJointAdmissionSelfTest(app.bundle, app.request, ed.privateKey)
  assert.equal(verifyDockerJointAdmissionSelfTestAuthorization(app.bundle, app.request, authorization).payload.state, 'SELF_TEST_ONLY')
  assert.equal(authorization.payload.domain, SELF_TEST_DOMAIN)
  assert.throws(() => codingV2SigningBytes(authorization.payload))
  assert.throws(() => verifyDockerJointTaskGrantSignature(app.signed, app.policy))
  assert.equal(Object.values(app.bundle.budget).every(value => value === 0), true)
})

it('fixed candidate, nonce, Run, zero budgets and input pins reject substitution before signing', async () => {
  const app = await fixture()
  for (const mutation of [
    { ...app.request, candidateSource: 'process.exit(0)' },
    { ...app.request, admission: { ...app.request.admission, nonce: 'd'.repeat(32) } },
    { ...app.request, admission: { ...app.request.admission, runId: 'OTHER_RUN' } },
  ]) assert.throws(() => signDockerJointAdmissionSelfTest(app.bundle, mutation as unknown as typeof app.request, ed.privateKey))
  for (const field of Object.keys(SELF_TEST_ZERO_BUDGET)) {
    const changed = structuredClone(app.bundle) as unknown as { budget: Record<string, number> }
    changed.budget[field] = 1
    assert.throws(() => inspectDockerJointAdmissionSelfTestBundle(changed as unknown as DockerJointAdmissionSelfTestBundle))
  }
  assert.throws(() => inspectDockerJointAdmissionSelfTestBundle({ ...app.bundle,
    selfTest: { ...app.bundle.selfTest, candidateSource: SELF_TEST_CANDIDATE + 'void 1;' } } as unknown as DockerJointAdmissionSelfTestBundle))
})

it('wrong issuer, cross-grant receipt, domain replacement and expiry cannot produce verified self-test', async () => {
  const app = await fixture(), other = await fixture(), authorization = signDockerJointAdmissionSelfTest(app.bundle, app.request, ed.privateKey)
  assert.throws(() => signDockerJointAdmissionSelfTest(app.bundle, app.request, generateKeyPairSync('ed25519').privateKey))
  assert.throws(() => verifyDockerJointAdmissionSelfTestAuthorization(other.bundle, other.request, authorization))
  assert.throws(() => verifyDockerJointAdmissionSelfTestAuthorization(app.bundle, app.request,
    { ...authorization, payload: { ...authorization.payload, domain: 'MINICODE_CODING_AUTHORIZATION_V2' } }))
  assert.throws(() => verifyDockerJointAdmissionSelfTestAuthorization(app.bundle, app.request, authorization, new Date(app.bundle.taskGrant.expiresAt)))
  assert.equal(remainingDockerJointAdmissionSelfTestMs(app.bundle, Date.parse(app.bundle.taskGrant.expiresAt) - 10), 10)
})

it('real temporary self-test START CreateNew admits one concurrent process and rejects restart and production getter', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell temporary fixture only')
  const app = await fixture(), results = await Promise.all([app.run('START'), app.run('START')])
  assert.equal(results.filter(result => result.code === 0).length, 1, JSON.stringify(results))
  assert.equal(results.filter(result => result.code === 1).length, 1, JSON.stringify(results))
  const original = await readFile(app.startClaim), restarted = await app.run('START')
  assert.equal(restarted.code, 1); assert.match(restarted.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
  assert.deepEqual(await readFile(app.startClaim), original)
  const production = await app.run('PRODUCTION_BUNDLE')
  assert.equal(production.code, 1); assert.match(production.stderr, /PRODUCTION_TASK_PURPOSE_REQUIRED/)
})

it('real temporary START then DERIVE retains separate claims and a verified zero-execution receipt; replay rejects', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell temporary fixture only')
  const app = await fixture(), started = await app.run('START')
  assert.equal(started.code, 0, started.stderr)
  const derived = await Promise.all([app.run('DERIVE'), app.run('DERIVE')])
  assert.equal(derived.filter(value => value.code === 0).length, 1, JSON.stringify(derived))
  assert.equal(derived.filter(value => value.code === 1).length, 1, JSON.stringify(derived))
  const record = path.join(app.receipts, app.grantId), result = JSON.parse(await readFile(path.join(record, 'self-test-result.json'), 'utf8'))
  verifyDockerJointAdmissionSelfTestAuthorization(app.bundle, app.request, result.authorization)
  assert.equal(result.status, 'SELF_TEST_ISSUED'); assert.equal(result.requestSha256, sha256Canonical(app.request))
  const original = await readFile(app.deriveClaim), replayed = await app.run('DERIVE')
  assert.equal(replayed.code, 1); assert.match(replayed.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
  assert.deepEqual(await readFile(app.deriveClaim), original)
  await assert.rejects(access(path.join(record, 'run-grant.json')))
  await assert.rejects(access(path.join(record, 'claim.json')))
  await assert.rejects(access(path.join(app.root, 'workspace')))
})

it('DERIVE without START rejects before consumption and START publication failure retains its first error and claim', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell temporary fixture only')
  const missing = await fixture(), rejected = await missing.run('DERIVE')
  assert.equal(rejected.code, 1); await assert.rejects(access(missing.deriveClaim))
  const app = await fixture(), failed = await app.run('START_PUBLICATION_FAILURE')
  assert.equal(failed.code, 1); assert.match(failed.stderr, /INJECTED_SELF_TEST_PUBLICATION_FAILURE/)
  assert.equal(JSON.parse(await readFile(app.startClaim, 'utf8')).state, 'STARTED_NO_RETRY')
  const failure = JSON.parse(await readFile(path.join(app.receipts, app.grantId + '.delegation-error.json'), 'utf8'))
  assert.equal(failure.firstError, 'INJECTED_SELF_TEST_PUBLICATION_FAILURE'); assert.equal(failure.claimRetained, true)
  assert.equal((await app.run('START')).code, 1)
})

it('DERIVE publication failure retains the consumed exact claim and cannot be retried', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell temporary fixture only')
  const app = await fixture()
  assert.equal((await app.run('START')).code, 0)
  const failed = await app.run('DERIVE_PUBLICATION_FAILURE')
  assert.equal(failed.code, 1); assert.match(failed.stderr, /INJECTED_SELF_TEST_PUBLICATION_FAILURE/)
  assert.equal(JSON.parse(await readFile(app.deriveClaim, 'utf8')).purpose, SELF_TEST_PURPOSE)
  const failure = JSON.parse(await readFile(path.join(app.receipts, app.grantId + '.delegation-error.json'), 'utf8'))
  assert.equal(failure.firstError, 'INJECTED_SELF_TEST_PUBLICATION_FAILURE')
  assert.equal((await app.run('DERIVE')).code, 1)
})

it('signed expired or revoked self-test grant rejects before START claim creation', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell temporary fixture only')
  const expired = await fixture()
  await writeFile(path.join(expired.grantRoot, 'task-grant.json'), canonicalJson(envelope({ ...expired.bundle.taskGrant,
    expiresAt: new Date(Date.now() - 1000).toISOString() })))
  const expiration = await expired.run('START')
  assert.equal(expiration.code, 1); assert.match(expiration.stderr, /TASK_GRANT_EXPIRED/)
  await assert.rejects(access(expired.startClaim))
  const revoked = await fixture()
  await writeFile(path.join(revoked.receipts, revoked.grantId + '.run.revoked'), '{}')
  const revocation = await revoked.run('START')
  assert.equal(revocation.code, 1); assert.match(revocation.stderr, /SELF_TEST_REVOKED/)
  await assert.rejects(access(revoked.startClaim))
})

it('revocation after real temporary Ed signing prevents publication and retains the DERIVE claim', async t => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell temporary fixture only')
  const app = await fixture(), filename = path.join(app.root, 'fixture.json')
  const input = JSON.parse(await readFile(filename, 'utf8'))
  input.injectRevocationAfterSigning = true
  await writeFile(filename, JSON.stringify(input))
  assert.equal((await app.run('START')).code, 0)
  const derived = await app.run('DERIVE')
  assert.equal(derived.code, 1); assert.match(derived.stderr, /SELF_TEST_REVOKED/)
  assert.equal(JSON.parse(await readFile(app.deriveClaim, 'utf8')).state, 'CONSUMED_NO_RETRY')
  await assert.rejects(access(path.join(app.receipts, app.grantId, 'self-test-result.json')))
  const failure = JSON.parse(await readFile(path.join(app.receipts, app.grantId + '.delegation-error.json'), 'utf8'))
  assert.equal(failure.firstError, 'DOCKER_JOINT_SELF_TEST_REVOKED'); assert.equal(failure.claimRetained, true)
})
