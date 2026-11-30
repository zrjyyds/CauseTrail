import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessDiagnosisProtocolV2, prepareDiagnosticRowV2 } from '../scripts/causetrail-diagnosis-protocol-v2.js'
import { byteSha, diagnosisModel } from '../scripts/causetrail-experiment-diagnosis.js'

const row = prepareDiagnosticRowV2('sample-01', 'C', 'EVALUATION', [
  { id: 'outer', observation: 'Command exited 1.' },
  { id: 'first', observation: 'A local import was rejected.' },
])
const answer = () => ({
  mode: 'DIAGNOSIS', schemaVersion: 1, binding: { ...row.binding },
  observations: [{ evidenceId: 'first', field: 'observation', value: row.evidence[1]!.observation }],
  firstFailure: { code: 'IMPORT_REJECTED', evidenceReferences: ['first'] },
  hypotheses: [{ id: 'h1', description: 'The local import may be incompatible.', status: 'HYPOTHESIS',
    supportingEvidence: ['first'], opposingEvidence: [] as string[], missingEvidence: ['Exact compiler input'],
    verification: { description: 'Compare the retained import with the compiler grammar.',
      wouldDisconfirm: 'The stored import satisfies the grammar.', evidenceReferences: ['first'] } }],
  verificationSuggestions: [], repairDirections: [],
  conclusion: { status: 'INSUFFICIENT_EVIDENCE', explanation: 'No root cause is verified.', missingEvidence: [] },
})
function review(value: ReturnType<typeof answer>) {
  const response = { model: diagnosisModel, id: 'offline-fixture', status: 'completed', output: [
    { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(value) }] },
  ] }
  return assessDiagnosisProtocolV2(Buffer.from(JSON.stringify(response)), 200, row)
}

test('V2 retains named checks losslessly and keeps alternatives in an abstention advisory-only', () => {
  assert.equal(byteSha(row.body), row.bodySha256)
  const value = answer(), result = review(value)
  assert.equal(result.originalStatus, 'RESPONSE_REJECTED')
  assert.equal(result.status, 'ACCEPTED_ADVISORY')
  if (result.status !== 'ACCEPTED_ADVISORY') throw new Error(result.code)
  assert.equal(result.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(result.abstentionAlternatives, true)
  assert.deepEqual(JSON.parse(result.normalized.hypotheses[0]!.verification), value.hypotheses[0]!.verification)
  assert.deepEqual(result.normalized.conclusion, value.conclusion)
})

test('V2 still rejects wrong identity, invented facts, evidence IDs, certainty and secret-shaped material', () => {
  const crossRun = answer()
  crossRun.binding.runId = 'sample-02'
  assert.equal(review(crossRun).code, 'EXPERIMENT_DIAGNOSIS_BINDING_REJECTED')
  const fact = answer()
  fact.observations[0]!.value = 'The validator passed.'
  assert.equal(review(fact).code, 'DIAGNOSIS_V2_FACT_REJECTED')
  const reference = answer()
  reference.hypotheses[0]!.verification.evidenceReferences = ['absent']
  assert.equal(review(reference).code, 'DIAGNOSIS_V2_REFERENCE_REJECTED')
  const assertion = answer()
  assertion.conclusion.explanation = 'The root cause is VERIFIED.'
  assert.equal(review(assertion).code, 'DIAGNOSIS_V2_SCHEMA_REJECTED')
  const secret = answer()
  secret.conclusion.explanation = 'password: synthetic-test-value'
  assert.equal(review(secret).code, 'EXPERIMENT_RESPONSE_SECRET_REJECTED')
  const contradictory = answer()
  contradictory.hypotheses[0]!.opposingEvidence = ['first']
  assert.equal(review(contradictory).code, 'DIAGNOSIS_V2_SCOPE_REJECTED')
})
