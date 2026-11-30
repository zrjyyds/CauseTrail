import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { byteSha } from './causetrail-experiment-diagnosis.js'
import { openDatasetFailureTimeReader } from './run-shadow-diagnosis.js'
import { checkCapturedObservations, type CapturedObservation } from '../src/multi-agent/captured-diagnosis.js'

const root = path.resolve(import.meta.dirname, '../../outputs')
const [output, ...extra] = process.argv.slice(2)
assert.ok(output && path.isAbsolute(output) && !extra.length)
const dataset = path.join(root, 'causetrail-real-failure-dataset-v1')
const recovery = path.join(root, 'causetrail-final-product-experiments-20261127-01/E2_EXTENDED_RECOVERY_20261127')
async function pinned(file: string, expected: string) {
  const bytes = await readFile(file)
  assert.equal(byteSha(bytes), expected)
  return JSON.parse(bytes.toString('utf8'))
}
const previousPlanSha256 = 'beba65806b8617c6a134c3f2f301c1bcc5e9470999c69fcc854272eec6b28b40'
const plan = await pinned(path.join(recovery, 'EXTENDED_POST_PLAN.json'), previousPlanSha256)
const index = await pinned(path.join(recovery, 'SCORE_INDEX.json'), plan.scoreIndexSha256)
const scores = await pinned(path.join(recovery, 'FINAL_SCORED.json'), '3a95053ff819f189f3afe6cea805a348321db128587e1042cc82cb45efc2fb73')
const previous = await pinned(path.join(root, 'causetrail-c2-development-recheck-20261128/DEVELOPMENT_ACTIVE_REPLAY.json'),
  'c8ddf932a5d2723908e5de9b2d1120207677dbe4f8449056e03fbe7302074bee')
const datasetSha256 = '56a6b7cea75f8cfd71333be779a3de0c94e099fbfe88d910f4dfe198db158824'
const read = await openDatasetFailureTimeReader(dataset, datasetSha256)
const rows = []
for (const item of index.rows as { sample: string; caseId: string; referenceScope: string; category: string }[]) {
  const start = performance.now()
  const archive = await read(item.caseId)
  assert.equal(archive.canonicalCaseId, item.caseId)
  const observations: CapturedObservation[] = archive.observations.map(({ file, label, sha256, bytes }) => ({
    bytes, file, sha256, label,
    kind: /\.ts$/.test(file) ? 'SOURCE' : /\.(?:json|bin)$/.test(file) ? 'STRUCTURED' : 'TRANSCRIPT',
  }))
  const checked = observations.length ? checkCapturedObservations(observations) : null
  const carry = previous.rows.find((row: { sample: string }) => row.sample === item.sample)?.activeInvestigation ?? null
  const old = scores.rows.filter((row: { sample: string }) => row.sample === item.sample)
  const commonMiss = item.referenceScope === 'VERIFIED_REFERENCE' && old.filter((row: { arm: string }) => ['B','C'].includes(row.arm))
    .every((row: { root: string }) => row.root !== 'MATCH')
  const methods = new Set([carry?.confirmed ?? null, ...checked?.confirmedMechanisms.map(item => item.root) ?? []].filter(Boolean))
  const confirmed = methods.size === 1 ? checked?.confirmed ?? (carry?.confirmed ? { root: carry.confirmed, method: 'DIRECT' } : null) : null
  const activeChecks = [...checked?.checks ?? [], ...carry?.checks ?? []]
  const disposition = confirmed ? 'MACHINE_MECHANISM_CONFIRMED'
    : activeChecks.length ? 'LOCAL_FINDINGS_ONLY' : observations.length ? 'NO_SUPPORTED_PROBE_ON_RETAINED_SHAPE' : 'NO_ORIGINAL_T0_BYTES'
  rows.push({ ...item, exposure: 'DEVELOPMENT_REGRESSION', commonMiss, disposition, confirmed,
    machineArtifacts: observations.map(({ file, sha256 }) => ({ path: path.join(dataset, file), sha256 })),
    omissions: archive.omissions, missingWitnesses: archive.projection.unknowns.length, captureCheck: checked,
    inheritedInvestigation: carry, newFalsifiedHypotheses: [...new Set((checked?.checks ?? []).filter(check => check.verdict === 'REFUTES')
      .map(check => check.hypothesis))],
    elapsedMs: performance.now() - start })
}
assert.equal(rows.length, 72)
assert.equal(rows.filter(row => row.referenceScope === 'VERIFIED_REFERENCE').length, 39)
assert.equal(rows.filter(row => row.commonMiss).length, 28)
const summarize = (inputs: typeof rows) => ({
  cases: inputs.length, withOriginalT0: inputs.filter(row => row.machineArtifacts.length > 0).length,
  withNewFindings: inputs.filter(row => Boolean(row.captureCheck?.checks.length)).length,
  withAnyFindings: inputs.filter(row => row.confirmed || row.disposition === 'LOCAL_FINDINGS_ONLY').length,
  directConfirmed: inputs.filter(row => row.confirmed?.method === 'DIRECT').length,
  activeConfirmed: inputs.filter(row => row.confirmed?.method === 'ACTIVE').length,
  noOriginalT0: inputs.filter(row => row.disposition === 'NO_ORIGINAL_T0_BYTES').length,
  unsupportedRetainedShape: inputs.filter(row => row.disposition === 'NO_SUPPORTED_PROBE_ON_RETAINED_SHAPE').length,
  localFindingsOnly: inputs.filter(row => row.disposition === 'LOCAL_FINDINGS_ONLY').length,
  newRefutedHypotheses: inputs.reduce((sum, row) => sum + row.newFalsifiedHypotheses.length, 0),
  captureEvaluationMs: inputs.reduce((sum, row) => sum + (row.captureCheck?.elapsedMs ?? 0), 0),
  endToEndReadAndValidationMs: inputs.reduce((sum, row) => sum + row.elapsedMs, 0),
})
const report = { schema: 'causetrail.c2.captured-development.v1', scope: 'DEVELOPMENT_REGRESSION',
  datasetSha256, previousPlanSha256, realModelRequests: 0, referencesOpened: 0, all: summarize(rows),
  verified: summarize(rows.filter(row => row.referenceScope === 'VERIFIED_REFERENCE')), commonMiss: summarize(rows.filter(row => row.commonMiss)), rows }
await writeFile(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ all: report.all, verified: report.verified, commonMiss: report.commonMiss,
  confirmed: rows.flatMap(row => row.confirmed ? [{ sample: row.sample, ...row.confirmed }] : []) }))
