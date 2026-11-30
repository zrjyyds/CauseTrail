import { z } from 'zod'
import type { HistoryStore } from './history-store.js'
import type { SupervisorDiagnosisView, TaskDetail } from './contracts.js'
import { projectionHash, referenceHash } from './diagnostic-reference-input.js'
import { diagnosisPreparationSchema, diagnosisT0Path, isSafeDiagnosisAdvice, liveDiagnosisConfig } from '../multi-agent/supervisor-diagnosis-preparation.js'
import { freezeDiagnosisInput, validateSupervisorDiagnosis } from '../multi-agent/supervisor-diagnosis-contract.js'
import { diagnosisMessages } from '../multi-agent/supervisor-diagnosis-prompt.js'
import { captureEventSchema } from './capture-records.js'

const recordSchema = z.object({ schemaVersion: z.literal(1), caseId: z.literal('ref-supervisor-01'), taskId: z.string(), runId: z.string(), requestId: z.string(), diagnosisId: z.string(),
  targetTaskId: z.string(), targetRunId: z.string(), frozenDigest: z.string(), inputDigest: z.string(), t0Sha256: z.string(),
  mode: z.enum(['LIVE_MODEL_DIAGNOSIS', 'OFFLINE_SIMULATED_PROVIDER']), status: z.enum(['PASS_LIVE_MODEL_DIAGNOSIS', 'PASS_OFFLINE_CONTRACT', 'REJECTED']),
  authority: z.literal('NONE_READ_ONLY'), rootAccuracy: z.literal('NOT_SCORABLE'), rootAccuracyDenominator: z.literal(0), toolsExecuted: z.literal(0), repairsExecuted: z.literal(0), checkpointAuthority: z.literal('NONE'),
  state: z.object({ physicalRequests: z.literal(1), realModelRequests: z.union([z.literal(0), z.literal(1)]), billing: z.enum(['POSSIBLY_BILLED_NO_RETRY', 'NO_REAL_MODEL_OFFLINE']),
    httpStatus: z.literal(200), firstError: z.null(), terminal: z.literal('completed'), modelMatches: z.literal(true), responseIdSha256: z.string().regex(/^[a-f0-9]{64}$/),
    usage: z.object({ inputTokens: z.number().int().nonnegative(), outputTokens: z.number().int().nonnegative().max(4096), totalTokens: z.number().int().positive() }),
    logicalRequestId: z.string().regex(/^[\w.:-]{1,180}$/), wireInputDigest: z.string(), droppedObservations: z.literal(0), providerValidated: z.literal(true) }),
  requestObservations: z.array(captureEventSchema).min(2).max(576), result: z.record(z.string(), z.unknown()),
})

