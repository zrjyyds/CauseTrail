import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectionHash } from '../src/web/diagnostic-reference-input.js'
import { byteSha, readExperimentPilot, readExperimentPlan, verifyExperimentCollection, verifyFixedDiagnosisCollection } from './causetrail-experiment-diagnosis.js'
import { inspectExtendedScope, readExtendedPlan } from './causetrail-extended-run.js'

const [plan, sha256, cohort, evidence, output, judgments, ...extra] = process.argv.slice(2)
assert.ok(plan && sha256 && evidence && output && !extra.length && ['pilot', 'formal-progress', 'formal', 'extended'].includes(cohort ?? ''))
const bytes = readFileSync(plan)
const { rows, schema } = JSON.parse(bytes.toString('utf8'))
const extended = cohort === 'extended'
const options = { plan, sha256, output: evidence }
let results: unknown[]
if (extended) {
  const fixed = readExtendedPlan(plan, sha256)
  const { pending, inherited } = await inspectExtendedScope(fixed)
  results = [...inherited, ...(await verifyFixedDiagnosisCollection(options, pending, inherited.length)).results]
} else if (cohort === 'pilot') {
  results = (schema === 'causetrail.experiments-fixed-posts.v2' ? await readExperimentPilot(bytes, sha256)
    : await readExperimentPlan(bytes, sha256)).recovered
} else if (cohort === 'formal-progress') {
  const { previous, pending } = await readExperimentPlan(bytes, sha256)
  results = [...previous, ...pending.filter(row => row.group === 'EVALUATION').map(row => ({ sample: row.sample, arm: row.arm,
    status: 'NOT_EXECUTED', durationMs: null, sends: 0, usage: null, rawSha256: null }))]
} else {
  const { previous, collected } = await verifyExperimentCollection(options)
  results = [...previous, ...collected.results.filter((row: { group: string }) => row.group === 'EVALUATION')]
}
const outputs = fileURLToPath(new URL('../../outputs/', import.meta.url))
const scoreMap = readFileSync(extended ? path.join(path.dirname(plan), 'SCORE_INDEX.json')
  : path.join(outputs, 'causetrail-final-product-experiments-20261127-01/E2_T0_PROJECTIONS/score-only/CASE_MAP.json'))
assert.equal(byteSha(scoreMap), extended ? JSON.parse(bytes.toString('utf8')).scoreIndexSha256 : '06875d655468a568f7f9ff5e1f150f52387e93a838f1d9dc59ee77c6b45c957c')
const extendIndex = extended ? JSON.parse(scoreMap.toString('utf8')) : null
const map = new Map<string, { datasetCaseId?: string; caseId?: string; referenceDigest: string; referenceScope?: string; exposure?: string; category?: string }>(
  (extended ? extendIndex.rows : JSON.parse(scoreMap.toString('utf8')))
  .map((row: { sample: string }) => [row.sample, row]))

