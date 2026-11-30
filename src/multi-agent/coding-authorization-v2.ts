import { createPublicKey, randomUUID, sign, verify, type KeyObject } from 'node:crypto'
import { types } from 'node:util'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { z } from 'zod'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { CodingBinding } from './coding-execution-evidence.js'

export const CODING_V2_PROTOCOL = 'coding-authorization-v2' as const
export const CODING_V2_DOMAIN = 'MINICODE_CODING_AUTHORIZATION_V2\n' as const
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const id = z.string().min(1).max(128)
const positive = z.number().int().min(1)
export const codingV2Path = z.string().min(1).max(240).refine(value =>
  !/[\\:< >"|?*\x00-\x1f\x7f]/.test(value) && !value.startsWith('/') && value.split('/').every(part =>
    !!part && part !== '.' && part !== '..' && !/[. ]$/.test(part)
    && !/^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(\.|$)/i.test(part)), 'CODING_V2_PATH_INVALID')
const scopeSchema = z.object({
  taskId: id, runId: id, planDigest: digest, planRevision: positive.max(100000),
  workspace: z.object({ root: z.string().min(1).max(1024).refine(root => path.isAbsolute(root)
    && path.resolve(root) === root && !root.startsWith('\\\\') && !/[\x00-\x1f]/.test(root)), identity: digest }).strict(),
  files: z.array(z.object({ path: codingV2Path, access: z.enum(['READ', 'WRITE']), sha256: digest }).strict()).min(1).max(32),
  tools: z.array(z.enum(['read_file', 'write_file', 'run_command'])).min(1).max(3),
  command: z.object({ program: z.string().min(1).max(1024), programSha256: digest,
    nodeOptionsSha256: digest, preloadSha256: digest,
    args: z.tuple([codingV2Path]), cwd: z.literal('.'), runnerSha256: digest,
    transport: z.literal('PINNED_SCRIPT_AND_FILE_SNAPSHOTS'), timeoutMs: positive.max(30000), maxOutputBytes: positive.max(1048576) }).strict(),
  budget: z.object({ maxOperations: positive.max(64), maxMutations: positive.max(16), maxTestRuns: positive.max(16),
    maxExecutions: positive.max(16), maxRepairs: z.literal(0), maxFileBytes: positive.max(1048576),
    maxDurationMs: positive.max(3600000), maxProviderRequests: z.literal(0) }).strict(),
}).strict().superRefine((scope, context) => {
  const paths = scope.files.map(file => file.path.toLowerCase())
  if (new Set(paths).size !== paths.length || new Set(scope.tools).size !== scope.tools.length
    || !scope.files.some(file => file.path === scope.command.args[0] && file.access === 'READ' && file.sha256 === scope.command.runnerSha256)
    || scope.files.some(file => !scope.tools.includes(file.access === 'WRITE' ? 'write_file' : 'read_file'))
    || !scope.tools.includes('run_command') || scope.command.program !== process.execPath || scope.command.timeoutMs > scope.budget.maxDurationMs
    || scope.budget.maxTestRuns > scope.budget.maxExecutions) context.addIssue({ code: 'custom', message: 'CODING_V2_SCOPE_INCONSISTENT' })
})
export type CodingV2Scope = z.infer<typeof scopeSchema>
export const FORMAL_CODING_PURPOSE = 'FORMAL_WINDOWS_JOINT_V1' as const
export const JOINT_TEST_PURPOSE = 'WINDOWS_JOINT_TEST_ONLY_V1' as const
export const DOCKER_JOINT_E2E_PURPOSE = 'DOCKER_JOINT_E2E_V1' as const
export function isWindowsCodingMode(mode: unknown): boolean {
  return mode === 'WINDOWS_NATIVE' || mode === 'WINDOWS_NATIVE_TEST_ONLY'
}
const purpose = z.enum(['OFFLINE_TEST_ONLY', FORMAL_CODING_PURPOSE, JOINT_TEST_PURPOSE, DOCKER_JOINT_E2E_PURPOSE])
const formalSchema = z.object({ version: z.literal(1), executionMode: z.enum(['WINDOWS_NATIVE', 'WINDOWS_NATIVE_TEST_ONLY', 'OFFLINE_PROTOCOL_TEST', DOCKER_JOINT_E2E_PURPOSE]),
  taskId: id, runId: id, attemptId: id, approvalId: id, candidateSha256: digest, runnerSha256: digest, snapshotSha256: digest,
  docker: z.object({ installationDigest: digest, runGrantDigest: digest, workerDeploymentDigest: digest,
    imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/), testManifestDigest: digest }).strict().optional(),
}).strict().superRefine((formal, context) => {
  if ((formal.executionMode === DOCKER_JOINT_E2E_PURPOSE) !== !!formal.docker) {
    context.addIssue({ code: 'custom', message: 'CODING_V2_DOCKER_BINDING_REQUIRED' })
  }
})
export type FormalCodingBinding = z.infer<typeof formalSchema>
const requestSchema = z.object({ protocol: z.literal(CODING_V2_PROTOCOL), purpose,
  formal: formalSchema.optional(),
  hostId: z.string().uuid(), nonce: z.string().uuid(), createdAt: z.string().datetime(), expiresAt: z.string().datetime(),
  scope: scopeSchema, digest }).strict()
