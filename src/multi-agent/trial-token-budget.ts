import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { parseResponsesUsage, safeRawUsage } from '../real-agent/responses-usage.js'
import type { ProviderUsage } from '../types.js'
import type { TrialRole, TrialTask } from './real-model-coding-trial-v1.js'
import { parseTokenTrialGrant, verifyBudgetExtension, type ExtensibleLimits, type TokenTrialGrant } from './trial-token-contract.js'
import { inspectTrialResponseModel } from './trial-provider-endpoints.js'

export type BudgetRunStatus = 'RUNNING' | 'BUDGET_EXTENSION_REQUESTED' | 'PAUSED_AWAITING_HUMAN_APPROVAL' | 'RESUMING'
  | 'BLOCKED_AUTHORIZATION_EXPIRED' | 'BUDGET_EXTENSION_DENIED' | 'BLOCKED_UNSAFE_RESUME' | 'BUDGET_NOT_VERIFIED' | 'COMPLETED' | 'FAILED'
export type BudgetResumePoint = { attemptId: string; stage: string; sourceSha256: string; workspaceDigest: string;
  runtimeDigest: string; candidateSha256: string | null; checkpoint: string | null; validatorSourceSha256: string | null }
type RequestRecord = { requestId: string; taskId: string; runId: string; attemptId: string; role: TrialRole; model: string; provider: string;
  startedAt: string; endedAt?: string; durationMs?: number; reservedTokens: number; estimatedInputTokens: number; inputReservation: number;
  maxOutputTokens: number; dispatched: boolean; status: 'RESERVED' | 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT' | 'UNKNOWN' | 'NOT_SENT';
  usageStatus: 'PENDING' | 'REPORTED' | 'USAGE_UNKNOWN'; usage?: ProviderUsage; rawUsage?: unknown; rawUsageDigest?: string;
  evidenceRef: string; responseId?: string; responseSha256?: string; responseModel?: ReturnType<typeof inspectTrialResponseModel> }
export type BudgetOperation = { eventId: string; taskId: string; runId: string; attemptId: string; kind: 'TOOL' | 'VALIDATOR' | 'CHECKPOINT' | 'COORDINATOR';
  name: string; startedAt: string; endedAt?: string; durationMs?: number; status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'TIMED_OUT';
  trustedHostAuthorization: 'PENDING' | 'AUTHORIZED' | 'REJECTED' | 'NOT_APPLICABLE'; exitCode: number | null; evidenceRef: string; result?: unknown }
export type BudgetExtensionRequest = { requestId: string; taskId: string; runId: string; attemptId: string; reason: string;
  grantId: string; grantDigest: string; previousBudgetDigest: string; pauseDigest: string; expiresAt: string;
  currentLimits: ExtensibleLimits; requestedLimits: ExtensibleLimits; increments: ExtensibleLimits;
  usedTokens: number; reservedTokens: number; unknownTokens: number; remainingTokens: number;
  requests: Record<TrialRole, number>; activeExecutionDurationMs: number; humanApprovalWaitDurationMs: number; resumePoint: BudgetResumePoint }
type LedgerState = { protocol: 'formal-run-metrics-v2'; taskId: string; runId: string; grantId: string; grantDigest: string;
  status: BudgetRunStatus; startedAt: string; endedAt: string | null; limits: TokenTrialGrant['limits']; revision: number;
  activeExecutionDurationMs: number; humanApprovalWaitDurationMs: number; totalWallClockDurationMs: number;
  requests: RequestRecord[]; operations: BudgetOperation[]; warningKeys: string[]; extensionRequests: BudgetExtensionRequest[];
  approvals: string[]; denials: string[]; addedTokens: number; addedExecutionDurationMs: number; resumeCount: number;
  pending: BudgetExtensionRequest | null; resumePoint: BudgetResumePoint | null; firstError: { code: string; evidenceRef: string } | null;
  humanApprovalPhase: string | null;
  acceptance: { candidateVersion: string | null; candidateSha256: string | null; sourceSha256: string | null; validator: string; checkpoint: string; coordinator: string } }
export type TokenBudgetEvent = { sequence: number; at: string; kind: string; previousDigest: string; detail: unknown; state: LedgerState; digest: string }
export class TrialBudgetPause extends Error { constructor(readonly request: BudgetExtensionRequest) { super('TRIAL_BUDGET_EXTENSION_REQUIRED') } }
export const isTrialBudgetPause = (error: unknown): error is TrialBudgetPause => error instanceof TrialBudgetPause

