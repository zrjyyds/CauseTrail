import type { HistoryStore } from './history-store.js'
import type { SupervisorDiagnosisView, TaskDetail } from './contracts.js'
import { readSealedShadow, readShadow } from '../multi-agent/shadow-diagnosis.js'
import { validateSupervisorDiagnosis } from '../multi-agent/supervisor-diagnosis-contract.js'
import { isSafeDiagnosisAdvice } from '../multi-agent/supervisor-diagnosis-preparation.js'
import { projectionHash } from './diagnostic-reference-input.js'
import { captureEventSchema } from './capture-records.js'

export async function loadShadowDiagnosis(store: HistoryStore, details: TaskDetail[], directory: string) {
  try { await store.read(directory, 'shadow-manifest.json') } catch { return }
  try {
    const { manifest, input, result, seal } = await readSealedShadow(directory)
    let detail = details.find(entry => entry.summary.taskId === manifest.taskId && entry.summary.runId === manifest.runId
      && (input.t0.schemaVersion === 1 || entry.summary.id === input.t0.summary.id))
    if (!detail) { detail = { summary: input.t0.summary, events: [], findings: [], evidence: input.t0.evidence, diagnostic: input.diagnostic, evaluation: input.baseEvaluation }; details.push(detail) }
    const view: SupervisorDiagnosisView = { caseId: input.payload.caseId, taskId: manifest.taskId, runId: manifest.runId, targetRole: input.payload.targetRole,
      source: 'OFFLINE_SIMULATED_PROVIDER', proofScope: 'KNOWN_CASE_NOT_BLIND_OFFLINE_CONTRACT_ONLY', status: 'INSUFFICIENT_EVIDENCE', code: 'SHADOW_NO_ACCEPTED_DIAGNOSIS',
      rootCauseStatus: 'NOT_VERIFIED', repairStatus: 'NOT_RUN', authority: 'NONE_READ_ONLY', responseValidation: 'NOT_VERIFIED', candidates: [], suggestions: [], repairDirections: [],
      evidence: input.payload.evidence, checks: input.payload.checks.map(({ checkId, name, status, actual }) => ({ checkId, name, status, actual })),
      inputDigest: input.inputDigest, diagnosisId: manifest.diagnosisId, firstFailure: input.payload.firstDeterministicFailure,
      shadow: { runId: manifest.shadowRunId, policy: manifest.policy, status: 'SEALED', comparison: 'NOT_COMPARABLE', codexBaseline: 'NOT_AVAILABLE', rootAccuracy: 'NOT_SCORABLE', reference: 'NOT_LOADED' } }
    const validation = validateSupervisorDiagnosis(result.diagnosis?.validation?.value, input)
    if (input.t0.schemaVersion === 2) {
      const t0 = input.t0
      const execution = t0.execution
      view.evidence = view.evidence.map(entry => ({ ...entry, fields: { ...entry.fields, ...execution,
        sourceVersionStatus: t0.permittedSourceVersion,
        sourceVersionScope: 'LOCAL_FIRST_FAILURE_OBSERVATION_NOT_EXECUTED_IMAGE_OR_OS_ATTESTATION',
        sourceVersionReason: t0.capture.versionObservation ? 'Read permitted files at first failure observation; not the current workspace' : 'No authorized version capture at failure',
        ...Object.fromEntries((t0.capture.versionObservation?.entries ?? []).flatMap(version => [
          [`version-${version.id}-status`, version.status], [`version-${version.id}-sha256`, version.sha256],
        ])),
      } }))
    }
    const events = captureEventSchema.array().max(576).parse(result.requestObservations)
    const terminal = events.find(event => event.protocolType === 'TERMINAL_RESPONSE_STRUCTURE')
    const transportValid = events.every(event => event.taskId === manifest.taskId && event.runId === manifest.runId && event.role === 'SUPERVISOR')
      && events.filter(event => event.phase === 'PHYSICAL_DISPATCH_ATTEMPTED').length === 1 && events.at(-1)?.phase === 'RESPONSE_VALIDATED'
      && events.some(event => event.protocolType === 'response.completed') && terminal?.modelMatchesExpected === true
    if (!input.payload.applicable && result.diagnosis?.status === 'NOT_APPLICABLE' && result.simulatedPhysicalRequests === 0) { view.status = 'NOT_APPLICABLE'; view.responseValidation = 'NOT_APPLICABLE' }
    else if (result.diagnosis?.ok === true && result.diagnosis.responseContract === 'VALIDATED' && validation.ok && isSafeDiagnosisAdvice(validation.value) && transportValid) {
      view.status = 'VALIDATED'; view.code = 'SHADOW_OFFLINE_CONTRACT_REVALIDATED'; view.responseValidation = 'ARCHIVED_CONTRACT_RECORDED_BINDING_REVALIDATED'
      view.conclusion = validation.value.conclusion; view.candidates = validation.value.hypotheses; view.suggestions = validation.value.verificationSuggestions
      view.repairDirections = validation.value.repairDirections; view.conflict = validation.conflict
    } else if (result.diagnosis) view.status = 'INVALID'
    try {
      const comparison = await store.read(directory, 'comparison.json')
      if (comparison.shadowRunId !== manifest.shadowRunId || comparison.inputDigest !== input.inputDigest || comparison.sealSha256 !== projectionHash(seal)
        || comparison.rootAccuracy !== 'NOT_SCORABLE' || comparison.codexBaseline !== 'NOT_AVAILABLE' || comparison.codexVsCauseTrail !== 'NOT_COMPARABLE') throw new Error('SHADOW_COMPARISON_BINDING')
      if (comparison.referenceLoadedAfterSeal) {
        const record = await store.read(directory, 'post-seal-reference.json')
        if (record.sealSha256 !== projectionHash(seal) || projectionHash(record.reference) !== comparison.referenceSha256
          || record.reference.taskId !== manifest.taskId || record.reference.runId !== manifest.runId || record.reference.t0Sha256 !== manifest.t0Sha256) throw new Error('SHADOW_REFERENCE_BINDING')
      }
      view.shadow!.reference = comparison.referenceLoadedAfterSeal ? 'POST_SEAL_REFERENCE_LOADED' : 'NO_REFERENCE'
      view.shadow!.status = comparison.status === 'PASS_OFFLINE_CONTRACT' ? 'PASS_OFFLINE_CONTRACT' : comparison.status === 'REJECTED' ? 'REJECTED' : 'INSUFFICIENT_EVIDENCE'
    } catch { view.shadow!.status = 'COMPARISON_UNAVAILABLE' }
    ;(detail.supervisorDiagnoses ??= []).push(view)
  } catch {
    try {
      const { manifest, input } = await readShadow(directory)
      let detail = details.find(entry => entry.summary.taskId === manifest.taskId && entry.summary.runId === manifest.runId
        && (input.t0.schemaVersion === 1 || entry.summary.id === input.t0.summary.id))
      if (!detail) { detail = { summary: input.t0.summary, events: [], findings: [], evidence: input.t0.evidence, diagnostic: input.diagnostic }; details.push(detail) }
      ;(detail.supervisorDiagnoses ??= []).push({ caseId: manifest.caseId, taskId: manifest.taskId, runId: manifest.runId, targetRole: input.payload.targetRole,
        status: 'INSUFFICIENT_EVIDENCE', code: 'SHADOW_SEAL_MISSING_OR_INVALID', source: 'NOT_VERIFIED', proofScope: 'KNOWN_CASE_NOT_BLIND_OFFLINE_CONTRACT_ONLY',
        rootCauseStatus: 'NOT_VERIFIED', repairStatus: 'NOT_RUN', authority: 'NONE_READ_ONLY', responseValidation: 'NOT_VERIFIED', candidates: [], suggestions: [], repairDirections: [], evidence: [], checks: [],
        shadow: { runId: manifest.shadowRunId, policy: manifest.policy, status: 'SHADOW_EVIDENCE_INCOMPLETE', codexBaseline: 'NOT_AVAILABLE', comparison: 'NOT_COMPARABLE', rootAccuracy: 'NOT_SCORABLE', reference: 'NOT_LOADED' } })
    } catch { }
  }
}
