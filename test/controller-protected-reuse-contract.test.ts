import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { copyFile, link, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { CONTROLLER_PROTECTED_REUSE_CONSUMER, createControllerInstallation,
  inspectControllerStableInstallationPackage, inspectControllerStableMaintenanceApprovalContent,
  inspectControllerProtectedReadbackContent, loadControllerProtectedReadbackContent, loadProtectedReusableControllerInstallation,
  pinControllerRunContract, prepareControllerProtectedRunStateRequest,
  prepareControllerStableInstallation, prepareControllerStableMaintenanceApproval,
  prepareProtectedControllerReadbackInvocation } from '../src/multi-agent/controller-installation.js'

const hash = 'a'.repeat(64)
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
const jwk = publicKey.export({ format: 'jwk' })
const key = { modulus: Buffer.from(jwk.n!, 'base64url').toString('base64'),
  exponent: Buffer.from(jwk.e!, 'base64url').toString('base64') }
const publicKeySha256 = createHash('sha256').update('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n'
  + key.modulus + '\n' + key.exponent).digest('hex')

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'controller-protected-contract-'))
  await mkdir(path.join(root, 'code'))
  await writeFile(path.join(root, 'code', 'controller.mjs'), 'export const version=1\n')
  const stagedInstallation = await createControllerInstallation({ versionId: 'stable-v1', root,
    controllerEntry: 'code/controller.mjs', files: ['code/controller.mjs'] })
  const options = { stagedInstallation, stagedInventoryDigest: sha256Canonical(stagedInstallation),
    buildContract: { protocol: 'offline-build', controllerBundleDigest: hash },
    pins: { frozenPackageDigest: hash, freezeIndexDigest: hash, reviewPackageDigest: hash,
      accessPolicyDigest: hash, integrityPolicyDigest: hash, moduleGraphDigest: hash, readbackPolicyDigest: hash } }
  const prepared = await prepareControllerStableInstallation(options)
  const approval = prepareControllerStableMaintenanceApproval(prepared.request, {
    approvalId: '1'.repeat(32), keyId: 'maintenance-offline', hostId: '2'.repeat(32),
    maintenanceSid: 'S-1-5-21-1-2-3-1001', issuedAt: new Date(Date.now() - 10000).toISOString(),
    expiresAt: new Date(Date.now() + 60000).toISOString() })
  const envelope = (payload: unknown) => {
    const bytes = Buffer.from(JSON.stringify(payload))
    return { schema: 'causetrail.maintenance.grant.v1', payloadBase64: bytes.toString('base64'),
      signatureBase64: sign('sha256', bytes, privateKey).toString('base64') }
  }
  const inspect = (value: unknown) => inspectControllerStableMaintenanceApprovalContent({
    envelope: value, expected: approval, publicKey: key, publicKeySha256 })
  return { root, options, prepared, approval, envelope, inspect }
}

it('produces stable target inventory and frozen bytes without Task/Run or live authority', async () => {
  const app = await fixture(), { prepared } = app
  assert.equal(prepared.request.target, 'C:\\Program Files\\MiniCodeJointController\\versions\\controller-stable-v1')
  assert.notEqual(prepared.request.installationDigest, app.options.stagedInventoryDigest)
  assert.equal(prepared.request.installationDigest, sha256Canonical(JSON.parse(prepared.frozenFiles['installation.json'])))
  assert.equal(prepared.request.buildDigest, sha256Canonical(JSON.parse(prepared.frozenFiles['build-contract.json'])))
  assert.equal(prepared.requestDigest, sha256Canonical(JSON.parse(prepared.frozenFiles['installation-request.json'])))
  assert.equal('taskId' in prepared.request, false)
  assert.equal('runId' in prepared.request, false)
  assert.equal(prepared.liveEnabled, false)
})

it('freezing rejects changed staging bytes before producing a request', async () => {
  const app = await fixture()
  await writeFile(path.join(app.root, 'code', 'controller.mjs'), 'changed\n')
  await assert.rejects(prepareControllerStableInstallation(app.options), /CONTENT_CHANGED/)
})

it('consumes the existing maintenance RSA envelope as content verification only', async () => {
  const app = await fixture(), result = app.inspect(app.envelope(app.approval))
  assert.equal(result.status, 'CONTENT_VERIFIED_NOT_AUTHORITY')
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(result.liveEnabled, false)
  assert.equal(app.approval.maxUses, 1)
  assert.equal(app.approval.roleStarts, 0)
})

