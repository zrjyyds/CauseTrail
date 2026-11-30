import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, access } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { BOOTSTRAP_PINS, parseStrictJson, migrateMaintenancePolicy, assertMaintenancePolicyMigration,
  prepareMaintenancePolicyFromFiles, runPolicyPreparationCli } from '../scripts/docker-joint-bootstrap-policy.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const frozenRoot = path.resolve('../outputs/causetrail-admission-self-test-20261108')
const oldModuleBytes = await readFile(path.join(frozenRoot, 'protected-review-package/inputs/CauseTrail.Maintenance.base.psm1'))
const newModuleBytes = await readFile(path.join(frozenRoot, 'protected-review-package/authority/CauseTrail.Maintenance.psm1'))
const oldWrapperBytes = await readFile(path.join(frozenRoot, 'protected-review-package/authority/invoke-causetrail-maintenance.ps1'))

function fixture() {
  const modulus = Buffer.alloc(384, 7).toString('base64'), exponent = 'AQAB', runId = 'a'.repeat(32)
  const value = { schema: 'causetrail.maintenance.policy.v2', environment: 'PRODUCTION', enabled: true,
    hostId: 'b'.repeat(32), keyId: 'maintenance-REDACTED',
    approverSid: 'S-1-5-21-1-2-3-1032', maintenanceSid: 'S-1-5-21-1-2-3-1001',
    publicKey: { modulus, exponent }, publicKeySha256: hash('CAUSETRAIL_MAINTENANCE_RSA_SHA256_V1\n' + modulus + '\n' + exponent),
    codeHashes: { 'CauseTrail.Maintenance.psm1': BOOTSTRAP_PINS.oldModuleSha256,
      'invoke-causetrail-maintenance.ps1': BOOTSTRAP_PINS.wrapperSha256, 'unknown-module.mjs': 'c'.repeat(64) },
    executionMode: 'FORMAL_WINDOWS_JOINT_V1', taskId: 'CAUSETRAIL_JOINT_LIVE_' + runId, runId,
    runRoot: 'D:\\MiniCode\\minicode-reproduction\\outputs\\formal-live-' + runId,
    target: 'C:\\Program Files\\MiniCodeJointController\\versions\\joint-live-' + runId,
    jointAuthorizationSha256: 'd'.repeat(64), unknownExtension: { nested: ['中文', null, false, { a: 1 }], preserve: 1.25 } }
  // Preserve CRLF, indentation, unknown numeric spelling and escaped strings.
  const bytes = Buffer.from(JSON.stringify(value, null, 4).replaceAll('\n', '\r\n').replace('1.25', '1.2500e0') + '\r\n')
  return { value, bytes }
}
const migrate = (bytes, extra = {}) => migrateMaintenancePolicy({ oldPolicyBytes: bytes,
  expectedOldPolicySha256: hash(bytes), oldModuleBytes, newModuleBytes, oldWrapperBytes, ...extra })

it('redacted actual v2 structure preserves RSA, Windows scope and unknown fields while editing only approved tokens', () => {
  const before = fixture(), result = migrate(before.bytes)
  for (const [name, moduleSha256, enabled] of [['disabledOld', BOOTSTRAP_PINS.oldModuleSha256, false],
    ['disabledMigrated', BOOTSTRAP_PINS.newModuleSha256, false], ['target', BOOTSTRAP_PINS.newModuleSha256, true]]) {
    const stage = result[name], parsed = parseStrictJson(stage.bytes)
    assert.equal(stage.sha256, hash(stage.bytes))
    assert.deepEqual(assertMaintenancePolicyMigration(before.value, parsed, { moduleSha256, enabled }), stage.diff)
    assert.deepEqual(parsed.unknownExtension, before.value.unknownExtension)
    assert.ok(stage.bytes.toString().includes('1.2500e0'))
    assert.ok(stage.bytes.toString().endsWith('\r\n'))
    const reversed = stage.bytes.toString().replace('"enabled": ' + enabled, '"enabled": true')
      .replace(moduleSha256, BOOTSTRAP_PINS.oldModuleSha256)
    assert.equal(reversed, before.bytes.toString())
  }
  assert.equal(result.preservationProof.untouchedFieldsPreserved, true)
  assert.equal(result.preservationProof.unmodifiedByteSegmentsPreserved, true)
  assert.equal(result.preservationProof.productionSourceHashMatched, false)
  assert.equal(result.preservationProof.authorityEstablished, false)
})

