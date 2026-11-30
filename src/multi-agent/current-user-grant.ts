import { constants, createPublicKey, verify } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { need, regularBytes, sha, writeNew } from './current-user-authority.js'

// The release build pins a separately accepted public key. No CLI, environment,
// manifest or envelope field can select the verification key.
declare const CAUSETRAIL_USER_GRANT_ROOT: { ownerSid: string; spkiBase64: string } | undefined
const root = typeof CAUSETRAIL_USER_GRANT_ROOT === 'undefined' ? undefined : CAUSETRAIL_USER_GRANT_ROOT
export const userGrantPurposes = ['INSTALL', 'FINALIZE', 'TASK_START', 'DOCKER_ENVIRONMENT', 'PAID_MODEL_CALL'] as const
export type UserGrantPurpose = typeof userGrantPurposes[number]
const purposeSchema = z.enum(userGrantPurposes)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const sid = z.string().regex(/^S-1-5-21-\d+-\d+-\d+-1002$/)
const grantId = z.string().uuid().regex(/^[a-f0-9-]+$/)
const subject = z.object({ sid, integrityRid: z.literal(8192), sessionId: z.literal(1), administrator: z.literal(false) }).strict()
export type UserGrantIdentity = z.infer<typeof subject>
const envelopeSchema = z.object({ schema: z.literal('causetrail.user-grant-envelope.v1'), rootSha256: digest,
  payloadBase64: z.string().max(32768), signatureBase64: z.string().max(1024) }).strict()
const choice = z.object({ grantId, purpose: purposeSchema, scopeSha256: digest }).strict()
const decisionSchema = z.object({ schema: z.literal('causetrail.user-owner-decision.v1'), ownerSid: sid,
  choices: z.array(choice).min(1).max(userGrantPurposes.length) }).strict()
const payloadSchema = choice.extend({ schema: z.literal('causetrail.user-grant.v1'), ownerDecisionSha256: digest,
  subject, issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), maximumUses: z.literal(1) }).strict()
export const grantReceiptSchema = choice.extend({ schema: z.literal('causetrail.user-grant-consumed.v1'), rootSha256: digest,
  envelopeSha256: digest, ownerDecisionSha256: digest, consumedAt: z.string().datetime(), pid: z.number().int().positive() }).strict()
export type UserGrantReceipt = z.infer<typeof grantReceiptSchema>
export type UserGrantScope = Readonly<{ versionId: string; installationRoot: string; installationDigest: string;
  controllerPackageSha256: string; taskId?: string; runId?: string; attemptId?: string; tokenGrantDigest?: string;
  workerDeploymentDigest?: string }>
type Runtime = Readonly<{ dataRoot: string; identity: () => UserGrantIdentity; now?: () => number }>
type State = Readonly<{ payload: z.infer<typeof payloadSchema>; scope: UserGrantScope; filename: string;
  grantDir: string; window: () => number; envelopeSha256: string; rootSha256: string }>
export type VerifiedUserGrant = Readonly<{ kind: 'VERIFIED_USER_GRANT' }>
const grants = new WeakMap<VerifiedUserGrant, State>()

