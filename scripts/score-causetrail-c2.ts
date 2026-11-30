import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { byteSha } from './causetrail-experiment-diagnosis.js'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const arm = z.enum(['A', 'B', 'C'])
const count = z.number().int().nonnegative()
const grade = z.object({
  reviewId: digest, referenceSha256: digest,
  root: z.enum(['MATCH', 'MISMATCH', 'REASONABLE_ABSTENTION', 'ERRONEOUS_ABSTENTION', 'UNMEASURABLE']),
  correctCitations: count, unsupportedHypotheses: count,
  attribution: z.array(z.enum(['INITIAL_T0', 'EVIDENCE_ASSOCIATION', 'EXTRA_EVIDENCE', 'DETERMINISTIC_VERIFICATION', 'MODEL_INTERPRETATION'])).max(5),
  rationale: z.string().trim().min(1).max(1000),
}).strict()
const measured = z.object({
  conclusion: z.object({ status: z.enum(['HYPOTHESES', 'INSUFFICIENT_EVIDENCE']) }),
  firstFailure: z.object({ evidenceReferences: z.array(z.string()) }),
  hypotheses: z.array(z.object({ supportingEvidence: z.array(z.string()), opposingEvidence: z.array(z.string()) })),
})
const outcome = z.object({ status: z.string(), sends: z.literal(0).or(z.literal(1)), protocolV2: z.string().optional(),
  confirmationMethod: z.enum(['DIRECT', 'ACTIVE']).optional(),
  measurement: measured.nullable().optional(), evidenceReferences: z.array(z.string()).optional(),
  evidenceConflicts: z.array(z.unknown()).optional(), durationMs: z.number().nonnegative().optional(),
  usage: z.object({ inputTokens: count, outputTokens: count, totalTokens: count }).nullable().optional(),
})
const packetSchema = z.object({ schema: z.literal('causetrail.c2.scoring-packet.v1'),
  planSha256: digest, rubric: z.literal('C2_BLIND_TOP1_EVIDENCE_V1'),
  blind: z.array(z.object({ reviewId: digest, referenceSha256: digest, outcome })).length(30),
})
const keySchema = z.object({ planSha256: digest, key: z.array(z.object({ reviewId: digest, sample: z.string(), arm })).length(30),
  trace: z.array(z.object({ sample: z.string(), checks: z.array(z.object({ verdict: z.enum(['SUPPORTS','REFUTES','INCONCLUSIVE']) })),
    toolTimings: z.array(z.object({ elapsedMs: z.number().nonnegative() })) })).length(10),
})

