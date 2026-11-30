import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { z } from 'zod'
import { singleUserRequesterSchema } from './single-user-authority-v2.js'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { ControllerInstallation } from './controller-installation.js'

export const SELF_TEST_PURPOSE = 'DOCKER_JOINT_ADMISSION_SELF_TEST_V1' as const
export const SELF_TEST_DOMAIN = 'CAUSETRAIL_ADMISSION_SELF_TEST_ED25519_V1' as const
export const SELF_TEST_CANDIDATE = 'export const CAUSETRAIL_ADMISSION_SELF_TEST = true;\n'
export const SELF_TEST_MAX_CONTROL_MS = 30000
export const SELF_TEST_ZERO_BUDGET = Object.freeze({ maxRunTokens: 0, maxSupervisorRequests: 0, maxExecutorRequests: 0,
  maxOutputTokensPerRequest: 0, maxAutomaticRetries: 0, maxModelRequestDurationMs: 0,
  maxToolExecutions: 0, maxDockerCommands: 0, maxWorkspaceMutations: 0 } as const)
const sha = z.string().regex(/^[a-f0-9]{64}$/), id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const zeroBudget = z.object({ maxRunTokens: z.literal(0), maxSupervisorRequests: z.literal(0), maxExecutorRequests: z.literal(0),
  maxOutputTokensPerRequest: z.literal(0), maxAutomaticRetries: z.literal(0), maxModelRequestDurationMs: z.literal(0),
  maxToolExecutions: z.literal(0), maxDockerCommands: z.literal(0), maxWorkspaceMutations: z.literal(0) }).strict()
const issuer = z.object({ keyId: id, publicKeySpki: z.string().max(4096), publicKeySha256: sha }).strict()
export const selfTestTaskGrantSchema = z.object({ schema: z.literal('causetrail.docker-joint.admission-self-test-task-grant.v1'),
  purpose: z.literal(SELF_TEST_PURPOSE), environment: z.literal('PRODUCTION'),
  approvalId: z.string().regex(/^[a-f0-9]{32}$/), keyId: z.string().regex(/^maintenance-[A-Za-z0-9-]+$/),
  hostId: z.string().regex(/^[a-f0-9]{32}$/), grantId: z.string().uuid(), taskId: id, runId: id, installationDigest: sha,
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime(), maximumUses: z.literal(1), decision: z.literal('APPROVE'),
  derivation: z.literal('ONE_FIXED_NONPAYING_ADMISSION_SELF_TEST_V1'),
  pins: z.object({ 'self-test.json': sha, 'budget.json': sha }).strict(), issuer }).strict()
export type DockerJointAdmissionSelfTestGrant = Readonly<z.infer<typeof selfTestTaskGrantSchema>>
const definitionInputs = z.object({ grantId: z.string().uuid(), taskId: id, runId: id, installationDigest: sha,
  independentReadbackDigest: sha, runRoot: z.string().min(1).max(1024), nonce: z.string().regex(/^[a-f0-9]{32}$/) }).strict()
export function createDockerJointAdmissionSelfTestDefinition(options: z.infer<typeof definitionInputs>) {
  const fixed = definitionInputs.parse(options)
  return Object.freeze({ protocol: 'causetrail.docker-joint.admission-self-test-definition.v1' as const, ...fixed,
    candidateSource: SELF_TEST_CANDIDATE, candidateSha256: hash(SELF_TEST_CANDIDATE),
    admission: Object.freeze({ protocol: 'causetrail.docker-joint.admission-self-test-admission.v1' as const,
      purpose: SELF_TEST_PURPOSE, domain: SELF_TEST_DOMAIN, grantId: fixed.grantId, taskId: fixed.taskId,
      runId: fixed.runId, installationDigest: fixed.installationDigest, nonce: fixed.nonce, candidateSha256: hash(SELF_TEST_CANDIDATE) }) })
}
export type DockerJointAdmissionSelfTestBundle = Readonly<{ taskGrant: DockerJointAdmissionSelfTestGrant;
  taskGrantDigest: string; installation: ControllerInstallation; selfTest: ReturnType<typeof createDockerJointAdmissionSelfTestDefinition>;
  budget: typeof SELF_TEST_ZERO_BUDGET; runRoot: string; reviewerKeyId: string; reviewerPublicKeySpki: string }>
