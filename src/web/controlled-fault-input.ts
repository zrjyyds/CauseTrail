import { z } from 'zod'
import { DurableIdentifierSchema } from '../runtime/execution-attempt.js'
import { failureSnapshotSchema, captureManifestSchema, captureEventSchema, type FailureSnapshot } from './capture-records.js'
import { faultExecutionSchema } from './fault-context.js'
import { capturedSnapshotDetail } from './capture-view.js'
import { HistoryStore } from './history-store.js'
import { parseReferenceInput, referenceInputSchema, projectionHash, referenceHash, replayReferenceInput, type ReferenceInput } from './diagnostic-reference-input.js'
import { diagnoseTask } from './diagnostics.js'
import { evaluateTask } from './evaluation.js'

const captureName = /^causetrail-diagnostic-run-[a-f0-9]{32}$/
const safeId = DurableIdentifierSchema.refine(value => !/bearer|password|secret|api.?key|token|private.?key|\bsk-|ghp_|eyJ|adjudication|rootCause|repair-review/i.test(value))
const genericSchema = referenceInputSchema.extend({
  schemaVersion: z.literal(2), caseId: safeId, casePolicy: z.literal('CONTROLLED_INPUT_NOT_BLIND'),
  diagnosticKind: z.literal('CODING_TRIAL'), targetRole: z.enum(['SUPERVISOR', 'EXECUTOR']),
  requestId: safeId.nullable(), execution: faultExecutionSchema,
  permittedSourceVersion: z.enum(['CAPTURED_AT_FAILURE_OBSERVATION', 'NOT_VERIFIED_NO_PINNED_T0_CODE']),
  evidence: z.array(referenceInputSchema.shape.evidence.element.extend({ execution: faultExecutionSchema })).min(1).max(10),
  observedEvents: z.array(referenceInputSchema.shape.observedEvents.element.extend({ execution: faultExecutionSchema })).min(1).max(576),
  capture: failureSnapshotSchema,
}).strict()
export type ControlledFaultInput = z.infer<typeof genericSchema>
export type ShadowInput = ReferenceInput | ControlledFaultInput