function parse<T>(schema: z.ZodType<T>, bytes: Buffer, code: string): T {
  try { return schema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))) }
  catch { throw new Error(code) }
}
function read(filename: string, maximum: number, code: string) {
  try { return regularBytes(filename, maximum) } catch { throw new Error(code) }
}
function decodeBase64(text: string) {
  const bytes = Buffer.from(text, 'base64')
  need(bytes.length > 0 && bytes.toString('base64') === text, 'USER_GRANT_ENCODING_REJECTED')
  return bytes
}
function trustRoot() {
  need(root && sid.safeParse(root.ownerSid).success, 'USER_GRANT_TRUST_ROOT_NOT_ACTIVATED')
  const bytes = decodeBase64(root.spkiBase64), key = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
  need(key.asymmetricKeyType === 'rsa' && [3072, 4096].includes(key.asymmetricKeyDetails?.modulusLength ?? 0)
    && key.asymmetricKeyDetails?.publicExponent === 65537n && key.export({ format: 'der', type: 'spki' }).equals(bytes),
  'USER_GRANT_TRUST_ROOT_REJECTED')
  return { key, ownerSid: root.ownerSid, sha256: sha(bytes) }
}
export function userGrantRootSha256() { return trustRoot().sha256 }
export function userGrantIdentityFields(value: UserGrantIdentity): UserGrantIdentity {
  return { sid: value.sid, integrityRid: value.integrityRid, sessionId: value.sessionId, administrator: value.administrator }
}
export function userGrantScopeDigest(scope: UserGrantScope) { return sha256Canonical(scope) }
export function versionGrantScope(scope: UserGrantScope, installPlanSha256: string, purpose: 'INSTALL' | 'FINALIZE') {
  return { ...scope, installPlanSha256, automaticRetries: 0,
    operation: purpose === 'INSTALL' ? 'INSTALL_FIXED_VERSION_AND_CAPTURE_INSPECTOR' : 'ACCEPT_ONLY_AFTER_INDEPENDENT_READBACK' }
}

export function verifyUserGrant<T extends UserGrantScope>(directory: string, purpose: UserGrantPurpose, scope: T, runtime: Runtime) {
  const fixed = trustRoot()
  need(path.isAbsolute(directory) && path.resolve(directory) === directory, 'USER_GRANT_DIRECTORY_REJECTED')
  const envelopePath = path.join(directory, purpose + '.json'), decisionPath = path.join(directory, 'OWNER_DECISION.json')
  const envelopeBytes = read(envelopePath, 65536, 'USER_GRANT_ENVELOPE_REQUIRED')
  const envelope = parse(envelopeSchema, envelopeBytes, 'USER_GRANT_ENVELOPE_REJECTED')
  need(envelope.rootSha256 === fixed.sha256, 'USER_GRANT_TRUST_ROOT_MISMATCH')
  const bytes = decodeBase64(envelope.payloadBase64), signature = decodeBase64(envelope.signatureBase64)
  need(signature.length === fixed.key.asymmetricKeyDetails!.modulusLength! / 8
    && verify('sha256', bytes, { key: fixed.key, padding: constants.RSA_PKCS1_PADDING }, signature), 'USER_GRANT_SIGNATURE_REJECTED')
  const payload = parse(payloadSchema, bytes, 'USER_GRANT_PAYLOAD_REJECTED')
  need(payload.purpose === purpose, 'USER_GRANT_PURPOSE_REJECTED')
  need(payload.scopeSha256 === userGrantScopeDigest(scope), 'USER_GRANT_SCOPE_REJECTED')
  const decisionBytes = read(decisionPath, 32768, 'USER_GRANT_OWNER_DECISION_REQUIRED')
  need(payload.ownerDecisionSha256 === sha(decisionBytes), 'USER_GRANT_OWNER_DECISION_HASH_REJECTED')
  const decision = parse(decisionSchema, decisionBytes, 'USER_GRANT_OWNER_DECISION_REJECTED')
  need(decision.ownerSid === fixed.ownerSid && payload.subject.sid === fixed.ownerSid
    && new Set(decision.choices.map(item => item.purpose)).size === decision.choices.length
    && new Set(decision.choices.map(item => item.grantId)).size === decision.choices.length
    && decision.choices.some(item => item.purpose === purpose && item.grantId === payload.grantId && item.scopeSha256 === payload.scopeSha256),
  'USER_GRANT_OWNER_DECISION_REJECTED')
  const envelopeSha256 = sha(envelopeBytes)
  const window = () => {
    const now = (runtime.now ?? Date.now)(), issued = Date.parse(payload.issuedAt), expires = Date.parse(payload.expiresAt)
    need(issued <= now && now < expires && expires - issued <= 8 * 3600000, 'USER_GRANT_WINDOW_REJECTED')
    need(sha256Canonical(userGrantIdentityFields(runtime.identity())) === sha256Canonical(payload.subject), 'USER_GRANT_IDENTITY_REJECTED')
    need(sha(read(envelopePath, 65536, 'USER_GRANT_ENVELOPE_REQUIRED')) === envelopeSha256
      && sha(read(decisionPath, 32768, 'USER_GRANT_OWNER_DECISION_REQUIRED')) === payload.ownerDecisionSha256, 'USER_GRANT_INPUT_CHANGED')
    return expires - now
  }
  window()
  const grant: VerifiedUserGrant = Object.freeze({ kind: 'VERIFIED_USER_GRANT' })
  const grantDir = path.join(runtime.dataRoot, 'config', 'user-grant-consumption')
  grants.set(grant, { payload, scope: structuredClone(scope), filename: path.join(grantDir, payload.grantId + '.json'),
    grantDir, window, envelopeSha256, rootSha256: fixed.sha256 })
  return grant
}

