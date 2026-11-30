import path from 'node:path'
import { z } from 'zod'
import type { HistoryStore } from './history-store.js'
import type { SupervisorDiagnosisView, TaskDetail } from './contracts.js'
import { referenceIds, referenceHash, projectionHash } from './diagnostic-reference-input.js'
import { freezeDiagnosisInput, validateSupervisorDiagnosis } from '../multi-agent/supervisor-diagnosis-contract.js'
import { captureEventSchema } from './capture-records.js'

export const diagnosisBundle = 'causetrail-diagnostic-reference-v1-3446476dfd46438d89d6843f525e36d6/reference-bundle-release'
export const diagnosisResults = 'causetrail-supervisor-diagnosis-v1-4bacae59d1834fc49361a634ab109579/replay-release'
const identifier = z.string().regex(/^[\w.:-]{1,180}$/)
const envelope = z.object({ caseId: identifier, taskId: identifier, runId: identifier, diagnosisId: identifier,
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/), mode: z.literal('OFFLINE_SIMULATED_PROVIDER_NO_NETWORK'),
  realModelRequests: z.literal(0), simulatedPhysicalRequests: z.number().int().min(0).max(1),
  droppedObservations: z.literal(0), evidenceIntegrity: z.literal('COMPLETE'), requestObservations: z.array(captureEventSchema).max(576), result: z.record(z.string(), z.unknown()) })
const unsafe = /(?:[a-z]:\\|\\\\|https?:\/\/|file:|bearer\s|authorization\s*[:=]|token\s*[:=]|-----BEGIN|<\/?(?:script|iframe)|\bsk-|ghp_|eyJ)/i

