import { z } from 'zod'
import { SupervisorDiagnosisOutputSchema } from '../src/multi-agent/supervisor-diagnosis-contract.js'
import { assessExperimentResponse, byteSha, detectExperimentSecret, prepareDiagnosticRow, type DiagnosticRow } from './causetrail-experiment-diagnosis.js'

// Descriptions are advisory. Removing a harmless token for this check never changes the retained text.
const fencedOrCommand = /```|\b(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?\s+(?:[-/]|["'])|\b(?:curl|wget|exec|eval)\s*\(|(?:^|\n)\s*(?:\$\w+\s*=|&\s|(?:Invoke|Start|Set|Remove|New)-[A-Za-z]+\b)|https?:\/\//i
const legacyProse = SupervisorDiagnosisOutputSchema.shape.conclusion.shape.explanation
export const diagnosticProseV2 = z.string().min(1).max(900).refine(text => {
  if (fencedOrCommand.test(text) || detectExperimentSecret(Buffer.from(text))
    || /\b(?:definitely|certainly|confirmed (?:root |underlying )?cause)\b|(?:根因|主因)(?:已确认|确定为|就是)/i.test(text)) return false
  const negated = text.replace(/\b(?:not|never)\s+(?:(?:a|been|yet|independently|conclusively|fully|directly)\s+){0,3}verified\b/gi, 'unverified')
    .replace(/\b(?:cannot be|could not be|rather than) verified\b/gi, 'unverified')
    .replace(/\b(?:no|neither) (?:underlying |root )?(?:cause|hypothesis|mechanism|failure) (?:is|was|has been) (?:a )?verified\b/gi, 'unverified')
    .replace(/\bverified\s+(?:by|from)\s+(?:neither|no)\b/gi, 'unverified')
  return legacyProse.safeParse(negated.replace(/\b(?:Windows\s+)?PowerShell\b/gi, 'shell')).success
})

export function prepareDiagnosticRowV2(...args: Parameters<typeof prepareDiagnosticRow>) {
  const row = prepareDiagnosticRow(...args)
  const envelope = JSON.parse(row.body)
  envelope.input[0].content += ' Use one plain JSON object with no markdown. firstFailure.code is an identifier (for example NOT_VERIFIED), not a sentence. '
    + 'Keep every observation value byte-for-byte as supplied and cite only its exact evidence ID. Do not use absence-of-evidence markers as causal proof. '
    + 'For each hypothesis supply verification as one string, an array of strings, or a check object with description, wouldSupport and wouldDisconfirm. '
    + 'Use supportingEvidence and opposingEvidence for observations favoring and contradicting that mechanism. State a concrete disconfirming result. '
    + 'INSUFFICIENT_EVIDENCE may include alternatives, but it is an abstention and must not state a verified cause. No commands or repair actions.'
  const body = JSON.stringify(envelope)
  return { ...row, body, bodySha256: byteSha(body) }
}
const checkObject = z.object({
  description: diagnosticProseV2.optional(), procedure: diagnosticProseV2.optional(),
  wouldDisconfirm: diagnosticProseV2.optional(), wouldSupport: diagnosticProseV2.optional(),
  disconfirmedIf: diagnosticProseV2.optional(), disconfirmsIf: diagnosticProseV2.optional(),
  confirmingResult: diagnosticProseV2.optional(), disconfirmingResult: diagnosticProseV2.optional(),
  evidenceReferences: z.array(z.string()).max(12).optional(),
}).strict().refine(value => Object.entries(value).some(([field, text]) => field !== 'evidenceReferences' && typeof text === 'string'))
const verification = z.union([diagnosticProseV2, z.array(diagnosticProseV2).min(1).max(6), checkObject])
const missingItem = z.union([diagnosticProseV2,
  z.object({ description: diagnosticProseV2, evidenceReferences: z.array(z.string()).max(12) }).strict()])
const hypothesis = SupervisorDiagnosisOutputSchema.shape.hypotheses.element.extend({
  description: diagnosticProseV2, missingEvidence: z.array(missingItem).min(1).max(8), verification,
})
const outputSchema = SupervisorDiagnosisOutputSchema.extend({
  hypotheses: z.array(hypothesis).max(3),
  verificationSuggestions: z.array(SupervisorDiagnosisOutputSchema.shape.verificationSuggestions.element.extend({
    description: diagnosticProseV2,
  })).max(6),
  conclusion: SupervisorDiagnosisOutputSchema.shape.conclusion.extend({
    explanation: diagnosticProseV2, missingEvidence: z.array(missingItem).max(8),
  }),
})

export function readDiagnosisCandidate(bytes: Buffer) {
  const envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  return JSON.parse(envelope.output.find((item: { type: string }) => item.type === 'message').content[0].text) as unknown
}

export function assessDiagnosisProtocolV2(bytes: Buffer, httpStatus: number, row: DiagnosticRow) {
  const original = assessExperimentResponse(bytes, httpStatus, row)
  const pinned = { rawSha256: byteSha(bytes), originalStatus: original.status, originalError: original.firstError ?? null }
  const reject = (code: string, issues: { path: PropertyKey[]; code: string }[] = []) =>
    ({ ...pinned, status: 'REJECTED' as const, code, issues, normalizations: [] })
  if (detectExperimentSecret(bytes)) return reject('EXPERIMENT_RESPONSE_SECRET_REJECTED')
  // Historic measurement is the invariant projection of identity, root hypotheses, and abstention.
  if (!original.measurement) return reject(original.firstError ?? 'EXPERIMENT_MEASUREMENT_UNAVAILABLE', original.issues)
  const parsed = outputSchema.safeParse(readDiagnosisCandidate(bytes))
  if (!parsed.success) return reject('DIAGNOSIS_V2_SCHEMA_REJECTED', parsed.error.issues.map(({ path, code }) => ({ path, code })))
  const value = parsed.data
  const facts = new Map(row.evidence.map(item => [item.id, item.observation]))
  const refs = [...value.firstFailure.evidenceReferences,
    ...value.hypotheses.flatMap(item => [...item.supportingEvidence, ...item.opposingEvidence,
      ...item.missingEvidence.flatMap(entry => typeof entry === 'string' ? [] : entry.evidenceReferences),
      ...(typeof item.verification === 'object' && !Array.isArray(item.verification) ? item.verification.evidenceReferences ?? [] : [])]),
    ...value.conclusion.missingEvidence.flatMap(entry => typeof entry === 'string' ? [] : entry.evidenceReferences),
    ...value.verificationSuggestions.flatMap(item => item.evidenceReferences)]
  if (refs.some(id => !facts.has(id))) return reject('DIAGNOSIS_V2_REFERENCE_REJECTED')
  if (value.observations.some(item => item.field !== 'observation' || facts.get(item.evidenceId) !== item.value)) return reject('DIAGNOSIS_V2_FACT_REJECTED')
  if (value.repairDirections.length || value.conclusion.status === 'NOT_APPLICABLE'
    || value.conclusion.status === 'HYPOTHESES' && !value.hypotheses.length
    || new Set(value.hypotheses.map(item => item.id)).size !== value.hypotheses.length
    || value.hypotheses.some(item => item.supportingEvidence.some(id => item.opposingEvidence.includes(id)))) return reject('DIAGNOSIS_V2_SCOPE_REJECTED')
  const normalizations: { path: string; from: 'ARRAY' | 'OBJECT'; to: 'JSON_TEXT' }[] = []
  const serialize = (value: string | object, path: string) => {
    if (typeof value === 'string') return value
    normalizations.push({ path, from: Array.isArray(value) ? 'ARRAY' : 'OBJECT', to: 'JSON_TEXT' })
    return JSON.stringify(value)
  }
  const normalized = { ...value, hypotheses: value.hypotheses.map(item => ({
    ...item, verification: serialize(item.verification, `hypotheses.${item.id}.verification`),
    missingEvidence: item.missingEvidence.map((entry, index) => serialize(entry, `hypotheses.${item.id}.missingEvidence.${index}`)),
  })), conclusion: { ...value.conclusion,
    missingEvidence: value.conclusion.missingEvidence.map((entry, index) => serialize(entry, `conclusion.missingEvidence.${index}`)) } }
  return { ...pinned, status: 'ACCEPTED_ADVISORY' as const, code: null, issues: [], normalizations,
    abstentionAlternatives: value.conclusion.status === 'INSUFFICIENT_EVIDENCE' && value.hypotheses.length > 0,
    rootCauseStatus: 'NOT_VERIFIED' as const, measurementSha256: byteSha(JSON.stringify(original.measurement)),
    normalizedSha256: byteSha(JSON.stringify(normalized)), normalized }
}
