import { closeSync, mkdirSync, openSync, writeFileSync, appendFileSync, fsyncSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { CONFIRMED_TRIAL_PROVIDERS } from './trial-provider-endpoints.js'
import { TRIAL_LIMITS } from './trial-limits.js'
import type { TrialRole } from './real-model-coding-trial-v1.js'
import type { SupervisorPlanningResult } from './supervisor-planning-service.js'
import { tokenLimitsSchema, type TokenTrialGrant } from './trial-token-contract.js'
import { safeTrialNetworkFailure, trialNetworkFailureSchema, type TrialNetworkFailure } from './trial-network-diagnostics.js'

const failureSyscalls = new Set(['access', 'chmod', 'chown', 'close', 'copyfile', 'exec', 'execFile', 'fchmod',
  'fdatasync', 'fstat', 'fsync', 'link', 'lstat', 'mkdir', 'open', 'read', 'readFile', 'readdir', 'readlink',
  'realpath', 'rename', 'rmdir', 'scandir', 'spawn', 'stat', 'statfs', 'symlink', 'unlink', 'write', 'writeFile'])
const failureErrnos = new Set(['EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAI_AGAIN', 'EBADF', 'EBUSY', 'ECANCELED',
  'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EEXIST', 'EFBIG', 'EHOSTUNREACH', 'EINTR', 'EINVAL', 'EIO', 'EISDIR',
  'ELOOP', 'EMFILE', 'ENAMETOOLONG', 'ENETUNREACH', 'ENFILE', 'ENOENT', 'ENOMEM', 'ENOSPC', 'ENOSYS', 'ENOTDIR',
  'ENOTEMPTY', 'ENOTFOUND', 'ENOTSUP', 'ENXIO', 'EOPNOTSUPP', 'EOVERFLOW', 'EPERM', 'EPIPE', 'EPROTO', 'EPROTOTYPE',
  'EROFS', 'ESRCH', 'ETIMEDOUT', 'EXDEV'])
const failureCode = (value: unknown): value is string => typeof value === 'string'
  && (failureErrnos.has(value) || /^(?:DOCKER|CONTROLLER|BRIDGE|VALIDATOR|TRIAL|CODING|FROZEN|CANDIDATE|SANDBOX|COMMAND|CONTAINER|CLEANUP|DISPATCH|SECURITY)_[A-Z0-9_]{1,160}$/.test(value))

/** Only own data properties are observed. Error getters, raw text and arbitrary
 * cause fields never become diagnostic output or executable serialization hooks. */
export function safeTrialFailureError(error: unknown) {
  const own = (value: object, key: string): unknown => {
    try { const descriptor = Object.getOwnPropertyDescriptor(value, key); return descriptor && 'value' in descriptor ? descriptor.value : undefined }
    catch { return undefined }
  }
  const unclassified = 'DOCKER_JOINT_CONTROLLER_UNCLASSIFIED_ERROR'
  const chain: string[] = [], details: Readonly<Record<string, unknown>>[] = [], seen = new WeakSet<object>()
  let firstUnderlyingError = unclassified, nodes = 0, truncated = false
  const hashText = (record: Record<string, unknown>, prefix: string, value: unknown) => {
    if (typeof value !== 'string' && !Buffer.isBuffer(value)) return
    const bytes = Buffer.byteLength(value)
    record[prefix + 'Bytes'] = bytes
    if (bytes <= 1024 * 1024) record[prefix + 'Sha256'] = createHash('sha256').update(value).digest('hex')
    else record[prefix + 'HashStatus'] = 'OMITTED_SIZE_LIMIT'
  }
  const visit = (value: unknown, relation: 'ROOT' | 'CAUSE' | 'AGGREGATE' | 'CLI_FAILURE', depth: number, primary: boolean) => {
    if (!value || typeof value !== 'object') return
    if (depth > 8 || nodes >= 32 || seen.has(value)) { truncated = true; return }
    seen.add(value); nodes++
    const message = own(value, 'message'), code = own(value, 'code')
    const record: Record<string, unknown> = { relation }
    if (value instanceof Error) {
      const label = failureCode(message) ? message : failureCode(code) ? code : unclassified
      chain.push(label); record.error = label
      if (primary) firstUnderlyingError = label
    }
    if (failureCode(code)) record.code = code
    const errno = own(value, 'errno'), syscall = own(value, 'syscall')
    if (typeof errno === 'number' && Number.isSafeInteger(errno) && Math.abs(errno) <= 2147483648) record.errno = errno
    if (typeof syscall === 'string' && failureSyscalls.has(syscall)) record.syscall = syscall
    for (const key of ['httpStatus', 'statusCode', 'exitCode', 'status']) {
      const observed = own(value, key)
      if (observed === null && (key === 'exitCode' || key === 'status')) record[key] = null
      else if (typeof observed === 'number' && Number.isInteger(observed)
        && (key === 'httpStatus' || key === 'statusCode' ? observed >= 100 && observed <= 599 : Math.abs(observed) <= 2147483648)) record[key] = observed
    }
    const signal = own(value, 'signal')
    if (signal === null || typeof signal === 'string' && /^SIG[A-Z0-9]{1,20}$/.test(signal)) record.signal = signal
    hashText(record, 'message', message); hashText(record, 'stderr', own(value, 'stderr'))
    for (const key of ['stderrBytes', 'stdoutBytes', 'bytes']) {
      const observed = own(value, key)
      if (typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0) record[key] = observed
    }
    for (const key of ['sha256', 'stderrTextSha256', 'stdoutTextSha256']) {
      const observed = own(value, key)
      if (typeof observed === 'string' && /^[a-f0-9]{64}$/.test(observed)) record[key] = observed
    }
    for (const key of ['streamClosed', 'timedOut', 'stderrTruncated', 'stdoutTruncated']) {
      const observed = own(value, key)
      if (typeof observed === 'boolean') record[key] = observed
    }
    if (own(value, 'streamSource') === 'MIXED_WSL_PROCESS_STDERR_NOT_ATTRIBUTED') {
      record.streamSource = 'MIXED_WSL_PROCESS_STDERR_NOT_ATTRIBUTED'
    }
    const operation = own(value, 'operation')
    if (typeof operation === 'string' && ['context', 'version', 'info', 'image', 'create', 'container', 'start', 'wait', 'logs', 'rm'].includes(operation)) record.operation = operation
    if (own(value, 'source') === 'TRUSTED_DOCKER_BRIDGE') {
      record.source = 'TRUSTED_DOCKER_BRIDGE'
      for (const key of ['taskId', 'runId', 'attemptId']) {
        const observed = own(value, key)
        if (typeof observed === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(observed)) record[key] = observed
      }
      for (const key of ['executionBindingDigest', 'requestDigest', 'deploymentDigest', 'candidateSha256', 'testManifestDigest', 'containerId']) {
        const observed = own(value, key)
        if (typeof observed === 'string' && /^[a-f0-9]{64}$/.test(observed)) record[key] = observed
      }
      const role = own(value, 'role')
      if (typeof role === 'string' && ['CANDIDATE', 'VALIDATOR_COMPILE', 'VALIDATOR_CANDIDATE'].includes(role)) record.role = role
      const phase = own(value, 'phase'), cleanupStatus = own(value, 'cleanupStatus')
      if (typeof phase === 'string' && ['AWAIT_READY', 'READY', 'RUNNING', 'RESULT', 'EXIT', 'CLEANUP'].includes(phase)) record.phase = phase
      if (typeof cleanupStatus === 'string' && ['NOT_VERIFIED', 'CONFIRMED', 'FAILED'].includes(cleanupStatus)) record.cleanupStatus = cleanupStatus
    }
    if (Object.keys(record).length > 1) details.push(Object.freeze(record))
    const errors = value instanceof AggregateError ? own(value, 'errors') : undefined
    let firstChild = false
    if (Array.isArray(errors)) {
      const length = own(errors, 'length')
      if (typeof length === 'number' && length > 4) truncated = true
      for (let index = 0; index < Math.min(typeof length === 'number' ? length : 0, 4); index++) {
        visit(own(errors, String(index)), 'AGGREGATE', depth + 1, primary && index === 0)
        if (index === 0) firstChild = true
      }
    }
    visit(own(value, 'cause'), 'CAUSE', depth + 1, primary && !firstChild)
    visit(own(value, 'firstCliFailure'), 'CLI_FAILURE', depth + 1, false)
  }
  visit(error, 'ROOT', 0, true)
  return Object.freeze({ status: 'NOT_COMPLETED' as const, error: chain[0] ?? 'DOCKER_JOINT_CONTROLLER_FAILED',
    firstUnderlyingError, errorChain: Object.freeze(chain), details: Object.freeze(details), truncated,
    formalAcceptance: 'NOT_VERIFIED' as const })
}

export type TrialFailureCategory = 'PROVIDER_HTTP_ERROR' | 'PROVIDER_NETWORK_ERROR' | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_ABORTED' | 'PROVIDER_PROTOCOL_ERROR' | 'PROVIDER_MODEL_MISMATCH' | 'PROVIDER_USAGE_INVALID'
  | 'SUPERVISOR_PLAN_PARSE_FAILED' | 'SUPERVISOR_PLAN_VALIDATION_FAILED' | 'TRIAL_INTERNAL_ERROR' | 'UNKNOWN'
type Usage = { inputTokens: number; outputTokens: number; totalTokens: number }
const categories = ['PROVIDER_HTTP_ERROR', 'PROVIDER_NETWORK_ERROR', 'PROVIDER_TIMEOUT', 'PROVIDER_ABORTED',
  'PROVIDER_PROTOCOL_ERROR', 'PROVIDER_MODEL_MISMATCH', 'PROVIDER_USAGE_INVALID', 'SUPERVISOR_PLAN_PARSE_FAILED',
  'SUPERVISOR_PLAN_VALIDATION_FAILED', 'TRIAL_INTERNAL_ERROR', 'UNKNOWN'] as const
const phases = ['NOT_REQUESTED', 'REQUEST_STARTED', 'PHYSICAL_ATTEMPTED', 'TRANSPORT_STARTED',
  'HTTP_HEADERS_RECEIVED', 'BODY_RECEIVED', 'SUCCEEDED', 'FAILED'] as const
const abortSources = ['INTERNAL_TRANSPORT_TIMEOUT', 'OUTER_TRIAL_DEADLINE', 'CALLER_ABORT', 'UNKNOWN_ABORT'] as const
const usageSchema = z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative() }).refine(value => value.totalTokens === value.inputTokens + value.outputTokens)
const stateSchema = z.object({ role: z.enum(['SUPERVISOR', 'EXECUTOR']), phase: z.enum(phases),
  failurePhase: z.enum(phases).nullable(), category: z.enum(categories).nullable(), startedAt: z.string().datetime().nullable(),
  endedAt: z.string().datetime().nullable(), durationMs: z.number().finite().nonnegative().nullable(),
  physicalAttempts: z.number().int().nonnegative(), transportEntered: z.boolean(), requestDelivered: z.enum(['UNKNOWN', 'NOT_ATTEMPTED']),
  httpStatus: z.number().int().min(100).max(599).nullable(), abortSignalTriggered: z.boolean(), deadlineReached: z.boolean(),
  abortSource: z.enum(abortSources).nullable(),
  modelVerified: z.boolean(), usage: usageSchema.nullable(), networkFailure: trialNetworkFailureSchema.nullable().optional() })