export async function loadSupervisorDiagnoses(store: HistoryStore, details: TaskDetail[], resultsRoot: string) {
  for (const caseId of referenceIds) {
    let raw: string
    try { raw = await store.readText(store.outputsRoot, `${diagnosisBundle}/t0/${caseId}.json`) }
    catch { continue }
    let input: ReturnType<typeof freezeDiagnosisInput>
    try { input = freezeDiagnosisInput(JSON.parse(raw), `web-${caseId}`) }
    catch { continue }
    const targets = details.filter(detail => detail.summary.taskId === input.payload.taskId && detail.summary.runId === input.payload.runId)
    if (!targets.length) continue
    const view: SupervisorDiagnosisView = { caseId, taskId: input.payload.taskId, runId: input.payload.runId, targetRole: input.payload.targetRole,
      status: 'INSUFFICIENT_EVIDENCE', code: 'DIAGNOSIS_BINDING_MATERIAL_UNAVAILABLE', source: 'NOT_VERIFIED',
      proofScope: 'KNOWN_CASE_NOT_BLIND_OFFLINE_CONTRACT_ONLY', rootCauseStatus: 'NOT_VERIFIED', repairStatus: 'NOT_RUN', authority: 'NONE_READ_ONLY',
      responseValidation: 'NOT_VERIFIED', candidates: [], suggestions: [], repairDirections: [], evidence: [], checks: [] }
    let record: unknown
    try { record = await store.read(resultsRoot, `${caseId}-result.json`) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      view.status = 'INVALID'; view.code = 'DIAGNOSIS_RECORD_UNREADABLE'
    }
    if (record) {
      try {
        const saved = await store.read(resultsRoot, `${caseId}-input.json`)
        if (!['diagnosisId', 'inputDigest', 'requestObservations'].every(key => key in (record as object))
          || !['inputDigest', 'payload', 't0Sha256'].every(key => key in saved)) throw new Error('DIAGNOSIS_BINDING_MATERIAL_UNAVAILABLE')
        const parsed = envelope.parse(record)
        input = freezeDiagnosisInput(JSON.parse(raw), parsed.diagnosisId)
        if (parsed.caseId !== caseId || parsed.taskId !== input.payload.taskId || parsed.runId !== input.payload.runId
          || parsed.inputDigest !== input.inputDigest || saved.inputDigest !== input.inputDigest || saved.t0Sha256 !== referenceHash(raw)
          || projectionHash(saved.payload) !== input.inputDigest) throw new Error('INVALID')
        const result = parsed.result
        if (result.mode !== 'DIAGNOSIS' || result.executionAuthorized !== false || result.inputDigest !== input.inputDigest) throw new Error('INVALID')
        if (!input.payload.applicable) {
          if (result.ok !== true || result.status !== 'NOT_APPLICABLE' || result.modelRequests !== 0 || parsed.simulatedPhysicalRequests !== 0 || parsed.requestObservations.length) throw new Error('INVALID')
          view.status = 'NOT_APPLICABLE'; view.code = 'SUCCESSFUL_TARGET_NO_DIAGNOSIS'; view.responseValidation = 'NOT_APPLICABLE'
        } else {
          if (result.ok !== true || result.status !== 'PASS_OFFLINE_CONTRACT' || result.responseContract !== 'VALIDATED'
            || result.repairStatus !== 'NOT_RUN' || result.checkpointAuthority !== 'NONE' || parsed.simulatedPhysicalRequests !== 1
            || result.proofScope !== 'OFFLINE_SIMULATED_KNOWN_CASE_NOT_BLIND') throw new Error('INVALID')
          const usage = z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative(), totalTokens: z.number().int().positive() }).parse(result.usage)
          if (usage.totalTokens !== usage.inputTokens + usage.outputTokens) throw new Error('INVALID')
          const events = parsed.requestObservations
          const terminal = events.filter(event => event.protocolType === 'TERMINAL_RESPONSE_STRUCTURE')
          if (new Set(events.map(event => event.requestId)).size !== 1 || !events[0]?.requestId
            || new Set(events.map(event => event.eventId)).size !== events.length
            || events.some((event, index) => event.taskId !== input.payload.taskId || event.runId !== input.payload.runId || event.role !== 'SUPERVISOR'
              || event.providerId !== 'trial-supervisor' || event.model !== 'gpt-6.1-sol' || event.code !== null || event.ordinal !== index + 1)
            || events.filter(event => event.phase === 'REQUEST_STARTED').length !== 1
            || events.filter(event => event.phase === 'PHYSICAL_DISPATCH_ATTEMPTED').length !== 1
            || !events.some(event => event.phase === 'HTTP_RESPONSE' && event.httpStatus === 200 && event.sseContentType === true)
            || events.filter(event => event.protocolType === 'response.completed').length !== 1
            || events.at(-1)?.phase !== 'RESPONSE_VALIDATED' || terminal.length !== 1
            || terminal[0].modelMatchesExpected !== true || terminal[0].outputShape !== 'ARRAY' || !terminal[0].outputCount
            || terminal[0].inputTokens !== usage.inputTokens || terminal[0].outputTokens !== usage.outputTokens || terminal[0].totalTokens !== usage.totalTokens
            || !['RESPONSE_ID_MODEL_VALIDATED', 'RESPONSE_USAGE_VALIDATED', 'RESPONSE_OUTPUT_ARRAY_VALIDATED'].every(type => events.some(event => event.protocolType === type))) throw new Error('INVALID')
          const validation = validateSupervisorDiagnosis((result.validation as { value?: unknown } | undefined)?.value, input)
          if (!validation.ok || unsafe.test(JSON.stringify(validation.value))) throw new Error('INVALID')
          view.status = 'VALIDATED'; view.code = 'DIAGNOSIS_BINDING_SCHEMA_REFERENCES_REVALIDATED'
          view.responseValidation = 'ARCHIVED_CONTRACT_RECORDED_BINDING_REVALIDATED'
          view.conclusion = validation.value.conclusion; view.candidates = validation.value.hypotheses
          view.suggestions = validation.value.verificationSuggestions; view.repairDirections = validation.value.repairDirections; view.conflict = validation.conflict
        }
        view.source = 'OFFLINE_SIMULATED_PROVIDER'
        view.inputDigest = input.inputDigest; view.diagnosisId = input.payload.diagnosisId; view.requestIds = input.payload.subjectRequestIds
        view.firstFailure = input.payload.firstDeterministicFailure
        view.evidence = input.payload.evidence
        view.sourceDigests = input.payload.sources
        view.checks = input.payload.checks.map(({ checkId, name, status, actual }) => ({ checkId, name, status, actual }))
      } catch (error) {
        view.status = (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as Error).message === 'DIAGNOSIS_BINDING_MATERIAL_UNAVAILABLE' ? 'INSUFFICIENT_EVIDENCE' : 'INVALID'
        view.code = view.status === 'INVALID' ? 'DIAGNOSIS_SAFETY_VALIDATION_REJECTED' : 'DIAGNOSIS_BINDING_MATERIAL_UNAVAILABLE'
        view.candidates = []; view.suggestions = []; view.repairDirections = []
      }
    }
    for (const detail of targets) (detail.supervisorDiagnoses ??= []).push(view)
  }
}

export const defaultDiagnosisResults = (outputsRoot: string) => path.join(outputsRoot, diagnosisResults)
