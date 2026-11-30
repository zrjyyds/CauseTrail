import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { TaskDetail, EvidenceView } from './contracts.js'

const count = z.number().nonnegative().finite()
const integer = count.int().max(Number.MAX_SAFE_INTEGER)
const code = z.string().regex(/^[A-Za-z0-9_.:/ -]{1,220}$/)
const reference = z.string().min(1).max(1024).regex(/^[^\u0000-\u001f\u007f]+$/)
const usage = z.object({ inputTokens: integer, outputTokens: integer, totalTokens: integer })
const request = z.object({ taskId: code, runId: code, requestId: code, role: z.enum(['SUPERVISOR', 'EXECUTOR']), model: code, provider: code,
  dispatched: z.boolean(), status: z.enum(['RESERVED', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'UNKNOWN', 'NOT_SENT']),
  usageStatus: z.enum(['PENDING', 'REPORTED', 'USAGE_UNKNOWN']), reservedTokens: integer.positive(), estimatedInputTokens: integer,
  usage: usage.optional(), durationMs: count.optional() })
const operation = z.object({ taskId: code, runId: code, eventId: code, kind: z.enum(['TOOL', 'VALIDATOR', 'CHECKPOINT', 'COORDINATOR']),
  status: z.enum(['RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT']), durationMs: count.optional(), trustedHostAuthorization: code })
const schema = z.object({ protocol: z.literal('formal-live-run-report-v2'), taskId: code, runId: z.string().regex(/^[a-f0-9]{32}$/),
  controllerStatus: code, resourcesClosed: z.boolean(), formalAcceptance: z.literal('NOT_VERIFIED'), metrics: z.object({
    protocol: z.literal('formal-run-metrics-v2'), taskId: code, runId: code, status: code, startedAt: z.string().datetime(), endedAt: z.string().datetime().nullable(),
    requests: z.array(request).max(2048), operations: z.array(operation).max(8192),
    activeExecutionDurationMs: count, humanApprovalWaitDurationMs: count, totalWallClockDurationMs: count,
    limits: z.object({ maxRunTokens: integer.positive(), maxRunDurationMs: integer.positive() }),
    extensionRequests: z.array(z.unknown()).max(2048), approvals: z.array(code).max(2048), denials: z.array(code).max(2048),
    warningKeys: z.array(code).max(8192), addedTokens: integer, addedExecutionDurationMs: integer, resumeCount: integer,
    humanApprovalPhase: code.nullable(),
    resumePoint: z.object({ stage: code, attemptId: code, checkpoint: code.nullable(), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/) }).nullable(),
    acceptance: z.object({ candidateVersion: code.nullable(), candidateSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
      validator: code, checkpoint: code, coordinator: code }), firstError: z.object({ code, evidenceRef: reference }).nullable(), evidenceRef: reference,
  }) })

