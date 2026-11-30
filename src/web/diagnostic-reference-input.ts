import { createHash } from 'node:crypto'
import { z } from 'zod'
import { diagnoseTask } from './diagnostics.js'
import { evaluateTask } from './evaluation.js'
import type { DiagnosticCase, ObservedEvent, TaskDetail } from './contracts.js'

export const referenceIds = ['ref-windows-01', 'ref-supervisor-01', 'ref-executor-01', 'ref-offline-01'] as const
export const referenceHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export function projectionHash(value: unknown): string {
  const canonical = (entry: unknown): unknown => Array.isArray(entry) ? entry.map(canonical)
    : entry !== null && typeof entry === 'object' ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonical(item)])) : entry
  return referenceHash(JSON.stringify(canonical(value)))
}
const safe = z.string().max(240).refine(value => !/bearer|password|api.?key|private.?key|\bsk-|ghp_|eyJ|adjudication|rootCause|repair-review|repair-acceptance/i.test(value))
const identity = safe.min(1).regex(/^[\w.:-]+$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const fieldNames = new Set(['taskId', 'runId', 'requestId', 'resultAvailable', 'resultBound', 'journalAvailable', 'model', 'provider', 'status',
  'originalTaskId', 'originalRunId', 'originalRequestId', 'httpStatus', 'sseContentType', 'physicalRequests', 'firstError', 'completedCount', 'deltaCount',
  'outputItemDone', 'outputTextDone', 'outputItemAdded', 'outputShape', 'outputCount', 'responseId', 'nodeExitCode', 'inputTokens', 'outputTokens', 'totalTokens',
  'deltaConsistency', 'available', 'lines', 'rawTextExposed', 'records', 'identityBound', 'originalSummaryStatus', 'toolsExecuted', 'codingTaskCompleted',
  'originalNodeExitCode', 'authorizationReusable', 'completion', 'reason', 'coordinator', 'domain', 'scenarioAssertion', 'workerPid', 'workerNonElevated',
  'peerSidMatchesToken', 'validation', 'checkpoint', 'controlDecisionAccepted', 'hostMutations', 'hostExecutions', 'wrongIdentityRejected', 'replayRejected',
  'crossTaskRejected', 'tamperRejectedByWorker', 'validatorFailureFailClosed', 'planDigest', 'evidenceDigest', 'snapshotDigest', 'realModelRequests',
  'firstDispatchError', 'projectionMethod', 'captureSource', 'captureOutcome', 'integrity', 'droppedEvents', 'duplicateEvents', 'runKind', 'entryVersion',
  'persistenceFailed', 'firstObservedFailure', 'firstFailurePhase', 'pid', 'processExitSource', 'failureType', 'fileMutations', 'billing', 'recordSource',
  'accountedPhysicalRequests', 'roleStarted', 'modelFieldScope', 'modelMatchesExpected'])
const atom = z.union([safe, z.number().finite(), z.boolean(), z.null()])
const evidence = z.object({ id: z.enum(['execution', 'path-analysis', 'stream-summary', 'supervisor-stream', 'executor-stream', 'supervisor-journal', 'executor-journal']),
  label: safe, sourceReference: safe, level: z.literal('RAW_RECORD'), fields: z.record(z.string(), atom).refine(fields => Object.keys(fields).every(key => fieldNames.has(key))) }).strict()
const event = z.object({ eventId: identity, taskId: identity, runId: identity, requestId: identity.nullable(), component: safe, phase: safe,
  eventType: safe.nullable(), code: safe.nullable(), timestamp: safe.nullable(), ordinal: z.number().int().nonnegative(), evidenceReference: safe,
  stage: safe.optional(), causeEventId: identity.nullable().optional() }).strict()
export const referenceInputSchema = z.object({ schemaVersion: z.literal(1), caseId: z.enum(referenceIds), casePolicy: z.literal('KNOWN_CASE_NOT_BLIND'),
  executionClass: z.enum(['HISTORICAL_REAL_CASE', 'OFFLINE_CONTROLLED_CASE']), targetRole: z.enum(['WINDOWS_VALIDATOR', 'SUPERVISOR', 'EXECUTOR']),
  diagnosticKind: z.enum(['WINDOWS_VALIDATOR', 'RESPONSES_SSE']), visibility: z.literal('T0_MACHINE_RECORDS_ONLY'),
  diagnosticCutoff: safe.nullable(), permittedSourceVersion: z.literal('NOT_VERIFIED_NO_PINNED_T0_CODE'),
  summary: z.object({ id: identity, taskId: identity, runId: identity, taskName: safe, objective: safe,
    executionMode: z.enum(['LIVE_TEST_ONLY', 'WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE', 'OFFLINE_SSE_FIXTURE', 'UNKNOWN']),
    status: z.enum(['PASS', 'FAILED', 'BLOCKED', 'NOT_VERIFIED', 'NOT_APPLICABLE']), startedAt: safe.nullable(), endedAt: safe.nullable(), evidenceStatus: z.literal('RAW_RECORD'),
    models: z.array(z.object({ role: safe, model: safe, provider: safe }).strict()).max(2) }).strict(),
  evidence: z.array(evidence).min(1).max(10), observedEvents: z.array(event).max(576),
  sources: z.array(z.object({ root: z.enum(['OUTPUTS', 'WINDOWS_CONTROLLER']), path: safe, sha256: digest, evidenceIds: z.array(safe).min(1).max(10) }).strict()).min(1).max(12),
  projectionSha256: digest,
}).strict()
export type ReferenceInput = z.infer<typeof referenceInputSchema>
export function parseReferenceInput(value: unknown): ReferenceInput {
  const input = referenceInputSchema.parse(value)
  const expectedRole = input.caseId === 'ref-windows-01' ? 'WINDOWS_VALIDATOR' : input.caseId === 'ref-executor-01' ? 'EXECUTOR' : 'SUPERVISOR'
  if (input.targetRole !== expectedRole || input.executionClass !== (input.caseId === 'ref-offline-01' ? 'OFFLINE_CONTROLLED_CASE' : 'HISTORICAL_REAL_CASE')
    || input.diagnosticKind !== (expectedRole === 'WINDOWS_VALIDATOR' ? 'WINDOWS_VALIDATOR' : 'RESPONSES_SSE')) throw new Error('REFERENCE_SCOPE_BINDING')
  if (input.sources.some(source => !['execution.json', 'controller-ipc-diagnostics.jsonl', 'summary.json', 'supervisor-result.json', 'supervisor-events.jsonl', 'executor-result.json', 'executor-events.jsonl', 'manifest.json', 'observation.json', 'events.jsonl'].includes(source.path.split('/').at(-1)!)
    || source.path.split('/').some(segment => segment === '..' || segment === '.') || source.path.includes('\\') || source.path.startsWith('/'))) throw new Error('REFERENCE_T0_SOURCE_NOT_ALLOWED')
  if (projectionHash({ summary: input.summary, evidence: input.evidence, observedEvents: input.observedEvents }) !== input.projectionSha256) throw new Error('REFERENCE_PROJECTION_HASH')
  const ids = new Set(input.evidence.map(entry => entry.id))
  if (ids.size !== input.evidence.length || input.evidence.some(entry => entry.fields.taskId !== input.summary.taskId || entry.fields.runId !== input.summary.runId)
    || input.observedEvents.some(entry => entry.taskId !== input.summary.taskId || entry.runId !== input.summary.runId || !ids.has(entry.evidenceReference as typeof input.evidence[number]['id']))
    || input.sources.some(source => source.evidenceIds.some(id => !ids.has(id as typeof input.evidence[number]['id'])))
    || input.evidence.some(entry => !input.sources.some(source => source.evidenceIds.includes(entry.id)))) throw new Error('REFERENCE_INPUT_BINDING')
  for (const role of ['SUPERVISOR', 'EXECUTOR']) {
    const request = input.evidence.find(entry => entry.id === `${role.toLowerCase()}-stream`)?.fields.requestId
    if (input.observedEvents.some(entry => entry.component === role && request !== undefined && entry.requestId !== request)) throw new Error('REFERENCE_REQUEST_BINDING')
  }
  if (input.targetRole === 'WINDOWS_VALIDATOR') {
    const request = input.evidence.find(entry => entry.id === 'path-analysis')?.fields.requestId
    if (typeof request !== 'string' || input.observedEvents.some(entry => entry.requestId !== request)) throw new Error('REFERENCE_REQUEST_BINDING')
  }
  return input
}
export function replayReferenceInput(input: ReferenceInput): { diagnostic: DiagnosticCase; evaluation: ReturnType<typeof evaluateTask> } {
  input = parseReferenceInput(input)
  const detail: TaskDetail = { summary: input.summary, events: [], findings: [], evidence: input.evidence }
  const diagnostic = diagnoseTask(detail, input.diagnosticKind, input.observedEvents as ObservedEvent[])
  return { diagnostic, evaluation: evaluateTask({ ...detail, diagnostic }) }
}
