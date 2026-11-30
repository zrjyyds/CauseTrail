import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { it } from 'node:test'
import { prepareDockerJointBootstrap, parseBootstrapPreparationArguments, inspectBootstrapReviewInputs,
  inspectBootstrapFinalizationEvidence, BOOTSTRAP_PREPARATION_PINS } from '../scripts/prepare-docker-joint-bootstrap.mjs'
import { BOOTSTRAP_PINS } from '../scripts/docker-joint-bootstrap-policy.mjs'

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const sid = 'S-1-5-21-4275230604-61085315-700931950-'
function fixture() {
  const old = { schema: 'causetrail.maintenance.policy.v2', environment: 'PRODUCTION', enabled: false,
    hostId: 'a'.repeat(32), keyId: 'maintenance-offline', publicKey: { modulus: 'OFFLINE_PUBLIC', exponent: 'AQAB' },
    publicKeySha256: 'b'.repeat(64), maintenanceSid: sid + '1001', approverSid: sid + '1032',
    codeHashes: { 'CauseTrail.Maintenance.psm1': BOOTSTRAP_PINS.oldModuleSha256,
      'invoke-causetrail-maintenance.ps1': 'c'.repeat(64) }, windows: { contract: 'UNCHANGED_OFFLINE' },
    taskId: 'OLD_TASK_NOT_MIGRATED', runId: 'OLD_RUN_NOT_MIGRATED', extension: { preserved: [1, 'value'] } }
  const reuse = { schema: 'causetrail.controller.reuse.policy.v1', environment: 'PRODUCTION', enabled: true,
    hostId: old.hostId, keyId: old.keyId, publicKey: old.publicKey, publicKeySha256: old.publicKeySha256,
    maintenanceSid: old.maintenanceSid, approverSid: old.approverSid, dailySid: old.maintenanceSid, readbackSid: old.approverSid,
    stableDeploymentContext: 'STABLE_INSTALLATION_CONSUMER_V1',
    stableDeployment: { packageRoot: path.join(project, 'outputs/causetrail-validator-first-error-fix-20261109/stable-review-package'),
      requestDigest: BOOTSTRAP_PREPARATION_PINS.requestDigest, installationDigest: BOOTSTRAP_PREPARATION_PINS.installationDigest },
    codeHashes: { ...old.codeHashes, 'CauseTrail.Maintenance.psm1': BOOTSTRAP_PINS.newModuleSha256 },
    dockerJointAdmission: { enabled: false } }
  const approval = { schema: 'causetrail.docker-joint.bootstrap-review-input.v1', edKeyId: 'offline-new-ed', selfTestEnabled: true,
    codingLimits: { maxRunTokens: 1000, maxSupervisorRequests: 1, maxExecutorRequests: 1, maxOutputTokensPerRequest: 500,
      maxAutomaticRetries: 0, maxModelRequestDurationMs: 10000, maxRunDurationMs: 60000,
      maxToolExecutionDurationMs: 5000, maxValidatorDurationMs: 20000 } }
  return { old, reuse, approval }
}

it('default PREPARE without a lawful Policy copy reports unavailable and produces no plan hash or authority', async () => {
  const result = await prepareDockerJointBootstrap()
  assert.equal(result.status, 'POLICY_SOURCE_UNAVAILABLE')
  assert.equal(result.requiredPolicySha256, '98ef5bd2d1736cb35e039f89cdf8e899e1351e9b708212d21dc353df31d68f3a')
  assert.equal(result.planSha256, null)
  assert.equal(result.sourcePolicySha256, null)
  assert.equal(result.protectedReads, 0)
  assert.equal(result.protectedWrites, 0)
})

it('PREPARE CLI has only explicit ordinary input flags and cannot select EXECUTE, keys, or duplicate values', () => {
  assert.deepEqual(parseBootstrapPreparationArguments([]), {})
  const args = ['--old-policy', 'old', '--reuse-policy', 'reuse', '--approval-input', 'approval']
  assert.deepEqual(parseBootstrapPreparationArguments(args), { oldPolicyPath: 'old', reusePolicyPath: 'reuse', approvalInputPath: 'approval' })
  for (const denied of [['EXECUTE'], ['--execute', 'true'], ['--key-path', 'x'], ['--output', 'x'],
    ['--old-policy', 'one', '--old-policy', 'two'], ['--old-policy']]) assert.throws(() => parseBootstrapPreparationArguments(denied))
})

