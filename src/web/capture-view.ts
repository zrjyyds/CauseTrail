import { createHash } from 'node:crypto'
import { captureEventSchema, captureExitSchema, captureManifestSchema, failureSnapshotSchema, type FailureSnapshot } from './capture-records.js'
import { stages, type EvidenceView, type ObservedEvent, type TaskDetail } from './contracts.js'
import { diagnoseTask } from './diagnostics.js'
import type { HistoryStore } from './history-store.js'

export function capturedSnapshotDetail(snapshot: FailureSnapshot, exitCode: number | null = null): TaskDetail {
  const { manifest } = snapshot
  const id = createHash('sha256').update(manifest.captureId).digest('hex').slice(0, 24)
  const evidence: EvidenceView[] = []
  const observations: ObservedEvent[] = snapshot.events.map(event => ({ eventId: event.eventId, taskId: event.taskId, runId: event.runId,
    requestId: event.requestId, component: event.role, phase: event.phase, stage: event.stage, causeEventId: event.causeEventId, eventType: event.protocolType ?? event.controlType, code: event.code,
    timestamp: event.timestamp, ordinal: event.ordinal, evidenceReference: `${event.role.toLowerCase()}-journal` }))
  const physical = snapshot.events.filter(event => event.phase === 'PHYSICAL_DISPATCH_ATTEMPTED').length
  const accounted = ['SUPERVISOR', 'EXECUTOR'].map(role => snapshot.events.filter(event => event.role === role && event.accountedRequests !== null).at(-1)?.accountedRequests)
  const firstFailure = snapshot.events.find(event => event.code !== null)
  evidence.push({ id: 'stream-summary', label: '本次运行自动故障快照 · OBSERVED', sourceReference: `${manifest.captureId}/observation.json`, level: 'RAW_RECORD', fields: {
    taskId: manifest.taskId, runId: manifest.runId, identityBound: snapshot.bindingValid, captureSource: manifest.source,
    captureOutcome: snapshot.outcome, integrity: snapshot.integrity, droppedEvents: snapshot.droppedEvents, duplicateEvents: snapshot.duplicateEvents,
    runKind: manifest.runKind,
    entryVersion: manifest.entryVersion,
    persistenceFailed: snapshot.persistenceFailed, physicalRequests: physical, firstObservedFailure: firstFailure?.code ?? 'NOT_VERIFIED',
    firstFailurePhase: firstFailure ? `${firstFailure.stage} / ${firstFailure.phase}` : 'NOT_VERIFIED', pid: manifest.pid, nodeExitCode: exitCode, processExitSource: exitCode === null ? 'NOT_VERIFIED' : 'NODE_EXIT_EVENT',
    failureType: firstFailure ? firstFailure.phase === 'REQUEST_FAILED' ? 'REQUEST_FAILURE' : firstFailure.phase === 'RUN_FAILED' ? 'LIFECYCLE_FAILURE' : 'UNFINISHED_EXIT' : 'NOT_VERIFIED',
    toolsExecuted: manifest.toolsExecuted, fileMutations: manifest.fileMutations,
    billing: manifest.mode === 'OFFLINE_SSE_FIXTURE' ? 'NO_REAL_MODEL_OFFLINE' : physical > 0 ? 'POSSIBLE_CHARGE_DISPATCH_ATTEMPTED' : 'NOT_VERIFIED',
    recordSource: 'RESPONSES_PROVIDER_OBSERVER',
    accountedPhysicalRequests: accounted.every(value => typeof value === 'number') ? accounted.reduce<number>((sum, value) => sum + Number(value), 0) : null,
  } })
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const lower = role.toLowerCase(), events = snapshot.events.filter(event => event.role === role)
    const headers = events.find(event => event.phase === 'HTTP_RESPONSE')
    const terminal = events.find(event => event.protocolType === 'TERMINAL_RESPONSE_STRUCTURE')
    const failure = events.find(event => event.phase === 'REQUEST_FAILED')
    const validated = events.some(event => event.phase === 'RESPONSE_VALIDATED')
    const count = (type: string) => events.filter(event => event.protocolType === type).length
    evidence.push({ id: `${lower}-stream`, label: `${role} · 本次Provider观察`, sourceReference: `${manifest.captureId}/events.jsonl`, level: 'RAW_RECORD', fields: {
      taskId: manifest.taskId, runId: manifest.runId, requestId: events.find(event => event.requestId !== null)?.requestId ?? 'NOT_VERIFIED', resultBound: snapshot.bindingValid,
      journalAvailable: events.length > 0, roleStarted: events.some(event => event.phase === 'REQUEST_STARTED'), model: events[0]?.model ?? 'NOT_VERIFIED',
      status: failure ? 'FAILED' : validated ? 'RESPONSE_VALIDATED' : 'NOT_VERIFIED', firstError: failure?.code ?? 'NOT_VERIFIED',
      httpStatus: headers?.httpStatus ?? null, sseContentType: headers?.sseContentType ?? null,
      deltaCount: events.filter(event => event.phase === 'DELTA_OBSERVED').length, completedCount: count('response.completed'),
      outputShape: terminal?.outputShape ?? 'NOT_VERIFIED', outputCount: terminal?.outputCount ?? null,
      inputTokens: terminal?.inputTokens ?? null, outputTokens: terminal?.outputTokens ?? null, totalTokens: terminal?.totalTokens ?? null,
      modelFieldScope: 'FROZEN_REQUEST_CONFIGURATION', modelMatchesExpected: terminal?.modelMatchesExpected ?? null,
    } })
    evidence.push({ id: `${lower}-journal`, label: `${role} · 安全原始事件`, sourceReference: `${manifest.captureId}/events.jsonl`, level: 'RAW_RECORD', fields: {
      taskId: manifest.taskId, runId: manifest.runId, available: events.length > 0, rawTextExposed: false, records: events.length,
    } })
  }
  const detail: TaskDetail = { summary: { id, taskId: manifest.taskId, runId: manifest.runId, taskName: manifest.entryVersion === 3 ? 'Diagnostic V3 · 受控运行自动捕获' : 'Diagnostic V2 · 新运行自动捕获',
    objective: 'Responses运行故障捕获与确定性诊断；不签发工具或完成授权', executionMode: manifest.mode,
    status: snapshot.bindingValid && snapshot.outcome === 'FAILED' ? 'FAILED' : 'NOT_VERIFIED', startedAt: manifest.startedAt, endedAt: snapshot.endedAt,
    evidenceStatus: 'RAW_RECORD', models: [...new Set(snapshot.events.map(event => event.role))].map(role => {
      const event = snapshot.events.find(item => item.role === role)!
      return { role, provider: event.providerId, model: event.model }
    }) }, evidence, findings: [], events: stages.map((stage, index) => ({ eventId: `${id}-${index}`, taskId: manifest.taskId, runId: manifest.runId,
      stage, eventType: 'CAPTURED_RUN_OBSERVATION', timestamp: null, status: index < 2 ? evidence.find(item => item.id === `${index === 0 ? 'supervisor' : 'executor'}-stream`)?.fields.status === 'FAILED' ? 'FAILED' : 'NOT_VERIFIED' : 'NOT_APPLICABLE',
      parentEventId: null, sourceReference: `${manifest.captureId}/observation.json`, evidenceReference: 'stream-summary', failureCode: null, evidenceLevel: 'RAW_RECORD' })) }
  detail.diagnostic = diagnoseTask(detail, manifest.runKind === 'CODING_TRIAL' ? 'CODING_TRIAL' : 'RESPONSES_SSE', observations)
  return detail
}