/** Read-only projection: recompute totals from bound events; never promote a report to formal acceptance. */
export function projectFormalRunReport(value: unknown, sourceReference: string): TaskDetail {
  const report = schema.parse(value), m = report.metrics
  if (m.taskId !== report.taskId || m.runId !== report.runId || [...m.requests, ...m.operations].some(item => item.taskId !== m.taskId || item.runId !== m.runId)
    || new Set(m.requests.map(item => item.requestId)).size !== m.requests.length
    || new Set(m.operations.map(item => item.eventId)).size !== m.operations.length) throw new Error('FORMAL_METRICS_BINDING_REJECTED')
  for (const item of m.requests) if ((item.usageStatus === 'REPORTED') !== !!item.usage || (item.usage && item.usage.totalTokens !== item.usage.inputTokens + item.usage.outputTokens)
    || (item.status === 'SUCCEEDED' && item.usageStatus !== 'REPORTED')
    || (item.dispatched && item.status !== 'RESERVED' && item.usageStatus === 'PENDING')) throw new Error('FORMAL_METRICS_USAGE_REJECTED')
  const actual = m.requests.reduce((sum, item) => sum + (item.usage?.totalTokens ?? 0), 0)
  const reserved = m.requests.filter(item => item.status === 'RESERVED').reduce((sum, item) => sum + item.reservedTokens, 0)
  const unknown = m.requests.filter(item => item.usageStatus === 'USAGE_UNKNOWN').reduce((sum, item) => sum + item.reservedTokens, 0)
  const tools = m.operations.filter(item => item.kind === 'TOOL')
  const evidence: EvidenceView[] = []
  const add = (id: string, label: string, fields: EvidenceView['fields']) => evidence.push({ id, label, fields, sourceReference, level: 'RAW_RECORD' })
  add('run-budget', 'Run · Token 与时间预算（报告投影，未重新验收）', { taskId: m.taskId, runId: m.runId, status: m.status,
    actualTokens: actual, totalTokens: unknown || reserved ? null : actual, reservedTokens: reserved, unknownReservedTokens: unknown,
    localEstimatedInputTokens: m.requests.reduce((sum, item) => sum + item.estimatedInputTokens, 0),
    maxRunTokens: m.limits.maxRunTokens, remainingTokens: Math.max(0, m.limits.maxRunTokens - actual - reserved - unknown),
    tokenUtilization: (actual + reserved + unknown) / m.limits.maxRunTokens, activeExecutionDurationMs: m.activeExecutionDurationMs,
    humanApprovalWaitDurationMs: m.humanApprovalWaitDurationMs, totalWallClockDurationMs: m.totalWallClockDurationMs,
    timeUtilization: m.activeExecutionDurationMs / m.limits.maxRunDurationMs, physicalRequests: m.requests.filter(item => item.dispatched).length,
    toolCalls: tools.length, toolSuccesses: tools.filter(item => item.status === 'SUCCEEDED' && item.trustedHostAuthorization === 'AUTHORIZED').length,
    toolFailures: tools.filter(item => item.status === 'FAILED').length, toolTimeouts: tools.filter(item => item.status === 'TIMED_OUT').length,
    toolDurationMs: tools.reduce((sum, item) => sum + (item.durationMs ?? 0), 0), counting: 'PROVIDER_REPORTED_PLUS_LOCAL_RESERVATIONS_UNKNOWN_SEPARATE' })
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const items = m.requests.filter(item => item.role === role)
    const partial = items.some(item => item.usageStatus === 'USAGE_UNKNOWN' || item.status === 'RESERVED')
    add('role-' + role, role, { model: items[0]?.model ?? 'NOT_STARTED', provider: items[0]?.provider ?? 'NOT_STARTED',
      requests: items.filter(item => item.status !== 'NOT_SENT').length, physicalRequests: items.filter(item => item.dispatched).length,
      inputTokens: partial ? null : items.reduce((sum, item) => sum + (item.usage?.inputTokens ?? 0), 0),
      outputTokens: partial ? null : items.reduce((sum, item) => sum + (item.usage?.outputTokens ?? 0), 0),
      localEstimatedInputTokens: items.reduce((sum, item) => sum + item.estimatedInputTokens, 0),
      actualKnownTokens: items.reduce((sum, item) => sum + (item.usage?.totalTokens ?? 0), 0),
      totalTokens: partial ? null : items.reduce((sum, item) => sum + (item.usage?.totalTokens ?? 0), 0),
      unknownRequests: items.filter(item => item.usageStatus === 'USAGE_UNKNOWN').length,
      durationMs: items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0), failures: items.filter(item => ['FAILED', 'TIMED_OUT', 'UNKNOWN'].includes(item.status)).length })
  }
  add('budget-extensions', '人工预算追加与可信恢复', { warningCount: m.warningKeys.length, extensionRequests: m.extensionRequests.length,
    approved: m.approvals.length, denied: m.denials.length, addedTokens: m.addedTokens, addedExecutionDurationMs: m.addedExecutionDurationMs,
    awaitingHuman: !!m.humanApprovalPhase || m.status === 'PAUSED_AWAITING_HUMAN_APPROVAL', resumeCount: m.resumeCount,
    latestResumeStage: m.resumePoint?.stage ?? null, latestResumeAttempt: m.resumePoint?.attemptId ?? null,
    latestTrustedCheckpoint: m.resumePoint?.checkpoint ?? null, resumeSourceSha256: m.resumePoint?.sourceSha256 ?? null,
    ...m.acceptance, firstError: m.firstError?.code ?? null, evidenceChain: m.firstError?.evidenceRef ?? m.evidenceRef, formalAcceptance: 'NOT_VERIFIED' })
  return { summary: { id: createHash('sha256').update(m.taskId + ':' + m.runId).digest('hex').slice(0, 24), taskId: m.taskId, runId: m.runId,
    taskName: 'Formal LIVE · Run 指标', objective: '同一 Task/Run 的 Token、时间、工具与独立验收记录', executionMode: 'FORMAL_LIVE_RECORDED',
    status: m.status === 'FAILED' ? 'FAILED' : m.status === 'COMPLETED' && report.resourcesClosed ? 'NOT_VERIFIED' : 'BLOCKED',
    startedAt: m.startedAt, endedAt: m.endedAt, evidenceStatus: 'RAW_RECORD', models: (['SUPERVISOR', 'EXECUTOR'] as const).flatMap(role => {
      const item = m.requests.find(item => item.role === role); return item ? [{ role, model: item.model, provider: item.provider }] : [] }) },
    events: [], findings: [], evidence }
}