const planningCodes = ['INVALID_PLAN_ENVELOPE', 'EMPTY_PLAN_RESPONSE', 'PLAN_OUTPUT_TOO_LARGE', 'PLAN_VALIDATION_FAILED',
  'PLANNING_RUNTIME_FAILED', 'PLANNING_INFRASTRUCTURE_FAILED', 'RESOURCE_SCOPE_MISMATCH', 'RESOURCE_TARGET_MISMATCH',
  'OTHER_STABLE_PLANNING_FAILURE'] as const
const planningSchema = z.object({ successful: z.boolean(), stage: z.enum(['COMPLETE', 'INPUT', 'ROUTING', 'RUNTIME', 'PARSE', 'VALIDATION', 'BINDING']),
  code: z.enum(planningCodes).nullable(), category: z.enum(categories).nullable(), planParsingEntered: z.boolean(),
  planValidatorEntered: z.boolean(), planGenerated: z.boolean(), planDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable() })
export type TrialProviderState = {
  role: TrialRole; providerId: string; modelId: string; allowedEndpoint: string
  phase: 'NOT_REQUESTED' | 'REQUEST_STARTED' | 'PHYSICAL_ATTEMPTED' | 'TRANSPORT_STARTED' | 'HTTP_HEADERS_RECEIVED'
    | 'BODY_RECEIVED' | 'SUCCEEDED' | 'FAILED'
  failurePhase: string | null; category: TrialFailureCategory | null
  startedAt: string | null; endedAt: string | null; durationMs: number | null
  physicalAttempts: number; transportEntered: boolean; requestDelivered: 'UNKNOWN' | 'NOT_ATTEMPTED'
  httpStatus: number | null; abortSignalTriggered: boolean; deadlineReached: boolean
  abortSource: typeof abortSources[number] | null
  modelVerified: boolean; usage: Usage | null
  networkFailure: TrialNetworkFailure | null
}