function projectFault(snapshot: FailureSnapshot, caseId: string, sources: ReferenceInput['sources']) {
  const { manifest } = snapshot
  const failure = snapshot.events.find(event => event.code !== null)
  if (!manifest.execution || !failure || snapshot.integrity !== 'COMPLETE' || !snapshot.bindingValid || snapshot.persistenceFailed
    || manifest.runKind !== 'CODING_TRIAL' || snapshot.outcome !== 'FAILED' || snapshot.droppedEvents !== 0) throw new Error('FAULT_CAPTURE_UNAVAILABLE')
  if (snapshot.events.some(event => event.taskId !== manifest.taskId || event.runId !== manifest.runId
    || projectionHash(event.execution) !== projectionHash(manifest.execution))
    || ['SUPERVISOR', 'EXECUTOR'].some(role => new Set(snapshot.events.filter(event => event.role === role && event.requestId !== null).map(event => event.requestId)).size > 1)
    || new Set(snapshot.events.map(event => event.eventId)).size !== snapshot.events.length) throw new Error('FAULT_ATTEMPT_BINDING_REJECTED')
  const cutoff = snapshot.events.indexOf(failure)
  const events = snapshot.events.slice(0, cutoff + 1)
  if (!snapshot.endedAt || Date.parse(manifest.startedAt) > Date.parse(events[0].timestamp)
    || Date.parse(snapshot.endedAt) < Date.parse(failure.timestamp)
    || events.some((event, index) => Date.parse(event.timestamp) > Date.parse(failure.timestamp)
    || event.ordinal !== index + 1 || index > 0 && Date.parse(event.timestamp) < Date.parse(events[index - 1].timestamp))) throw new Error('FAULT_CUTOFF_REJECTED')
  const versions = snapshot.versionObservation
  if (manifest.versionScope && (!versions || manifest.versionScope.files.length !== versions.entries.length
    || manifest.versionScope.files.some((file, index) => file.id !== versions.entries[index].id || file.kind !== versions.entries[index].kind))) throw new Error('FAULT_VERSION_SCOPE_REJECTED')
  if (versions && (versions.eventId !== failure.eventId || versions.observedAt !== failure.timestamp
    || new Set(versions.entries.map(entry => entry.id)).size !== versions.entries.length
    || versions.entries.some(entry => !safeId.safeParse(entry.id).success
      || (entry.status === 'VERIFIED_AT_OBSERVATION') !== (entry.sha256 !== null)
      || (entry.status === 'VERIFIED_AT_OBSERVATION') !== (entry.reason === 'CAPTURED_BYTES_AT_FAILURE_OBSERVATION')))) throw new Error('FAULT_VERSION_WITNESS_REJECTED')
  const atFailure = { ...snapshot, events, endedAt: failure.timestamp }
  const detail = capturedSnapshotDetail(atFailure)
  const summary = { ...detail.summary, taskName: 'Controlled coding failure', objective: 'Read-only failure observation', evidenceStatus: 'RAW_RECORD' as const }
  const evidence = detail.evidence.map(entry => ({ ...entry, execution: manifest.execution! }))
  const observedEvents = detail.diagnostic!.observedEvents.map(event => ({ ...event, execution: manifest.execution! }))
  return { schemaVersion: 2 as const, caseId, casePolicy: 'CONTROLLED_INPUT_NOT_BLIND' as const,
    executionClass: manifest.mode === 'LIVE_TEST_ONLY' ? 'HISTORICAL_REAL_CASE' as const : 'OFFLINE_CONTROLLED_CASE' as const,
    diagnosticKind: 'CODING_TRIAL' as const, targetRole: failure.role, requestId: failure.requestId, execution: manifest.execution,
    visibility: 'T0_MACHINE_RECORDS_ONLY' as const, diagnosticCutoff: failure.timestamp,
    permittedSourceVersion: versions?.entries.some(entry => entry.kind === 'SOURCE' && entry.status === 'VERIFIED_AT_OBSERVATION')
      ? 'CAPTURED_AT_FAILURE_OBSERVATION' as const : 'NOT_VERIFIED_NO_PINNED_T0_CODE' as const,
    summary, evidence, observedEvents, sources, projectionSha256: projectionHash({ summary, evidence, observedEvents }), capture: atFailure }
}
export function parseShadowInput(raw: unknown): ShadowInput {
  if ((raw as { schemaVersion?: unknown } | null)?.schemaVersion !== 2) return parseReferenceInput(raw)
  if (Buffer.byteLength(JSON.stringify(raw)) > 2 * 1024 * 1024) throw new Error('FAULT_INPUT_SIZE_REJECTED')
  const input = genericSchema.parse(raw)
  if (input.sources.length !== 3 || input.sources.some(source => source.root !== 'OUTPUTS'
    || !new RegExp(`^${input.capture.manifest.captureId}/(?:manifest\\.json|observation\\.json|events\\.jsonl)$`).test(source.path))
    || new Set(input.sources.map(source => source.path)).size !== 3) throw new Error('FAULT_SOURCE_SCOPE_REJECTED')
  const expected = genericSchema.parse(projectFault(input.capture, input.caseId, input.sources))
  if (input.sources.some(source => projectionHash(source.evidenceIds) !== projectionHash(expected.evidence.map(entry => entry.id)))) throw new Error('FAULT_SOURCE_EVIDENCE_REJECTED')
  if (projectionHash(expected) !== projectionHash(input)) throw new Error('FAULT_PROJECTION_BINDING_REJECTED')
  return input
}
export async function loadControlledFaultInput(store: HistoryStore, name: string, caseId: string): Promise<ControlledFaultInput> {
  if (!captureName.test(name)) throw new Error('FAULT_SOURCE_SCOPE_REJECTED')
  safeId.parse(caseId)
  const names = ['manifest.json', 'observation.json', 'events.jsonl'] as const
  const texts = await Promise.all(names.map(file => store.readText(store.outputsRoot, `${name}/${file}`)))
  const manifest = captureManifestSchema.parse(JSON.parse(texts[0]))
  const snapshot = failureSnapshotSchema.parse(JSON.parse(texts[1]))
  const events = texts[2].trim().split('\n').filter(Boolean).map(line => captureEventSchema.parse(JSON.parse(line)))
  if (manifest.captureId !== name || projectionHash(manifest) !== projectionHash(snapshot.manifest)
    || projectionHash(events) !== projectionHash(snapshot.events)) throw new Error('FAULT_SOURCE_BINDING_REJECTED')
  const provisional = projectFault(snapshot, caseId, [])
  const sources = names.map((file, index) => ({ root: 'OUTPUTS' as const, path: `${name}/${file}`, sha256: referenceHash(texts[index]), evidenceIds: provisional.evidence.map(entry => entry.id) }))
  return parseShadowInput(projectFault(snapshot, caseId, sources)) as ControlledFaultInput
}
export async function verifyControlledFaultSources(input: ControlledFaultInput, root: string) {
  const fresh = await loadControlledFaultInput(new HistoryStore(root, ''), input.capture.manifest.captureId, input.caseId)
  if (projectionHash(input) !== projectionHash(fresh)) throw new Error('FAULT_SOURCE_CHANGED_AFTER_CAPTURE')
}
export function replayShadowInput(raw: ShadowInput) {
  const input = parseShadowInput(raw)
  if (input.schemaVersion === 1) return replayReferenceInput(input)
  const detail = { summary: input.summary, evidence: input.evidence, events: [], findings: [] }
  const diagnostic = diagnoseTask(detail, input.diagnosticKind, input.observedEvents)
  return { diagnostic, evaluation: evaluateTask({ ...detail, diagnostic }) }
}
