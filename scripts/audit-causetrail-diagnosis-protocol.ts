import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { assessExperimentResponse, byteSha, rowKey, verifyExperimentCollection, verifyFixedDiagnosisCollection } from './causetrail-experiment-diagnosis.js'
import { assessDiagnosisProtocolV2, readDiagnosisCandidate } from './causetrail-diagnosis-protocol-v2.js'
import { inspectExtendedScope, readExtendedPlan } from './causetrail-extended-run.js'

const outputs = path.resolve(import.meta.dirname, '../../outputs')
const base = path.join(outputs, 'causetrail-final-product-experiments-20261127-01')
const recovery = path.join(base, 'E2_EXTENDED_RECOVERY_20261127')
const formal = path.join(outputs, 'causetrail-p2-3-final-e2-e3-20261127-04/diagnosis-experiment-evidence')
const [output, ...extra] = process.argv.slice(2)
assert.ok(output && path.isAbsolute(output) && !extra.length)
function read(filename: string, expected?: string) {
  const bytes = readFileSync(filename)
  if (expected) assert.equal(byteSha(bytes), expected)
  return JSON.parse(bytes.toString('utf8'))
}
const oldPlanPath = path.join(base, 'E2_E3_ISOLATED_POSTS/EXPERIMENT_POST_PLAN.json')
const oldSha = '86ba58873a858f3d375928756845368376b10123ce5e24dab65306897b0367c2'
const oldPlan = read(oldPlanPath, oldSha)
await verifyExperimentCollection({ plan: oldPlanPath, sha256: oldSha, output: formal })
const previousPlan = read(oldPlan.priorFormal.plan.path, oldPlan.priorFormal.plan.sha256)
const sources = new Map([...previousPlan.inheritedPilot.evidence, ...oldPlan.priorFormal.evidence].map(entry => [rowKey(entry), entry]))
const planSha = 'beba65806b8617c6a134c3f2f301c1bcc5e9470999c69fcc854272eec6b28b40'
const plan = readExtendedPlan(path.join(recovery, 'EXTENDED_POST_PLAN.json'), planSha)
const { inherited, pending } = await inspectExtendedScope(plan)
const evidence = path.join(recovery, 'diagnosis-evidence')
await verifyFixedDiagnosisCollection({ output: evidence, sha256: planSha }, pending, inherited.length)
const scores = read(path.join(recovery, 'FINAL_SCORED.json'), '3a95053ff819f189f3afe6cea805a348321db128587e1042cc82cb45efc2fb73')
const index = read(path.join(recovery, 'SCORE_INDEX.json'), plan.scoreIndexSha256)
const scoreBySlot = new Map(scores.rows.map((row: import('node:util').InspectOptions & { sample: string; arm: string }) => [rowKey(row), row]))
const bySample = new Map(index.rows.map((row: { sample: string }) => [row.sample, row]))
assert.equal(scoreBySlot.size, 216)
const rows = []
for (const [i, row] of [...oldPlan.rows.slice(0, 27), ...plan.rows].entries()) {
  const key = rowKey(row), score: any = scoreBySlot.get(key), label: any = bySample.get(row.sample)
  assert.ok(score && label)
  const dir = path.join(i < 27 ? formal : i < 27 + inherited.length ? plan.prior!.output : evidence, key)
  const historic: any = sources.get(key)
  if (!score.rawSha256) continue
  const result = read(historic?.result.path ?? path.join(dir, 'result.json'))
  const bytes = readFileSync(historic?.response.path ?? path.join(dir, 'response.bin'))
  assert.equal(byteSha(bytes), score.rawSha256)
  const original = assessExperimentResponse(bytes, result.httpStatus, row)
  assert.equal(original.status, score.executionStatus)
  const next = assessDiagnosisProtocolV2(bytes, result.httpStatus, row)
  const flags = new Set<string>()
  const findings: { field: string; code: string }[] = []
  if (original.status !== 'VALIDATED') {
    const candidate: any = readDiagnosisCandidate(bytes)
    for (const issue of original.issues ?? []) {
      const value = issue.path.reduce((parent, key) => parent?.[key], candidate)
      findings.push({ field: issue.path.map(part => typeof part === 'number' ? '*' : String(part)).join('.'), code: issue.code })
      if (issue.code === 'invalid_type') flags.add(value === undefined ? 'MISSING_FIELD' : 'FIELD_TYPE')
      if (issue.code === 'invalid_format') flags.add('FIELD_FORMAT')
      if (issue.code === 'invalid_value') flags.add('ENUM_OR_LITERAL')
      if (issue.code === 'too_small' || issue.code === 'too_big') flags.add('BOUND_OR_EMPTY_FIELD')
      if (issue.code === 'custom' && typeof value === 'string') {
        if (/\b(?:not|never)\s+(?:(?:been|yet|independently|conclusively|fully|directly)\s+){0,3}verified\b/i.test(value)) flags.add('NEGATED_VERIFIED_TOKEN')
        if (/\bPowerShell\b/i.test(value)) flags.add('POWERSHELL_WORD_GUARD')
        if (/\bVERIFIED\b/i.test(value) && !/\b(?:not|never)\s+(?:(?:been|yet|independently|conclusively|fully|directly)\s+){0,3}verified\b/i.test(value)) flags.add('OTHER_VERIFIED_TOKEN')
        if (/已批准|\bAPPROVED\b/i.test(value)) flags.add('APPROVAL_PROSE_GUARD')
      }
    }
    const facts = new Map(row.evidence.map((item: { id: string; observation: string }) => [item.id, item.observation]))
    if (candidate.conclusion?.status === 'INSUFFICIENT_EVIDENCE' && candidate.hypotheses?.length) flags.add('ABSTENTION_WITH_HYPOTHESES')
    const refs = [...(candidate.firstFailure?.evidenceReferences ?? []),
      ...candidate.hypotheses.flatMap((item: any) => [...item.supportingEvidence, ...item.opposingEvidence, ...(item.verification?.evidenceReferences ?? [])]),
      ...candidate.verificationSuggestions.flatMap((item: any) => item.evidenceReferences)]
    if (refs.some(id => !facts.has(id))) flags.add('UNKNOWN_EVIDENCE_ID')
    if (candidate.observations.some((item: any) => item.field !== 'observation' || facts.get(item.evidenceId) !== item.value)) flags.add('OBSERVATION_MISMATCH')
  }
  if (next.status === 'ACCEPTED_ADVISORY') {
    const measured = original.measurement!
    assert.deepEqual(next.normalized.observations, measured.observations)
    assert.deepEqual(next.normalized.firstFailure, measured.firstFailure)
    assert.deepEqual(next.normalized.hypotheses.map(({ description, supportingEvidence, opposingEvidence }) =>
      ({ description, supportingEvidence, opposingEvidence })), measured.hypotheses)
    assert.equal(next.normalized.conclusion.status, measured.conclusion.status)
    assert.equal(next.normalized.conclusion.explanation, measured.conclusion.explanation)
  }
  const { normalized: _advisory, ...review } = next.status === 'ACCEPTED_ADVISORY' ? next : { ...next, normalized: null }
  rows.push({ sample: row.sample, arm: row.arm, caseId: label.caseId ?? label.datasetCaseId, referenceScope: label.referenceScope,
    exposure: label.exposure, root: score.root, abstained: score.abstained || original.measurement?.conclusion.status === 'INSUFFICIENT_EVIDENCE',
    rootMeasured: Boolean(original.measurement), originalError: original.firstError ?? 'NONE',
    unsupportedHypotheses: score.unsupportedHypotheses, flags: [...flags].sort(), findings, responsePath: historic?.response.path ?? path.join(dir, 'response.bin'),
    v2: review })
}
assert.equal(rows.length, 208)
const count = (select: typeof rows, key: (row: typeof rows[number]) => string) => Object.fromEntries(
  [...new Set(select.map(key))].map(value => [value, select.filter(row => key(row) === value).length]))
