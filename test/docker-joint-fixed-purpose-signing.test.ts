import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createDockerJointAdmissionSelfTestDefinition, SELF_TEST_ZERO_BUDGET } from '../src/multi-agent/docker-joint-admission-self-test.js'
import { verifyDockerJointTaskGrantSignature, verifyDockerJointAdmissionSelfTestTaskGrantSignature } from '../src/multi-agent/docker-joint-delegated-issuer.js'
import { createDockerTTLDevelopmentRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { prepareDockerJointTTLTask } from '../src/multi-agent/trial-formal-live.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import * as originalProfile from '../scripts/docker-joint-fixed-grant-validation.js'
import { inspectWindowsLinuxDockerWorkerDeployment } from '../src/execution/windows-linux-docker-bridge.js'

const hash = (x: string | Buffer) => createHash('sha256').update(x).digest('hex'), h = 'a'.repeat(64)
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
// Reuse the existing interface regression against the actual versioned output.
// This option is test-only; production entry points still have literal pins.
const version = process.env.CAUSETRAIL_VERSION_CANDIDATE_TEST === '1'
  ? json(path.resolve('../outputs/causetrail-docker-version-binding-20261111/candidate-final/VERSION_BINDINGS.json')) : null
const profile = version ? await import(pathToFileURL(path.join(version.tools, 'fixed-grant-validation.mjs')).href) : originalProfile
const { recovery, validateFixedTaskData, validateFixedGrantDirectory, assertFrozenWorkerPathCompatibility } = profile
const scriptsRoot = version?.tools ?? path.resolve('scripts')
const plan = json(path.join(recovery.root, 'BOOTSTRAP_PLAN.json'))
const installation = json(path.join(recovery.root, 'stable-review-package/installation.json'))
const rsa = generateKeyPairSync('rsa', { modulusLength: 3072 }), ed = generateKeyPairSync('ed25519')
const issuer = { keyId: plan.ed.keyId, publicKeySpki: ed.publicKey.export({ format: 'pem', type: 'spki' }).toString(), publicKeySha256: hash(ed.publicKey.export({ format: 'der', type: 'spki' })) }
const jwk = rsa.publicKey.export({ format: 'jwk' }), publicKey = { modulus: Buffer.from(jwk.n!, 'base64url').toString('base64'), exponent: Buffer.from(jwk.e!, 'base64url').toString('base64') }
const policy = { ...json(path.join(recovery.root, 'inputs/old-maintenance-policy.raw.json')), dailySid: 'S-1-5-21-4275230604-61085315-700931950-1001', publicKey,
  publicKeySha256: hash('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + publicKey.modulus + '\n' + publicKey.exponent),
  dockerJointAdmission: { delegation: { issuer, selfTestEnabled: true } } }
const root = mkdtempSync(path.join(os.tmpdir(), 'causetrail-fixed-grants-offline-'))
const context = { policy, installation, publicationDigest: h, plan }
const canonicalBytes = (v: unknown) => Buffer.from(canonicalJson(v))
function grantBase() {
  return { environment: 'PRODUCTION', approvalId: '1'.repeat(32), keyId: policy.keyId, hostId: policy.hostId,
    grantId: randomUUID(), taskId: 'OFFLINE_TASK', runId: 'a'.repeat(32), installationDigest: recovery.installationDigest,
    issuedAt: new Date(Date.now() - 10000).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(),
    maximumUses: 1, decision: 'APPROVE', issuer }
}
function selfFixture() {
  const base = grantBase(), definition = createDockerJointAdmissionSelfTestDefinition({ ...Object.fromEntries(['grantId', 'taskId', 'runId', 'installationDigest'].map(k => [k, base[k as keyof typeof base]])),
    grantId: base.grantId, taskId: base.taskId, runId: base.runId, installationDigest: base.installationDigest,
    independentReadbackDigest: h, runRoot: root, nonce: 'c'.repeat(32) })
  const documents = { 'self-test.json': canonicalBytes(definition), 'budget.json': canonicalBytes(SELF_TEST_ZERO_BUDGET) }
  return { payload: { ...base, schema: 'causetrail.docker-joint.admission-self-test-task-grant.v1', purpose: 'DOCKER_JOINT_ADMISSION_SELF_TEST_V1',
    derivation: 'ONE_FIXED_NONPAYING_ADMISSION_SELF_TEST_V1', pins: Object.fromEntries(Object.entries(documents).map(([k, v]) => [k, hash(v)])) }, documents }
}
function codingFixture() {
  const base = grantBase(), runRoot = path.join(root, 'coding'), runner = createDockerTTLDevelopmentRunner()
  const task = prepareDockerJointTTLTask({ runId: base.runId, runRoot, runnerSha256: hash(runner), testManifestDigest: h }).task
  const roles = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => [role, { providerId: CONFIRMED_TRIAL_PROVIDERS[role].providerId,
    model: CONFIRMED_TRIAL_PROVIDERS[role].model, endpoint: CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint, contextWindowTokens: 32768,
    maxInputTokens: 16000, maxOutputTokens: 4096, maxWireBytes: 32000, usageFormat: 'RESPONSES', outputLimitParameter: 'max_output_tokens',
    capabilityEvidence: 'OFFLINE_SYNTHETIC_NOT_PRODUCTION', capabilityStatus: 'REVIEWED_CONFIGURATION_REMOTE_UNVERIFIED' }]))
  const token = { protocol: 'formal-joint-token-grant-v2', grantId: base.grantId, authorityId: 'offline', taskId: task.taskId, runId: task.runId,
    taskDigest: sha256Canonical(task), attempts: { A: task.runId + '-attempt-A', B: task.runId + '-attempt-B' }, issuedAt: base.issuedAt, expiresAt: base.expiresAt,
    limits: { ...plan.codingLimits, warningThreshold: 0.8 }, roles, extensionAuthority: { authorityId: 'offline', extensible: false }, riskAcceptance: 'TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP' }
  const binding = { protocol: 'causetrail-controller-run-binding-v1', installationDigest: base.installationDigest, taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task), runRoot }
  const contract = { protocol: 'causetrail-controller-run-contract-v1', bindingDigest: sha256Canonical(binding), tokenGrantDigest: sha256Canonical(token), authorizationDigest: h, policyDigest: h }
  const files = plan.files.filter((p: any) => p.path.startsWith('stable-review-package/code/validator-assets/'))
    .map((p: any) => ({ path: p.path.slice('stable-review-package/code/validator-assets/'.length), bytes: p.bytes, sha256: p.sha256 }))
  const assets = { protocol: 'causetrail-validator-readonly-assets-v1', installationDigest: base.installationDigest, directory: 'validator-assets', files }
  const request = json(version ? path.resolve(version.tools, '../docker/DEPLOYMENT_PROPOSAL.json')
    : path.resolve('../outputs/causetrail-e2e-parallel-20261111/DOCKER_PERMISSION_AND_RUNTIME_REQUEST.json'))
  const worker = structuredClone(request.proposedDeployment)
  // Synthetic daemon observations exist only inside this isolated fixture.
  Object.assign(worker.accessContract, { daemonId: 'OFFLINE_DAEMON', daemonVersion: '28.0.0', architecture: 'amd64' })
  worker.validatorAssets.manifestDigest = sha256Canonical(assets)
  const runtime = { protocol: 'causetrail-daily-controller-runtime-v1', windows: { sid: policy.dailySid, elevated: false, integrity: 'S-1-16-8192' },
    dockerAccess: 'USER_SOCKET', workerDeploymentDigest: sha256Canonical(worker), claimsRoot: path.join(runRoot, 'claims'), validatorAcceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED' }
  const toolPolicy = { tools: ['read_file', 'write_file', 'run_command'] }
  const security = { protocol: 'causetrail-controller-run-security-v1', bindingDigest: sha256Canonical(binding), tokenGrantDigest: sha256Canonical(token),
    toolPolicyDigest: sha256Canonical(toolPolicy), budgetDigest: sha256Canonical(token.limits), agents: roles,
    sandbox: { backend: 'linux-docker', imageDigest: worker.accessContract.imageId, configurationDigest: h },
    paths: { workspaceRoot: path.join(runRoot, 'workspace'), evidenceRoot: path.join(runRoot, 'evidence'), logsRoot: path.join(runRoot, 'logs'), stateRoot: path.join(runRoot, 'state') } }
  const scope = { protocol: 'causetrail-docker-joint-controller-scope-v1', taskId: task.taskId, runId: task.runId, grantId: base.grantId,
    installationDigest: base.installationDigest, independentReadbackDigest: h, bindingDigest: sha256Canonical(binding), contractDigest: sha256Canonical(contract),
    securityScopeDigest: sha256Canonical(security), runtimeDigest: sha256Canonical(runtime), workerDeploymentDigest: sha256Canonical(worker),
    tokenGrantDigest: sha256Canonical(token), maximumUses: 1, validatorAssetManifestDigest: sha256Canonical(assets), testManifestDigest: h }
  const values = { 'task.json': task, 'token-grant.json': token, 'scope.json': scope, 'binding.json': binding, 'run-contract.json': contract,
    'security.json': security, 'runtime.json': runtime, 'worker.json': worker, 'validator-assets.json': assets, 'tool-policy.json': toolPolicy, 'budget.json': token.limits }
  const documents = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, canonicalBytes(v)]))
  return { payload: { ...base, taskId: task.taskId, runId: task.runId, schema: 'causetrail.docker-joint.task-grant.v1', purpose: 'DOCKER_JOINT_TASK_DELEGATION_V1',
    derivation: 'ONE_EXACT_DOCKER_ADMISSION_FROM_PINNED_TASK_V1', pins: Object.fromEntries(Object.entries(documents).map(([k, v]) => [k, hash(v)])) }, documents }
}
function envelope(payload: unknown) {
  const bytes = canonicalBytes(payload)
  return { schema: 'causetrail.maintenance.grant.v1', payloadBase64: bytes.toString('base64'), signatureBase64: sign('sha256', bytes, rsa.privateKey).toString('base64') }
}
function changeDocument(app: ReturnType<typeof codingFixture>, name: string, edit: (value: any) => void) {
  const value = JSON.parse(app.documents[name].toString()); edit(value); app.documents[name] = canonicalBytes(value); app.payload.pins[name] = hash(app.documents[name])
}