it('rejects signed but mismatched installation or approval identity', async () => {
  const app = await fixture()
  for (const payload of [
    { ...app.approval, approvalId: '3'.repeat(32) },
    { ...app.approval, installationRequest: { ...app.approval.installationRequest, installationDigest: 'b'.repeat(64) } },
    { ...app.approval, requestDigest: 'b'.repeat(64) },
  ]) assert.throws(() => app.inspect(app.envelope(payload)), /BINDING_REJECTED/)
})

it('rejects weak or substituted public keys, invalid signatures and uncanonical base64', async () => {
  const app = await fixture(), envelope = app.envelope(app.approval)
  assert.throws(() => inspectControllerStableMaintenanceApprovalContent({ envelope, expected: app.approval,
    publicKey: key, publicKeySha256: 'b'.repeat(64) }), /KEY_REJECTED/)
  assert.throws(() => inspectControllerStableMaintenanceApprovalContent({ envelope, expected: app.approval,
    publicKey: { ...key, modulus: Buffer.alloc(256, 1).toString('base64') }, publicKeySha256 }), /KEY_REJECTED/)
  assert.throws(() => app.inspect({ ...envelope, signatureBase64: Buffer.alloc(384).toString('base64') }), /SIGNATURE_REJECTED/)
  assert.throws(() => app.inspect({ ...envelope, payloadBase64: envelope.payloadBase64 + '\n' }), /ENCODING_REJECTED/)
})

it('does not reinterpret old per-Run grants or extra fields as reusable installation approval', async () => {
  const app = await fixture()
  assert.throws(() => app.inspect(app.envelope({ ...app.approval, operation: 'DEPLOY_FROZEN_FORMAL_JOINT_V1' })))
  assert.throws(() => app.inspect(app.envelope({ ...app.approval, maximumRuns: 999 })))
  assert.throws(() => app.inspect({ ...app.envelope(app.approval), trusted: true }))
  assert.throws(() => prepareControllerStableMaintenanceApproval({ ...app.prepared.request,
    target: app.prepared.request.target + '-other' }, app.approval), /TARGET_REJECTED/)
  assert.throws(() => inspectControllerStableMaintenanceApprovalContent({
    envelope: app.envelope(app.approval), expected: app.approval, publicKey: key, publicKeySha256,
    now: Date.parse(app.approval.expiresAt) }), /APPROVAL_EXPIRED/)
})

function stateRequest(runId: string) {
  const binding = { protocol: 'causetrail-controller-run-binding-v1' as const, installationDigest: hash,
    taskId: 'task-' + runId, runId, taskDigest: hash, runRoot: 'D:\\Runs\\' + runId }
  const contract = pinControllerRunContract(binding, { authorization: runId, tokenGrant: { runId }, policy: {} })
  return { binding, contract, request: { grantId: runId === 'one' ? '11111111-1111-4111-8111-111111111111'
    : '22222222-2222-4222-8222-222222222222', authorizationId: 'authorization-' + runId,
  independentReadbackDigest: hash, securityScopeDigest: hash, runtimeDigest: hash,
  workerDeploymentDigest: hash, requestDigest: hash, issuedAt: '2026-11-06T00:00:00.000Z',
  expiresAt: '2026-11-06T00:10:00.000Z' }, now: Date.parse('2026-11-06T00:01:00.000Z') }
}

it('prepares separate one-use protected state requests for two Runs of one installation', () => {
  const a = prepareControllerProtectedRunStateRequest(stateRequest('one'))
  const b = prepareControllerProtectedRunStateRequest(stateRequest('two'))
  assert.equal(a.request.installationDigest, b.request.installationDigest)
  assert.notEqual(a.stateRequestDigest, b.stateRequestDigest)
  assert.notEqual(a.request.grantId, b.request.grantId)
  assert.equal(a.request.maximumUses, 1)
  assert.equal(a.status, 'PROTECTED_RUN_STATE_REQUEST_ONLY')
  assert.equal(a.liveEnabled, false)
})

it('rejects wrong binding and expired requests before any protected state invocation', () => {
  const options = stateRequest('one')
  assert.throws(() => prepareControllerProtectedRunStateRequest({ ...options,
    binding: { ...options.binding, runId: 'other' } }), /BINDING_REJECTED/)
  assert.throws(() => prepareControllerProtectedRunStateRequest({ ...options,
    now: Date.parse(options.request.expiresAt) }), /EXPIRED/)
})

