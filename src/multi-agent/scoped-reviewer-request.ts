import { randomUUID } from 'node:crypto'
import { types } from 'node:util'
import { z } from 'zod'
import { canonicalJson, sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const limit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
function safeComponent(part: string): boolean {
  return part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part)
    && !/[<>:"|?*\x00-\x1f]/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
}
const relativePath = z.string().min(1).max(512).refine(value =>
  !/[\\:\x00-\x1f]/.test(value) && !value.startsWith('/')
  && value.split('/').every(safeComponent), 'CANONICAL_RELATIVE_PATH_REQUIRED')
const absolutePath = z.string().min(1).max(1024).refine(value =>
  // Local drive-qualified or POSIX paths only. UNC/device and drive-relative aliases are excluded.
  !value.includes('\\') && (/^[A-Za-z]:\//.test(value) ? value.slice(3).split('/').every(safeComponent)
    : value.startsWith('/') && value.slice(1).split('/').every(safeComponent)), 'ABSOLUTE_PATH_REQUIRED')
const roleBudget = z.object({ maxLogicalRequests: limit, maxTokens: limit }).strict()
const scopeSchema = z.object({
  taskId: identifier, runId: identifier, planDigest: digest, planRevision: z.number().int().nonnegative(),
  candidateDigest: digest, executorId: identifier, executorProvider: identifier, executorModel: identifier, workspaceRoot: absolutePath,
  files: z.array(z.object({ path: relativePath, access: z.enum(['READ', 'WRITE']), sha256: digest }).strict()).min(1).max(64),
  tools: z.array(z.enum(['read_file', 'write_file', 'run_command'])).min(1).max(3),
  commands: z.array(z.object({ executable: absolutePath, args: z.array(z.string().max(1024).refine(value => !/[\x00\r\n]/.test(value))).max(32),
    cwd: z.union([z.literal('.'), relativePath]), timeoutMs: limit.max(60_000), maxOutputBytes: limit.max(1_048_576) }).strict()).max(8),
  budget: z.object({ roles: z.object({ planning: roleBudget, executor: roleBudget, review: roleBudget }).strict(),
    maxLogicalRequests: limit, maxPhysicalSends: limit, maxTokens: limit, maxToolCalls: limit,
    maxDurationMs: limit.max(3_600_000), maxRepairAttempts: z.number().int().min(0).max(2),
    maxSupervisorAttempts: z.number().int().min(0).max(1), httpRetries: z.literal(0), takeoverAllowed: z.literal(false) }).strict(),
  checkpointIds: z.array(identifier).min(1).max(32), revocationRef: identifier,
  createdAt: z.string().datetime(), expiresAt: z.string().datetime(),
}).strict().superRefine((scope, context) => {
  const unique = (values: string[]) => new Set(values.map(value => value.toLowerCase())).size === values.length
  if (!unique(scope.files.map(file => file.path)) || !unique(scope.tools) || !unique(scope.checkpointIds)
    || !unique(scope.commands.map(command => canonicalJson(command)))) context.addIssue({ code: 'custom', message: 'AMBIGUOUS_DUPLICATE_SCOPE' })
  if ((scope.commands.length > 0) !== scope.tools.includes('run_command')) context.addIssue({ code: 'custom', message: 'COMMAND_TOOL_SCOPE_MISMATCH' })
  for (const file of scope.files) {
    if (!scope.tools.includes(file.access === 'READ' ? 'read_file' : 'write_file')) context.addIssue({ code: 'custom', message: 'FILE_TOOL_SCOPE_MISMATCH' })
  }
  const roles = Object.values(scope.budget.roles)
  if (roles.reduce((sum, role) => sum + role.maxLogicalRequests, 0) > scope.budget.maxLogicalRequests
    || roles.reduce((sum, role) => sum + role.maxTokens, 0) > scope.budget.maxTokens
    || scope.budget.maxPhysicalSends > scope.budget.maxLogicalRequests) context.addIssue({ code: 'custom', message: 'BUDGET_SCOPE_MISMATCH' })
  const lease = Date.parse(scope.expiresAt) - Date.parse(scope.createdAt)
  if (!(lease > 0 && lease <= scope.budget.maxDurationMs && lease <= 3_600_000)
    || scope.commands.some(command => command.timeoutMs > scope.budget.maxDurationMs)) context.addIssue({ code: 'custom', message: 'INVALID_SCOPE_LEASE' })
})

export type ScopedReviewerPreparationScope = z.infer<typeof scopeSchema>
const requestSchema = z.object({ domain: z.literal('MINICODE_SCOPED_REVIEW_PREPARATION_V1'),
  authorizationEffect: z.literal('NONE_PREPARATION_ONLY'), pathVerification: z.literal('LEXICAL_ONLY'),
  nonce: z.string().uuid(), scope: scopeSchema, digest }).strict()
export type ScopedReviewerPreparationRequest = z.infer<typeof requestSchema>

/** Reject accessors/non-JSON objects before schema parsing or canonicalization can call user code. */
function requirePlainData(value: unknown, depth = 0, budget = { nodes: 0 }): void {
  if (++budget.nodes > 8192 || depth > 32 || types.isProxy(value)) throw new Error('SCOPED_REVIEW_DATA_INVALID')
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return
  if (!value || typeof value !== 'object') throw new Error('SCOPED_REVIEW_DATA_INVALID')
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new Error('SCOPED_REVIEW_DATA_INVALID')
  if (Array.isArray(value) && Object.getOwnPropertyDescriptor(value, 'length')!.value > 4096) throw new Error('SCOPED_REVIEW_DATA_INVALID')
  const keys = Reflect.ownKeys(value)
  if (keys.length > 4096) throw new Error('SCOPED_REVIEW_DATA_INVALID')
  for (const key of keys) {
    if (typeof key !== 'string') throw new Error('SCOPED_REVIEW_DATA_INVALID')
    if (Array.isArray(value) && key === 'length') continue
    if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)) throw new Error('SCOPED_REVIEW_DATA_INVALID')
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if (!('value' in descriptor)) throw new Error('SCOPED_REVIEW_DATA_INVALID')
    requirePlainData(descriptor.value, depth + 1, budget)
  }
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}
function parseScope(input: unknown): ScopedReviewerPreparationScope {
  requirePlainData(input)
  if (Buffer.byteLength(canonicalJson(input)) > 131_072) throw new Error('SCOPED_REVIEW_DATA_TOO_LARGE')
  return scopeSchema.parse(input)
}
function requireCurrent(scope: ScopedReviewerPreparationScope, now: Date): void {
  const time = now.getTime()
  if (!Number.isFinite(time) || time < Date.parse(scope.createdAt) || time >= Date.parse(scope.expiresAt)) throw new Error('SCOPED_REVIEW_EXPIRED_OR_NOT_CURRENT')
}