export function createTrialFailureTelemetry(observe?: (state: Readonly<TrialProviderState>) => void) {
  const states = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => [role, {
    role, providerId: CONFIRMED_TRIAL_PROVIDERS[role].providerId, modelId: CONFIRMED_TRIAL_PROVIDERS[role].model,
    allowedEndpoint: CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint, phase: 'NOT_REQUESTED', failurePhase: null,
    category: null, startedAt: null, endedAt: null, durationMs: null, physicalAttempts: 0, transportEntered: false,
    requestDelivered: 'NOT_ATTEMPTED', httpStatus: null, abortSignalTriggered: false, deadlineReached: false, abortSource: null,
    modelVerified: false, usage: null, networkFailure: null,
  }])) as Record<TrialRole, TrialProviderState>
  const starts = new Map<TrialRole, number>()
  let persistenceFailed = false
  const emit = (role: TrialRole) => {
    if (persistenceFailed) return
    try { observe?.(Object.freeze(structuredClone(states[role]))) }
    catch { persistenceFailed = true; throw new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED') }
  }
  return Object.freeze({
    snapshot: () => structuredClone(states),
    begin(role: TrialRole) {
      starts.set(role, performance.now()); states[role].startedAt = new Date().toISOString()
      states[role].phase = 'REQUEST_STARTED'; emit(role)
    },
    attempted(role: TrialRole) {
      states[role].physicalAttempts++; states[role].phase = 'PHYSICAL_ATTEMPTED'
      states[role].requestDelivered = 'UNKNOWN'; emit(role)
    },
    transport(role: TrialRole) {
      if (states[role].phase === 'FAILED') return
      states[role].transportEntered = true; states[role].phase = 'TRANSPORT_STARTED'; emit(role)
    },
    headers(role: TrialRole, status: number) {
      if (states[role].phase === 'FAILED') return
      states[role].httpStatus = status; states[role].phase = 'HTTP_HEADERS_RECEIVED'; emit(role)
    },
    body(role: TrialRole) {
      if (states[role].phase === 'FAILED') return
      states[role].phase = 'BODY_RECEIVED'; emit(role)
    },
    verified(role: TrialRole, usage: Usage, modelVerified: boolean) {
      if (states[role].phase === 'FAILED') return
      states[role].usage = { ...usage }; states[role].modelVerified = modelVerified; emit(role)
    },
    abortSource(role: TrialRole, source: typeof abortSources[number]) {
      if (states[role].phase !== 'FAILED' && states[role].abortSource === null) states[role].abortSource = source
    },
    deadline(role: TrialRole) {
      if (states[role].phase !== 'FAILED') {
        states[role].deadlineReached = true
        states[role].abortSource ??= 'OUTER_TRIAL_DEADLINE'
      }
    },
    success(role: TrialRole) {
      if (states[role].phase === 'FAILED') return
      states[role].phase = 'SUCCEEDED'; states[role].endedAt = new Date().toISOString()
      states[role].durationMs = Math.max(0, performance.now() - starts.get(role)!); emit(role)
    },
    fail(role: TrialRole, error: unknown, signal?: AbortSignal, explicit?: TrialFailureCategory) {
      const state = states[role]
      if (state.phase === 'FAILED') return
      const name = error instanceof Error ? error.name : ''
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      const networkCodes = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']
      const protocolCodes = ['PROVIDER_PROTOCOL_ERROR', 'RESPONSES_EMPTY_RESPONSE', 'RESPONSES_FAILED', 'RESPONSES_INCOMPLETE',
        'RESPONSES_MALFORMED_RESPONSE', 'RESPONSES_NOT_COMPLETED', 'RESPONSES_SCHEMA_INVALID']
      if (state.transportEntered && state.httpStatus === null && error !== undefined) state.networkFailure = safeTrialNetworkFailure(error)
      state.failurePhase = state.phase; state.phase = 'FAILED'
      state.abortSignalTriggered = signal?.aborted === true
      if (state.abortSignalTriggered && state.abortSource === null) state.abortSource = 'UNKNOWN_ABORT'
      state.category = persistenceFailed ? 'TRIAL_INTERNAL_ERROR'
        : state.deadlineReached || state.abortSource === 'INTERNAL_TRANSPORT_TIMEOUT' ? 'PROVIDER_TIMEOUT'
        : explicit ?? (name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : name === 'AbortError' ? 'PROVIDER_ABORTED'
          : state.httpStatus !== null && (state.httpStatus < 200 || state.httpStatus >= 300) ? 'PROVIDER_HTTP_ERROR'
            : name === 'SyntaxError' || protocolCodes.includes(String(code)) ? 'PROVIDER_PROTOCOL_ERROR'
              : state.transportEntered && (name === 'TypeError' || networkCodes.includes(String(code)) || state.networkFailure?.errors.length) ? 'PROVIDER_NETWORK_ERROR'
                : 'UNKNOWN')
      state.endedAt = new Date().toISOString()
      state.durationMs = starts.has(role) ? Math.max(0, performance.now() - starts.get(role)!) : null
      emit(role)
    },
  })
}