it('fixed protected consumer remains disabled and cannot manufacture formal authority', () => {
  assert.equal(CONTROLLER_PROTECTED_REUSE_CONSUMER.status, 'NOT_ENABLED')
  assert.equal(CONTROLLER_PROTECTED_REUSE_CONSUMER.readback, 'Get-CauseTrailReusableInstallationReadback')
  assert.throws(loadProtectedReusableControllerInstallation, /CONSUMER_NOT_DEPLOYED/)
  const invocation = prepareProtectedControllerReadbackInvocation(hash)
  assert.equal(invocation.executable, CONTROLLER_PROTECTED_REUSE_CONSUMER.executable)
  assert.equal(invocation.executionPermitted, false)
  assert.match(Buffer.from(invocation.args.at(-1)!, 'base64').toString('utf16le'),
    /Get-CauseTrailReusableInstallationReadback -InstallationDigest 'a{64}'/)
  assert.throws(() => prepareProtectedControllerReadbackInvocation(hash + "';exit"))
})

async function frozenPackage() {
  const app = await fixture()
  const packageRoot = path.join(app.root, 'package')
  await mkdir(path.join(packageRoot, 'code', 'code'), { recursive: true })
  await copyFile(path.join(app.root, 'code', 'controller.mjs'), path.join(packageRoot, 'code', 'code', 'controller.mjs'))
  const metadata = { frozenPackageDigest: ['frozen-package.json', { kind: 'frozen-package' }],
    freezeIndexDigest: ['FREEZE_INDEX.json', { kind: 'freeze-index' }],
    reviewPackageDigest: ['REVIEW_INDEX.json', { kind: 'review-index' }],
    accessPolicyDigest: ['access-policy.json', { kind: 'access-policy' }],
    integrityPolicyDigest: ['integrity-policy.json', { kind: 'integrity-policy' }],
    moduleGraphDigest: ['module-graph.json', { kind: 'module-graph' }],
    readbackPolicyDigest: ['readback-policy.json', { kind: 'readback-policy' }] } as const
  const pins = { ...app.options.pins }
  for (const [key, [file, value]] of Object.entries(metadata)) {
    const bytes = canonicalJson(value)
    await writeFile(path.join(packageRoot, file), bytes)
    pins[key as keyof typeof pins] = createHash('sha256').update(bytes).digest('hex')
  }
  const prepared = await prepareControllerStableInstallation({ ...app.options, pins })
  await writeFile(path.join(packageRoot, 'staged-installation.json'), canonicalJson(app.options.stagedInstallation))
  for (const [file, bytes] of Object.entries(prepared.frozenFiles)) await writeFile(path.join(packageRoot, file), bytes)
  return { ...app, prepared, packageRoot, inspectPackage: () => inspectControllerStableInstallationPackage({ packageRoot,
    expectedRequestDigest: prepared.requestDigest }) }
}

it('consumes a real frozen package and its code bytes without deploying or granting authority', async () => {
  const app = await frozenPackage(), result = await app.inspectPackage()
  assert.equal(result.requestDigest, app.prepared.requestDigest)
  assert.equal(result.rawSha256.installation, app.prepared.request.installationDigest)
  assert.equal(result.rawSha256.build, app.prepared.request.buildDigest)
  assert.equal(result.status, 'STABLE_INSTALLATION_PACKAGE_CONTENT_VERIFIED')
  assert.equal(result.liveEnabled, false)
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED')
  assert.throws(loadProtectedReusableControllerInstallation, /NOT_DEPLOYED/)
})

it('frozen package rejects changed code or manifests before a deployment consumer may run', async () => {
  const app = await frozenPackage()
  await writeFile(path.join(app.packageRoot, 'code', 'code', 'controller.mjs'), 'export const changed=true\n')
  await assert.rejects(app.inspectPackage(), /PACKAGE_CODE_CHANGED/)
  const next = await frozenPackage()
  await writeFile(path.join(next.packageRoot, 'installation-request.json'), next.prepared.frozenFiles['installation-request.json'] + '\n')
  await assert.rejects(next.inspectPackage(), /CANONICAL_BYTES_REQUIRED/)
  await writeFile(path.join(next.packageRoot, 'installation-request.json'), canonicalJson({ ...next.prepared.request,
    target: next.prepared.request.target + '-other' }))
  await assert.rejects(next.inspectPackage(), /PACKAGE_BINDING_REJECTED/)
})

