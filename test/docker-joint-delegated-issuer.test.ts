import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { it } from 'node:test'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createCodingV2Admission, type CodingV2Scope } from '../src/multi-agent/coding-authorization-v2.js'
import { createDockerTTLDevelopmentRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { prepareDockerJointTTLTask } from '../src/multi-agent/trial-formal-live.js'
import { FORMAL_TOKEN_LIMITS } from '../src/multi-agent/trial-token-contract.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { inspectDockerJointDelegatedTaskBundle, inspectDockerJointDelegatedAdmission, signDockerJointDelegatedAdmission,
  verifyDockerJointTaskGrantSignature, type DockerJointTaskBundle } from '../src/multi-agent/docker-joint-delegated-issuer.js'
import { assertProtectedDockerJointTaskAuthority, assertProtectedDockerJointTaskModelStart,
  type ProtectedDockerJointTaskAuthority } from '../src/multi-agent/controller-installation.js'

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex'), hash = 'a'.repeat(64)
const rsa = generateKeyPairSync('rsa', { modulusLength: 3072 }), ed = generateKeyPairSync('ed25519')
const jwk = rsa.publicKey.export({ format: 'jwk' })
const rsaKey = { modulus: Buffer.from(jwk.n!, 'base64url').toString('base64'), exponent: Buffer.from(jwk.e!, 'base64url').toString('base64') }
function fixture(options: { durationMs?: number; parentValidityMs?: number; runDurationMs?: number } = {}) {
  const now = Date.now(), issuedAt = new Date(now - 10000).toISOString(), expiresAt = new Date(now + (options.parentValidityMs ?? 120000)).toISOString()
  const root = path.join(os.tmpdir(), 'delegated-offline-' + now), runId = 'a'.repeat(32), grantId = '11111111-1111-4111-8111-111111111111'
  const runner = createDockerTTLDevelopmentRunner(), proposal = { plan: { revision: 1, objective: 'synthetic' } }
  const task = prepareDockerJointTTLTask({ runId, runRoot: root, runnerSha256: sha(runner), testManifestDigest: hash }).task
  const nodeSha = sha(readFileSync(process.execPath)), nodeRelative = path.basename(process.execPath)
  const installation = { protocol: 'causetrail-controller-installation-v1' as const, versionId: 'offline-v1',
    root: path.dirname(process.execPath), controllerEntry: 'controller.mjs', files: [{ path: nodeRelative, bytes: readFileSync(process.execPath).length, sha256: nodeSha },
      { path: 'controller.mjs', bytes: 1, sha256: hash }, { path: 'coding-v2-network-guard.mjs', bytes: 1, sha256: hash }] }
  const installationDigest = sha256Canonical(installation)
  const roles = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => [role, {
    providerId: CONFIRMED_TRIAL_PROVIDERS[role].providerId, model: CONFIRMED_TRIAL_PROVIDERS[role].model,
    endpoint: CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint, contextWindowTokens: 32768, maxInputTokens: 16000,
    maxOutputTokens: 4096, maxWireBytes: 32000, usageFormat: 'RESPONSES', outputLimitParameter: 'max_output_tokens',
    capabilityEvidence: 'OFFLINE_SYNTHETIC', capabilityStatus: 'REVIEWED_CONFIGURATION_REMOTE_UNVERIFIED' }]))
  const tokenGrant = { protocol: 'formal-joint-token-grant-v2', grantId, authorityId: 'offline-authority', taskId: task.taskId,
    runId, taskDigest: sha256Canonical(task), attempts: { A: runId + '-attempt-A', B: runId + '-attempt-B' }, issuedAt, expiresAt,
    limits: { ...FORMAL_TOKEN_LIMITS, maxRunDurationMs: options.runDurationMs ?? FORMAL_TOKEN_LIMITS.maxRunDurationMs },
    roles, extensionAuthority: { authorityId: 'offline-authority', extensible: false },
    riskAcceptance: 'TOKEN_ESTIMATE_NOT_SERVER_BILLING_OR_MONETARY_CAP' }
  const binding = { protocol: 'causetrail-controller-run-binding-v1', installationDigest, taskId: task.taskId, runId, taskDigest: sha256Canonical(task), runRoot: root }
  const contract = { protocol: 'causetrail-controller-run-contract-v1', bindingDigest: sha256Canonical(binding), authorizationDigest: hash,
    tokenGrantDigest: sha256Canonical(tokenGrant), policyDigest: hash }
  const assets = { protocol: 'causetrail-validator-readonly-assets-v1', installationDigest, directory: 'validator-assets',
    files: [{ path: 'trusted/test.mjs', bytes: 1, sha256: hash }] }
  const worker = { distribution: 'Ubuntu', nodePath: '/opt/fixed/node', nodeSha256: hash, workerPath: '/opt/fixed/worker.mjs', workerSha256: hash,
    dockerAccess: 'USER_SOCKET', accessContract: { imageId: 'sha256:' + hash },
    validatorAssets: { root: '/opt/fixed/validator', manifestDigest: sha256Canonical(assets), files: assets.files } }
  const runtime = { protocol: 'causetrail-daily-controller-runtime-v1', windows: { sid: 'S-1-5-21-4275230604-61085315-700931950-1001', elevated: false, integrity: 'S-1-16-8192' },
    dockerAccess: 'USER_SOCKET', workerDeploymentDigest: sha256Canonical(worker), claimsRoot: path.join(root, 'claims'), validatorAcceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED' }
  const toolPolicy = { tools: ['read_file', 'write_file', 'run_command'] }, security = { protocol: 'causetrail-controller-run-security-v1',
    bindingDigest: sha256Canonical(binding), tokenGrantDigest: sha256Canonical(tokenGrant), toolPolicyDigest: sha256Canonical(toolPolicy),
    budgetDigest: sha256Canonical(tokenGrant.limits), agents: { SUPERVISOR: roles.SUPERVISOR, EXECUTOR: roles.EXECUTOR },
    sandbox: { backend: 'linux-docker', imageDigest: 'sha256:' + hash, configurationDigest: hash },
    paths: { workspaceRoot: path.join(root, 'workspace'), evidenceRoot: path.join(root, 'evidence'), logsRoot: path.join(root, 'logs'), stateRoot: path.join(root, 'state') } }
  const scope = { protocol: 'causetrail-docker-joint-controller-scope-v1', taskId: task.taskId, runId, grantId, installationDigest,
    independentReadbackDigest: hash, bindingDigest: sha256Canonical(binding), contractDigest: sha256Canonical(contract),
    securityScopeDigest: sha256Canonical(security), runtimeDigest: sha256Canonical(runtime), workerDeploymentDigest: sha256Canonical(worker),
    tokenGrantDigest: sha256Canonical(tokenGrant), maximumUses: 1, validatorAssetManifestDigest: sha256Canonical(assets), testManifestDigest: hash }
  const values = { 'task.json': task, 'token-grant.json': tokenGrant, 'scope.json': scope, 'binding.json': binding, 'run-contract.json': contract,
    'security.json': security, 'runtime.json': runtime, 'worker.json': worker, 'validator-assets.json': assets, 'tool-policy.json': toolPolicy, 'budget.json': tokenGrant.limits }
  const issuer = { keyId: 'delegated-offline', publicKeySpki: ed.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    publicKeySha256: sha(ed.publicKey.export({ format: 'der', type: 'spki' })) }
  const taskGrant = { schema: 'causetrail.docker-joint.task-grant.v1', purpose: 'DOCKER_JOINT_TASK_DELEGATION_V1', environment: 'PRODUCTION',
    approvalId: '1'.repeat(32), keyId: 'maintenance-offline', hostId: '2'.repeat(32), grantId, taskId: task.taskId, runId, installationDigest,
    issuedAt, expiresAt, maximumUses: 1, decision: 'APPROVE', derivation: 'ONE_EXACT_DOCKER_ADMISSION_FROM_PINNED_TASK_V1',
    pins: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, sha256Canonical(value)])), issuer }
  const bytes = Buffer.from(canonicalJson(taskGrant)), envelope = { schema: 'causetrail.maintenance.grant.v1', payloadBase64: bytes.toString('base64'), signatureBase64: sign('sha256', bytes, rsa.privateKey).toString('base64') }
  const bundle = { taskGrant, taskGrantDigest: sha(canonicalJson(envelope)), installation, task, tokenGrant, runRoot: root, scope,
    scopeBytes: canonicalJson(scope), runGrantDigest: sha256Canonical(scope), binding, contract, security, runtime,
    workerDeployment: worker, validatorAssetManifest: assets, testManifestDigest: hash, toolPolicy, budget: tokenGrant.limits,
    reviewerKeyId: issuer.keyId, reviewerPublicKeySpki: issuer.publicKeySpki } as unknown as DockerJointTaskBundle
  const candidateSource = 'export class TTLCache {}\n', codingScope: CodingV2Scope = { taskId: task.taskId, runId,
    planDigest: sha256Canonical(proposal.plan), planRevision: 1, workspace: { root: security.paths.workspaceRoot, identity: hash },
    files: [{ path: 'src/ttl-cache.ts', access: 'WRITE', sha256: sha(task.initialSource) }, { path: 'check.mjs', access: 'READ', sha256: task.runnerSha256 }],
    tools: ['read_file', 'write_file', 'run_command'], command: { program: process.execPath, programSha256: nodeSha,
      nodeOptionsSha256: sha('--import=' + pathToFileURL(path.join(installation.root, 'coding-v2-network-guard.mjs')).href), preloadSha256: hash,
      args: ['check.mjs'], cwd: '.', runnerSha256: task.runnerSha256, transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS', timeoutMs: 5000, maxOutputBytes: 32768 },
    budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0, maxFileBytes: 65536,
      maxDurationMs: options.durationMs ?? 60000, maxProviderRequests: 0 } }
  const admission = createCodingV2Admission(codingScope, issuer.keyId, ed.publicKey, undefined, { version: 1, executionMode: 'DOCKER_JOINT_E2E_V1',
    taskId: task.taskId, runId, attemptId: runId + '-attempt-B', approvalId: 'offline-approval', candidateSha256: sha(candidateSource), runnerSha256: task.runnerSha256,
    snapshotSha256: sha256Canonical({ 'src/ttl-cache.ts': candidateSource, 'check.mjs': runner }), docker: { installationDigest,
      runGrantDigest: bundle.runGrantDigest, workerDeploymentDigest: sha256Canonical(worker), imageId: 'sha256:' + hash, testManifestDigest: hash } })
  return { now, bundle, admission, candidateSource, proposal, envelope, policy: { keyId: taskGrant.keyId, hostId: taskGrant.hostId, publicKey: rsaKey,
    publicKeySha256: sha('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + rsaKey.modulus + '\n' + rsaKey.exponent), issuer } }
}

it('RSA TaskGrant delegates one exact Ed admission without putting a private key in Controller', () => {
  const app = fixture()
  verifyDockerJointTaskGrantSignature(app.envelope, app.policy)
  inspectDockerJointDelegatedTaskBundle(app.bundle)
  const authorization = signDockerJointDelegatedAdmission(app.bundle, { ...app, admission: app.admission.request }, ed.privateKey)
  app.admission.authorize(authorization)
  assert.equal(app.admission.readState().state, 'ACTIVE')
  assert.equal(authorization.payload.requestDigest, app.admission.request.digest)
})

it('delegated timeout allows a signed exact scope after the old minute without extending its parent validity', () => {
  const app = fixture({ durationMs: 1200000, parentValidityMs: 1800000 })
  const later = new Date(app.now + 90000)
  const request = inspectDockerJointDelegatedAdmission(app.bundle, { ...app, admission: app.admission.request }, later)
  assert.equal(request.scope.budget.maxDurationMs, 1200000)
  const signed = signDockerJointDelegatedAdmission(app.bundle, { ...app, admission: request }, ed.privateKey, later)
  assert.equal(signed.payload.expiresAt, request.expiresAt)
  assert.equal(signed.payload.issuedAt, later.toISOString())
  assert.equal(signed.payload.requestDigest, request.digest)
})

it('delegated timeout rejects duration caps and mutated operation budgets before signing', () => {
  for (const options of [{ durationMs: 1200001, parentValidityMs: 1800000 },
    { durationMs: 1200000, parentValidityMs: 1800000, runDurationMs: 1199999 }]) {
    const app = fixture(options)
    assert.throws(() => inspectDockerJointDelegatedAdmission(app.bundle, { ...app, admission: app.admission.request }), /DERIVATION_REJECTED/)
  }
  const app = fixture({ durationMs: 1200000, parentValidityMs: 1800000 })
  for (const mutation of [{ maxOperations: 3 }, { maxMutations: 2 }, { maxExecutions: 2 }, { maxRepairs: 1 }, { maxProviderRequests: 1 }]) {
    const request = structuredClone(app.admission.request)
    Object.assign(request.scope.budget, mutation)
    const { digest: _digest, ...fields } = request
    request.digest = sha256Canonical(fields)
    assert.throws(() => inspectDockerJointDelegatedAdmission(app.bundle, { ...app, admission: request }))
  }
})

it('delegated timeout cannot exceed absolute parent expiry or predate the signed parent', () => {
  const app = fixture({ durationMs: 1200000, parentValidityMs: 600000 })
  assert.throws(() => inspectDockerJointDelegatedAdmission(app.bundle, { ...app, admission: app.admission.request }), /DERIVATION_REJECTED/)
  const valid = fixture({ durationMs: 1200000, parentValidityMs: 1800000 })
  const request = structuredClone(valid.admission.request)
  request.createdAt = new Date(Date.parse(valid.bundle.taskGrant.issuedAt) - 1).toISOString()
  request.expiresAt = new Date(Date.parse(request.createdAt) + request.scope.budget.maxDurationMs).toISOString()
  const { digest: _digest, ...fields } = request
  request.digest = sha256Canonical(fields)
  assert.throws(() => inspectDockerJointDelegatedAdmission(valid.bundle, { ...valid, admission: request }), /DERIVATION_REJECTED/)
  assert.throws(() => inspectDockerJointDelegatedAdmission(valid.bundle, { ...valid, admission: valid.admission.request },
    new Date(Date.parse(valid.bundle.taskGrant.expiresAt))), /BINDING_REJECTED|EXPIRED/)
})

it('RSA trust anchor and delegated issuer require independent matching pins', () => {
  const app = fixture()
  assert.throws(() => verifyDockerJointTaskGrantSignature(app.envelope, { ...app.policy, publicKeySha256: hash }), /RSA_ENCODING_OR_PIN_REJECTED/)
  assert.throws(() => verifyDockerJointTaskGrantSignature(app.envelope, { ...app.policy, issuer: { ...app.policy.issuer, keyId: 'substituted' } }), /SCOPE_OR_EXPIRY_REJECTED/)
  assert.throws(() => signDockerJointDelegatedAdmission(app.bundle, { ...app, admission: app.admission.request }, generateKeyPairSync('ed25519').privateKey), /PRIVATE_KEY_PIN_REJECTED/)
  assert.equal(createPublicKey(app.policy.issuer.publicKeySpki).asymmetricKeyType, 'ed25519')
})

it('post-model derivation cannot change pinned budget, image, test or tool data', () => {
  const app = fixture()
  for (const changed of [{ ...app.bundle, budget: { maxRunTokens: 999999999 } }, { ...app.bundle, testManifestDigest: 'b'.repeat(64) },
    { ...app.bundle, toolPolicy: { tools: ['host_shell'] } }, { ...app.bundle, reviewerKeyId: 'other' }]) {
    assert.throws(() => inspectDockerJointDelegatedTaskBundle(changed), /PIN_MISMATCH|BUNDLE_BINDING_REJECTED/)
  }
})

it('candidate bytes, plan, runtime/preload and exact request mutations fail before signing', () => {
  const app = fixture(), original = app.admission.request
  assert.throws(() => inspectDockerJointDelegatedAdmission(app.bundle, { ...app, admission: original, candidateSource: 'forged' }), /DERIVATION_REJECTED/)
  assert.throws(() => inspectDockerJointDelegatedAdmission(app.bundle, { ...app, admission: original, proposal: { plan: { revision: 1, changed: true } } }), /DERIVATION_REJECTED/)
  const request = structuredClone(original)
  request.scope.command.nodeOptionsSha256 = hash
  const { digest: _digest, ...fields } = request
  request.digest = sha256Canonical(fields)
  assert.throws(() => inspectDockerJointDelegatedAdmission(app.bundle, { ...app, admission: request }), /DERIVATION_REJECTED/)
})

it('ordinary Task JSON cannot become LIVE Task or persistent-start capabilities', () => {
  const fake = { kind: 'PROTECTED_DOCKER_JOINT_TASK_AUTHORITY', assertCurrent() {} } as ProtectedDockerJointTaskAuthority
  assert.throws(() => assertProtectedDockerJointTaskAuthority(fake), /TASK_AUTHORITY_REQUIRED/)
  assert.throws(() => assertProtectedDockerJointTaskModelStart(fake), /TASK_AUTHORITY_REQUIRED/)
})

async function claimFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-delegated-claim-'))
  const grantId = '11111111-1111-4111-8111-111111111111'
  for (const relative of ['state', 'receipts', 'requests/' + grantId]) await mkdir(path.join(root, relative), { recursive: true })
  await writeFile(path.join(root, 'requests', grantId, 'start.json'), JSON.stringify({ protocol: 'causetrail.docker-joint.task-start.v1',
    grantId, taskGrantDigest: hash, requester: { pid: 123, startTimeTicks: '639000000000000000', sessionId: 1, windowsSid: 'OFFLINE_SID' } }))
  const run = (operation: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-File', path.resolve('test/docker-joint-delegated-claim.ps1'), '-FixtureRoot', root, '-Operation', operation], { windowsHide: true })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk.toString() }); child.stderr.on('data', chunk => { stderr += chunk.toString() })
    child.on('error', reject); child.on('exit', code => resolve({ code, stdout, stderr }))
  })
  return { root, grantId, run, claimPath: path.join(root, 'state', grantId + '.docker-joint.start.claim.json') }
}