export function safeTrialPlanningOutcome(proposal: SupervisorPlanningResult) {
  const stage = proposal.ok ? 'COMPLETE' : proposal.stage
  return Object.freeze({ successful: proposal.ok, stage, code: proposal.ok ? null : planningCodes.find(code => code === proposal.code) ?? 'OTHER_STABLE_PLANNING_FAILURE',
    category: proposal.ok ? null : stage === 'PARSE' ? 'SUPERVISOR_PLAN_PARSE_FAILED' as const
      : stage === 'VALIDATION' || stage === 'BINDING' ? 'SUPERVISOR_PLAN_VALIDATION_FAILED' as const : 'UNKNOWN' as const,
    planParsingEntered: proposal.ok || ['PARSE', 'VALIDATION', 'BINDING'].includes(stage),
    planValidatorEntered: proposal.evidence.validation !== 'NOT_RUN', planGenerated: proposal.ok,
    planDigest: proposal.ok ? sha256Canonical(proposal.plan) : null })
}

export type TrialControllerEvidenceBinding = Readonly<{
  taskId: string; runId: string; initialAttemptId: string; installationDigest: string; grantId: string
  taskGrantDigest: string; nodeSha256: string; entrySha256: string
}>
const validatorFailureContextSchema = z.object({ source: z.literal('TRUSTED_DOCKER_VALIDATOR'),
  taskId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), runId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  attemptId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), executionId: z.string().uuid(),
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/), candidateSha256: z.string().regex(/^[a-f0-9]{64}$/),
  testManifestDigest: z.string().regex(/^[a-f0-9]{64}$/), runtimeSha256: z.string().regex(/^[a-f0-9]{64}$/),
  installationDigest: z.string().regex(/^[a-f0-9]{64}$/),
  phase: z.enum(['PREPARE', 'VALIDATOR_COMPILE', 'VALIDATOR_CANDIDATE', 'JUDGE', 'CONTROL_CLEANUP']),
  controlRootCleanup: z.enum(['NOT_CREATED', 'PENDING', 'REMOVED', 'FAILED']),
  phaseCleanup: z.enum(['NOT_STARTED', 'CONFIRMED', 'NOT_CONFIRMED']) }).strict()
