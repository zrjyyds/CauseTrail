import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { singleUserProfileSchema, singleUserRequesterSchema, inspectSingleUserRequester,
  inspectSingleUserInspectionContent } from '../src/multi-agent/single-user-authority-v2.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { assertProtectedDockerJointControllerAuthority, assertProtectedDockerJointInstallationAuthority,
  type ProtectedDockerJointControllerAuthority, type ProtectedDockerJointInstallationAuthority } from '../src/multi-agent/controller-installation.js'

const hash = 'a'.repeat(64)
const profile = singleUserProfileSchema.parse({ schema: 'causetrail.single-user.identity.v2', profile: 'SINGLE_USER_PROTECTED_AUTHORITY_V2',
  dailySid: 'S-1-5-21-1129238343-2084924112-3802484063-1002', hostId: '1'.repeat(32), keyId: 'maintenance-' + '1'.repeat(32),
  publicKeySha256: hash, planSha256: hash, signerTrust: 'HIGH_ADMINISTRATORS_ARE_TCB', readbackTrust: 'PROTECTED_FRESH_PROCESS_DIRECT_OS_READBACK' })
const requester = { pid: 101, startTimeTicks: '639000000000000000', sessionId: 1, windowsSid: profile.dailySid,
  identityProfile: profile.profile, identityDigest: sha256Canonical(profile) }
const inspection = { schema: 'causetrail.protected-inspection.v2', profile: profile.profile, planSha256: hash,
  identityDigest: sha256Canonical(profile), installationDigest: hash, inspectorSha256: hash, inspectedAt: new Date().toISOString(),
  nonce: '11111111-1111-4111-8111-111111111111', pid: 201, installerPid: 101,
  checks: 'BYTES_ACL_INVENTORY_SIGNATURE_CLAIM_REVOCATION', osAcceptance: 'ACTUAL_WINDOWS_HIGH_READBACK' }
const inspect = (v: unknown) => inspectSingleUserInspectionContent(v, profile, { installationDigest: hash, inspectorSha256: hash })

it('accepts exact V2 content without minting authority', () => {
  assert.deepEqual(inspectSingleUserRequester(requester, profile), requester)
  assert.equal(inspect(inspection).status, 'CONTENT_ONLY_NOT_AUTHORITY')
})
it('rejects V1/V2 downgrade and mixed requester profiles', () => {
  const { identityProfile: _p, identityDigest: _d, ...legacy } = requester
  assert.throws(() => singleUserRequesterSchema.parse(legacy))
  assert.throws(() => inspectSingleUserRequester({ ...requester, identityProfile: 'LEGACY_V1' }, profile))
  assert.throws(() => inspectSingleUserRequester({ ...requester, identityDigest: 'b'.repeat(64) }, profile))
  assert.throws(() => inspectSingleUserRequester({ ...requester, windowsSid: 'S-1-5-21-1-2-3-1001' }, profile))
})
it('rejects stronger custody claims than the High administrator TCB contract', () => {
  assert.throws(() => singleUserProfileSchema.parse({ ...profile, signerTrust: 'ONLY_FIXED_SIGNER_CAN_USE_KEY' }))
  assert.throws(() => singleUserProfileSchema.parse({ ...profile, approved: true }))
})
it('rejects installer self-inspection, legacy marker, altered plan, purpose and inspector pin', () => {
  for (const changed of [{ pid: inspection.installerPid }, { schema: 'causetrail.protected-inspection.v1' },
    { planSha256: 'b'.repeat(64) }, { inspectorSha256: 'b'.repeat(64) }, { checks: 'APPROVED_JSON' }, { approved: true }]) {
    assert.throws(() => inspect({ ...inspection, ...changed }))
  }
})
it('forged Inspector JSON and approval flags cannot become a live capability', () => {
  const fake = { ...inspection, kind: 'PROTECTED_DOCKER_JOINT_INSTALLATION_AUTHORITY', assertCurrent() {} }
  assert.throws(() => assertProtectedDockerJointInstallationAuthority(fake as unknown as ProtectedDockerJointInstallationAuthority), /REQUIRED/)
  assert.throws(() => assertProtectedDockerJointControllerAuthority({ ...fake, approved: true } as unknown as ProtectedDockerJointControllerAuthority), /REQUIRED/)
})
