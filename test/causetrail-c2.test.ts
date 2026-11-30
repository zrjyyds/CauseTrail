import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { investigateDiagnosis } from '../src/multi-agent/active-diagnosis.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { byteSha, collectFixedDiagnosisRows, diagnosisModel, verifyFixedDiagnosisCollection } from '../scripts/causetrail-experiment-diagnosis.js'
import { prepareDiagnosticRowV2 } from '../scripts/causetrail-diagnosis-protocol-v2.js'
import { prepareC2Plan } from '../scripts/run-causetrail-c2.js'
import { scoreC2 } from '../scripts/score-causetrail-c2.js'
import { checkCapturedObservations } from '../src/multi-agent/captured-diagnosis.js'

async function makeFixture(t: import('node:test').TestContext) {
  const base = await realpath(os.tmpdir())
  const root = await mkdtemp(path.join(base, 'ct-c2-fixture-'))
  const absolute = await realpath(root)
  assert.ok(path.dirname(absolute).toLowerCase() === base.toLowerCase() && path.basename(absolute).startsWith('ct-c2-fixture-'))
  t.after(() => rm(absolute, { recursive: true, force: true }))
  await mkdir(path.join(absolute, 'evidence'))
  const put = async (name: string, content: string) => {
    const file = 'evidence/' + name
    await writeFile(path.join(absolute, file), content, { flag: 'wx' })
    return { file, sha256: byteSha(content) }
  }
  return { root: absolute, put }
}

test('C2 evaluates read-only evidence and separates boundary observations from a confirmed mechanism', async t => {
  const { root, put } = await makeFixture(t)
  const subject = { taskId: 'task-test', runId: 'run-test', attemptId: 'attempt-test' }
  const requestId = 'request-test'
  const usage = { input_tokens: 12, output_tokens: 9, total_tokens: 21 }
  const state = { protocol: 'formal-run-metrics-v2', ...subject, operations: [],
    requests: [{ ...subject, role: 'SUPERVISOR', requestId, dispatched: true, rawUsage: usage, rawUsageDigest: sha256Canonical(usage),
      maxOutputTokens: 8 }], firstError: { code: 'TRIAL_TOKEN_USAGE_EXCEEDS_RESERVATION', evidenceRef: 'test#event-1' } }
  const payload = { sequence: 1, previousDigest: '0'.repeat(64), kind: 'TOKEN_RESERVATION_EXCEEDED', detail: { requestId }, state }
  const actor = { sid: 'S-1-5-100', integrityRid: 8192, sessionId: 1, administrator: false }
  const records = await Promise.all([
    put('ledger.jsonl', JSON.stringify({ ...payload, digest: sha256Canonical(payload) }) + '\n'),
    put('provider.json', JSON.stringify({ ...subject, requestId, phase: 'READING_BODY', httpStatus: 200, complete: false, rawResponseSha256: null })),
    put('identity.json', JSON.stringify({ ...subject, expected: actor, observed: { ...actor, sessionId: 2 } })),
    put('stages.json', JSON.stringify({ ...subject, events: [{ sequence: 1, stage: 'COMPILE', outcome: 'REJECTED' }], completeThroughStop: true })),
    put('main.ts', "import { next } from './other.js'"), put('other.ts', 'export function next() { return 1 }'),
  ])
  const [ledger, http, identity, stages, main, other] = records
  const result = await investigateDiagnosis(root, subject, [
    { kind: 'MODEL_LEDGER', source: ledger!, requestId, role: 'SUPERVISOR' },
    { kind: 'HTTP_BOUNDARY', source: http! }, { kind: 'PROCESS_IDENTITY', source: identity! },
    { kind: 'RUN_BOUNDARY', source: stages! },
    { kind: 'FILE_PIN', source: other!, expectedSha256: other!.sha256 },
    { kind: 'LOCAL_TS_IMPORTS', files: [{ source: main!, module: 'src/main.ts' }, { source: other!, module: 'src/other.ts' }] },
  ])
  assert.equal(result.confirmed, 'OUTPUT_RESERVATION_EXCEEDED')
  assert.equal(result.toolTimings.length, 6)
  const verdicts = Object.fromEntries(result.checks.map(check => [check.hypothesis, check.verdict]))
  assert.equal(verdicts.FAILURE_BEFORE_HTTP_HEADERS, 'REFUTES')
  assert.equal(verdicts.PROCESS_IDENTITY_MISMATCH, 'SUPPORTS')
  assert.equal(verdicts.FINAL_COORDINATOR_COMPLETED, 'REFUTES')
  assert.equal(verdicts.FILE_SHA256_MISMATCH, 'REFUTES')
  assert.equal(verdicts.LOCAL_IMPORT_OUTSIDE_EXTENSIONLESS_PROJECT_CONTRACT, 'SUPPORTS')
  assert.equal(verdicts.RECORDED_MODEL_ECHO_MISMATCH, 'INCONCLUSIVE')
  await assert.rejects(investigateDiagnosis(root, { ...subject, runId: 'other' },
    [{ kind: 'PROCESS_IDENTITY', source: identity! }]), /C2_SUBJECT_REJECTED/)
  await assert.rejects(investigateDiagnosis(root, subject, [{ kind: 'FILE_PIN',
    source: { ...other!, sha256: '0'.repeat(64) }, expectedSha256: other!.sha256 }]), /C2_EVIDENCE_PIN_REJECTED/)
})

