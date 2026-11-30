import { createHash } from 'node:crypto'
import type { EvidenceView, ObservedEvent, TaskDetail } from './contracts.js'
import { stages } from './contracts.js'
import { diagnoseTask } from './diagnostics.js'
import type { HistoryStore } from './history-store.js'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
const safeId = (value: unknown) => typeof value === 'string' && /^[\w.:-]{1,180}$/.test(value)
  && !/bearer|password|secret|api.?key|token|\bsk-|ghp_|eyJ/i.test(value) ? value : 'NOT_VERIFIED'
const integer = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
const date = (value: unknown) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null
const failureCodes = new Set(['RESPONSES_OUTPUT_INVALID', 'RESPONSES_FINAL_REJECTED', 'RESPONSES_STREAM_FAILED', 'RESPONSES_ID_MODEL_INVALID', 'RESPONSES_USAGE_INVALID', 'RESPONSES_DELTA_MISMATCH', 'RESPONSES_TERMINAL_MISSING'])
const eventTypes = new Set(['OTHER', 'response.created', 'response.output_text.delta', 'response.output_text.done', 'response.output_item.done', 'response.output_item.added', 'response.completed', 'response.failed', 'response.incomplete', 'VALID_TEXT_DELTA'])

export async function loadStreamingHistory(store: HistoryStore, directory: string): Promise<TaskDetail> {
  if (!/^causetrail-first-streaming-failure-[a-f0-9]{32}$/.test(directory)) throw new Error('CASE_DIRECTORY_REJECTED')
  const prefix = `${directory}/incident-snapshot`
  const summary = await store.read(store.outputsRoot, `${prefix}/summary.json`)
  const taskId = safeId(summary.taskId), runId = safeId(summary.runId)
  const id = createHash('sha256').update(directory).digest('hex').slice(0, 24)
  const requests = object(summary.requests)
  const evidence: EvidenceView[] = []
  const observations: ObservedEvent[] = []
  let bound = taskId !== 'NOT_VERIFIED' && runId !== 'NOT_VERIFIED'
  const models: TaskDetail['summary']['models'] = []
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const lower = role.toLowerCase()
    let result: RecordValue = {}
    try { result = await store.read(store.outputsRoot, `${prefix}/${lower}-result.json`) } catch {}
    const requestId = safeId(requests[role])
    const resultAvailable = Object.keys(result).length > 0
    const resultBound = resultAvailable && result.taskId === taskId && result.runId === runId && result.role === role && result.requestId === requestId && requestId !== 'NOT_VERIFIED'
    if (resultAvailable && !resultBound) bound = false
    let journal: RecordValue[] = [], journalAvailable = false
    try {
      const lines = (await store.readText(store.outputsRoot, `${prefix}/${lower}-events.jsonl`)).trim().split('\n')
      if (lines.length > 4096) throw new Error('CASE_EVENT_LIMIT')
      journal = lines.map(line => object(JSON.parse(line)))
      journalAvailable = journal.length > 0
      if (journal.some(row => row.taskId !== taskId || row.runId !== runId || row.requestId !== requestId || row.role !== role)) bound = false
    } catch {}
    const source = `${prefix}/${lower}-events.jsonl`
    for (const [index, row] of journal.entries()) {
      if (row.taskId !== taskId || row.runId !== runId || row.requestId !== requestId || row.role !== role) continue
      const phase = ['request_started', 'physical_dispatch_attempted', 'http_headers', 'protocol_event', 'display_failed', 'request_failed', 'trusted_model_response_validated'].includes(String(row.phase)) ? String(row.phase) : null
      if (!phase) continue
      const error = row.code ?? row.firstError
      observations.push({ eventId: `${lower}-${index + 1}`, taskId, runId, requestId: requestId === 'NOT_VERIFIED' ? null : requestId,
        component: role, phase, eventType: eventTypes.has(String(row.type)) ? String(row.type) : null,
        code: failureCodes.has(String(error)) ? String(error) : null, timestamp: date(row.timestamp), ordinal: index + 1, evidenceReference: `${lower}-journal` })
    }
    const usage = object(result.usage)
    const expectedModel = role === 'SUPERVISOR' ? 'gpt-6.1-sol' : 'deepseek-v4-pro-0813'
    const expectedProvider = role === 'SUPERVISOR' ? 'Yunbay' : 'codex2api'
    const model = result.model === expectedModel ? expectedModel : 'NOT_VERIFIED'
    const provider = result.provider === expectedProvider ? expectedProvider : 'NOT_VERIFIED'
    const count = (type: string) => journalAvailable ? journal.filter(row => row.phase === 'protocol_event' && row.type === type).length : null
    const terminal = journal.find(row => row.type === 'TERMINAL_RESPONSE_STRUCTURE')
    const structure = object(terminal?.terminalStructure)
    const shape = ['MISSING', 'NULL', 'ARRAY', 'OBJECT', 'STRING', 'NUMBER', 'BOOLEAN', 'OTHER'].includes(String(structure.outputShape)) ? String(structure.outputShape) : 'NOT_VERIFIED'
    const status = ['FAILED', 'PASS_STREAMING_COMPATIBILITY_ONLY'].includes(String(result.status)) ? String(result.status) : 'NOT_VERIFIED'
    const error = failureCodes.has(String(result.firstError)) ? String(result.firstError) : 'NOT_VERIFIED'
    evidence.push({ id: `${lower}-stream`, label: `${role} · 原始角色结果安全投影`, sourceReference: `${prefix}/${lower}-result.json`, level: 'RAW_RECORD', fields: {
      taskId, runId, requestId, resultAvailable, resultBound, journalAvailable, model, provider, status,
      originalTaskId: safeId(result.taskId), originalRunId: safeId(result.runId), originalRequestId: safeId(result.requestId),
      httpStatus: integer(result.httpStatus), sseContentType: typeof result.contentType === 'string' ? result.contentType === 'text/event-stream' : null,
      physicalRequests: integer(result.physicalRequests), firstError: error, completedCount: count('response.completed'), deltaCount: count('VALID_TEXT_DELTA'),
      outputItemDone: count('response.output_item.done'), outputTextDone: count('response.output_text.done'), outputItemAdded: 'NOT_VERIFIED: old allowlist mapped unrecognized events to OTHER',
      outputShape: shape, outputCount: integer(structure.outputCount), responseId: 'NOT_VERIFIED', nodeExitCode: null,
      inputTokens: integer(usage.input_tokens), outputTokens: integer(usage.output_tokens), totalTokens: integer(usage.total_tokens),
      deltaConsistency: result.deltaConsistency === 'VALIDATED_OBSERVED_PARTS_ONLY' ? result.deltaConsistency : 'NOT_VERIFIED',
    } })
    evidence.push({ id: `${lower}-journal`, label: `${role} · 首次事件快照`, sourceReference: source, level: 'RAW_RECORD', fields: {
      taskId, runId, requestId, available: journalAvailable, lines: journalAvailable ? journal.length : null, rawTextExposed: false,
    } })
    models.push({ role, model, provider })
  }
  evidence.unshift({ id: 'stream-summary', label: '首次运行汇总（不是事后根因标签）', sourceReference: `${prefix}/summary.json`, level: 'RAW_RECORD', fields: {
    taskId, runId, identityBound: bound, originalSummaryStatus: summary.status === 'FAILED' ? 'FAILED' : 'NOT_VERIFIED',
    physicalRequests: integer(summary.physicalRequests), toolsExecuted: integer(summary.toolsExecuted), codingTaskCompleted: summary.codingTaskCompleted === false ? false : null,
    originalNodeExitCode: null, authorizationReusable: false,
  } })
  const supervisor = evidence.find(item => item.id === 'supervisor-stream')!, executor = evidence.find(item => item.id === 'executor-stream')!
  const times = observations.map(item => item.timestamp).filter((value): value is string => value !== null).sort()
  const detail: TaskDetail = { summary: { id, taskId, runId, taskName: '真实 Streaming · Supervisor终态拒绝', objective: '仅协议兼容性验收；非Coding任务完成',
    executionMode: summary.mode === 'LIVE' ? 'LIVE_TEST_ONLY' : 'UNKNOWN', status: bound && supervisor.fields.status === 'FAILED' ? 'FAILED' : 'NOT_VERIFIED',
    startedAt: times[0] ?? null, endedAt: times.at(-1) ?? null, evidenceStatus: 'RAW_RECORD', models }, evidence, findings: [],
    events: stages.map((stage, index) => ({ eventId: `${id}-${index}`, taskId, runId, stage, eventType: 'ARCHIVED_STREAMING_OBSERVATION', timestamp: null,
      status: !bound ? 'NOT_VERIFIED' : index === 0 ? supervisor.fields.status === 'FAILED' ? 'FAILED' : 'NOT_VERIFIED' : index === 1 ? executor.fields.status === 'PASS_STREAMING_COMPATIBILITY_ONLY' ? 'PASS' : 'NOT_VERIFIED' : 'NOT_APPLICABLE',
      parentEventId: null, sourceReference: `${prefix}/summary.json`, evidenceReference: 'stream-summary',
      failureCode: bound && index === 0 && supervisor.fields.firstError === 'RESPONSES_OUTPUT_INVALID' ? 'RESPONSES_OUTPUT_INVALID' : null, evidenceLevel: 'RAW_RECORD' })) }
  detail.diagnostic = diagnoseTask(detail, 'RESPONSES_SSE', observations)
  return detail
}