it('current policy SHA and exact old/new module and wrapper source bytes are mandatory', () => {
  const { bytes } = fixture()
  assert.throws(() => migrateMaintenancePolicy({ oldPolicyBytes: bytes, oldModuleBytes, newModuleBytes, oldWrapperBytes }), /OLD_SHA_MISMATCH/)
  assert.throws(() => migrate(bytes, { oldModuleBytes: Buffer.from('old module') }), /MODULE_BYTES_MISMATCH/)
  assert.throws(() => migrate(bytes, { newModuleBytes: Buffer.from('new module') }), /MODULE_BYTES_MISMATCH/)
  assert.throws(() => migrate(bytes, { oldWrapperBytes: Buffer.from('wrapper') }), /WRAPPER_BYTES_MISMATCH/)
  const changedWrapper = Buffer.from(bytes.toString().replace(BOOTSTRAP_PINS.wrapperSha256, 'f'.repeat(64)))
  assert.throws(() => migrate(changedWrapper), /REQUIRED_FIELDS_REJECTED/)
})

it('duplicate and case-ambiguous members, invalid UTF-8 and malformed JSON never enter Policy migration', () => {
  for (const value of ['{"enabled":true,"enabled":false}', '{"enab\\u006ced":true,"enabled":false}',
    '{"codeHashes":{"Entry":"a","entry":"b"}}', '{"x":1,}', '[1,]', '{"x":01}', '{"x":"\\v"}']) {
    assert.throws(() => parseStrictJson(Buffer.from(value)), /BOOTSTRAP_POLICY_/)
  }
  assert.throws(() => parseStrictJson(Buffer.from([0xc3, 0x28])), /UTF8_REQUIRED/)
  assert.throws(() => parseStrictJson(Buffer.from('\ufeff{}')), /UTF8_REQUIRED/)
})

it('missing required fields, extra unapproved changes and old module mismatches reject structurally', () => {
  const { value } = fixture()
  for (const field of ['publicKey', 'hostId', 'taskId', 'jointAuthorizationSha256', 'codeHashes']) {
    const incomplete = structuredClone(value); delete incomplete[field]
    assert.throws(() => migrate(Buffer.from(JSON.stringify(incomplete))), /BOOTSTRAP_POLICY_/)
  }
  const changed = structuredClone(value)
  changed.codeHashes['CauseTrail.Maintenance.psm1'] = BOOTSTRAP_PINS.newModuleSha256
  changed.enabled = false
  changed.unknownExtension.nested[0] = 'tampered'
  assert.throws(() => assertMaintenancePolicyMigration(value, changed,
    { moduleSha256: BOOTSTRAP_PINS.newModuleSha256, enabled: false }), /UNAPPROVED_FIELD_CHANGE/)
  const missing = structuredClone(changed); delete missing.publicKey
  assert.throws(() => assertMaintenancePolicyMigration(value, missing,
    { moduleSha256: BOOTSTRAP_PINS.newModuleSha256, enabled: false }), /UNAPPROVED_FIELD_CHANGE/)
  const alreadyUpdated = structuredClone(value); alreadyUpdated.codeHashes['CauseTrail.Maintenance.psm1'] = BOOTSTRAP_PINS.newModuleSha256
  assert.throws(() => migrate(Buffer.from(JSON.stringify(alreadyUpdated))), /REQUIRED_FIELDS_REJECTED/)
})

it('original disabled state remains disabled unless the generator is given an explicit reviewed enable decision', () => {
  const { bytes } = fixture(), disabled = Buffer.from(bytes.toString().replace('"enabled": true', '"enabled": false'))
  assert.equal(parseStrictJson(migrate(disabled).target.bytes).enabled, false)
  assert.equal(parseStrictJson(migrate(disabled, { targetEnabled: true }).target.bytes).enabled, true)
  assert.throws(() => migrate(disabled, { targetEnabled: 'true' }), /ENABLED_VALUE_REJECTED/)
})

it('default PREPARE reads frozen bytes only and reports unavailable Policy without placeholder target hash or output', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'causetrail-policy-prepare-')), output = path.join(root, 'not-created')
  const result = await prepareMaintenancePolicyFromFiles({ frozenRoot, outputDirectory: output })
  assert.equal(result.status, 'POLICY_SOURCE_UNAVAILABLE')
  assert.equal(result.expectedOldPolicySha256, BOOTSTRAP_PINS.oldPolicySha256)
  assert.equal(result.targetPolicySha256, null)
  assert.equal(result.filesWritten, 0)
  await assert.rejects(access(output))
  await assert.rejects(prepareMaintenancePolicyFromFiles({ oldPolicyPath: 'C:\\ProgramData\\CauseTrailMaintenanceAuthority\\v1\\maintenance-policy.json', frozenRoot }), /REPOSITORY_INPUT_REQUIRED/)
  await assert.rejects(runPolicyPreparationCli(['--frozen-root', frozenRoot, '--frozen-root', frozenRoot]), /ARGUMENTS_REJECTED/)
})