function current(grant: VerifiedUserGrant, purpose: UserGrantPurpose, binding: Partial<UserGrantScope> = {}, minimumMs = 0) {
  const state = grants.get(grant)
  need(state && state.payload.purpose === purpose, 'USER_GRANT_CAPABILITY_REQUIRED')
  for (const [name, value] of Object.entries(binding)) {
    need(state.scope[name as keyof UserGrantScope] === value, 'USER_GRANT_CAPABILITY_SCOPE_REJECTED')
  }
  need(state.window() >= minimumMs, 'USER_GRANT_INSUFFICIENT_TIME')
  return state
}
export function assertUserGrantUnused(grant: VerifiedUserGrant, purpose: UserGrantPurpose, minimumMs = 0) {
  const state = current(grant, purpose, {}, minimumMs)
  try { regularBytes(state.filename, 16384) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  throw new Error('USER_GRANT_ALREADY_CONSUMED')
}
export function consumeUserGrant(grant: VerifiedUserGrant, purpose: UserGrantPurpose, ensureDirectory: (directory: string) => void) {
  const state = current(grant, purpose)
  const receipt: UserGrantReceipt = { schema: 'causetrail.user-grant-consumed.v1', grantId: state.payload.grantId, purpose,
    scopeSha256: state.payload.scopeSha256, rootSha256: state.rootSha256, envelopeSha256: state.envelopeSha256,
    ownerDecisionSha256: state.payload.ownerDecisionSha256, consumedAt: new Date().toISOString(), pid: process.pid }
  ensureDirectory(state.grantDir)
  try { writeNew(state.filename, JSON.stringify(receipt)) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('USER_GRANT_ALREADY_CONSUMED'); throw error }
  return receipt
}
export function assertConsumedUserGrant(grant: VerifiedUserGrant, purpose: UserGrantPurpose, binding?: Partial<UserGrantScope>, minimumMs = 0) {
  const state = current(grant, purpose, binding, minimumMs)
  const bytes = read(state.filename, 16384, 'USER_GRANT_CONSUMPTION_REQUIRED')
  const receipt = parse(grantReceiptSchema, bytes, 'USER_GRANT_CONSUMPTION_REJECTED')
  need(receipt.purpose === purpose && receipt.grantId === state.payload.grantId && receipt.scopeSha256 === state.payload.scopeSha256
    && receipt.rootSha256 === state.rootSha256 && receipt.envelopeSha256 === state.envelopeSha256
    && receipt.ownerDecisionSha256 === state.payload.ownerDecisionSha256, 'USER_GRANT_CONSUMPTION_REJECTED')
  return receipt
}
export function assertRecordedUserGrant(dataRoot: string, receipt: UserGrantReceipt, purpose: UserGrantPurpose) {
  need(receipt.purpose === purpose && receipt.rootSha256 === userGrantRootSha256(), 'USER_GRANT_RECORDED_SCOPE_REJECTED')
  const filename = path.join(dataRoot, 'config', 'user-grant-consumption', receipt.grantId + '.json')
  const saved = parse(grantReceiptSchema, read(filename, 16384, 'USER_GRANT_RECORDED_CONSUMPTION_REQUIRED'), 'USER_GRANT_CONSUMPTION_REJECTED')
  need(sha256Canonical(saved) === sha256Canonical(receipt), 'USER_GRANT_RECORDED_CONSUMPTION_REJECTED')
}
