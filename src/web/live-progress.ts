import { createHash } from 'node:crypto'
import type { DisplayProgressEvent, TaskDetail, TaskSummary } from './contracts.js'

type ProgressInput = Omit<DisplayProgressEvent, 'sequence'>
export class LiveProgress {
  private readonly runs = new Map<string, { detail: TaskDetail; events: DisplayProgressEvent[]; sequence: number; listeners: Set<() => void> }>()
  register(summary: Omit<TaskSummary, 'id'>): string {
    if (this.runs.size >= 16) throw new Error('LIVE_TASK_LIMIT')
    const id = createHash('sha256').update(`${summary.taskId}:${summary.runId}`).digest('hex').slice(0, 24)
    if (this.runs.has(id)) throw new Error('LIVE_TASK_EXISTS')
    this.runs.set(id, { detail: { summary: { ...summary, id }, events: [], findings: [], evidence: [], liveProgress: true }, events: [], sequence: 0, listeners: new Set() })
    return id
  }
  publish(input: ProgressInput) {
    const run = [...this.runs.values()].find(value => value.detail.summary.taskId === input.taskId && value.detail.summary.runId === input.runId)
    if (!run) return
    const identifier = (value: string) => /^[\w.:-]{1,160}$/.test(value) ? value : 'UNKNOWN'
    const event: DisplayProgressEvent = { sequence: ++run.sequence, taskId: run.detail.summary.taskId, runId: run.detail.summary.runId,
      role: input.role === 'EXECUTOR' ? 'EXECUTOR' : 'SUPERVISOR', providerId: identifier(input.providerId), requestId: identifier(input.requestId),
      timestamp: new Date().toISOString(), phase: input.phase, displayOnly: true,
      ...(Number.isSafeInteger(input.outputIndex) && Number.isSafeInteger(input.contentIndex)
        ? { outputIndex: input.outputIndex, contentIndex: input.contentIndex } : {}),
      ...(input.code ? { code: /^[A-Z0-9_]{1,80}$/.test(input.code) ? input.code : 'PROVIDER_FAILURE' } : {}),
      ...(input.receivedChars !== undefined ? { receivedChars: Math.min(131072, Math.max(0, input.receivedChars)) } : {}),
      ...(input.text ? { text: /authorization|bearer|password|api[_ -]?key|secret|token|sk-|private.key/i.test(input.text) ? '[REDACTED]' : input.text.slice(0, 2048) } : {}) }
    run.events.push(event)
    if (run.events.length > 128) run.events.shift()
    for (const listener of run.listeners) { try { listener() } catch {} }
    return structuredClone(event)
  }
  details() { return [...this.runs.values()].map(run => structuredClone(run.detail)) }
  snapshot(id: string) {
    const run = this.runs.get(id)
    return run ? { events: structuredClone(run.events), lastSequence: run.sequence, truncated: run.sequence > run.events.length, displayOnly: true } : undefined
  }
  subscribe(id: string, listener: () => void) {
    const run = this.runs.get(id)
    if (!run || run.listeners.size >= 16) throw new Error('SUBSCRIBER_LIMIT')
    run.listeners.add(listener)
    return () => { run.listeners.delete(listener) }
  }
}

export function renderCliProgress(event: Omit<DisplayProgressEvent, 'sequence'>, write: (text: string) => void) {
  if (event.phase === 'delta' && !event.text) return
  try { write(`[${event.role}/${event.requestId}]${event.outputIndex !== undefined ? ` [part ${event.outputIndex}:${event.contentIndex}]` : ''} ${event.phase}${event.code ? ` ${event.code}` : ''}${event.text ? ` ${event.text}` : ''}\n`) } catch {}
}