export function scoreC2(packetBytes: Buffer, custodyBytes: Buffer, judgments: unknown) {
  const packet = packetSchema.parse(JSON.parse(packetBytes.toString('utf8')))
  const custody = keySchema.parse(JSON.parse(custodyBytes.toString('utf8')))
  const scored = z.object({ packetSha256: digest, custodySha256: digest, reviewer: z.string().trim().min(1), rows: z.array(grade).length(30) }).strict().parse(judgments)
  assert.equal(packet.planSha256, custody.planSha256)
  assert.equal(scored.packetSha256, byteSha(packetBytes))
  assert.equal(scored.custodySha256, byteSha(custodyBytes))
  assert.equal(new Set(scored.rows.map(row => row.reviewId)).size, 30)
  assert.equal(new Set(custody.key.map(row => row.reviewId)).size, 30)
  assert.equal(new Set(custody.key.map(row => row.sample + row.arm)).size, 30)
  const rows = packet.blind.map(row => {
    const key = custody.key.find(item => item.reviewId === row.reviewId)
    const review = scored.rows.find(item => item.reviewId === row.reviewId)
    assert.ok(key && review)
    assert.equal(review.referenceSha256, row.referenceSha256)
    const prediction = row.outcome
    const deterministic = prediction.status === 'DETERMINISTIC_CONFIRMED'
    assert.equal(prediction.sends, deterministic ? 0 : 1)
    assert.ok(!deterministic || key.arm === 'C')
    const abstained = prediction.measurement?.conclusion.status === 'INSUFFICIENT_EVIDENCE'
    const validRoot = deterministic || prediction.measurement?.hypotheses.length && !abstained ? ['MATCH', 'MISMATCH']
      : abstained ? ['REASONABLE_ABSTENTION', 'ERRONEOUS_ABSTENTION'] : ['UNMEASURABLE']
    assert.ok(validRoot.includes(review.root))
    const hypotheses = deterministic ? 1 : prediction.measurement?.hypotheses.length ?? 0
    const citations = deterministic ? prediction.evidenceReferences?.length ?? 0
      : (prediction.measurement?.firstFailure.evidenceReferences.length ?? 0) + (prediction.measurement?.hypotheses
        .reduce((sum, item) => sum + item.supportingEvidence.length + item.opposingEvidence.length, 0) ?? 0)
    assert.ok(review.correctCitations <= citations && review.unsupportedHypotheses <= hypotheses)
    return { ...key, ...review, deterministic, confirmationMethod: deterministic ? prediction.confirmationMethod ?? 'DIRECT' : null,
      protocolV2: prediction.protocolV2 ?? null, executionStatus: prediction.status,
      citations, hypotheses, sends: prediction.sends, usage: prediction.usage ?? null, modelDurationMs: prediction.durationMs ?? null,
      evidenceConflicts: prediction.evidenceConflicts?.length ?? 0,
      tools: key.arm === 'C' ? custody.trace.find(item => item.sample === key.sample)! : null }
  })
  assert.equal(new Set(rows.map(row => row.sample + row.arm)).size, 30)
  const arms = arm.options.map(label => {
    const selected = rows.filter(row => row.arm === label)
    assert.equal(selected.length, 10)
    const sum = (value: (row: typeof rows[number]) => number) => selected.reduce((total, row) => total + value(row), 0)
    const hits = sum(row => Number(row.root === 'MATCH'))
    const tokens = sum(row => row.usage?.totalTokens ?? 0)
    const correctCitations = sum(row => row.correctCitations), citationDenominator = sum(row => row.citations)
    const unsupportedHypotheses = sum(row => row.unsupportedHypotheses), hypothesisDenominator = sum(row => row.hypotheses)
    const v2Pass = sum(row => Number(row.protocolV2 === 'ACCEPTED_ADVISORY'))
    const v2Bodies = sum(row => Number(row.protocolV2 !== null && row.protocolV2 !== 'NO_BODY'))
    const modelMs = sum(row => row.modelDurationMs ?? 0)
    const toolMs = sum(row => row.tools?.toolTimings.reduce((total, item) => total + item.elapsedMs, 0) ?? 0)
    return { arm: label === 'C' ? 'C2' : label, slots: selected.length, hits, rootAccuracy: hits / selected.length,
      correctCitations, citationDenominator, citationAccuracy: citationDenominator ? correctCitations / citationDenominator : null,
      unsupportedHypotheses, hypothesisDenominator, unsupportedRate: hypothesisDenominator ? unsupportedHypotheses / hypothesisDenominator : null,
      reasonableAbstentions: sum(row => Number(row.root === 'REASONABLE_ABSTENTION')),
      erroneousAbstentions: sum(row => Number(row.root === 'ERRONEOUS_ABSTENTION')),
      unmeasurable: sum(row => Number(row.root === 'UNMEASURABLE')),
      v2Pass, v2Bodies, protocolPassRate: v2Bodies ? v2Pass / v2Bodies : null, physicalAttempts: sum(row => row.sends),
      deterministic: sum(row => Number(row.deterministic)), deterministicHits: sum(row => Number(row.deterministic && row.root === 'MATCH')),
      directConfirmations: sum(row => Number(row.confirmationMethod === 'DIRECT')),
      activeConfirmations: sum(row => Number(row.confirmationMethod === 'ACTIVE')),
      tokensReported: tokens, inputReported: sum(row => row.usage?.inputTokens ?? 0), outputReported: sum(row => row.usage?.outputTokens ?? 0),
      unknownUsage: sum(row => Number(row.sends === 1 && row.usage === null)),
      modelMs, toolMs, modelAndToolMs: modelMs + toolMs,
      tokensReportedPerHit: hits ? tokens / hits : null, moneyPerHit: null,
      verificationOutcomes: Object.fromEntries(['SUPPORTS','REFUTES','INCONCLUSIVE'].map(verdict =>
        [verdict, sum(row => row.tools?.checks.filter(check => check.verdict === verdict).length ?? 0)])) }
  })
  const pairs = [...new Set(rows.map(row => row.sample))].map(sample => {
    const pair = rows.filter(row => row.sample === sample)
    assert.equal(pair.length, 3)
    assert.equal(new Set(pair.map(row => row.referenceSha256)).size, 1)
    const b = pair.find(row => row.arm === 'B')!, c = pair.find(row => row.arm === 'C')!
    return { sample, B: b.root, C2: c.root, change: b.root === c.root ? 'UNCHANGED' : c.root === 'MATCH' ? 'GAINED'
      : b.root === 'MATCH' ? 'LOST' : 'STATUS_CHANGED', attribution: c.attribution }
  })
  return { schema: 'causetrail.c2.independent-scores.v1', planSha256: packet.planSha256, rubric: packet.rubric,
    reviewer: scored.reviewer, arms, pairs, rows, paired: {
      gained: pairs.filter(item => item.change === 'GAINED').length,
      lost: pairs.filter(item => item.change === 'LOST').length,
      neitherHit: pairs.filter(item => item.B !== 'MATCH' && item.C2 !== 'MATCH').length,
      bothHit: pairs.filter(item => item.B === 'MATCH' && item.C2 === 'MATCH').length,
    } }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [packet, custody, grades, output, ...extras] = process.argv.slice(2)
  assert.ok(packet && custody && grades && output && !extras.length && [packet, custody, grades, output].every(path.isAbsolute))
  const scored = scoreC2(readFileSync(packet), readFileSync(custody), JSON.parse(readFileSync(grades, 'utf8')))
  writeFileSync(output, JSON.stringify(scored, null, 2) + '\n', { flag: 'wx' })
}