it('SELF_TEST raw payload and canonical pins pass the existing RSA verifier with an isolated key', () => {
  const app = selfFixture(); validateFixedTaskData('SELF_TEST', canonicalBytes(app.payload), app.documents, context)
  verifyDockerJointAdmissionSelfTestTaskGrantSignature(envelope(app.payload), { ...policy, issuer })
})
it('CODING complete Task/Run/Provider/budget/Worker bundle passes existing data and RSA consumers', () => {
  const app = codingFixture(); validateFixedTaskData('CODING', canonicalBytes(app.payload), app.documents, context)
  verifyDockerJointTaskGrantSignature(envelope(app.payload), { ...policy, issuer })
})
it('self-test cannot upgrade purpose, add fields, or acquire a paid budget', () => {
  const app = selfFixture()
  assert.throws(() => validateFixedTaskData('CODING', canonicalBytes(app.payload), app.documents, context))
  assert.throws(() => validateFixedTaskData('SELF_TEST', canonicalBytes({ ...app.payload, phase: 'CODING' }), app.documents, context))
  const budget = { ...SELF_TEST_ZERO_BUDGET, maxRunTokens: 1 }; app.documents['budget.json'] = canonicalBytes(budget); app.payload.pins['budget.json'] = hash(app.documents['budget.json'])
  assert.throws(() => validateFixedTaskData('SELF_TEST', canonicalBytes(app.payload), app.documents, context))
})
it('wrong Task/Run, changed model, over-budget, issuer and missing daemon bindings fail before signing', () => {
  for (const edit of [
    (a: ReturnType<typeof codingFixture>) => { a.payload.runId = 'WRONG_RUN' },
    (a: ReturnType<typeof codingFixture>) => changeDocument(a, 'token-grant.json', v => { v.roles.EXECUTOR.model = 'wrong-model' }),
    (a: ReturnType<typeof codingFixture>) => changeDocument(a, 'token-grant.json', v => { v.limits.maxRunTokens = plan.codingLimits.maxRunTokens + 1 }),
    (a: ReturnType<typeof codingFixture>) => { a.payload.issuer = { ...issuer, publicKeySha256: h } },
    (a: ReturnType<typeof codingFixture>) => changeDocument(a, 'worker.json', v => { v.accessContract.daemonId = null }),
  ]) { const app = codingFixture(); edit(app); assert.throws(() => validateFixedTaskData('CODING', canonicalBytes(app.payload), app.documents, context)) }
})
it('real libstdc++ dependency pathname is accepted; traversal, mounts, whitespace and shell syntax remain rejected', () => {
  const app = codingFixture(), worker = JSON.parse(app.documents['worker.json'].toString())
  inspectWindowsLinuxDockerWorkerDeployment(worker)
  for (const filename of ['/usr/lib/../libstdc++.so.6', '/mnt/c/libstdc++.so.6', '/usr/lib/libstdc++.so.6\n',
    '/usr/lib/lib;id.so', '/usr/lib/lib$(id).so', '/usr/lib/lib stdc++.so']) {
    const bad = structuredClone(worker); bad.accessContract.runtimeDependencies[0].path = filename
    assert.throws(() => inspectWindowsLinuxDockerWorkerDeployment(bad))
  }
  if (version) assertFrozenWorkerPathCompatibility(worker)
  else assert.throws(() => assertFrozenWorkerPathCompatibility(worker), /FIXED_GRANT_FROZEN_WORKER_PATH_REJECTED/)
})
it('raw digest drift, malformed UTF8/duplicate fields, expiry and a wrong RSA signature are rejected', () => {
  const app = selfFixture(); app.documents['budget.json'] = Buffer.concat([app.documents['budget.json'], Buffer.from('\n')])
  assert.throws(() => validateFixedTaskData('SELF_TEST', canonicalBytes(app.payload), app.documents, context))
  assert.throws(() => validateFixedTaskData('SELF_TEST', Buffer.from('{"purpose":1,"purpose":2}'), app.documents, context))
  assert.throws(() => validateFixedTaskData('SELF_TEST', Buffer.from([255]), app.documents, context))
  const expired = selfFixture(); expired.payload.expiresAt = new Date(Date.now() - 1).toISOString()
  assert.throws(() => validateFixedTaskData('SELF_TEST', canonicalBytes(expired.payload), expired.documents, context))
  const fresh = selfFixture(), signed = envelope(fresh.payload); signed.signatureBase64 = Buffer.alloc(384).toString('base64')
  assert.throws(() => verifyDockerJointAdmissionSelfTestTaskGrantSignature(signed, { ...policy, issuer }))
})

