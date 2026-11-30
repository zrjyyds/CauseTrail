import { z } from 'zod'
import { existsSync } from 'node:fs'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'

export const SINGLE_USER_AUTHORITY_V2 = 'SINGLE_USER_PROTECTED_AUTHORITY_V2' as const
/** Selected only after externally approved protected V2 installation. This is a
 * process launch setting, never an identity proof or persistent policy change. */
export function singleUserPowerShellProcessArgs(): string[] {
  return process.platform === 'win32' && existsSync('C:\\Program Files\\CauseTrailMaintenanceAuthority\\v1\\single-user-v2-plan.json')
    ? ['-ExecutionPolicy', 'RemoteSigned'] : []
}
const sid = z.string().regex(/^S-1-5-21-(\d+-){3}\d+$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
export const singleUserProfileSchema = z.object({
  schema: z.literal('causetrail.single-user.identity.v2'), profile: z.literal(SINGLE_USER_AUTHORITY_V2),
  dailySid: sid, hostId: z.string().regex(/^[a-f0-9]{32}$/), keyId: z.string().regex(/^maintenance-[A-Za-z0-9-]+$/),
  publicKeySha256: digest, planSha256: digest,
  signerTrust: z.literal('HIGH_ADMINISTRATORS_ARE_TCB'),
  readbackTrust: z.literal('PROTECTED_FRESH_PROCESS_DIRECT_OS_READBACK'),
}).strict()
export type SingleUserIdentityV2 = Readonly<z.infer<typeof singleUserProfileSchema>>
export const singleUserRequesterSchema = z.object({
  pid: z.number().int().positive(), startTimeTicks: z.string().regex(/^\d{16,20}$/),
  sessionId: z.number().int().min(0), windowsSid: sid,
  identityProfile: z.literal(SINGLE_USER_AUTHORITY_V2), identityDigest: digest,
}).strict()

/** Content guard only. The caller must obtain the profile from the installed OS-protected API. */
export function inspectSingleUserRequester(value: unknown, profile: SingleUserIdentityV2) {
  const p = singleUserProfileSchema.parse(profile), r = singleUserRequesterSchema.parse(value)
  if (r.windowsSid !== p.dailySid || r.identityDigest !== sha256Canonical(p)) {
    throw new Error('V2_REQUESTER_PROFILE_REJECTED')
  }
  return Object.freeze(r)
}

export const singleUserInspectionSchema = z.object({
  schema: z.literal('causetrail.protected-inspection.v2'), profile: z.literal(SINGLE_USER_AUTHORITY_V2),
  planSha256: digest, identityDigest: digest, installationDigest: digest,
  inspectorSha256: digest, inspectedAt: z.string().datetime(), nonce: z.string().uuid(),
  pid: z.number().int().positive(), installerPid: z.number().int().positive(),
  checks: z.literal('BYTES_ACL_INVENTORY_SIGNATURE_CLAIM_REVOCATION'),
  osAcceptance: z.literal('ACTUAL_WINDOWS_HIGH_READBACK'),
}).strict()

/** A matching JSON is still content, not an OS provenance capability. */
export function inspectSingleUserInspectionContent(value: unknown, profile: SingleUserIdentityV2,
  expected: Readonly<{ installationDigest: string; inspectorSha256: string }>) {
  const r = singleUserInspectionSchema.parse(value), p = singleUserProfileSchema.parse(profile)
  if (r.planSha256 !== p.planSha256 || r.identityDigest !== sha256Canonical(p)
    || r.installationDigest !== expected.installationDigest || r.inspectorSha256 !== expected.inspectorSha256
    || r.pid === r.installerPid) throw new Error('V2_INSPECTION_BINDING_REJECTED')
  return Object.freeze({ status: 'CONTENT_ONLY_NOT_AUTHORITY' as const, record: Object.freeze(r) })
}