export type CodingV2Request = z.infer<typeof requestSchema>
const payloadSchema = z.object({ protocol: z.literal(CODING_V2_PROTOCOL), purpose,
  authorizationId: z.string().uuid(), reviewerKeyId: id, requestDigest: digest, taskId: id, planDigest: digest,
  workspaceIdentity: digest, hostId: z.string().uuid(), nonce: z.string().uuid(), state: z.enum(['APPROVED', 'DENIED']),
  reason: z.string().min(1).max(256), issuedAt: z.string().datetime(), expiresAt: z.string().datetime() }).strict()
export type CodingV2Payload = z.infer<typeof payloadSchema>
export type CodingV2SignedAuthorization = Readonly<{ payload: CodingV2Payload; signature: string }>
const signedSchema = z.object({ payload: payloadSchema, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).strict()
function dataOnly(value: unknown, depth = 0, counter = { nodes: 0 }): void {
  if (++counter.nodes > 8192 || depth > 24 || types.isProxy(value)) throw new Error('CODING_V2_DATA_INVALID')
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return
  if (!value || typeof value !== 'object') throw new Error('CODING_V2_DATA_INVALID')
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('CODING_V2_DATA_INVALID')
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') throw new Error('CODING_V2_DATA_INVALID')
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if (!('value' in descriptor)) throw new Error('CODING_V2_DATA_INVALID')
    dataOnly(descriptor.value, depth + 1, counter)
  }
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  dataOnly(value)
  if (Buffer.byteLength(canonicalJson(value)) > 131072) throw new Error('CODING_V2_DATA_TOO_LARGE')
  return schema.parse(value)
}
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value) }
  return value
}
function requireV2(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error('CODING_V2_' + reason)
}
export function validateCodingV2Request(input: unknown, now = new Date()): CodingV2Request {
  const request = parse(requestSchema, input), { digest: expected, ...fields } = request
  const time = now.getTime(), start = Date.parse(request.createdAt), end = Date.parse(request.expiresAt)
  requireV2(expected === sha256Canonical(fields), 'REQUEST_DIGEST_MISMATCH')
  requireV2(request.purpose === 'OFFLINE_TEST_ONLY' ? !request.formal : !!request.formal
    && request.formal.taskId === request.scope.taskId && request.formal.runId === request.scope.runId
    && request.formal.runnerSha256 === request.scope.command.runnerSha256
    && (request.purpose === DOCKER_JOINT_E2E_PURPOSE) === (request.formal.executionMode === DOCKER_JOINT_E2E_PURPOSE)
    && (request.purpose === JOINT_TEST_PURPOSE) === (request.formal.executionMode === 'WINDOWS_NATIVE_TEST_ONLY'), 'PURPOSE_MODE_BINDING_REJECTED')
  requireV2(Number.isFinite(time) && time >= start && time < end && end - start <= request.scope.budget.maxDurationMs, 'EXPIRED_OR_INVALID_LEASE')
  return frozen(request)
}
export function codingV2SigningBytes(input: unknown): Buffer {
  return Buffer.from(CODING_V2_DOMAIN + canonicalJson(parse(payloadSchema, input)), 'utf8')
}

/** Offline protocol signer only. The caller is the trusted test Reviewer, not an Executor.
 * No production custody or Windows principal is loaded or established here. */