export type TrialValidatorFailureContext = Readonly<z.infer<typeof validatorFailureContextSchema>>

function parseValidatorFailureContext(value: TrialValidatorFailureContext, controller: TrialControllerEvidenceBinding): TrialValidatorFailureContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('TRIAL_VALIDATOR_EVIDENCE_CONTEXT_REJECTED')
  const fields: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !descriptor || !('value' in descriptor)) throw new Error('TRIAL_VALIDATOR_EVIDENCE_CONTEXT_REJECTED')
    fields[key] = descriptor.value
  }
  const parsed = validatorFailureContextSchema.safeParse(fields)
  if (!parsed.success || parsed.data.taskId !== controller.taskId || parsed.data.runId !== controller.runId
    || parsed.data.installationDigest !== controller.installationDigest) throw new Error('TRIAL_VALIDATOR_EVIDENCE_CONTEXT_REJECTED')
  return Object.freeze(parsed.data)
}
const controllerStages = ['PRE_START', 'START_REQUESTED', 'START_VERIFIED', 'RUN_INITIALIZATION', 'MODEL_AND_CODING',
  'DERIVE_REQUESTED', 'DERIVE_VERIFIED', 'CLEANUP', 'TERMINAL'] as const
type ControllerStage = typeof controllerStages[number]