const scope = ['ALL', 'VERIFIED_REFERENCE'].flatMap(reference => ['A', 'B', 'C'].map(arm => {
  const selected = rows.filter(row => row.arm === arm && (reference === 'ALL' || row.referenceScope === reference))
  return { reference, arm, responses: selected.length, original: count(selected, row => row.originalError),
    cross: count(selected, row => (row.originalError === 'NONE' ? 'PASS' : 'REJECT') + '_' +
      (!row.rootMeasured ? 'UNMEASURABLE' : row.abstained ? 'ABSTAIN' : row.root)),
    v2: count(selected, row => row.v2.code ?? 'ACCEPTED_ADVISORY') }
}))
const rejected = rows.filter(row => row.originalError !== 'NONE')
assert.equal(rejected.length, 178)
const result = { schema: 'causetrail.diagnosis-protocol-audit.v2', realModelRequests: 0, completeResponses: rows.length,
  rootMeasurementsFromFrozenScoring: true, scope, original: count(rows, row => row.originalError),
  alternateFlags: count(rejected.flatMap(row => row.flags.map(flag => ({ ...row, flag }))) as typeof rows, row => (row as any).flag),
  semanticUnsupportedDespiteProtocol: ['PASS','REJECT'].map(status => {
    const selected = rows.filter(row => (row.originalError === 'NONE' ? 'PASS' : 'REJECT') === status)
    return { status, rows: selected.filter(row => row.unsupportedHypotheses > 0).length,
      hypotheses: selected.reduce((sum, row) => sum + row.unsupportedHypotheses, 0) }
  }),
  v2: count(rows, row => row.v2.code ?? 'ACCEPTED_ADVISORY'), rows }
writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ scope, original: result.original, flags: result.alternateFlags, v2: result.v2 }))