function finalizeFixture() {
  const dir = path.join(root, 'finalize'); mkdirSync(dir)
  const xml = Buffer.from('<Task>DockerJointAdmissionV1 Invoke-CauseTrailDockerJointAdmission.ps1</Task>'), sddl = Buffer.from(plan.taskManifest.requiredSddl)
  const migration = { schema: 'causetrail.docker-joint.revocation-migration-readback.v1', readbackSid: policy.approverSid,
    allExistingRevocationsPublished: true, stateSnapshotDigest: h, writerContract: 'FIXED_PUBLICATION_FIRST_V1' }
  const mb = canonicalBytes(migration), independent = { readbackSid: policy.approverSid, deploymentId: recovery.deploymentId,
    planSha256: recovery.planSha256, allExistingRevocationsPublished: true, taskXmlSha256: hash(xml), taskSecuritySha256: hash(sddl),
    actualEdPublicKeySha256: issuer.publicKeySha256, revocationMigrationSha256: hash(mb), stateSnapshotDigest: h, taskXml: xml.toString(), taskSecuritySddl: sddl.toString() }
  const transition = json(path.join(recovery.root, plan.policyStages.transitionReuse.path))
  const final = { ...transition, dockerJointAdmission: { ...plan.dockerAdmissionBase, enabled: true, taskXmlSha256: hash(xml), taskSecuritySha256: hash(sddl),
    revocationPublication: { ...plan.dockerAdmissionBase.revocationPublication, enabled: true, migrationReadbackSha256: hash(mb) },
    delegation: { ...plan.dockerAdmissionBase.delegation, enabled: true, issuer } } }
  const base = grantBase(), payload = { schema: 'causetrail.docker-joint.bootstrap-grant.v1', purpose: 'DOCKER_JOINT_BOOTSTRAP_ONCE_V1', phase: 'FINALIZE',
    environment: 'PRODUCTION', deploymentId: recovery.deploymentId, planSha256: recovery.planSha256, entrySha256: plan.entrySha256,
    hostId: policy.hostId, keyId: policy.keyId, maximumUses: 1, decision: 'APPROVE', approvalId: base.approvalId, issuedAt: base.issuedAt, expiresAt: base.expiresAt,
    finalReusePolicySha256: hash(canonicalBytes(final)), independentReadbackSha256: hash(canonicalBytes(independent)), taskXmlSha256: hash(xml), taskSecuritySha256: hash(sddl),
    revocationMigrationSha256: hash(mb), actualEdPublicKeySha256: issuer.publicKeySha256 }
  const files = { 'UNSIGNED_FINALIZE_GRANT_PAYLOAD.json': canonicalBytes(payload), 'controller-reuse-policy.json': canonicalBytes(final), 'actual-ed-public.json': canonicalBytes(issuer),
    'actual-task.xml': xml, 'actual-task.sddl': sddl, 'independent-task-readback.json': canonicalBytes(independent), 'revocation-migration.json': mb, 'FINALIZE_REVIEW_INDEX.json': canonicalBytes({ status: 'OFFLINE_FIXTURE_ONLY' }) }
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(dir, name), bytes, { flag: 'wx' })
  return { dir, payload }
}
it('FINALIZE recomputes six digests and exact fields from real frozen Plan plus isolated observations', () => {
  const app = finalizeFixture(); assert.equal(validateFixedGrantDirectory('FINALIZE', app.dir).payloadSha256, hash(canonicalBytes(app.payload)))
  for (const mutation of [{ phase: 'INSTALL' }, { finalReusePolicySha256: h }, { taskSecuritySha256: h }, { unexpected: true }]) {
    writeFileSync(path.join(app.dir, 'UNSIGNED_FINALIZE_GRANT_PAYLOAD.json'), canonicalBytes({ ...app.payload, ...mutation }))
    assert.throws(() => validateFixedGrantDirectory('FINALIZE', app.dir))
  }
  writeFileSync(path.join(app.dir, 'UNSIGNED_FINALIZE_GRANT_PAYLOAD.json'), canonicalBytes(app.payload))
  writeFileSync(path.join(root, 'fixture.json'), canonicalBytes({ policy, plan, scriptsRoot, finalize: app.payload, selfTest: selfFixture().payload, coding: codingFixture().payload }))
})
it('WinPS51 reuses actual frozen Consumer RSA checks and exercises identity/revocation/CreateNew refusals', () => {
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File',
    path.resolve('test/docker-joint-fixed-purpose-signing.test.ps1'), '-FixtureRoot', root], { encoding: 'utf8', timeout: 120000 })
  assert.equal(result.status, 0, JSON.stringify({ stdout: result.stdout, stderr: result.stderr, error: result.error?.message }))
  const receipt = JSON.parse(result.stdout); assert.equal(receipt.status, 'PASS_OFFLINE'); assert.equal(receipt.productionKeyCalls, 0)
})
it('three fixed entry points bind the actual support, validator, reused signer and frozen public helpers', () => {
  const support = readFileSync(path.join(scriptsRoot, 'DockerJoint.FixedPurposeSigning.ps1'))
  for (const [kind, name] of [['FINALIZE', 'Finalize'], ['SELF_TEST', 'SelfTestTask'], ['CODING', 'CodingTask']]) {
    const entry = readFileSync(path.join(scriptsRoot, 'Invoke-DockerJoint' + name + 'GrantSigning.ps1'), 'utf8')
    assert.equal(entry.match(/\$supportSha='([a-f0-9]{64})'/)?.[1], hash(support))
    assert.ok(entry.includes("Invoke-FixedPurposeSigning '" + kind + "' $options"))
  }
  const source = support.toString('utf8'), validator = source.match(/\$script:FixedValidator='([^']+)'/)?.[1]
  assert.ok(validator)
  assert.equal(source.match(/\$script:FixedValidatorSha='([a-f0-9]{64})'/)?.[1], hash(readFileSync(validator)))
  for (const name of ['Invoke-DockerJointInstallGrantSigning.ps1', 'prepare-docker-joint-bootstrap.mjs',
    'docker-joint-bootstrap-policy.mjs', 'check-docker-joint-bootstrap-pins.mjs']) {
    assert.ok(source.includes(hash(readFileSync(path.join(scriptsRoot, name)))), 'REUSED_SOURCE_DRIFT:' + name)
  }
})