export function signOfflineCodingV2(input: unknown, reviewerKeyId: string, privateKey: KeyObject,
  decision: 'APPROVED' | 'DENIED', reason: string, now = new Date()): CodingV2SignedAuthorization {
  const request = validateCodingV2Request(input, now)
  requireV2(request.purpose === 'OFFLINE_TEST_ONLY', 'OFFLINE_SIGNER_PURPOSE_REJECTED')
  requireV2(privateKey.type === 'private' && privateKey.asymmetricKeyType === 'ed25519', 'ED25519_REQUIRED')
  const payload = parse(payloadSchema, { protocol: CODING_V2_PROTOCOL, purpose: 'OFFLINE_TEST_ONLY', authorizationId: randomUUID(),
    reviewerKeyId, requestDigest: request.digest, taskId: request.scope.taskId, planDigest: request.scope.planDigest,
    workspaceIdentity: request.scope.workspace.identity, hostId: request.hostId, nonce: request.nonce,
    state: decision, reason, issuedAt: now.toISOString(), expiresAt: request.expiresAt })
  return frozen({ payload, signature: sign(null, codingV2SigningBytes(payload), privateKey).toString('base64url') })
}

export function signFormalCodingV2(input: unknown, reviewerKeyId: string, privateKey: KeyObject,
  reason: string, now = new Date()): CodingV2SignedAuthorization {
  const request = validateCodingV2Request(input, now)
  requireV2((request.purpose === FORMAL_CODING_PURPOSE || request.purpose === JOINT_TEST_PURPOSE
    || request.purpose === DOCKER_JOINT_E2E_PURPOSE) && request.formal, 'FORMAL_PURPOSE_REQUIRED')
  requireV2(privateKey.type === 'private' && privateKey.asymmetricKeyType === 'ed25519', 'ED25519_REQUIRED')
  const payload = parse(payloadSchema, { protocol: CODING_V2_PROTOCOL, purpose: request.purpose, authorizationId: randomUUID(),
    reviewerKeyId, requestDigest: request.digest, taskId: request.scope.taskId, planDigest: request.scope.planDigest,
    workspaceIdentity: request.scope.workspace.identity, hostId: request.hostId, nonce: request.nonce,
    state: 'APPROVED', reason, issuedAt: now.toISOString(), expiresAt: request.expiresAt })
  return frozen({ payload, signature: sign(null, codingV2SigningBytes(payload), privateKey).toString('base64url') })
}

const executionSchema = z.object({ protocol: z.literal('coding-execution-attestation-v1'), purpose: z.enum([FORMAL_CODING_PURPOSE, JOINT_TEST_PURPOSE, DOCKER_JOINT_E2E_PURPOSE]),
  requestDigest: digest, authorizationId: z.string().uuid(), formal: formalSchema, evidenceDigest: digest }).strict()
export type CodingExecutionAttestation = Readonly<{ payload: z.infer<typeof executionSchema>; signature: string }>
function executionBytes(payload: unknown): Buffer {
  return Buffer.from('MINICODE_CODING_EXECUTION_ATTESTATION_V1\n' + canonicalJson(parse(executionSchema, payload)), 'utf8')
}
export function signCodingExecutionAttestation(request: CodingV2Request, authorization: CodingV2SignedAuthorization,
  evidenceDigest: string, privateKey: KeyObject): CodingExecutionAttestation {
  validateCodingV2Request(request)
  requireV2((request.purpose === FORMAL_CODING_PURPOSE || request.purpose === JOINT_TEST_PURPOSE
    || request.purpose === DOCKER_JOINT_E2E_PURPOSE) && request.formal
    && authorization.payload.requestDigest === request.digest && authorization.payload.purpose === request.purpose, 'EXECUTION_ATTESTATION_BINDING_REJECTED')
  const payload = parse(executionSchema, { protocol: 'coding-execution-attestation-v1', purpose: request.purpose,
    requestDigest: request.digest, authorizationId: authorization.payload.authorizationId, formal: request.formal, evidenceDigest })
  return frozen({ payload, signature: sign(null, executionBytes(payload), privateKey).toString('base64url') })
}
export function verifyCodingExecutionAttestation(attestation: CodingExecutionAttestation | undefined, request: CodingV2Request,
  authorization: CodingV2SignedAuthorization, evidenceDigest: string, publicKey: KeyObject): void {
  requireV2(attestation && /^[A-Za-z0-9_-]{86}$/.test(attestation.signature), 'EXECUTION_ATTESTATION_REQUIRED')
  const payload = parse(executionSchema, attestation.payload)
  requireV2(payload.purpose === request.purpose && authorization.payload.purpose === request.purpose
    && payload.requestDigest === request.digest && payload.authorizationId === authorization.payload.authorizationId
    && payload.evidenceDigest === evidenceDigest && sha256Canonical(payload.formal) === sha256Canonical(request.formal)
    && verify(null, executionBytes(payload), publicKey, Buffer.from(attestation.signature, 'base64url')), 'EXECUTION_ATTESTATION_REJECTED')
}