/** Append + fsync precedes dispatch. Existing Run journals are never reset or reclaimed.
 * Restart requires renewed trusted capabilities; this is deliberately not a lock-stealing recovery path. */
export function createTokenBudgetJournal(file: string) {
  const descriptor = openSync(file, 'wx', 0o600)
  let closed = false
  return { append(event: TokenBudgetEvent) {
    if (closed) throw new Error('TRIAL_TOKEN_JOURNAL_CLOSED')
    const bytes = Buffer.from(JSON.stringify(event) + '\n')
    let written = 0
    while (written < bytes.length) {
      const count = writeSync(descriptor, bytes, written, bytes.length - written)
      if (count <= 0) throw new Error('TRIAL_TOKEN_JOURNAL_SHORT_WRITE')
      written += count
    }
    fsyncSync(descriptor)
  }, close() { if (!closed) { closed = true; closeSync(descriptor) } } }
}

/** One control-plane owner for the whole Run, including all Attempts and roles.
 * A synchronous durable mutation serializes reservations before any asynchronous send. */
export class TrialTokenBudget {
  readonly grant: TokenTrialGrant
  private state: LedgerState
  private lastMono: number
  private readonly ttlMono: number
  private readonly starts = new Map<string, number>()
  private previousDigest = '0'.repeat(64)
  private readonly now: () => number
  private readonly mono: () => number
  private poisoned = false
  constructor(private readonly options: { grant: TokenTrialGrant; task: TrialTask; append: (event: TokenBudgetEvent) => void;
    evidenceRef: string; clock?: { utc: () => number; monotonic: () => number } }) {
    this.now = options.clock?.utc ?? Date.now; this.mono = options.clock?.monotonic ?? (() => performance.now())
    const freeze = <T>(value: T): T => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }; return value }
    this.grant = freeze(parseTokenTrialGrant(options.grant, options.task, this.now()))
    this.lastMono = this.mono(); this.ttlMono = this.lastMono + Date.parse(this.grant.expiresAt) - this.now()
    this.state = { protocol: 'formal-run-metrics-v2', taskId: this.grant.taskId, runId: this.grant.runId, grantId: this.grant.grantId,
      grantDigest: sha256Canonical(this.grant), status: 'RUNNING', startedAt: this.utc(), endedAt: null, limits: structuredClone(this.grant.limits), revision: 0,
      activeExecutionDurationMs: 0, humanApprovalWaitDurationMs: 0, totalWallClockDurationMs: 0, requests: [], operations: [],
      warningKeys: [], extensionRequests: [], approvals: [], denials: [], addedTokens: 0, addedExecutionDurationMs: 0, resumeCount: 0,
      pending: null, resumePoint: null, firstError: null, humanApprovalPhase: null, acceptance: { candidateVersion: null, candidateSha256: null, sourceSha256: null,
        validator: 'NOT_VERIFIED', checkpoint: 'NOT_VERIFIED', coordinator: 'NOT_VERIFIED' } }
    this.commit('RUN_BUDGET_BOUND', { counting: 'LOCAL_UTF8_ESTIMATE_FULL_INPUT_RESERVATION_THEN_PROVIDER_USAGE', evidenceRef: options.evidenceRef })
  }
  private utc() { return new Date(this.now()).toISOString() }
  private tick() {
    const current = this.mono(), delta = Math.max(0, current - this.lastMono); this.lastMono = current
    if (!this.state.endedAt) {
      this.state.totalWallClockDurationMs += delta
      if (this.state.humanApprovalPhase || ['PAUSED_AWAITING_HUMAN_APPROVAL', 'BUDGET_EXTENSION_REQUESTED'].includes(this.state.status)) this.state.humanApprovalWaitDurationMs += delta
      else this.state.activeExecutionDurationMs += delta
    }
  }
  private commit(kind: string, detail: unknown = null) {
    if (this.poisoned) throw new Error('TRIAL_TOKEN_EVIDENCE_PERSISTENCE_FAILED')
    this.tick(); this.state.revision++
    const event = { sequence: this.state.revision, at: this.utc(), kind, previousDigest: this.previousDigest, detail, state: structuredClone(this.state) }
    const digest = sha256Canonical(event)
    try { this.options.append({ ...event, digest }); this.previousDigest = digest }
    catch { this.poisoned = true; this.state.status = 'BLOCKED_UNSAFE_RESUME'; throw new Error('TRIAL_TOKEN_EVIDENCE_PERSISTENCE_FAILED') }
  }
  private failure(code: string) {
    this.state.firstError ??= { code: /^[A-Z][A-Z0-9_:.-]{1,220}$/.test(code) ? code : 'TRIAL_RUN_FAILURE_DETAILS_REDACTED',
      evidenceRef: this.options.evidenceRef + '#event-' + (this.state.revision + 1) }
  }
  assertAuthorization(taskId = this.state.taskId, runId = this.state.runId) {
    this.tick()
    if (this.poisoned) throw new Error('TRIAL_TOKEN_EVIDENCE_PERSISTENCE_FAILED')
    if (taskId !== this.state.taskId || runId !== this.state.runId) throw new Error('TRIAL_TOKEN_CROSS_RUN_REJECTED')
    if (this.now() >= Date.parse(this.grant.expiresAt) || this.mono() >= this.ttlMono) {
      this.state.status = 'BLOCKED_AUTHORIZATION_EXPIRED'; this.failure('TRIAL_TOKEN_AUTHORIZATION_EXPIRED')
      this.commit('AUTHORIZATION_EXPIRED'); throw new Error('TRIAL_TOKEN_AUTHORIZATION_EXPIRED')
    }
  }
  private running() {
    this.assertAuthorization()
    if (this.state.status !== 'RUNNING' || this.state.humanApprovalPhase) throw new Error('TRIAL_TOKEN_RUN_NOT_RUNNING:' + this.state.status)
  }
  setResumePoint(point: BudgetResumePoint) {
    this.running()
    if (!point.attemptId || ![point.sourceSha256, point.workspaceDigest, point.runtimeDigest].every(value => /^[a-f0-9]{64}$/.test(value))) throw new Error('TRIAL_TOKEN_RESUME_POINT_REJECTED')
    this.state.resumePoint = structuredClone(point); this.commit('TRUSTED_RESUME_POINT')
  }
  private totals() {
    const known = this.state.requests.filter(item => item.usageStatus === 'REPORTED').reduce((sum, item) => sum + item.usage!.totalTokens, 0)
    const reserved = this.state.requests.filter(item => item.status === 'RESERVED').reduce((sum, item) => sum + item.reservedTokens, 0)
    const unknown = this.state.requests.filter(item => item.usageStatus === 'USAGE_UNKNOWN').reduce((sum, item) => sum + item.reservedTokens, 0)
    const counts = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => [role, this.state.requests.filter(item => item.role === role && item.status !== 'NOT_SENT').length])) as Record<TrialRole, number>
    return { known, reserved, unknown, counts, remaining: Math.max(0, this.state.limits.maxRunTokens - known - reserved - unknown) }
  }
  private warn() {
    const total = this.totals(), limits = this.state.limits
    const values = { tokens: (total.known + total.reserved + total.unknown) / limits.maxRunTokens,
      supervisor: total.counts.SUPERVISOR / limits.maxSupervisorRequests, executor: total.counts.EXECUTOR / limits.maxExecutorRequests,
      time: this.state.activeExecutionDurationMs / limits.maxRunDurationMs }
    for (const [dimension, value] of Object.entries(values)) {
      const key = dimension + ':' + sha256Canonical(limits)
      if (value >= limits.warningThreshold && !this.state.warningKeys.includes(key)) { this.state.warningKeys.push(key); this.commit('BUDGET_WARNING', { dimension, utilization: value }) }
    }
  }
  private pause(reason: string, increases: Partial<ExtensibleLimits>): never {
    const point = this.state.resumePoint, total = this.totals()
    if (!point || this.state.operations.some(item => item.status === 'RUNNING') || total.reserved || total.unknown) {
      this.block('TRIAL_TOKEN_UNSAFE_PAUSE_INFLIGHT_OR_UNKNOWN'); throw new Error('TRIAL_TOKEN_UNSAFE_PAUSE_INFLIGHT_OR_UNKNOWN')
    }
    const currentLimits = this.extensibleLimits(), requestedLimits = { ...currentLimits }
    const increments = { maxRunTokens: 0, maxSupervisorRequests: 0, maxExecutorRequests: 0, maxRunDurationMs: 0 }
    for (const key of Object.keys(increases) as (keyof ExtensibleLimits)[]) {
      increments[key] = Math.max(1, Math.ceil(increases[key]!)); requestedLimits[key] += increments[key]
      if (!Number.isSafeInteger(requestedLimits[key])) throw new Error('TRIAL_TOKEN_EXTENSION_OVERFLOW')
    }
    const request: BudgetExtensionRequest = { requestId: randomUUID(), taskId: this.state.taskId, runId: this.state.runId, attemptId: point.attemptId,
      grantId: this.grant.grantId, grantDigest: this.state.grantDigest, reason, currentLimits, requestedLimits, increments,
      previousBudgetDigest: sha256Canonical({ limits: currentLimits, requests: this.state.requests, approvals: this.state.approvals,
        operations: this.state.operations, activeExecutionDurationMs: this.state.activeExecutionDurationMs, revision: this.state.revision }),
      pauseDigest: sha256Canonical(point), expiresAt: this.grant.expiresAt, usedTokens: total.known, reservedTokens: total.reserved,
      unknownTokens: total.unknown, remainingTokens: total.remaining, requests: total.counts, resumePoint: structuredClone(point),
      activeExecutionDurationMs: this.state.activeExecutionDurationMs, humanApprovalWaitDurationMs: this.state.humanApprovalWaitDurationMs }
    this.state.pending = request; this.state.extensionRequests.push(request); this.state.status = 'BUDGET_EXTENSION_REQUESTED'
    this.commit('BUDGET_EXTENSION_REQUESTED', request); this.state.status = 'PAUSED_AWAITING_HUMAN_APPROVAL'; this.commit('RUN_PAUSED', request.requestId)
    throw new TrialBudgetPause(structuredClone(request))
  }
  private extensibleLimits(): ExtensibleLimits {
    const { maxRunTokens, maxSupervisorRequests, maxExecutorRequests, maxRunDurationMs } = this.state.limits
    return { maxRunTokens, maxSupervisorRequests, maxExecutorRequests, maxRunDurationMs }
  }
  ensureTime(durationMs: number) {
    this.running(); this.warn()
    const remaining = this.state.limits.maxRunDurationMs - this.state.activeExecutionDurationMs
    if (remaining < durationMs) this.pause('RUN_ACTIVE_TIME_BUDGET', { maxRunDurationMs: durationMs - remaining })
    if (this.absoluteRemainingMs() < durationMs) {
      this.block('TRIAL_TOKEN_ABSOLUTE_DEADLINE_REAUTHORIZATION_REQUIRED'); throw new Error('TRIAL_TOKEN_ABSOLUTE_DEADLINE_REAUTHORIZATION_REQUIRED')
    }
  }
  absoluteRemainingMs() { return Math.max(0, Math.min(Date.parse(this.grant.expiresAt) - this.now(), this.ttlMono - this.mono())) }
  remainingActiveMs() { this.tick(); return Math.max(0, this.state.limits.maxRunDurationMs - this.state.activeExecutionDurationMs) }
  assertExecutionDeadline() {
    this.assertAuthorization()
    if (this.remainingActiveMs() <= 0) { this.block('TRIAL_RUN_ACTIVE_DEADLINE_EXCEEDED'); throw new Error('TRIAL_RUN_ACTIVE_DEADLINE_EXCEEDED') }
  }
  reserve(role: TrialRole, requestId: string, attemptId: string, estimatedInputTokens: number) {
    this.running()
    if (this.state.requests.some(item => item.requestId === requestId)) throw new Error('TRIAL_TOKEN_REQUEST_REPLAY')
    const entry = this.grant.roles[role], limits = this.state.limits, total = this.totals()
    if (!requestId || !attemptId || !Number.isSafeInteger(estimatedInputTokens) || estimatedInputTokens < 0 || estimatedInputTokens > entry.maxInputTokens) {
      this.commit('REQUEST_REJECTED', { role, requestId, reason: 'INPUT_OR_CONTEXT_LIMIT' }); throw new Error('TRIAL_TOKEN_INPUT_LIMIT')
    }
    const reservedTokens = entry.maxInputTokens + entry.maxOutputTokens
    const increases: Partial<ExtensibleLimits> = {}
    if (total.counts[role] >= (role === 'SUPERVISOR' ? limits.maxSupervisorRequests : limits.maxExecutorRequests)) increases[role === 'SUPERVISOR' ? 'maxSupervisorRequests' : 'maxExecutorRequests'] = 1
    if (reservedTokens > total.remaining) increases.maxRunTokens = reservedTokens - total.remaining
    if (Object.keys(increases).length) this.pause('MODEL_REQUEST_BUDGET', increases)
    this.ensureTime(limits.maxModelRequestDurationMs)
    const value: RequestRecord = { requestId, taskId: this.state.taskId, runId: this.state.runId, attemptId, role, model: entry.model, provider: entry.providerId,
      startedAt: this.utc(), reservedTokens, estimatedInputTokens, inputReservation: entry.maxInputTokens, maxOutputTokens: entry.maxOutputTokens,
      dispatched: false, status: 'RESERVED', usageStatus: 'PENDING', evidenceRef: this.options.evidenceRef + '#event-' + (this.state.revision + 1) }
    this.starts.set(requestId, this.mono()); this.state.requests.push(value); this.commit('MODEL_BUDGET_RESERVED', { requestId }); this.warn()
    return { requestId, maxOutputTokens: entry.maxOutputTokens, timeoutMs: Math.min(limits.maxModelRequestDurationMs, this.remainingActiveMs(), this.absoluteRemainingMs()) }
  }
  dispatched(requestId: string, endpoint: string, body: string) {
    this.running(); this.assertExecutionDeadline()
    const record = this.request(requestId), entry = this.grant.roles[record.role], request = JSON.parse(body)
    if (record.status !== 'RESERVED' || record.dispatched || endpoint !== entry.endpoint || request.model !== entry.model
      || request.stream !== false || request.max_output_tokens !== record.maxOutputTokens || Buffer.byteLength(body) > entry.maxWireBytes
      || Buffer.byteLength(body) + 1024 > entry.maxInputTokens || (request.tools?.length ?? 0) !== 0) throw new Error('TRIAL_TOKEN_WIRE_SCOPE_REJECTED')
    record.dispatched = true; this.commit('MODEL_REQUEST_DISPATCHED', { requestId, wireBytes: Buffer.byteLength(body), requestDigest: sha256Canonical(request),
      ...(entry.responseContract && { endpoint, model: request.model, maxOutputTokens: request.max_output_tokens, responseContract: entry.responseContract }) })
  }
  private request(requestId: string) {
    const record = this.state.requests.find(item => item.requestId === requestId)
    if (!record) throw new Error('TRIAL_TOKEN_RESERVATION_REQUIRED')
    return record
  }
  settle(requestId: string, raw: unknown, response: { model: unknown; id?: string; sha256: string }) {
    const record = this.request(requestId)
    if (record.status !== 'RESERVED' || !record.dispatched) throw new Error('TRIAL_TOKEN_SETTLEMENT_REPLAY')
    record.rawUsage = safeRawUsage(raw); record.rawUsageDigest = sha256Canonical(raw ?? null)
    record.responseSha256 = response.sha256; record.responseId = response.id
    const role = this.grant.roles[record.role]
    const identity = inspectTrialResponseModel(record.model, response.model, role.responseContract)
    record.responseModel = identity
    const identityError = identity.binding === 'UNVERIFIED' ? 'TRIAL_RESPONSE_MODEL_MISMATCH'
      : role.responseContract && (typeof response.id !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(response.id))
        ? 'TRIAL_TOKEN_RESPONSE_ID_REQUIRED' : undefined
    const usage = parseResponsesUsage(raw, role.usageFormat)
    if (!usage) {
      const code = identityError ?? 'TRIAL_TOKEN_USAGE_UNKNOWN'
      this.uncertain(requestId, 'UNKNOWN', code); throw new Error(code)
    }
    record.usage = usage; record.usageStatus = 'REPORTED'; record.status = 'SUCCEEDED'; this.endRequest(record)
    if (identityError) { this.uncertain(requestId, 'FAILED', identityError); throw new Error(identityError) }
    const totals = this.totals()
    const runLimitExceeded = totals.known + totals.reserved + totals.unknown > this.state.limits.maxRunTokens
    const reservationExceeded = usage.inputTokens > record.inputReservation || usage.outputTokens > record.maxOutputTokens
    const estimateExceeded = usage.inputTokens > record.estimatedInputTokens
    if (this.grant.limits.usageOverrunPolicy === 'WARN_AND_CONTINUE') {
      if (reservationExceeded || estimateExceeded) {
        this.state.warningKeys.push('usage:' + requestId)
        this.commit('MODEL_USAGE_OVERRUN_WARNING', { requestId, reservationExceeded, estimateExceeded })
      }
      if (runLimitExceeded) {
        this.state.status = 'BUDGET_NOT_VERIFIED'; this.failure('TRIAL_TOKEN_RUN_LIMIT_EXCEEDED')
        this.commit('TOKEN_RUN_LIMIT_EXCEEDED', { requestId }); throw new Error('TRIAL_TOKEN_RUN_LIMIT_EXCEEDED')
      }
      if (!reservationExceeded && !estimateExceeded) this.commit('MODEL_USAGE_SETTLED', { requestId })
      this.warn()
      return usage
    }
    const overflow = reservationExceeded || runLimitExceeded
    if (overflow || estimateExceeded) { this.state.status = 'BUDGET_NOT_VERIFIED'; this.failure(overflow ? 'TRIAL_TOKEN_USAGE_EXCEEDS_RESERVATION' : 'TRIAL_TOKEN_USAGE_EXCEEDS_ESTIMATE') }
    this.commit(overflow ? 'TOKEN_RESERVATION_EXCEEDED' : estimateExceeded ? 'TOKEN_ESTIMATE_EXCEEDED' : 'MODEL_USAGE_SETTLED', { requestId }); this.warn()
    if (overflow) throw new Error('TRIAL_TOKEN_USAGE_EXCEEDS_RESERVATION')
    if (estimateExceeded) throw new Error('TRIAL_TOKEN_USAGE_EXCEEDS_ESTIMATE')
    return usage
  }
  private endRequest(record: RequestRecord) { record.endedAt = this.utc(); record.durationMs = Math.max(0, this.mono() - this.starts.get(record.requestId)!); this.starts.delete(record.requestId) }
  uncertain(requestId: string, status: 'UNKNOWN' | 'FAILED' | 'TIMED_OUT', code: string) {
    const record = this.request(requestId)
    if (record.usageStatus === 'REPORTED' && record.status === 'SUCCEEDED') { record.status = status === 'UNKNOWN' ? 'FAILED' : status; this.failure(code); this.state.status = 'BUDGET_NOT_VERIFIED'; this.commit('MODEL_RESPONSE_REJECTED', { requestId, code }); return }
    if (record.status !== 'RESERVED') return
    record.status = record.dispatched ? status : 'NOT_SENT'; record.usageStatus = record.dispatched ? 'USAGE_UNKNOWN' : 'PENDING'
    this.endRequest(record); this.failure(code); this.state.status = 'BUDGET_NOT_VERIFIED'
    this.commit(record.dispatched ? 'USAGE_UNKNOWN' : 'REQUEST_NOT_SENT', { requestId, code, reservationRetained: record.dispatched })
  }
  applyExtension(value: unknown, currentPoint: BudgetResumePoint) {
    this.assertAuthorization()
    const pending = this.state.pending
    if (this.state.status !== 'PAUSED_AWAITING_HUMAN_APPROVAL' || !pending) throw new Error('TRIAL_TOKEN_EXTENSION_REPLAY')
    const approval = verifyBudgetExtension(value, this.grant, this.now())
    if (this.state.approvals.includes(approval.approvalId) || this.state.denials.includes(approval.approvalId)
      || approval.requestId !== pending.requestId || approval.attemptId !== pending.attemptId
      || approval.previousBudgetDigest !== pending.previousBudgetDigest || approval.pauseDigest !== pending.pauseDigest) throw new Error('TRIAL_TOKEN_EXTENSION_REPLAY_OR_BINDING')
    if (sha256Canonical(currentPoint) !== pending.pauseDigest || this.totals().unknown || this.totals().reserved
      || this.state.operations.some(item => item.status === 'RUNNING')) { this.block('TRIAL_TOKEN_RESUME_BINDING_CHANGED'); throw new Error('TRIAL_TOKEN_RESUME_BINDING_CHANGED') }
    if (approval.decision === 'DENY') { this.state.denials.push(approval.approvalId); this.state.status = 'BUDGET_EXTENSION_DENIED'; this.state.pending = null; this.commit('BUDGET_EXTENSION_DENIED'); return }
    let increased = false
    for (const key of Object.keys(pending.currentLimits) as (keyof ExtensibleLimits)[]) {
      if (approval.limits[key] < pending.currentLimits[key]) throw new Error('TRIAL_TOKEN_EXTENSION_LIMIT_REJECTED')
      increased ||= approval.limits[key] > pending.currentLimits[key]
    }
    if (!increased) throw new Error('TRIAL_TOKEN_EXTENSION_EMPTY')
    this.state.addedTokens += approval.limits.maxRunTokens - this.state.limits.maxRunTokens
    this.state.addedExecutionDurationMs += approval.limits.maxRunDurationMs - this.state.limits.maxRunDurationMs
    Object.assign(this.state.limits, approval.limits); this.state.approvals.push(approval.approvalId); this.state.pending = null
    this.state.status = 'RESUMING'; this.commit('BUDGET_EXTENSION_APPROVED', approval)
    this.state.resumeCount++; this.state.status = 'RUNNING'; this.commit('RUN_RESUMED', currentPoint)
  }
  block(code: string) { this.tick(); this.failure(code); this.state.status = 'BLOCKED_UNSAFE_RESUME'; this.commit('RUN_BLOCKED', { code }) }
  denyByTrustedOperator() {
    this.assertAuthorization()
    if (!this.state.pending || this.state.status !== 'PAUSED_AWAITING_HUMAN_APPROVAL') throw new Error('TRIAL_TOKEN_EXTENSION_REPLAY')
    this.state.denials.push(this.state.pending.requestId); this.state.pending = null; this.state.status = 'BUDGET_EXTENSION_DENIED'; this.commit('BUDGET_EXTENSION_DENIED')
  }
  beginHumanApproval(phase: string) { this.running(); this.tick(); this.state.humanApprovalPhase = phase; this.commit('HUMAN_APPROVAL_WAIT_STARTED', { phase }) }
  endHumanApproval() { this.tick(); this.state.humanApprovalPhase = null; this.commit('HUMAN_APPROVAL_WAIT_ENDED') }
  beginOperation(kind: BudgetOperation['kind'], name: string, attemptId: string, timeoutMs: number) {
    this.ensureTime(timeoutMs)
    const eventId = randomUUID(), item: BudgetOperation = { eventId, taskId: this.state.taskId, runId: this.state.runId, attemptId, kind, name,
      startedAt: this.utc(), status: 'RUNNING', trustedHostAuthorization: kind === 'TOOL' ? 'PENDING' : 'NOT_APPLICABLE', exitCode: null,
      evidenceRef: this.options.evidenceRef + '#event-' + (this.state.revision + 1) }
    this.state.operations.push(item); this.starts.set(eventId, this.mono()); this.commit('OPERATION_STARTED', { eventId, kind, name }); return eventId
  }
  endOperation(eventId: string, result: Pick<BudgetOperation, 'status' | 'exitCode' | 'trustedHostAuthorization'> & { result?: unknown }, code?: string) {
    const item = this.state.operations.find(item => item.eventId === eventId)
    if (!item || item.status !== 'RUNNING' || result.status === 'RUNNING') throw new Error('TRIAL_TOKEN_TOOL_EVENT_REPLAY')
    Object.assign(item, result, { endedAt: this.utc(), durationMs: Math.max(0, this.mono() - this.starts.get(eventId)!) }); this.starts.delete(eventId)
    if (code) this.failure(code); this.commit('OPERATION_ENDED', { eventId })
  }
  recordAcceptance(value: Partial<LedgerState['acceptance']>) { this.running(); Object.assign(this.state.acceptance, value); this.commit('TRUSTED_ACCEPTANCE_OBSERVED') }
  finish(success: boolean, code?: string) {
    this.tick()
    if (this.state.status === 'PAUSED_AWAITING_HUMAN_APPROVAL') return
    if (this.state.status === 'RUNNING' && this.absoluteRemainingMs() <= 0) {
      this.state.status = 'BLOCKED_AUTHORIZATION_EXPIRED'; this.failure('TRIAL_TOKEN_AUTHORIZATION_EXPIRED')
    } else if (this.state.status === 'RUNNING' && this.state.activeExecutionDurationMs >= this.state.limits.maxRunDurationMs) {
      this.state.status = 'BLOCKED_UNSAFE_RESUME'; this.failure('TRIAL_RUN_ACTIVE_DEADLINE_EXCEEDED')
    }
    const a = this.state.acceptance
    if (success && (this.state.status !== 'RUNNING' || this.totals().unknown || this.totals().reserved
      || this.state.operations.some(item => item.status === 'RUNNING') || a.validator !== 'ACCEPTED'
      || a.checkpoint !== 'ACCEPTED' || a.coordinator !== 'TASK_COMPLETED' || !a.sourceSha256 || a.sourceSha256 !== a.candidateSha256)) {
      success = false; code = 'TRIAL_TOKEN_TRUSTED_COMPLETION_MISSING'
    }
    if (code) this.failure(code)
    if (this.state.status === 'RUNNING') this.state.status = success ? 'COMPLETED' : 'FAILED'
    this.state.endedAt ??= this.utc(); this.commit('RUN_TERMINATED', { success })
  }
  snapshot() {
    this.tick(); const totals = this.totals()
    const roles = Object.fromEntries((['SUPERVISOR', 'EXECUTOR'] as const).map(role => {
      const items = this.state.requests.filter(item => item.role === role), settled = items.filter(item => item.usageStatus === 'REPORTED')
      const partial = items.some(item => item.usageStatus === 'USAGE_UNKNOWN' || item.status === 'RESERVED')
      return [role, { model: this.grant.roles[role].model, provider: this.grant.roles[role].providerId, requests: totals.counts[role],
        physicalSends: items.filter(item => item.dispatched).length, actualKnownTokens: settled.reduce((sum, item) => sum + item.usage!.totalTokens, 0),
        inputTokens: partial ? null : settled.reduce((sum, item) => sum + item.usage!.inputTokens, 0),
        outputTokens: partial ? null : settled.reduce((sum, item) => sum + item.usage!.outputTokens, 0), totalTokens: partial ? null : settled.reduce((sum, item) => sum + item.usage!.totalTokens, 0),
        unknownRequests: items.filter(item => item.usageStatus === 'USAGE_UNKNOWN').length,
        pendingRequests: items.filter(item => item.status === 'RESERVED').length,
        accounting: items.some(item => item.usageStatus === 'USAGE_UNKNOWN' || item.status === 'RESERVED') ? 'PARTIAL_KNOWN_USAGE_ONLY' : 'REPORTED_USAGE',
        durationMs: items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0), failures: items.filter(item => ['FAILED', 'TIMED_OUT', 'UNKNOWN'].includes(item.status)).length }]
    }))
    const tools = this.state.operations.filter(item => item.kind === 'TOOL')
    return structuredClone({ ...this.state, roles, actualTokens: totals.known, reservedTokens: totals.reserved, unknownReservedTokens: totals.unknown,
      totalTokens: totals.unknown || totals.reserved ? null : totals.known, remainingTokens: totals.remaining,
      tokenUtilization: (totals.known + totals.reserved + totals.unknown) / this.state.limits.maxRunTokens,
      timeUtilization: this.state.activeExecutionDurationMs / this.state.limits.maxRunDurationMs,
      budgetVerified: !this.poisoned && !totals.unknown && !totals.reserved && this.state.status !== 'BUDGET_NOT_VERIFIED'
        && totals.known <= this.state.limits.maxRunTokens && (this.grant.limits.usageOverrunPolicy === 'WARN_AND_CONTINUE'
          || !this.state.requests.some(item => item.usage && (item.usage.inputTokens > item.inputReservation
            || item.usage.inputTokens > item.estimatedInputTokens || item.usage.outputTokens > item.maxOutputTokens))),
      awaitingHuman: !!this.state.humanApprovalPhase || this.state.status === 'PAUSED_AWAITING_HUMAN_APPROVAL', warnings: this.state.warningKeys.length,
      tools: { calls: tools.length, succeeded: tools.filter(item => item.status === 'SUCCEEDED').length,
        failed: tools.filter(item => item.status === 'FAILED').length, timedOut: tools.filter(item => item.status === 'TIMED_OUT').length,
        durationMs: tools.reduce((sum, item) => sum + (item.durationMs ?? 0), 0) }, evidenceRef: this.options.evidenceRef })
  }
}
export type TrialRunMetrics = ReturnType<TrialTokenBudget['snapshot']>