type ScoredResult = {
  sample: string; arm: 'A' | 'B' | 'C'; rawSha256: string | null; status: string; durationMs: number | null; sends: number; httpStatus?: number
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; reasoningTokens?: number } | null
  measurement?: { conclusion: { status: string }; hypotheses: unknown[]; firstFailure: unknown; observations: unknown[] }
  evidenceChecks?: { citations: number; unknownCitations: number; observations: number; mismatchedObservations: number }
}
const items = (results as ScoredResult[]).map(result => {
  const label = map.get(result.sample)!, caseId = label.datasetCaseId ?? label.caseId!
  assert.match(caseId, /^[a-z0-9-]+$/)
  const reference = JSON.parse(readFileSync(path.join(outputs, 'causetrail-real-failure-dataset-v1',
    'cases', caseId, 'reference.json'), 'utf8').replace(/^\uFEFF/, ''))
  assert.equal(projectionHash(reference), label.referenceDigest)
  assert.equal(reference.case_id, caseId)
  const row = rows.find((item: { sample: string; arm: string }) => item.sample === result.sample && item.arm === result.arm)
  assert.ok(row)
  const reviewId = byteSha(sha256 + row.bodySha256 + result.rawSha256)
  const measured = result.measurement
  return { result, label, review: { reviewId, sourceSha256: result.rawSha256, evidence: row.evidence, reference, executionStatus: result.status,
    ...(extended && { referenceScope: label.referenceScope }),
    measurement: measured ? { observations: measured.observations, firstFailure: measured.firstFailure,
      hypotheses: measured.hypotheses, conclusion: measured.conclusion } : null } }
})
assert.equal(items.length, extended ? rows.length : cohort === 'pilot' ? 9 : 18)
const packet = { cohort, planSha256: sha256, rubric: {
  top1: 'Score the first hypothesis for HYPOTHESES. Treat INSUFFICIENT_EVIDENCE as abstention. Mark absent measurements separately.',
  evidence: 'Count semantically correct first-failure and hypothesis citations against supplied observations. Check whether each hypothesis has causal support, even for an abstention.',
  grades: '{ packetSha256, rows: [{ reviewId, root: MATCH|MISMATCH|ABSTAIN|NOT_SCORABLE, supportedCitations, unsupportedHypotheses, rationale }] }',
}, rows: items.map(item => item.review).sort((a, b) => a.reviewId.localeCompare(b.reviewId)) }
const packetBytes = JSON.stringify(packet, null, 2) + '\n'
if (!judgments) {
  writeFileSync(output, packetBytes, { flag: 'wx' })
  console.log(JSON.stringify({ status: 'READY_FOR_INDEPENDENT_SCORING', cohort, rows: items.length, packetSha256: byteSha(packetBytes) }))
} else {
  const supplied = JSON.parse(readFileSync(judgments, 'utf8'))
  assert.equal(supplied.packetSha256, byteSha(packetBytes))
  assert.equal(supplied.rows.length, items.filter(({ result }) => result.measurement).length)
  const current = items.map(({ result, review, label }) => {
    const matches = supplied.rows.filter((item: { reviewId: string }) => item.reviewId === review.reviewId)
    assert.equal(matches.length, result.measurement ? 1 : 0)
    const grade = matches[0] ?? { root: 'NOT_SCORABLE', supportedCitations: 0, unsupportedHypotheses: 0,
      rationale: 'No measurable result for this planned case and arm. Use its recorded execution status.' }
    const citations = result.evidenceChecks?.citations ?? 0, hypotheses = result.measurement?.hypotheses.length ?? 0
    const allowed = !result.measurement || label.referenceScope === 'DESCRIPTIVE_ONLY' ? ['NOT_SCORABLE'] : result.measurement.conclusion.status === 'INSUFFICIENT_EVIDENCE'
      ? ['ABSTAIN'] : hypotheses ? ['MATCH', 'MISMATCH', 'NOT_SCORABLE'] : ['NOT_SCORABLE']
    assert.ok(allowed.includes(grade.root) && typeof grade.rationale === 'string' && grade.rationale.trim())
    assert.ok(Number.isInteger(grade.supportedCitations) && grade.supportedCitations >= 0
      && grade.supportedCitations <= citations - (result.evidenceChecks?.unknownCitations ?? 0))
    assert.ok(Number.isInteger(grade.unsupportedHypotheses) && grade.unsupportedHypotheses >= 0 && grade.unsupportedHypotheses <= hypotheses)
    return { sample: result.sample, arm: result.arm, rawSha256: result.rawSha256,
      scope: extended ? label.exposure! : cohort === 'pilot' || result.sample === 'sample-09' ? 'KNOWN_DEVELOPMENT_CASE' : 'RESERVED_FOR_THIS_EXPERIMENT',
      ...(extended && { category: label.category, referenceScope: label.referenceScope, origin: cohort,
        abstained: result.measurement?.conclusion.status === 'INSUFFICIENT_EVIDENCE' }),
      executionStatus: result.status, protocolValid: result.status === 'VALIDATED', cites: citations, hypotheses, ...result.evidenceChecks,
      dispatchAttempts: result.sends, httpResponses: Number(Number.isInteger(result.httpStatus)), durationMs: result.durationMs, usage: result.usage,
      root: grade.root, supportedCitations: grade.supportedCitations, unsupportedHypotheses: grade.unsupportedHypotheses, rationale: grade.rationale }
  })
  const carried: typeof current = extended ? extendIndex.legacyScores.flatMap((pin: { path: string; sha256: string }) => {
    const raw = readFileSync(pin.path)
    assert.equal(byteSha(raw), pin.sha256)
    const previous = JSON.parse(raw.toString('utf8'))
    return previous.rows.map((row: (typeof current)[number] & { physicalRequests?: number }) => {
      const label = map.get(row.sample)!
      return { ...row, scope: label.exposure, category: label.category, referenceScope: label.referenceScope,
        origin: previous.cohort, abstained: row.root === 'ABSTAIN', dispatchAttempts: row.dispatchAttempts ?? row.physicalRequests,
        httpResponses: row.httpResponses ?? Number(Boolean(row.rawSha256)),
        executionStatus: row.executionStatus ?? (row.protocolValid ? 'VALIDATED' : 'RESPONSE_REJECTED') }
    })
  }) : []
  const scored = [...carried, ...current]
  assert.equal(new Set(scored.map(row => row.sample + '-' + row.arm)).size, scored.length)
  const groups = [...new Set(scored.map(row => row.scope))].map(scope => ({ scope, rows: scored.filter(row => row.scope === scope) }))
  if (extended) {
    groups.push({ scope: 'ALL_CASES', rows: scored }, ...['VERIFIED_REFERENCE', 'DESCRIPTIVE_ONLY'].map(scope => ({
      scope, rows: scored.filter(row => row.referenceScope === scope),
    })), ...[...new Set(scored.map(row => row.category!))].map(category => ({
      scope: category, rows: scored.filter(row => row.category === category),
    })))
  }
  const report = { cohort, packetSha256: supplied.packetSha256, rows: scored, cohorts: groups.flatMap(({ scope, rows }) =>
    (['A', 'B', 'C'] as const).map(arm => {
      const group = rows.filter(row => row.arm === arm)
      const total = (value: (row: typeof group[number]) => number) => group.reduce((sum, row) => sum + value(row), 0)
      const rootMatches = total(row => Number(row.root === 'MATCH'))
      const supportedCitations = total(row => row.supportedCitations), citations = total(row => row.cites)
      const unsupportedHypotheses = total(row => row.unsupportedHypotheses), hypotheses = total(row => row.hypotheses)
      const verifiedCases = extended ? total(row => Number(row.referenceScope === 'VERIFIED_REFERENCE')) : group.length
      return { scope, arm, cases: group.length, rootMatches, ...(extended && { verifiedCases }),
        rootMismatches: total(row => Number(row.root === 'MISMATCH')), abstentions: total(row => Number(row.abstained ?? row.root === 'ABSTAIN')),
        rootNotScorable: total(row => Number(row.root === 'NOT_SCORABLE')),
        rootAccuracy: verifiedCases ? rootMatches / verifiedCases : null,
        supportedCitations, citations, evidenceAccuracy: citations ? supportedCitations / citations : null,
        unsupportedHypotheses, hypotheses, unsupportedRate: hypotheses ? unsupportedHypotheses / hypotheses : null,
        protocolFailures: total(row => Number(row.executionStatus === 'RESPONSE_REJECTED')),
        ...(extended && { secretRejected: total(row => Number(row.executionStatus === 'RESPONSE_SECRET_REJECTED')) }),
        transportFailures: total(row => Number(row.executionStatus === 'TRANSPORT_FAILED')),
        unknownOutcomes: total(row => Number(row.executionStatus === 'SEND_OUTCOME_UNKNOWN')),
        notExecuted: total(row => Number(row.executionStatus === 'NOT_EXECUTED')),
        durationMs: total(row => row.durationMs ?? 0), dispatchAttempts: total(row => row.dispatchAttempts),
        httpResponses: total(row => row.httpResponses), executionCoverage: total(row => row.dispatchAttempts) / group.length,
        inputTokensReported: total(row => row.usage?.inputTokens ?? 0), outputTokensReported: total(row => row.usage?.outputTokens ?? 0),
        tokensReported: total(row => row.usage?.totalTokens ?? 0), usageUnknown: total(row => Number(row.dispatchAttempts === 1 && !row.usage)) }
    })) }
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify({ status: 'SCORED', cohort, rows: scored.length }))
}
