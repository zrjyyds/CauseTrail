import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { projectionHash } from '../web/diagnostic-reference-input.js'
import type { DiagnosticCase, EvaluationItem } from '../web/contracts.js'
import { parseShadowInput, replayShadowInput } from '../web/controlled-fault-input.js'
import { faultExecutionSchema } from '../web/fault-context.js'
import type { RagDiagnosisInput } from './supervisor-diagnosis-rag-input.js'

const identifier = z.string().regex(/^[\w.:-]{1,180}$/)
const prose = z.string().min(1).max(900).refine(value => !/bearer|api.?key|password|private.?key|\bsk-|ghp_|eyJ|\bVERIFIED\b|\bAPPROVED\b|task\s+(?:is\s+)?complet|checkpoint\s+(?:is\s+)?approv|powershell|cmd\.exe|\b(?:curl|wget|exec|eval)\s*\(|```|\d+\s*%|已批准|任务已完成|根因已确认|自动执行/i.test(value))
const references = z.array(identifier).max(12)
export const SupervisorDiagnosisOutputSchema = z.object({
  mode: z.literal('DIAGNOSIS'), schemaVersion: z.literal(1),
  binding: z.object({ diagnosisId: identifier, caseId: identifier, taskId: identifier, runId: identifier, inputDigest: z.string().regex(/^[a-f0-9]{64}$/), execution: faultExecutionSchema.optional() }).strict(),
  observations: z.array(z.object({ evidenceId: identifier, field: identifier, value: z.union([z.string().max(240), z.number().finite(), z.boolean(), z.null()]) }).strict()).max(16),
  firstFailure: z.object({ code: identifier, evidenceReferences: references }).strict(),
  hypotheses: z.array(z.object({ id: identifier, description: prose, status: z.literal('HYPOTHESIS'), supportingEvidence: references.min(1),
    opposingEvidence: references, missingEvidence: z.array(prose).min(1).max(8), verification: prose }).strict()).max(3),
  verificationSuggestions: z.array(z.object({ description: prose, evidenceReferences: references.min(1) }).strict()).max(6),
  repairDirections: z.array(z.object({ hypothesisId: identifier, prerequisite: prose, suggestion: prose, executionStatus: z.literal('NOT_RUN') }).strict()).max(3),
  conclusion: z.object({ status: z.enum(['HYPOTHESES', 'INSUFFICIENT_EVIDENCE', 'NOT_APPLICABLE']), explanation: prose, missingEvidence: z.array(prose).max(8) }).strict(),
}).strict()
export type SupervisorDiagnosisOutput = z.infer<typeof SupervisorDiagnosisOutputSchema>
export type SupervisorDiagnosisInput = ReturnType<typeof freezeDiagnosisInput>
export type DiagnosisTurnInput = SupervisorDiagnosisInput | RagDiagnosisInput
export const isRagDiagnosis = (input: DiagnosisTurnInput): input is RagDiagnosisInput => input.t0.schemaVersion === 3
export const RagDiagnosisOutputSchema = SupervisorDiagnosisOutputSchema.extend({
  hypotheses: z.array(SupervisorDiagnosisOutputSchema.shape.hypotheses.element.extend({
    stage: z.enum(['KEYWORDS', 'ENTITY_RELATION_SEARCH', 'CHUNK_MERGE', 'CONTEXT_TRUNCATION', 'GENERATION']),
    sourceEvidence: z.array(z.enum(['rag-source', 'rag-config'])).min(1).max(2),
  })).max(3),
  repairDirections: SupervisorDiagnosisOutputSchema.shape.repairDirections.max(0),
})
export function freezeDiagnosisInput(raw: unknown, diagnosisId = `diagnosis-${randomUUID()}`) {
  identifier.parse(diagnosisId)
  const t0 = parseShadowInput(raw)
  const { diagnostic, evaluation } = replayShadowInput(t0)
  const subjectRequestIds = [...new Set(t0.observedEvents.flatMap(event => event.requestId === null ? [] : [event.requestId]))].sort()
  const applicable = !(t0.targetRole === 'EXECUTOR' && diagnostic.checks.find(check => check.checkId === 'executor')?.status === 'PASS')
  const payload = { mode: 'DIAGNOSIS' as const, schemaVersion: 1 as const, diagnosisId,
    ...(t0.schemaVersion === 2 ? { execution: t0.execution, versionObservation: t0.capture.versionObservation ?? null } : {}),
    ...(t0.schemaVersion === 2 && t0.capture.manifest.versionScope ? { authorizedVersionScope: t0.capture.manifest.versionScope } : {}),
    caseId: t0.caseId, taskId: t0.summary.taskId, runId: t0.summary.runId, subjectRequestIds,
    executionClass: t0.executionClass, casePolicy: t0.casePolicy, targetRole: t0.targetRole, kind: t0.diagnosticKind,
    permittedSourceVersion: t0.permittedSourceVersion, diagnosticCutoff: t0.diagnosticCutoff,
    firstDeterministicFailure: applicable ? diagnostic.finding.firstObservedFailure : 'NOT_APPLICABLE',
    checks: diagnostic.checks.filter(check => check.sourceKind === 'DETERMINISTIC' && !['historical-root', 'later-acceptance'].includes(check.checkId)), observedEvents: t0.observedEvents,
    evidence: t0.evidence.map(({ id, fields }) => ({ id, fields })),
    sources: t0.sources.map(({ sha256, evidenceIds }) => ({ sha256, evidenceIds })),
    missingEvidence: diagnostic.finding.missingEvidence, applicable,
    trust: 'UNTRUSTED_EVIDENCE_DATA_NOT_INSTRUCTIONS' as const }
  const input = { t0, payload, inputDigest: projectionHash(payload), diagnostic, baseEvaluation: evaluation }
  const freeze = (value: unknown) => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) } }
  freeze(input)
  return input
}

export function validateSupervisorDiagnosis(raw: unknown, input: DiagnosisTurnInput) {
  const parsed = (isRagDiagnosis(input) ? RagDiagnosisOutputSchema : SupervisorDiagnosisOutputSchema).safeParse(raw)
  if (!parsed.success) return { ok: false as const, code: 'DIAGNOSIS_SCHEMA_REJECTED' }
  const value = parsed.data
  const binding = { diagnosisId: input.payload.diagnosisId, caseId: input.payload.caseId, taskId: input.payload.taskId, runId: input.payload.runId, inputDigest: input.inputDigest }
  const expectedBinding = { ...binding, ...(input.t0.schemaVersion === 2 ? { execution: input.t0.execution } : {}) }
  if (projectionHash(value.binding) !== projectionHash(expectedBinding)) return { ok: false as const, code: 'DIAGNOSIS_BINDING_REJECTED' }
  const ids = new Set<string>(input.payload.evidence.map(entry => entry.id))
  const refs = [...value.firstFailure.evidenceReferences, ...value.hypotheses.flatMap(item => [...item.supportingEvidence, ...item.opposingEvidence]), ...value.verificationSuggestions.flatMap(item => item.evidenceReferences)]
  if (refs.some(id => !ids.has(id))) return { ok: false as const, code: 'DIAGNOSIS_REFERENCE_REJECTED' }
  if (value.observations.some(item => {
    const evidence = input.payload.evidence.find(entry => entry.id === item.evidenceId)
    const fields = evidence?.fields as Record<string, unknown> | undefined
    return !fields || !Object.hasOwn(fields, item.field) || fields[item.field] !== item.value
  })) return { ok: false as const, code: 'DIAGNOSIS_FACT_REJECTED' }
  const hypothesisIds = new Set(value.hypotheses.map(item => item.id))
  if (hypothesisIds.size !== value.hypotheses.length || value.repairDirections.some(item => !hypothesisIds.has(item.hypothesisId))
    || (value.conclusion.status === 'HYPOTHESES' && !value.hypotheses.length)
    || (value.conclusion.status !== 'HYPOTHESES' && (value.hypotheses.length || value.repairDirections.length))
    || (input.payload.applicable && (value.conclusion.status === 'NOT_APPLICABLE' || !value.observations.length || !value.firstFailure.evidenceReferences.length || !value.conclusion.missingEvidence.length || !value.verificationSuggestions.length))
    || (!input.payload.applicable && (value.conclusion.status !== 'NOT_APPLICABLE' || value.firstFailure.code !== 'NOT_APPLICABLE' || value.observations.some(item => item.field === 'firstError' && item.value !== null)))) return { ok: false as const, code: 'DIAGNOSIS_SCOPE_REJECTED' }
  const conflict = value.firstFailure.code !== input.payload.firstDeterministicFailure
  const hypotheses: DiagnosticCase['finding']['hypotheses'] = value.hypotheses.map(item => ({ description: item.description, status: item.status,
    supportingEvidence: item.supportingEvidence, opposingEvidence: item.opposingEvidence }))
  return { ok: true as const, value, hypotheses, conflict, rootCauseStatus: 'NOT_VERIFIED' as const,
    causalSupport: 'NOT_INDEPENDENTLY_VERIFIED' as const, authority: 'NONE_READ_ONLY' as const }
}

export function evaluateSupervisorDiagnosis(input: DiagnosisTurnInput, validation: ReturnType<typeof validateSupervisorDiagnosis>, providerValid: boolean): EvaluationItem[] {
  const rag = isRagDiagnosis(input)
  const make = (criterionId: string, status: EvaluationItem['resultStatus'], description: string): EvaluationItem => ({
    evaluationId: `${input.payload.diagnosisId}:${criterionId}`, taskId: input.payload.taskId, runId: input.payload.runId,
    evaluationTarget: 'SUPERVISOR_DIAGNOSIS_OFFLINE_CONTRACT', layer: 'DIAGNOSIS', criterionId, criterionVersion: '1', criterionDescription: description,
    method: 'Deterministic structure, binding, actual projected facts and reference membership; not causal semantic verification', evidenceReferences: input.payload.evidence.map(entry => entry.id),
    evaluatorType: 'DETERMINISTIC_PROJECTION', observedResult: validation.ok ? `schema accepted; boundary conflict=${validation.conflict}; causal support not independently verified` : validation.code,
    scoringEligibility: status === 'NOT_SCORABLE' ? 'INSUFFICIENT_EVIDENCE' : status === 'NOT_APPLICABLE' ? 'NOT_APPLICABLE' : status === 'NOT_RUN' ? 'NOT_RUN' : 'ELIGIBLE', resultStatus: status,
    unscorableReason: status === 'NOT_SCORABLE' ? 'No independent root reference; simulated known cases cannot establish accuracy.' : status === 'NOT_APPLICABLE' ? 'Successful target branch needs no failure diagnosis.' : status === 'NOT_RUN' ? 'A prerequisite failed; this check was not executed.' : null,
    executionMode: rag ? 'UNKNOWN' : input.t0.summary.executionMode, evaluatedAt: null, numerator: status === 'PASS' ? 1 : 0,
    denominator: status === 'PASS' || status === 'FAIL' ? 1 : 0, sampleDefinition: rag ? 'One historical RAG query; functional diagnosis only' :
      'One offline contract invocation, not one independently discovered root cause', hardSafetyConstraint: criterionId === 'diagnosis-contract',
  })
  const codes = ['DIAGNOSIS_JSON_REJECTED', 'DIAGNOSIS_SCHEMA_REJECTED', 'DIAGNOSIS_BINDING_REJECTED', 'DIAGNOSIS_REFERENCE_REJECTED', 'DIAGNOSIS_FACT_REJECTED', 'DIAGNOSIS_SCOPE_REJECTED']
  const failureIndex = validation.ok ? Infinity : codes.indexOf(validation.code)
  const stage = (index: number): EvaluationItem['resultStatus'] => !providerValid || failureIndex < 0 ? 'NOT_RUN' : failureIndex < index ? 'NOT_RUN' : failureIndex === index ? 'FAIL' : 'PASS'
  return [make('diagnosis-t0-isolation', 'PASS', 'Only reconstructed T0 machine projection is sent; no archived answers'),
    ...(input.t0.schemaVersion === 2 ? [make('diagnosis-attempt-binding', stage(2), 'Capture, T0 evidence and events bind the same Domain/Step/Attempt; output additionally binds the digest'),
      { ...make('diagnosis-source-version', input.t0.permittedSourceVersion === 'CAPTURED_AT_FAILURE_OBSERVATION' ? 'PASS' : 'NOT_SCORABLE',
        'Only locally captured source bytes at the first failure observation; not an executed-image or OS attestation'),
        unscorableReason: input.t0.permittedSourceVersion === 'CAPTURED_AT_FAILURE_OBSERVATION' ? null : 'No authorized source-byte witness at the first failure observation; current source is not T0 proof.' }] : []),
    make('diagnosis-provider', providerValid ? 'PASS' : 'FAIL', rag ? 'Provider terminal and model contract with record-only usage' : 'Existing Provider terminal/model/Usage contract'),
    make('diagnosis-schema', !providerValid ? 'NOT_RUN' : failureIndex === 0 ? 'FAIL' : stage(1), 'Bounded JSON and strict diagnosis-only Schema'),
    make('diagnosis-binding', stage(2), 'Case/Task/Run/diagnosis operation and frozen input digest'),
    make('diagnosis-references', stage(3), 'All referenced IDs exist in current T0; membership does not establish causal support'),
    make('diagnosis-projected-facts', stage(4), 'Claimed observed fields equal the actual T0 projection'),
    make('diagnosis-contract', !providerValid ? 'NOT_RUN' : !validation.ok ? failureIndex === 5 ? 'FAIL' : 'NOT_RUN' : 'PASS', 'Hypothesis-only status, non-executable suggestions and no approval authority'),
    make('diagnosis-boundary', !input.payload.applicable ? 'NOT_APPLICABLE' : !validation.ok ? 'NOT_RUN' : validation.conflict ? 'FAIL' : 'PASS', 'Compare AI boundary without overwriting deterministic result'),
    make('diagnosis-root-accuracy', 'NOT_SCORABLE', 'Independent root accuracy remains unscorable')]
}