const legacyRequester = z.object({ pid: z.number().int().positive(), startTimeTicks: z.string().regex(/^\d{16,20}$/),
  sessionId: z.number().int().nonnegative(), windowsSid: z.literal('S-1-5-21-4275230604-61085315-700931950-1001') }).strict()
const requester = z.union([legacyRequester, singleUserRequesterSchema])
export function inspectDockerJointAdmissionSelfTestBundle(bundle: DockerJointAdmissionSelfTestBundle, now = Date.now()) {
  const grant = selfTestTaskGrantSchema.parse(bundle.taskGrant), value = bundle.selfTest
  zeroBudget.parse(bundle.budget)
  const expected = createDockerJointAdmissionSelfTestDefinition({ grantId: grant.grantId, taskId: grant.taskId, runId: grant.runId,
    installationDigest: grant.installationDigest, independentReadbackDigest: value.independentReadbackDigest,
    runRoot: bundle.runRoot, nonce: value.nonce })
  const publicKey = createPublicKey(grant.issuer.publicKeySpki)
  if (sha256Canonical(bundle.installation) !== grant.installationDigest || canonicalJson(value) !== canonicalJson(expected)
    || grant.pins['self-test.json'] !== sha256Canonical(value) || grant.pins['budget.json'] !== sha256Canonical(bundle.budget)
    || bundle.reviewerKeyId !== grant.issuer.keyId || bundle.reviewerPublicKeySpki !== grant.issuer.publicKeySpki
    || publicKey.asymmetricKeyType !== 'ed25519' || hash(publicKey.export({ type: 'spki', format: 'der' })) !== grant.issuer.publicKeySha256
    || !/^[a-f0-9]{64}$/.test(bundle.taskGrantDigest) || Date.parse(grant.issuedAt) > now
    || Date.parse(grant.expiresAt) <= now || Date.parse(grant.issuedAt) >= Date.parse(grant.expiresAt)) {
    throw new Error('DOCKER_JOINT_SELF_TEST_BUNDLE_REJECTED')
  }
}
export function remainingDockerJointAdmissionSelfTestMs(bundle: DockerJointAdmissionSelfTestBundle, now = Date.now()) {
  inspectDockerJointAdmissionSelfTestBundle(bundle, now)
  return Math.min(SELF_TEST_MAX_CONTROL_MS, Date.parse(bundle.taskGrant.expiresAt) - now)
}
export function createDockerJointAdmissionSelfTestRequest(bundle: DockerJointAdmissionSelfTestBundle, identity: z.infer<typeof requester>) {
  inspectDockerJointAdmissionSelfTestBundle(bundle)
  return Object.freeze({ protocol: 'causetrail.docker-joint.admission-self-test-request.v1' as const,
    grantId: bundle.taskGrant.grantId, taskGrantDigest: bundle.taskGrantDigest, requester: requester.parse(identity),
    candidateSource: SELF_TEST_CANDIDATE, admission: bundle.selfTest.admission })
}
export type DockerJointAdmissionSelfTestRequest = ReturnType<typeof createDockerJointAdmissionSelfTestRequest>
export function inspectDockerJointAdmissionSelfTestRequest(bundle: DockerJointAdmissionSelfTestBundle, request: DockerJointAdmissionSelfTestRequest,
  now = Date.now()) {
  inspectDockerJointAdmissionSelfTestBundle(bundle, now)
  const expected = { protocol: 'causetrail.docker-joint.admission-self-test-request.v1', grantId: bundle.taskGrant.grantId,
    taskGrantDigest: bundle.taskGrantDigest, requester: requester.parse(request.requester), candidateSource: SELF_TEST_CANDIDATE,
    admission: bundle.selfTest.admission }
  if (canonicalJson(request) !== canonicalJson(expected)) throw new Error('DOCKER_JOINT_SELF_TEST_REQUEST_REJECTED')
}
const payloadSchema = z.object({ protocol: z.literal('causetrail.docker-joint.admission-self-test-authorization.v1'),
  purpose: z.literal(SELF_TEST_PURPOSE), domain: z.literal(SELF_TEST_DOMAIN), state: z.literal('SELF_TEST_ONLY'),
  grantId: z.string().uuid(), taskId: id, runId: id, installationDigest: sha, taskGrantDigest: sha, requestDigest: sha,
  candidateSha256: sha, nonce: z.string().regex(/^[a-f0-9]{32}$/), reviewerKeyId: id,
  issuedAt: z.string().datetime(), expiresAt: z.string().datetime() }).strict()