/** Preparation disclosure only. No signer, authority lookup, grant or execution port.
 * Paths are lexical; realpath/junction and OS custody acceptance remain independent gates. */
export function createScopedReviewerPreparationRequest(input: unknown, now: Date = new Date()): ScopedReviewerPreparationRequest {
  const scope = parseScope(input)
  requireCurrent(scope, now)
  const fields = { domain: 'MINICODE_SCOPED_REVIEW_PREPARATION_V1' as const,
    authorizationEffect: 'NONE_PREPARATION_ONLY' as const, pathVerification: 'LEXICAL_ONLY' as const, nonce: randomUUID(), scope }
  return freeze({ ...fields, digest: sha256Canonical(fields) })
}

/** Revalidate a fresh trusted scope. A disclosure never approves a changed budget or revision. */
export function validateScopedReviewerPreparationRequest(input: unknown, currentScope: unknown, now: Date = new Date()): ScopedReviewerPreparationRequest {
  requirePlainData(input)
  if (Buffer.byteLength(canonicalJson(input)) > 131_072) throw new Error('SCOPED_REVIEW_DATA_TOO_LARGE')
  const request = requestSchema.parse(input), scope = parseScope(currentScope)
  requireCurrent(request.scope, now)
  requireCurrent(scope, now)
  const { digest: expectedDigest, ...fields } = request
  if (sha256Canonical(fields) !== expectedDigest || canonicalJson(request.scope) !== canonicalJson(scope)) throw new Error('SCOPED_REVIEW_SCOPE_OR_DIGEST_MISMATCH')
  return freeze(request)
}