it('frozen package rejects file aliases and a caller-repinned nonstable target', async () => {
  const app = await frozenPackage()
  await link(path.join(app.packageRoot, 'installation.json'), path.join(app.packageRoot, 'alias.json'))
  await assert.rejects(app.inspectPackage(), /REGULAR_PATH_REQUIRED/)
  const next = await frozenPackage(), installation = { ...next.prepared.installation, root: next.root }
  const request = { ...next.prepared.request, target: next.root, installationDigest: sha256Canonical(installation) }
  await writeFile(path.join(next.packageRoot, 'installation.json'), canonicalJson(installation))
  await writeFile(path.join(next.packageRoot, 'installation-request.json'), canonicalJson(request))
  await assert.rejects(inspectControllerStableInstallationPackage({ packageRoot: next.packageRoot,
    expectedRequestDigest: sha256Canonical(request) }), /PACKAGE_BINDING_REJECTED/)
})

it('frozen package consumes the fixed metadata layout and rejects a substituted policy', async () => {
  const app = await frozenPackage(), result = await app.inspectPackage()
  assert.equal(Object.keys(result.rawSha256.metadata).length, 8)
  await writeFile(path.join(app.packageRoot, 'access-policy.json'), canonicalJson({ kind: 'substituted-policy' }))
  await assert.rejects(app.inspectPackage(), /PACKAGE_METADATA_CHANGED:access-policy.json/)
})

async function readbackFixture() {
  const app = await fixture(), record = { schema: 'causetrail.controller.reusable.readback.v1',
    installationDigest: app.prepared.request.installationDigest, versionId: app.prepared.request.versionId,
    root: app.prepared.request.target, requestDigest: app.prepared.requestDigest, dispatchDigest: hash,
    maintenanceGrantDigest: hash, accessReadbackDigest: hash, readbackSid: 'S-1-5-21-1-2-3-1032',
    observedAt: new Date().toISOString(), filesVerified: 1,
    state: 'CONTENT_AND_ACL_OBSERVED_INDEPENDENT_PUBLICATION_REQUIRED', formalAcceptance: 'NOT_VERIFIED' }
  const bytes = Buffer.from(JSON.stringify(record)), expected = {
    expectedSha256: createHash('sha256').update(bytes).digest('hex'), installation: app.prepared.installation,
    requestDigest: record.requestDigest, dispatchDigest: hash, maintenanceGrantDigest: hash,
    accessReadbackDigest: hash, readbackSid: record.readbackSid }
  return { ...app, record, bytes, expected }
}

it('loads and binds captured independent ReadBack bytes while keeping publication and authority unverified', async () => {
  const app = await readbackFixture(), filename = path.join(app.root, 'readback.json')
  await writeFile(filename, app.bytes)
  const result = await loadControllerProtectedReadbackContent({ ...app.expected, filename })
  assert.equal(result.record.requestDigest, app.prepared.requestDigest)
  assert.equal(result.status, 'CONTENT_VERIFIED_NOT_AUTHORITY')
  assert.equal(result.protectedPublication, 'NOT_VERIFIED')
  assert.equal(result.currentPermissions, 'NOT_VERIFIED')
  assert.equal(result.liveEnabled, false)
  assert.throws(loadProtectedReusableControllerInstallation, /NOT_DEPLOYED/)
})

it('ReadBack content rejects wrong bytes, installation, publication claims and nonindependent identity', async () => {
  const app = await readbackFixture()
  assert.throws(() => inspectControllerProtectedReadbackContent({ ...app.expected, bytes: Buffer.from('{}') }), /BYTES_REJECTED/)
  assert.throws(() => inspectControllerProtectedReadbackContent({ ...app.expected, bytes: app.bytes,
    dispatchDigest: 'b'.repeat(64) }), /BINDING_REJECTED/)
  for (const changed of [{ ...app.record, installationDigest: hash },
    { ...app.record, filesVerified: 2 }, { ...app.record, formalAcceptance: 'PASS_LIVE' },
    { ...app.record, state: 'PUBLISHED' }, { ...app.record, trusted: true },
    { ...app.record, readbackSid: 'S-1-5-21-4275230604-61085315-700931950-1001' }]) {
    const bytes = Buffer.from(JSON.stringify(changed))
    assert.throws(() => inspectControllerProtectedReadbackContent({ ...app.expected, bytes,
      expectedSha256: createHash('sha256').update(bytes).digest('hex'), readbackSid: changed.readbackSid }))
  }
})
