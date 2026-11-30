import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { byteSha } from './causetrail-experiment-diagnosis.js'
import { readActiveDiagnosisArtifact } from '../src/multi-agent/active-diagnosis.js'

const seal = z.string().regex(/^[0-9a-f]{64}$/)
const integer = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const date = z.iso.datetime({ offset: true })
const repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/)
const job = z.object({ jobId: integer, startedAt: date.nullish(), completedAt: date.nullish(), failedSteps: z.array(integer).max(100) })
const candidate = z.object({ repository: repo, commit: z.string().regex(/^[a-f0-9]{40}$/).nullish(), runId: integer, failedJobs: z.array(job).max(100) })
const modeSchema = z.enum(['screen', 'review'])
const [modeText, input, expected, output, reviewPath, reviewSha256, methodPath, methodSha256, ...extra] = process.argv.slice(2)
const mode = modeSchema.parse(modeText)
assert.ok(input && expected && output && path.isAbsolute(input) && path.isAbsolute(output) && !extra.length)
const readPinned = async (filename: string, expectedSha: string) => {
  const bytes = await readFile(filename)
  assert.equal(byteSha(bytes), seal.parse(expectedSha), 'C2_INTAKE_PIN_CHANGED')
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}
const inventory = z.object({ candidates: z.array(candidate).max(100) }).parse(await readPinned(input, expected))
const key = (row: { repository: string; runId: number }) => `${row.repository.toLowerCase()}#${row.runId}`
assert.equal(new Set(inventory.candidates.map(key)).size, inventory.candidates.length)
const reviewItem = z.object({ repository: repo, runId: integer, jobId: integer, commit: z.string().regex(/^[a-f0-9]{40}$/),
  capturedAt: date, rawT0: z.object({ file: z.string(), sha256: seal }).strict(),
  referenceSha256: seal, validationProofSha256: seal, familyDigest: seal,
  confirmedByIndependentReviewer: z.literal(true), unseenByDevelopment: z.literal(true), referenceOutsideRunner: z.literal(true),
  faultKind: z.enum(['BUILD', 'DEPENDENCY', 'NETWORK', 'PROVIDER', 'PROCESS_ENVIRONMENT', 'STATE', 'LOGIC', 'OTHER']),
}).strict()
const reviewSchema = z.object({ schema: z.literal('causetrail.c2.independent-qualification.v1'),
  reviewer: z.string().trim().min(1), reviewedAt: date, methodSha256: seal, intakeSha256: seal, items: z.array(reviewItem).max(100),
}).strict()
const reviews = mode === 'review' && reviewPath && path.isAbsolute(reviewPath) && reviewSha256
  ? reviewSchema.parse(await readPinned(reviewPath, reviewSha256)) : null
if (mode === 'review') {
  assert.ok(reviews && reviews.intakeSha256 === expected && reviewPath && methodPath && path.isAbsolute(methodPath) && methodSha256)
  const method = z.object({ schema: z.literal('causetrail.c2.method-freeze.v2'), frozenAt: date }).parse(await readPinned(methodPath, methodSha256))
  assert.ok(reviews.methodSha256 === methodSha256 && Date.parse(reviews.reviewedAt) >= Date.parse(method.frozenAt)
    && Date.parse(reviews.reviewedAt) <= Date.now(), 'C2_METHOD_FREEZE_OR_REVIEW_WINDOW_REJECTED')
} else assert.ok(!reviewPath && !reviewSha256 && !methodPath && !methodSha256)
if (reviews) assert.equal(new Set(reviews.items.map(key)).size, reviews.items.length)
const acceptedFamilies = new Set<string>()
const accepted = []
const rows = []
for (const item of inventory.candidates) {
  const failedJobs = item.failedJobs.filter(row => row.failedSteps.length > 0)
  const timestampedJobs = failedJobs.filter(row => row.startedAt && row.completedAt
    && Date.parse(row.startedAt) <= Date.parse(row.completedAt))
  const reviewed = reviews?.items.find(row => key(row) === key(item))
  let decision = !failedJobs.length ? 'NO_FAILED_STEP_METADATA'
    : !item.commit || !timestampedJobs.length ? 'MISSING_COMMIT_OR_TIMELINE' : 'NEEDS_INDEPENDENT_T0_AND_REFERENCE'
  if (reviewed) {
    const matched = timestampedJobs.find(row => row.jobId === reviewed.jobId)
    const capturedAt = Date.parse(reviewed.capturedAt)
    assert.ok(matched?.startedAt && matched.completedAt && reviewed.commit === item.commit
      && capturedAt >= Date.parse(matched.startedAt) && capturedAt <= Date.parse(matched.completedAt)
      && capturedAt <= Date.parse(reviews!.reviewedAt), 'C2_REVIEW_JOB_BINDING_REJECTED')
    const evidence = await readActiveDiagnosisArtifact(path.dirname(reviewPath!), reviewed.rawT0)
    assert.ok(evidence.length > 0, 'C2_T0_EMPTY')
    if (acceptedFamilies.has(reviewed.familyDigest)) decision = 'DUPLICATE_ROOT_FAMILY'
    else {
      decision = 'QUALIFIED_ON_INDEPENDENT_ATTESTATION'
      acceptedFamilies.add(reviewed.familyDigest)
      accepted.push({ repository: reviewed.repository, runId: reviewed.runId, jobId: reviewed.jobId,
        captureAttestationSha256: reviewed.rawT0.sha256, familyDigest: reviewed.familyDigest, referenceSha256: reviewed.referenceSha256,
        faultKind: reviewed.faultKind })
    }
  }
  rows.push({ repository: item.repository, commit: item.commit, runId: item.runId, failedJobIds: failedJobs.map(row => row.jobId), decision })
}
assert.ok(!reviews?.items.some(review => !inventory.candidates.some(item => key(item) === key(review))))
const result = { schema: 'causetrail.c2.ci-qualification.v1', intakeSha256: expected, methodSha256: reviews?.methodSha256 ?? null,
  verifiedFailedStepLeads: rows.filter(row => row.failedJobIds.length > 0).length, qualified: accepted.length,
  target: 10, status: accepted.length >= 10 ? 'READY_FOR_CUSTODIAN_TO_SEAL' : 'NOT_READY', referencesOpened: 0,
  rows, selection: accepted.slice(0, 10) }
await writeFile(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ status: result.status, qualified: result.qualified, verifiedFailedStepLeads: result.verifiedFailedStepLeads }))