test('actual collection and independent readback retain the V1 result and V2 normalization', async t => {
  const { root } = await makeFixture(t)
  const evidence = [{ id: 'outer', observation: 'A test failed.' }]
  const row = prepareDiagnosticRowV2('sample-01', 'A', 'EVALUATION', evidence)
  const output = path.join(root, 'collected'), sha256 = byteSha(row.body)
  const secret = 'fixture-value-for-mock-only'
  const content = { mode: 'DIAGNOSIS', schemaVersion: 1, binding: row.binding,
    observations: [], firstFailure: { code: 'NOT_VERIFIED', evidenceReferences: ['outer'] },
    hypotheses: [{ id: 'h1', description: 'A diagnosis remains tentative.', status: 'HYPOTHESIS', supportingEvidence: ['outer'],
      opposingEvidence: [], missingEvidence: [{ description: 'Retained actual result.', evidenceReferences: ['outer'] }],
      verification: ['Compare the retained result with the expected output.'] }],
    verificationSuggestions: [], repairDirections: [],
    conclusion: { status: 'INSUFFICIENT_EVIDENCE', explanation: 'No root cause is verified.', missingEvidence: [] } }
  let calls = 0
  const mock: typeof fetch = async (_url, init) => {
    calls++
    assert.equal(init?.body, row.body)
    return Response.json({ id: 'fixture-id', model: diagnosisModel, status: 'completed',
      usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 }, output: [
        { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(content) }] },
      ] })
  }
  await collectFixedDiagnosisRows({ output, sha256, protocol: 'V2', authorize() {}, credential: () => secret }, [row], undefined, 0, mock)
  const result = await verifyFixedDiagnosisCollection({ output, sha256, protocol: 'V2' }, [row])
  assert.equal(calls, 1)
  assert.equal(result.results[0].status, 'RESPONSE_REJECTED')
  assert.equal(result.results[0].protocolV2.status, 'ACCEPTED_ADVISORY')
  assert.equal(result.results[0].protocolV2.rootCauseStatus, 'NOT_VERIFIED')
  assert.equal(result.results[0].protocolV2.normalizations.length, 2)
  await assert.rejects(verifyFixedDiagnosisCollection({ output, sha256 }, [row]), /EXPERIMENT_COLLECTION_BINDING_REJECTED/)
  assert.ok(!JSON.stringify(result).includes(secret))
  const rawPath = path.join(output, 'sample-01-a', 'response.bin')
  const bytes = await readFile(rawPath)
  assert.equal(byteSha(bytes), result.results[0].rawSha256)
  await writeFile(rawPath, Buffer.concat([bytes, Buffer.from(' ')]))
  await assert.rejects(verifyFixedDiagnosisCollection({ output, sha256, protocol: 'V2' }, [row]), /EXPERIMENT_RESULT_READBACK_REJECTED/)
})

test('cohort preparation isolates Reference commitments and freezes all arms under the same wire limit', async t => {
  const { root, put } = await makeFixture(t)
  const captured = await put('process.json', JSON.stringify({ exitCode: 1, firstError: "'Length' is a ReadOnly property." }))
  const cases = Array.from({ length: 10 }, (_, i) => ({
    sample: 'sample-' + String(i + 1).padStart(2, '0'),
    subject: { taskId: 'fixture-' + i, runId: 'fixture-run-' + i, attemptId: 'fixture-attempt-' + i },
    familyDigest: byteSha('fixture-family-' + i), referenceSha256: byteSha('fixture-reference-' + i),
    captureAttestationSha256: byteSha('fixture-attestation-' + i), realRecordedIncident: true, notExposedForDevelopment: true,
    evidence: [{ id: 'outer', observation: 'A change was rejected.' }, { id: 'first', observation: 'A failure was recorded.' }], probes: [],
    ...(i === 0 && { captures: [{ ...captured, kind: 'STRUCTURED', label: 'process.json' }] }),
  }))
  const sealedAt = new Date().toISOString()
  const seal = await put('review-seal.json', JSON.stringify({ schema: 'causetrail.c2.independent-review-seal.v1',
    reviewer: 'Fixture reviewer', sealedAt, caseCommitmentsSha256: sha256Canonical(cases),
    referenceCustody: 'OUTSIDE_DEVELOPMENT_AND_RUNNER', excludesHistoricalFamilies: true, confirmedRealIncidents: true }))
  const packet = { schema: 'causetrail.c2.blind-cohort.v1', sealedAt, independentReviewSealSha256: seal.sha256, cases }
  const filename = path.join(root, 'cohort.json'), bytes = JSON.stringify(packet)
  await writeFile(filename, bytes)
  const plan = await prepareC2Plan(filename, byteSha(bytes), byteSha('fixture-runner'))
  assert.equal(plan.rows.length, 29)
  assert.equal(plan.deterministic[0]?.confirmationMethod, 'DIRECT')
  for (const row of plan.rows) {
    assert.equal(JSON.parse(row.body).max_output_tokens, 4096)
    assert.equal(row.evidence.length, row.arm === 'A' ? 1 : 2)
    assert.ok(!row.body.includes('fixture-run-') && !cases.some(item => row.body.includes(item.referenceSha256)))
  }
  packet.cases[1]!.familyDigest = packet.cases[0]!.familyDigest
  const duplicates = JSON.stringify(packet)
  await writeFile(filename, duplicates)
  await assert.rejects(prepareC2Plan(filename, byteSha(duplicates), byteSha('fixture-runner')), /C2_COHORT_IDENTITY_REJECTED/)
})