/** Inspection only: a hash chain is not a new Windows identity, Grant or Checkpoint capability. */
export function inspectTokenBudgetJournal(text: string, taskId: string, runId: string) {
  if (Buffer.byteLength(text) > 32 * 1024 * 1024 || !text.endsWith('\n')) throw new Error('TRIAL_TOKEN_JOURNAL_PARTIAL_OR_TOO_LARGE')
  const lines = text.trim().split('\n')
  let previous = '0'.repeat(64), state: LedgerState | undefined
  for (const [index, line] of lines.entries()) {
    const event = JSON.parse(line) as TokenBudgetEvent, { digest, ...payload } = event
    if (event.sequence !== index + 1 || event.previousDigest !== previous || sha256Canonical(payload) !== digest
      || event.state?.protocol !== 'formal-run-metrics-v2' || event.state.taskId !== taskId || event.state.runId !== runId
      || !Array.isArray(event.state.requests) || !Array.isArray(event.state.operations)
      || [...event.state.requests, ...event.state.operations].some(item => item.taskId !== taskId || item.runId !== runId)) throw new Error('TRIAL_TOKEN_JOURNAL_INTEGRITY_REJECTED')
    previous = digest; state = event.state
  }
  if (!state) throw new Error('TRIAL_TOKEN_JOURNAL_EMPTY')
  return { integrity: 'HASH_CHAIN_ONLY_NOT_AUTHORIZATION' as const, resume: 'BLOCKED_TRUSTED_CAPABILITIES_REQUIRED' as const,
    clockGap: 'NOT_VERIFIED_AFTER_PROCESS_EXIT' as const, uncertainRequests: state.requests.filter(item => item.status === 'RESERVED' || item.usageStatus === 'USAGE_UNKNOWN').map(item => item.requestId),
    state, lastEventDigest: previous }
}