export function createTrialFailureEvidence(root: string, binding: Readonly<{ taskDigest: string; sourceSha256: string; runnerSha256: string }>,
  controller?: TrialControllerEvidenceBinding, limits?: TokenTrialGrant['limits']) {
  const safeBinding = z.object({ taskDigest: z.string().regex(/^[a-f0-9]{64}$/), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    runnerSha256: z.string().regex(/^[a-f0-9]{64}$/) }).parse(binding)
  const safeLimits = limits && tokenLimitsSchema.parse(limits)
  const maxSupervisor = safeLimits?.maxSupervisorRequests ?? 1, maxExecutor = safeLimits?.maxExecutorRequests ?? 1
  const maximumTotal = maxSupervisor + maxExecutor
  const directory = path.join(root, 'failure-evidence')
  mkdirSync(directory)
  const syncWrite = (file: string, value: unknown) => {
    const bytes = JSON.stringify(value, null, 2) + '\n'
    const descriptor = openSync(path.join(directory, file), 'wx')
    try { writeFileSync(descriptor, bytes); fsyncSync(descriptor) }
    finally { closeSync(descriptor) }
    return Object.freeze({ file, bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  const initial = createTrialFailureTelemetry().snapshot()
  const states = structuredClone(initial)
  const controlBinding = controller && z.object({ taskId: z.string().min(1).max(160), runId: z.string().min(1).max(160),
    initialAttemptId: z.string().min(1).max(180), installationDigest: z.string().regex(/^[a-f0-9]{64}$/), grantId: z.string().uuid(),
    taskGrantDigest: z.string().regex(/^[a-f0-9]{64}$/), nodeSha256: z.string().regex(/^[a-f0-9]{64}$/),
    entrySha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(controller)
  let controllerStage: ControllerStage = 'PRE_START', failureFrozen = false
  let firstFailurePin: ReturnType<typeof syncWrite> | undefined, validatorSettlementPin: ReturnType<typeof syncWrite> | undefined
  let firstValidatorContext: TrialValidatorFailureContext | undefined
  const authorization = { start: 'NOT_ATTEMPTED_IN_THIS_PROCESS', derive: 'NOT_ATTEMPTED_IN_THIS_PROCESS',
    replayAllowed: false, source: 'LOCAL_PROGRESS_ONLY_VERIFY_PROTECTED_RECEIPTS' }
  if (controlBinding) syncWrite('controller-binding.json', { ...controlBinding, pid: process.pid,
    processIdentity: 'INSTALLED_ENTRY_LOADER_VERIFIED_SID_SESSION_NOT_COPIED',
    authority: 'LOCAL_OBSERVATION_NOT_AUTHORITY', protectedReceiptReference: 'run-receipts/' + controlBinding.grantId,
    formalAcceptance: 'NOT_VERIFIED' })
  let planning: z.infer<typeof planningSchema> | null = null
  let failed = false, finished = false
  syncWrite('binding.json', { binding: safeBinding, providers: CONFIRMED_TRIAL_PROVIDERS, taskReference: '../task.json',
    requestLimits: { supervisor: maxSupervisor, executor: maxExecutor, total: maximumTotal, concurrency: 1, retries: 0, repairs: 0,
      timeoutMs: safeLimits?.maxModelRequestDurationMs ?? TRIAL_LIMITS.timeoutMs,
      outputLimit: safeLimits?.maxOutputTokensPerRequest ?? TRIAL_LIMITS.maxOutputTokens }, tokenLimits: safeLimits ?? null,
    exactInputTokenBound: 'UNVERIFIED', verifiedMonetaryCap: 'NO' })
  syncWrite('supervisor-initial.json', initial.SUPERVISOR); syncWrite('executor-initial.json', initial.EXECUTOR)
  return Object.freeze({
    controllerStage(stage: ControllerStage) {
      if (!controlBinding || finished || failed || !controllerStages.includes(stage)) throw new Error('TRIAL_CONTROLLER_EVIDENCE_STATE_REJECTED')
      controllerStage = stage
      if (stage === 'START_REQUESTED') authorization.start = 'ATTEMPTED_CONSUMPTION_UNKNOWN'
      if (stage === 'START_VERIFIED') authorization.start = 'CONFIRMED_BY_PROTECTED_GETTER'
      if (stage === 'DERIVE_REQUESTED') authorization.derive = 'ATTEMPTED_CONSUMPTION_UNKNOWN'
      if (stage === 'DERIVE_VERIFIED') authorization.derive = 'CONFIRMED_BY_PROTECTED_GETTER'
      const descriptor = openSync(path.join(directory, 'controller-stages.jsonl'), 'a')
      try { appendFileSync(descriptor, JSON.stringify({ at: new Date().toISOString(), stage, authorization: { ...authorization } }) + '\n'); fsyncSync(descriptor) }
      finally { closeSync(descriptor) }
    },
    freezeControllerFailure(error: unknown, validatorContext?: TrialValidatorFailureContext) {
      if (!controlBinding || finished || failed) throw new Error('TRIAL_CONTROLLER_EVIDENCE_STATE_REJECTED')
      const safeContext = validatorContext && parseValidatorFailureContext(validatorContext, controlBinding)
      if (failureFrozen) return firstFailurePin
      // Durable first observation precedes cleanup and any later diagnosis.
      // Raw exception text/streams are deliberately excluded by the projection.
      firstFailurePin = syncWrite('controller-first-failure.json', { at: new Date().toISOString(), stage: controllerStage,
        binding: controlBinding, authorization: { ...authorization }, error: safeTrialFailureError(error),
        ...(safeContext ? { validator: safeContext } : {}),
        rootCause: 'NOT_VERIFIED', automaticRetry: false, formalAcceptance: 'NOT_VERIFIED' })
      failureFrozen = true
      firstValidatorContext = safeContext
      return firstFailurePin
    },
    settleValidatorFailure(error: unknown, validatorContext: TrialValidatorFailureContext) {
      if (!controlBinding || finished || failed || !failureFrozen || !firstFailurePin) throw new Error('TRIAL_VALIDATOR_EVIDENCE_STATE_REJECTED')
      const safeContext = parseValidatorFailureContext(validatorContext, controlBinding)
      if (firstValidatorContext && (safeContext.executionId !== firstValidatorContext.executionId
        || safeContext.bindingDigest !== firstValidatorContext.bindingDigest || safeContext.attemptId !== firstValidatorContext.attemptId
        || safeContext.candidateSha256 !== firstValidatorContext.candidateSha256 || safeContext.testManifestDigest !== firstValidatorContext.testManifestDigest
        || safeContext.runtimeSha256 !== firstValidatorContext.runtimeSha256)) throw new Error('TRIAL_VALIDATOR_EVIDENCE_CONTEXT_REJECTED')
      if (validatorSettlementPin) return validatorSettlementPin
      validatorSettlementPin = syncWrite('validator-failure-settlement.json', { at: new Date().toISOString(),
        binding: controlBinding, firstFailure: firstFailurePin, validator: safeContext, error: safeTrialFailureError(error),
        authorization: { ...authorization }, automaticRetry: false, formalAcceptance: 'NOT_VERIFIED' })
      return validatorSettlementPin
    },
    observe(event: Readonly<{ kind: string; detail?: unknown }>) {
      if (finished || failed) throw new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED')
      if (event.kind !== 'TRIAL_PROVIDER_STATE' && event.kind !== 'SUPERVISOR_PLANNING_OUTCOME') return
      try {
        let detail: unknown
        if (event.kind === 'TRIAL_PROVIDER_STATE') {
          const parsed = stateSchema.parse(event.detail), fixed = CONFIRMED_TRIAL_PROVIDERS[parsed.role]
          const state = { ...parsed, networkFailure: parsed.networkFailure ?? null, providerId: fixed.providerId, modelId: fixed.model, allowedEndpoint: fixed.allowedEndpoint }
          detail = state
          states[state.role] = state
        } else { planning = planningSchema.parse(event.detail); detail = planning }
        const descriptor = openSync(path.join(directory, 'safe-events.jsonl'), 'a')
        try { appendFileSync(descriptor, JSON.stringify({ at: new Date().toISOString(), kind: event.kind, detail }) + '\n'); fsyncSync(descriptor) }
        finally { closeSync(descriptor) }
      } catch { failed = true; throw new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED') }
    },
    finish(status: 'TASK_COMPLETED' | 'NOT_COMPLETED', termination: 'RETURNED_RESULT' | 'CLI_EXCEPTION' = 'RETURNED_RESULT') {
      if (finished || failed) throw new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED')
      try {
        syncWrite('supervisor-final.json', states.SUPERVISOR); syncWrite('executor-final.json', states.EXECUTOR)
        const category = status === 'TASK_COMPLETED' ? null : planning?.category && planning.category !== 'UNKNOWN' ? planning.category
          : states.SUPERVISOR.category ?? states.EXECUTOR.category ?? (termination === 'CLI_EXCEPTION' ? 'TRIAL_INTERNAL_ERROR' : 'UNKNOWN')
        const report = { status, termination, category, planning, roles: states, controllerFirstFailure: firstFailurePin ?? null,
          validatorFailureSettlement: validatorSettlementPin ?? null, physicalAttempts: {
          SUPERVISOR: states.SUPERVISOR.physicalAttempts, EXECUTOR: states.EXECUTOR.physicalAttempts },
          budget: { maximumTotal, maximumPerRole: maxSupervisor === maxExecutor ? maxSupervisor : { SUPERVISOR: maxSupervisor, EXECUTOR: maxExecutor },
            totalConsumed: states.SUPERVISOR.physicalAttempts + states.EXECUTOR.physicalAttempts,
            totalRemaining: Math.max(0, maximumTotal - states.SUPERVISOR.physicalAttempts - states.EXECUTOR.physicalAttempts),
            retries: 0, repairs: 0, concurrencyLimit: 1 },
          billing: 'UNKNOWN_POSSIBLE_FOR_ATTEMPTED_REQUESTS', crashDurability: 'BEST_EFFORT_FSYNC_NOT_CRASH_ATOMIC' }
        syncWrite('failure-report.json', report)
        finished = true
        return report
      } catch { failed = true; throw new Error('TRIAL_EVIDENCE_PERSISTENCE_FAILED') }
    },
  })
}