export async function loadCapturedRun(store: HistoryStore, directory: string): Promise<TaskDetail> {
  if (!/^causetrail-diagnostic-run-[a-f0-9]{32}$/.test(directory)) throw new Error('CAPTURE_DIRECTORY_REJECTED')
  const manifest = captureManifestSchema.parse(await store.read(store.outputsRoot, `${directory}/manifest.json`))
  if (manifest.captureId !== directory) throw new Error('CAPTURE_IDENTITY_REJECTED')
  const events: FailureSnapshot['events'] = []
  let journalComplete = true
  try {
    const lines = (await store.readText(store.outputsRoot, `${directory}/events.jsonl`)).trim().split('\n').filter(Boolean)
    if (lines.length > 576) throw new Error('CAPTURE_JOURNAL_LIMIT')
    for (const line of lines) {
      try { events.push(captureEventSchema.parse(JSON.parse(line))) } catch { journalComplete = false; break }
    }
  } catch { journalComplete = false }
  let snapshot: FailureSnapshot
  try {
    snapshot = failureSnapshotSchema.parse(await store.read(store.outputsRoot, `${directory}/observation.json`))
    if (JSON.stringify(snapshot.manifest) !== JSON.stringify(manifest) || JSON.stringify(snapshot.events) !== JSON.stringify(events)) throw new Error('CAPTURE_PARTIAL_OR_MISMATCH')
  } catch {
    snapshot = { manifest, events, outcome: 'NOT_VERIFIED', endedAt: null, integrity: 'PARTIAL', bindingValid: true,
      droppedEvents: 0, duplicateEvents: 0, persistenceFailed: false }
    journalComplete = false
  }
  const requests = new Map<string, string>(), seen = new Set<string>()
  for (const [index, event] of snapshot.events.entries()) {
    if (event.taskId !== manifest.taskId || event.runId !== manifest.runId || event.ordinal !== index + 1 || seen.has(event.eventId)
      || event.providerId !== (event.role === 'SUPERVISOR' ? 'trial-supervisor' : 'trial-executor')
      || event.model !== (event.role === 'SUPERVISOR' ? 'gpt-6.1-sol' : 'deepseek-v4-pro-0813')
      || event.requestId !== null && requests.get(event.role === 'SUPERVISOR' ? 'EXECUTOR' : 'SUPERVISOR') === event.requestId
      || event.requestId !== null && requests.has(event.role) && requests.get(event.role) !== event.requestId
      || event.requestId === null && event.stage === 'MODEL') snapshot.bindingValid = false
    if (event.causeEventId !== null && !snapshot.events.slice(0, index).some(prior => prior.eventId === event.causeEventId && prior.requestId === event.requestId
      && prior.taskId === event.taskId && prior.runId === event.runId && prior.role === event.role && prior.code !== null)) snapshot.bindingValid = false
    if (event.requestId !== null) requests.set(event.role, event.requestId)
    seen.add(event.eventId)
  }
  if (!journalComplete || !snapshot.bindingValid) snapshot.integrity = 'PARTIAL'
  if (snapshot.endedAt !== null) {
    try { await store.read(store.outputsRoot, `${directory}/diagnosis.json`) }
    catch { snapshot.integrity = 'PARTIAL'; snapshot.persistenceFailed = true }
  }
  try {
    await store.read(store.outputsRoot, `${directory}/persistence-failure.json`)
    snapshot.integrity = 'PARTIAL'; snapshot.persistenceFailed = true
  } catch {}
  let exitCode: number | null = null
  try {
    const exit = captureExitSchema.parse(await store.read(store.outputsRoot, `${directory}/process-exit.json`))
    if (exit.taskId !== manifest.taskId || exit.runId !== manifest.runId || exit.pid !== manifest.pid) throw new Error('CAPTURE_EXIT_BINDING')
    exitCode = exit.exitCode
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') snapshot.integrity = 'PARTIAL'
  }
  return capturedSnapshotDetail(snapshot, exitCode)
}