it('actual temporary CreateNew start claim rejects concurrent and restarted attempts for one grant', async t => {
  if (process.platform !== 'win32') { t.skip('Windows PowerShell ordinary temporary filesystem fixture'); return }
  const app = await claimFixture(), results = await Promise.all([app.run('START'), app.run('START')])
  assert.equal(results.filter(result => result.code === 0).length, 1, JSON.stringify(results))
  assert.equal(results.filter(result => result.code === 1).length, 1, JSON.stringify(results))
  const before = await readFile(app.claimPath), restart = await app.run('START')
  assert.equal(restart.code, 1)
  assert.match(restart.stderr, /MAINTENANCE_CLAIM_OR_EVIDENCE_UNAVAILABLE/)
  assert.deepEqual(await readFile(app.claimPath), before)
})

it('injected publication failure retains consumed parent claim and DERIVE without START is rejected', async t => {
  if (process.platform !== 'win32') { t.skip('Windows PowerShell ordinary temporary filesystem fixture'); return }
  const app = await claimFixture(), failed = await app.run('START_FAIL_AFTER_CLAIM')
  assert.equal(failed.code, 1)
  assert.match(failed.stderr, /INJECTED_AFTER_START_CLAIM/)
  assert.equal(JSON.parse((await readFile(app.claimPath)).toString()).state, 'STARTED_NO_RETRY')
  const failure = JSON.parse((await readFile(path.join(app.root, 'receipts', app.grantId + '.delegation-error.json'))).toString())
  assert.equal(failure.firstError, 'INJECTED_AFTER_START_CLAIM')
  assert.equal(failure.claimRetained, true)
  assert.equal((await app.run('START')).code, 1)
  const fresh = await claimFixture(), derivation = await fresh.run('DERIVE_WITHOUT_START')
  assert.equal(derivation.code, 1)
  assert.match(derivation.stderr, /task-start\.json|MAINTENANCE/)
})