export type CodingV2Admission = Readonly<{
  request: CodingV2Request
  authorize: (signed: unknown) => void
  assertCurrent: () => void
  assertDispatchLease: () => void
  execute: <T>(binding: CodingBinding | undefined, tool: string, input: unknown, body: () => Promise<T>) => Promise<T>
  readState: () => Readonly<{ state: string; reason: string; operations: number; mutations: number; executions: number; repairs: number; authorizationId?: string }>
  invalidate: () => void
}>
const admissions = new WeakSet<CodingV2Admission>()
const processEpoch = randomUUID()
const usedAuthorizations = new Set<string>()

/** Control-owned configuration only. Requests are tied to a fresh process/host nonce.
 * Restart/another host cannot resume a token; there is no restore or caller-selected epoch.
 * Counts are consumed before dispatch. Any rejected/failed call permanently closes the session. */
export function createCodingV2Admission(input: CodingV2Scope, trustedKeyId: string, trustedPublicKey: KeyObject,
  clock: () => Date = () => new Date(), formal?: FormalCodingBinding, parentExpiresAt?: string): CodingV2Admission {
  const scope = parse(scopeSchema, input)
  requireV2(trustedPublicKey.type === 'public' && trustedPublicKey.asymmetricKeyType === 'ed25519', 'TRUST_ROOT_INVALID')
  const publicKey = createPublicKey({ key: trustedPublicKey.export({ type: 'spki', format: 'der' }), type: 'spki', format: 'der' })
  const createdAt = clock().toISOString()
  const parentDeadline = parentExpiresAt === undefined ? Infinity : Date.parse(parentExpiresAt)
  requireV2(parentDeadline > Date.parse(createdAt), 'PARENT_AUTHORIZATION_EXPIRED')
  const expiresAt = new Date(Math.min(Date.parse(createdAt) + scope.budget.maxDurationMs, parentDeadline)).toISOString()
  const fields = { protocol: CODING_V2_PROTOCOL, purpose: formal ? formal.executionMode === DOCKER_JOINT_E2E_PURPOSE
    ? DOCKER_JOINT_E2E_PURPOSE : formal.executionMode === 'WINDOWS_NATIVE_TEST_ONLY' ? JOINT_TEST_PURPOSE : FORMAL_CODING_PURPOSE : 'OFFLINE_TEST_ONLY' as const,
    ...(formal ? { formal: parse(formalSchema, formal) } : {}),
    hostId: randomUUID(), nonce: randomUUID(), createdAt,
    expiresAt, scope }
  const request = validateCodingV2Request({ ...fields, digest: sha256Canonical(fields) }, clock())
  const deadline = performance.now() + Date.parse(expiresAt) - Date.parse(createdAt)
  let lastTime = Date.parse(createdAt)
  let state = 'PENDING', reason = 'APPROVAL_REQUIRED', operations = 0, mutations = 0, executions = 0, busy = false
  let token: CodingV2SignedAuthorization | undefined
  const reject = (code: string): never => { state = 'CLOSED'; reason = code; throw new Error('CODING_V2_' + code) }
  const verifyToken = (raw: unknown) => {
    const now = clock(), time = now.getTime()
    requireV2(time >= lastTime && performance.now() < deadline, 'EXPIRED_OR_CLOCK_ROLLBACK')
    lastTime = time
    validateCodingV2Request(request, now)
    const signed = parse(signedSchema, raw), payload = signed.payload
    requireV2(Buffer.from(signed.signature, 'base64url').toString('base64url') === signed.signature
      && payload.reviewerKeyId === trustedKeyId && verify(null, codingV2SigningBytes(payload), publicKey, Buffer.from(signed.signature, 'base64url')), 'SIGNATURE_REJECTED')
    requireV2(payload.purpose === request.purpose && payload.requestDigest === request.digest && payload.taskId === scope.taskId && payload.planDigest === scope.planDigest
      && payload.workspaceIdentity === scope.workspace.identity && payload.hostId === request.hostId && payload.nonce === request.nonce
      && payload.expiresAt === request.expiresAt && Date.parse(payload.issuedAt) >= Date.parse(request.createdAt)
      && Date.parse(payload.issuedAt) <= clock().getTime(), 'BINDING_REJECTED')
    requireV2(payload.state === 'APPROVED', 'REVIEWER_DENIED')
    return frozen(signed)
  }
  const admission: CodingV2Admission = Object.freeze({ request,
    assertDispatchLease() {
      try {
        if (state !== 'ACTIVE' || !token) reject('AUTHORIZATION_REQUIRED_OR_CLOSED')
        const checkLease = () => {
          if (Date.parse(request.expiresAt) - clock().getTime() < scope.command.timeoutMs
            || deadline - performance.now() < scope.command.timeoutMs) reject('LEASE_EXPIRED_BEFORE_DISPATCH')
        }
        checkLease()
        verifyToken(token)
        checkLease()
      } catch (error) {
        if (state !== 'CLOSED') { state = 'CLOSED'; reason = 'DISPATCH_ADMISSION_REJECTED' }
        throw error
      }
    },
    assertCurrent() {
      try {
        if (state !== 'ACTIVE' || !token) reject('AUTHORIZATION_REQUIRED_OR_CLOSED')
        verifyToken(token)
      } catch (error) { state = 'CLOSED'; reason = 'ADMISSION_EXPIRED_OR_CLOSED'; throw error }
    },
    authorize(raw: unknown) {
      try {
        if (state !== 'PENDING') reject('REPLAY_OR_SESSION_CLOSED')
        const signed = verifyToken(raw), key = processEpoch + ':' + signed.payload.authorizationId
        if (usedAuthorizations.has(key)) reject('REPLAY')
        usedAuthorizations.add(key); token = signed; state = 'ACTIVE'; reason = 'APPROVED'
      } catch (error) { state = 'CLOSED'; reason = 'AUTHORIZATION_REJECTED'; throw error }
    },
    async execute<T>(binding: CodingBinding | undefined, tool: string, raw: unknown, body: () => Promise<T>): Promise<T> {
      try {
        if (state !== 'ACTIVE' || !token || busy) reject('AUTHORIZATION_REQUIRED_OR_CLOSED')
        verifyToken(token)
        if (!binding || binding.taskId !== scope.taskId || binding.runId !== scope.runId || binding.planDigest !== scope.planDigest
          || binding.planRevision !== scope.planRevision) reject('EXECUTION_BINDING_MISMATCH')
        if (!scope.tools.includes(tool as CodingV2Scope['tools'][number])) reject('TOOL_NOT_GRANTED')
        dataOnly(raw)
        const input = raw as Record<string, unknown>
        if (tool === 'run_command') {
          if (canonicalJson(input) !== canonicalJson({ command: scope.command.program, args: scope.command.args, cwd: '.' })) reject('COMMAND_NOT_GRANTED')
          if (executions >= scope.budget.maxExecutions || executions >= scope.budget.maxTestRuns) reject('EXECUTION_LIMIT')
          if (Date.parse(request.expiresAt) - clock().getTime() < scope.command.timeoutMs
            || deadline - performance.now() < scope.command.timeoutMs) reject('INSUFFICIENT_EXECUTION_LEASE')
        } else {
          const parsed = parse(z.object({ path: codingV2Path, ...(tool === 'write_file' ? { content: z.string().max(scope.budget.maxFileBytes) } : {}) }).strict(), raw)
          if (!scope.files.some(file => file.path === parsed.path && (tool === 'read_file' || file.access === 'WRITE'))) reject('FILE_NOT_GRANTED')
          if (tool === 'write_file' && (mutations >= scope.budget.maxMutations || Buffer.byteLength(String(input.content)) > scope.budget.maxFileBytes)) reject('MUTATION_LIMIT')
        }
        if (operations >= scope.budget.maxOperations) reject('OPERATION_LIMIT')
        busy = true; operations++
        if (tool === 'write_file') mutations++
        if (tool === 'run_command') executions++
        const result = await body()
        if (result && typeof result === 'object' && 'ok' in result && result.ok !== true) {
          state = 'CLOSED'; reason = 'TOOL_FAILED_REAPPROVAL_REQUIRED'; return result
        }
        validateCodingV2Request(request, clock())
        return result
      } catch (error) { state = 'CLOSED'; reason = 'OPERATION_REJECTED_REAPPROVAL_REQUIRED'; throw error }
      finally { busy = false }
    },
    readState: () => Object.freeze({ state, reason, operations, mutations, executions, repairs: 0,
      ...(token ? { authorizationId: token.payload.authorizationId } : {}) }),
    invalidate: () => { state = 'CLOSED'; reason = 'HOST_INVALIDATED' },
  })
  admissions.add(admission)
  return admission
}
export function isCodingV2Admission(value: CodingV2Admission): boolean { return admissions.has(value) }