export async function loadPreparedDiagnosis(store: HistoryStore, details: TaskDetail[], directory: string) {
  let manifest: z.infer<typeof diagnosisPreparationSchema>
  let input: ReturnType<typeof freezeDiagnosisInput>
  try {
    manifest = diagnosisPreparationSchema.parse(await store.read(directory, 'frozen-diagnosis.json'))
    const { frozenDigest, ...body } = manifest
    const raw = await store.readText(directory, 't0.json')
    const original = await store.readText(store.outputsRoot, diagnosisT0Path)
    input = freezeDiagnosisInput(JSON.parse(raw), manifest.diagnosisId)
    if (projectionHash(body) !== frozenDigest || projectionHash(manifest.config) !== projectionHash(liveDiagnosisConfig)
      || referenceHash(raw) !== manifest.t0Sha256 || referenceHash(original) !== manifest.t0Sha256 || input.inputDigest !== manifest.inputDigest || projectionHash(diagnosisMessages(input)) !== manifest.messagesSha256
      || input.payload.caseId !== manifest.caseId || input.payload.taskId !== manifest.targetTaskId || input.payload.runId !== manifest.targetRunId) return
  } catch { return }
  const targets = details.filter(detail => detail.summary.taskId === manifest.targetTaskId && detail.summary.runId === manifest.targetRunId)
  if (!targets.length) return
  const view: SupervisorDiagnosisView = { caseId: manifest.caseId, taskId: manifest.targetTaskId, runId: manifest.targetRunId, targetRole: 'SUPERVISOR',
    status: 'INSUFFICIENT_EVIDENCE', code: 'DIAGNOSIS_PREPARED_NOT_EXECUTED_OR_INCOMPLETE', source: 'NOT_VERIFIED', proofScope: 'KNOWN_CASE_NOT_BLIND_OFFLINE_CONTRACT_ONLY',
    rootCauseStatus: 'NOT_VERIFIED', repairStatus: 'NOT_RUN', authority: 'NONE_READ_ONLY', responseValidation: 'NOT_VERIFIED', candidates: [], suggestions: [], repairDirections: [], evidence: [], checks: [] }
  let claim: Record<string, any> | undefined
  try { claim = await store.read(directory, 'live-authorization-consumed.json') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return }
  let resultPath = 'live-result/result.json'
  let ready: Record<string, any> | undefined
  if (!claim) {
    try {
      ready = await store.read(directory, 'precheck-ready.json')
      if (ready.frozenDigest !== manifest.frozenDigest || !/^precheck-[a-f0-9-]{36}$/.test(ready.resultDirectory) || ready.realModelRequests !== 0) return
      resultPath = `${ready.resultDirectory}/result.json`
    } catch { return }
  }
  try {
    const raw = await store.read(directory, resultPath)
    if (ready && projectionHash(raw) !== ready.resultSha256) throw new Error('INVALID')
    const record = recordSchema.parse(raw)
    const live = record.mode === 'LIVE_MODEL_DIAGNOSIS'
    if (record.taskId !== manifest.taskId || record.runId !== manifest.runId || record.requestId !== manifest.requestId || record.diagnosisId !== manifest.diagnosisId
      || record.targetTaskId !== manifest.targetTaskId || record.targetRunId !== manifest.targetRunId || record.inputDigest !== manifest.inputDigest
      || record.frozenDigest !== manifest.frozenDigest || record.t0Sha256 !== manifest.t0Sha256 || record.state.wireInputDigest !== manifest.messagesSha256
      || record.state.usage.totalTokens !== record.state.usage.inputTokens + record.state.usage.outputTokens) throw new Error('INVALID')
    if (live !== !!claim || record.state.realModelRequests !== (live ? 1 : 0) || record.status !== (live ? 'PASS_LIVE_MODEL_DIAGNOSIS' : 'PASS_OFFLINE_CONTRACT')
      || record.state.billing !== (live ? 'POSSIBLY_BILLED_NO_RETRY' : 'NO_REAL_MODEL_OFFLINE')) throw new Error('INVALID')
    if (live && (!claim || claim.source !== 'EXPLICIT_LOCAL_HUMAN_APPROVAL' || claim.frozenDigest !== manifest.frozenDigest
      || claim.taskId !== manifest.taskId || claim.runId !== manifest.runId || claim.requestId !== manifest.requestId || claim.inputDigest !== manifest.inputDigest
      || projectionHash(claim.config) !== projectionHash(manifest.config) || claim.maxPhysicalRequests !== 1)) throw new Error('INVALID')
    const dispatch = await store.read(directory, resultPath.replace('result.json', 'dispatch.json'))
    if (dispatch.taskId !== manifest.taskId || dispatch.runId !== manifest.runId || dispatch.requestId !== manifest.requestId || dispatch.frozenDigest !== manifest.frozenDigest
      || dispatch.inputDigest !== input.inputDigest || dispatch.wireInputDigest !== manifest.messagesSha256 || dispatch.mode !== record.mode
      || dispatch.logicalRequestId !== record.state.logicalRequestId || dispatch.physicalRequests !== 1) throw new Error('INVALID')
    const events = record.requestObservations
    if (events.some((event, index) => event.taskId !== manifest.taskId || event.runId !== manifest.runId || event.requestId !== record.state.logicalRequestId
      || event.role !== 'SUPERVISOR' || event.providerId !== 'trial-supervisor' || event.model !== 'gpt-6.1-sol' || event.ordinal !== index + 1)
      || new Set(events.map(event => event.eventId)).size !== events.length
      || events.filter(event => event.phase === 'PHYSICAL_DISPATCH_ATTEMPTED').length !== 1
      || !events.some(event => event.phase === 'HTTP_RESPONSE' && event.httpStatus === 200 && event.sseContentType === false)) throw new Error('INVALID')
    const result = record.result
    if (result.ok !== true || result.mode !== 'DIAGNOSIS' || result.inputDigest !== input.inputDigest || result.executionAuthorized !== false
      || result.responseContract !== 'VALIDATED' || result.repairStatus !== 'NOT_RUN' || result.checkpointAuthority !== 'NONE'
      || result.status !== (live ? 'PASS_LIVE_CONTRACT' : 'PASS_OFFLINE_CONTRACT') || projectionHash(result.usage) !== projectionHash(record.state.usage)) throw new Error('INVALID')
    const validation = validateSupervisorDiagnosis((result.validation as { value?: unknown })?.value, input)
    if (!validation.ok || validation.conflict || !isSafeDiagnosisAdvice(validation.value)) throw new Error('INVALID')
    view.status = 'VALIDATED'; view.code = 'DIAGNOSIS_PREPARED_BINDING_REVALIDATED'
    view.source = record.mode; view.proofScope = live ? 'KNOWN_CASE_LIVE_FUNCTIONAL_NOT_BLIND' : 'KNOWN_CASE_NOT_BLIND_OFFLINE_CONTRACT_ONLY'
    view.responseValidation = 'ARCHIVED_CONTRACT_RECORDED_BINDING_REVALIDATED'
    view.executionIdentity = { taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId, mode: record.mode, billing: record.state.billing }
    view.inputDigest = input.inputDigest; view.diagnosisId = manifest.diagnosisId; view.requestIds = input.payload.subjectRequestIds
    view.firstFailure = input.payload.firstDeterministicFailure; view.conclusion = validation.value.conclusion; view.candidates = validation.value.hypotheses
    view.suggestions = validation.value.verificationSuggestions; view.repairDirections = validation.value.repairDirections
    view.evidence = input.payload.evidence; view.sourceDigests = input.payload.sources
    view.checks = input.payload.checks.map(({ checkId, name, status, actual }) => ({ checkId, name, status, actual }))
  } catch (error) {
    view.status = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'INSUFFICIENT_EVIDENCE' : 'INVALID'
    view.code = view.status === 'INVALID' ? 'DIAGNOSIS_PREPARED_RESULT_REJECTED' : 'DIAGNOSIS_RESULT_NOT_PUBLISHED_EVIDENCE_INCOMPLETE'
  }
  for (const detail of targets) (detail.supervisorDiagnoses ??= []).push(view)
}