test('blind scoring separates missing Usage, deterministic C2 skips and paired gains', () => {
  const planSha256 = byteSha('fixture-plan')
  const samples = Array.from({ length: 10 }, (_, index) => 'sample-' + index)
  const key = samples.flatMap(sample => ['A', 'B', 'C'].map(arm => ({ sample, arm, reviewId: byteSha(sample + arm) })))
  const blind = key.map(item => ({ reviewId: item.reviewId, referenceSha256: byteSha(item.sample),
    outcome: item.arm === 'C' && item.sample === samples[0]
      ? { status: 'DETERMINISTIC_CONFIRMED', sends: 0, evidenceReferences: ['check-1'] }
      : { status: 'SEND_OUTCOME_UNKNOWN', sends: 1, protocolV2: 'NO_BODY', usage: null } }))
  const packet = Buffer.from(JSON.stringify({ schema: 'causetrail.c2.scoring-packet.v1', planSha256, rubric: 'C2_BLIND_TOP1_EVIDENCE_V1', blind }))
  const custody = Buffer.from(JSON.stringify({ planSha256, key,
    trace: samples.map(sample => ({ sample, checks: [{ verdict: 'SUPPORTS' }], toolTimings: [{ elapsedMs: 1 }] })) }))
  const grades = { packetSha256: byteSha(packet), custodySha256: byteSha(custody), reviewer: 'Fixture reviewer',
    rows: blind.map(item => ({ reviewId: item.reviewId, referenceSha256: item.referenceSha256,
      root: item.outcome.sends ? 'UNMEASURABLE' : 'MATCH', correctCitations: item.outcome.sends ? 0 : 1,
      unsupportedHypotheses: 0, attribution: [], rationale: 'Fixture result.' })) }
  const result = scoreC2(packet, custody, grades)
  assert.equal(result.arms[2]!.hits, 1)
  assert.equal(result.arms[2]!.physicalAttempts, 9)
  assert.equal(result.arms[2]!.unknownUsage, 9)
  assert.equal(result.pairs[0]!.change, 'GAINED')
})

test('archive checks select from byte-backed observations and leave unrelated failures unconfirmed', () => {
  const artifact = (label: string, kind: 'STRUCTURED' | 'TRANSCRIPT' | 'SOURCE', value: string) =>
    ({ file: 'evidence/' + label, label, kind, sha256: byteSha(value), bytes: Buffer.from(value) })
  const failed = artifact('readback.json', 'STRUCTURED', JSON.stringify({ exitCode: 1, captureComplete: true, resultPublished: false }))
  const unbound = artifact('unrelated.log', 'TRANSCRIPT', "Cannot find a parameter that matches parameter name 'Extra'.")
  const bounded = checkCapturedObservations([failed, unbound])
  assert.equal(bounded.confirmed, null)
  assert.ok(bounded.checks.some(row => row.hypothesis === 'FAILED_CHILD_PUBLISHED_A_RESULT' && row.verdict === 'REFUTES'))
  const joined = artifact('run.json', 'STRUCTURED', JSON.stringify({
    ...JSON.parse(failed.bytes.toString()), stderrSha256: unbound.sha256,
  }))
  const sameProcess = checkCapturedObservations([joined, unbound])
  assert.equal(sameProcess.confirmed?.root, 'SHELL_PARAMETER_NOT_RECOGNIZED')
  assert.deepEqual(sameProcess.confirmed?.sourceSha256, [unbound.sha256, joined.sha256])
  const transcript = artifact('build.stderr', 'TRANSCRIPT', 'example.ts:1:1: ERROR: Top-level await is currently not supported with the "cjs" output format')
  const source = artifact('example.ts', 'SOURCE', 'await Promise.resolve()')
  assert.equal(checkCapturedObservations([transcript, source]).confirmed?.method, 'ACTIVE')
  assert.equal(checkCapturedObservations([transcript, { ...source, label: 'different.ts' }]).confirmed, null)
})