it('reuse-only transition preserves exact old trust anchors while explicit limits and fresh Ed identity remain separate', () => {
  const value = fixture(), original = structuredClone(value)
  inspectBootstrapReviewInputs(value.old, value.reuse, value.approval)
  assert.deepEqual(value, original)
  for (const mutation of [
    { ...value.reuse, hostId: 'd'.repeat(32) },
    { ...value.reuse, publicKey: { modulus: 'OTHER', exponent: 'AQAB' } },
    { ...value.reuse, dockerJointAdmission: { enabled: true } },
    { ...value.reuse, dockerJointAdmission: { enabled: false, issuer: 'CALLER_CONTROLLED' } },
    { ...value.reuse, readbackSid: sid + '1001' },
    { ...value.reuse, stableDeployment: { ...value.reuse.stableDeployment, installationDigest: 'f'.repeat(64) } },
    { ...value.reuse, stableDeployment: { ...value.reuse.stableDeployment,
      packageRoot: path.join(project, 'outputs/causetrail-admission-self-test-20261108/stable-review-package') } },
    { ...value.reuse, stableDeployment: { ...value.reuse.stableDeployment,
      packageRoot: path.join(project, 'outputs/causetrail-e2e-risk-closure-20261109/stable-review-package') } },
    { ...value.reuse, stableDeployment: { ...value.reuse.stableDeployment,
      packageRoot: path.join(project, 'outputs/causetrail-timeout-final-20261109/stable-review-package') } },
  ]) assert.throws(() => inspectBootstrapReviewInputs(value.old, mutation, value.approval))
  for (const mutation of [
    { ...value.approval, codingLimits: '<APPROVE_LATER>' },
    { ...value.approval, codingLimits: { ...value.approval.codingLimits, maxAutomaticRetries: 1 } },
    { ...value.approval, codingLimits: { ...value.approval.codingLimits, maxRunTokens: 0 } },
    { ...value.approval, edKeyId: '<NEW_KEY>' },
    { ...value.approval, privateKeyPath: 'anything' },
  ]) assert.throws(() => inspectBootstrapReviewInputs(value.old, value.reuse, mutation))
})

it('PREPARE rejects protected Policy paths before any file read or system operation', async () => {
  await assert.rejects(prepareDockerJointBootstrap({ oldPolicyPath: 'C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1\\maintenance-policy.json',
    reusePolicyPath: 'unused', approvalInputPath: 'unused' }), /BOOTSTRAP_PREPARE_ORDINARY_PROJECT_PATH_REQUIRED/)
})

it('FINALIZE binds actual public key and registered raw Task bytes to separate independent migration/readback data', () => {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex'), json = value => Buffer.from(JSON.stringify(value))
  const ed = generateKeyPairSync('ed25519'), plan = { deploymentId: randomUUID(), ed: { keyId: 'OFFLINE_FINALIZE_KEY' } }, planSha = 'a'.repeat(64)
  const publicValue = { keyId: plan.ed.keyId, publicKeySpki: ed.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publicKeySha256: hash(ed.publicKey.export({ type: 'spki', format: 'der' })) }
  const xmlBytes = Buffer.from('<Task><URI>DockerJointAdmissionV1</URI><Action>Invoke-CauseTrailDockerJointAdmission.ps1</Action></Task>')
  const sddlBytes = Buffer.from('O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)')
  const migration = { schema: 'causetrail.docker-joint.revocation-migration-readback.v1', readbackSid: sid + '1032',
    allExistingRevocationsPublished: true, stateSnapshotDigest: 'b'.repeat(64), writerContract: 'FIXED_PUBLICATION_FIRST_V1' }
  const independent = { readbackSid: sid + '1032', deploymentId: plan.deploymentId, planSha256: planSha,
    allExistingRevocationsPublished: true, taskXmlSha256: hash(xmlBytes), taskSecuritySha256: hash(sddlBytes),
    actualEdPublicKeySha256: publicValue.publicKeySha256, revocationMigrationSha256: hash(json(migration)), stateSnapshotDigest: migration.stateSnapshotDigest }
  const value = { publicBytes: json(publicValue), xmlBytes, sddlBytes, independentBytes: json(independent), migrationBytes: json(migration) }
  const result = inspectBootstrapFinalizationEvidence(plan, planSha, value)
  assert.equal(result.xmlSha256, hash(xmlBytes))
  assert.equal(result.migrationSha256, hash(value.migrationBytes))
  for (const mutation of [
    { ...value, independentBytes: json({ ...independent, deploymentId: randomUUID() }) },
    { ...value, independentBytes: json({ ...independent, readbackSid: sid + '1001' }) },
    { ...value, independentBytes: json({ ...independent, taskXmlSha256: 'c'.repeat(64) }) },
    { ...value, xmlBytes: Buffer.from('<Task/>') },
    { ...value, migrationBytes: json({ ...migration, allExistingRevocationsPublished: false }) },
    { ...value, publicBytes: json({ ...publicValue, publicKeySha256: 'd'.repeat(64) }) },
  ]) assert.throws(() => inspectBootstrapFinalizationEvidence(plan, planSha, mutation))
  // This is a data binding test; ordinary exported observations grant no authority.
  assert.equal(Object.hasOwn(result, 'authority'), false)
})