const signedBytes = (payload: z.infer<typeof payloadSchema>) => Buffer.from(SELF_TEST_DOMAIN + '\n' + canonicalJson(payload))
export function signDockerJointAdmissionSelfTest(bundle: DockerJointAdmissionSelfTestBundle, request: DockerJointAdmissionSelfTestRequest,
  privateKey: KeyObject | string | Buffer, now = new Date()) {
  inspectDockerJointAdmissionSelfTestRequest(bundle, request, now.getTime())
  const key = typeof privateKey === 'string' || Buffer.isBuffer(privateKey) ? createPrivateKey(privateKey) : privateKey
  const publicKey = createPublicKey(key)
  if (key.asymmetricKeyType !== 'ed25519' || hash(publicKey.export({ type: 'spki', format: 'der' })) !== bundle.taskGrant.issuer.publicKeySha256) {
    throw new Error('DOCKER_JOINT_SELF_TEST_PRIVATE_KEY_PIN_REJECTED')
  }
  const payload = payloadSchema.parse({ protocol: 'causetrail.docker-joint.admission-self-test-authorization.v1', purpose: SELF_TEST_PURPOSE,
    domain: SELF_TEST_DOMAIN, state: 'SELF_TEST_ONLY', grantId: request.grantId, taskId: bundle.taskGrant.taskId,
    runId: bundle.taskGrant.runId, installationDigest: bundle.taskGrant.installationDigest, taskGrantDigest: bundle.taskGrantDigest,
    requestDigest: sha256Canonical(request), candidateSha256: hash(SELF_TEST_CANDIDATE), nonce: bundle.selfTest.nonce,
    reviewerKeyId: bundle.reviewerKeyId, issuedAt: now.toISOString(), expiresAt: bundle.taskGrant.expiresAt })
  return Object.freeze({ schema: 'causetrail.docker-joint.admission-self-test-signature.v1' as const, payload,
    signatureBase64: sign(null, signedBytes(payload), key).toString('base64') })
}
export function verifyDockerJointAdmissionSelfTestAuthorization(bundle: DockerJointAdmissionSelfTestBundle,
  request: DockerJointAdmissionSelfTestRequest, authorization: unknown, now = new Date()) {
  inspectDockerJointAdmissionSelfTestRequest(bundle, request, now.getTime())
  const value = z.object({ schema: z.literal('causetrail.docker-joint.admission-self-test-signature.v1'), payload: payloadSchema,
    signatureBase64: z.string().max(256) }).strict().parse(authorization), payload = value.payload
  const signature = Buffer.from(value.signatureBase64, 'base64')
  if (payload.grantId !== request.grantId || payload.taskId !== bundle.taskGrant.taskId || payload.runId !== bundle.taskGrant.runId
    || payload.installationDigest !== bundle.taskGrant.installationDigest || payload.taskGrantDigest !== bundle.taskGrantDigest
    || payload.requestDigest !== sha256Canonical(request) || payload.candidateSha256 !== hash(SELF_TEST_CANDIDATE)
    || payload.nonce !== bundle.selfTest.nonce || payload.reviewerKeyId !== bundle.reviewerKeyId
    || Date.parse(payload.issuedAt) < Date.parse(bundle.taskGrant.issuedAt) || Date.parse(payload.issuedAt) > now.getTime()
    || payload.expiresAt !== bundle.taskGrant.expiresAt || signature.toString('base64') !== value.signatureBase64
    || !verify(null, signedBytes(payload), createPublicKey(bundle.reviewerPublicKeySpki), signature)) {
    throw new Error('DOCKER_JOINT_SELF_TEST_SIGNATURE_REJECTED')
  }
  return Object.freeze(value)
}
