import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { activeDiagnosisProbe, activeDiagnosisSubject, activeDiagnosisVersion, investigateDiagnosis, readActiveDiagnosisArtifact } from '../src/multi-agent/active-diagnosis.js'
import { captureProbeInput, investigateCapturedArtifacts } from '../src/multi-agent/captured-diagnosis.js'
import { publishRagDiagnosisBytes } from '../src/multi-agent/supervisor-diagnosis-publication.js'
import { prepareDiagnosticRowV2 } from './causetrail-diagnosis-protocol-v2.js'
import { byteSha, collectFixedDiagnosisRows, detectExperimentSecret, diagnosisEndpoint, diagnosisModel, verifyFixedDiagnosisCollection } from './causetrail-experiment-diagnosis.js'

const currentFile = fileURLToPath(import.meta.url)
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const methods = Object.freeze({ method: 'causeTrail-C2-2', activeProbeBase: activeDiagnosisVersion, protocol: 'V2' as const, scorer: 'C2_BLIND_TOP1_EVIDENCE_V1',
  endpoint: diagnosisEndpoint, model: diagnosisModel, maxOutputTokens: 4096, maxRequests: 30, maxRequestsPerArmCase: 1,
  automaticRetries: 0, requestTimeoutMs: 300000, planTtlMs: 24 * 3600000, maxInputBytes: 32768 })
const observation = z.object({ id: z.string().regex(/^(outer|first|boundary|gap-[1-9]\d?)$/),
  observation: z.string().min(1).max(240) }).strict()
const cohort = z.object({
  schema: z.literal('causetrail.c2.blind-cohort.v1'),
  sealedAt: z.iso.datetime(), independentReviewSealSha256: sha,
  cases: z.array(z.object({ sample: z.string().regex(/^sample-\d{2}$/), subject: activeDiagnosisSubject,
    familyDigest: sha, referenceSha256: sha, captureAttestationSha256: sha,
    realRecordedIncident: z.literal(true), notExposedForDevelopment: z.literal(true),
    evidence: z.array(observation).min(2).max(12), probes: z.array(activeDiagnosisProbe).max(6),
    captures: z.array(captureProbeInput).max(16).optional() }).strict()).length(10),
}).strict()
const reviewSeal = z.object({ schema: z.literal('causetrail.c2.independent-review-seal.v1'), reviewer: z.string().trim().min(1).max(120),
  sealedAt: z.iso.datetime(), caseCommitmentsSha256: sha, referenceCustody: z.literal('OUTSIDE_DEVELOPMENT_AND_RUNNER'),
  excludesHistoricalFamilies: z.literal(true), confirmedRealIncidents: z.literal(true),
}).strict()
const issue = (message: string) => new Error(message)
function screen(text: string) {
  if (detectExperimentSecret(Buffer.from(text))) throw issue('C2_OUTBOUND_SECRET_REJECTED')
}
function pinned(filename: string, expected: string) {
  const bytes = readFileSync(filename)
  assert.equal(byteSha(bytes), sha.parse(expected), 'C2_PIN_CHANGED')
  return bytes
}
function prepareRow(...args: Parameters<typeof prepareDiagnosticRowV2>) {
  const row = prepareDiagnosticRowV2(...args)
  const payload = JSON.parse(row.body)
  payload.max_output_tokens = methods.maxOutputTokens
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > methods.maxInputBytes) throw issue('C2_OUTBOUND_SIZE_REJECTED')
  screen(body)
  return { ...row, body, bodySha256: byteSha(body) }
}

export async function prepareC2Plan(filename: string, expected: string, runnerSha256: string) {
  const sealed = cohort.parse(JSON.parse(pinned(filename, expected).toString('utf8')))
  const root = path.dirname(filename)
  const ids = (key: (row: typeof sealed.cases[number]) => string) => new Set(sealed.cases.map(key))
  if (ids(row => row.sample).size !== 10 || ids(row => row.familyDigest).size !== 10
    || ids(row => JSON.stringify(row.subject)).size !== 10 || ids(row => row.referenceSha256).size !== 10
    || Date.parse(sealed.sealedAt) > Date.now()) throw issue('C2_COHORT_IDENTITY_REJECTED')
  const seal = reviewSeal.parse(JSON.parse((await readActiveDiagnosisArtifact(root,
    { file: 'evidence/review-seal.json', sha256: sealed.independentReviewSealSha256 })).toString('utf8')))
  if (seal.sealedAt !== sealed.sealedAt || seal.caseCommitmentsSha256 !== sha256Canonical(sealed.cases)) {
    throw issue('C2_REVIEW_SEAL_MISMATCH')
  }
  const rows = [], deterministic = [], trace = []
  for (const item of sealed.cases) {
    if (item.evidence[0]?.id !== 'outer' || new Set(item.evidence.map(row => row.id)).size !== item.evidence.length) {
      throw issue('C2_T0_SCOPE_REJECTED')
    }
    const result = await investigateDiagnosis(root, item.subject, item.probes)
    const capture = item.captures?.length ? await investigateCapturedArtifacts(root, item.captures) : null
    const checks = [...result.checks, ...capture?.checks ?? []]
    const roots = new Set([result.confirmed, ...capture?.confirmedMechanisms.map(row => row.root) ?? []]
      .filter(root => root && !checks.some(check => check.hypothesis === root && check.verdict === 'REFUTES')))
    const confirmed = roots.size === 1 ? [...roots][0] ?? null : null
    const uniqueFacts = [...new Map(checks.map((check, index) => [
      `${check.hypothesis}:${check.verdict}`, { check, id: `check-${index + 1}` },
    ])).values()]
    const derived = uniqueFacts.map(({ check, id }) => ({ id,
      observation: `${check.hypothesis}: ${check.verdict}. ${check.observation}` }))
    if (derived.some(item => item.observation.length > 240)) throw issue('C2_PROJECTION_SIZE_REJECTED')
    rows.push(prepareRow(item.sample, 'A', 'EVALUATION', item.evidence.slice(0, 1)),
      prepareRow(item.sample, 'B', 'EVALUATION', item.evidence))
    if (!confirmed) rows.push(prepareRow(item.sample, 'C', 'EVALUATION', [...item.evidence, ...derived]))
    else deterministic.push({ sample: item.sample, arm: 'C', status: 'DETERMINISTIC_CONFIRMED', root: confirmed,
      confirmationMethod: capture?.confirmed?.root === confirmed ? capture.confirmed.method : 'DIRECT',
      evidenceReferences: uniqueFacts.filter(({ check }) => check.hypothesis === confirmed && check.verdict === 'SUPPORTS').map(({ id }) => id),
      sends: 0, usage: null })
    trace.push({ sample: item.sample, status: confirmed ? 'DETERMINISTIC_CONFIRMED' : checks.length ? 'NEEDS_HYPOTHESIS' : 'EVIDENCE_UNAVAILABLE',
      checks, toolTimings: [...result.toolTimings, ...capture ? [{ kind: 'CAPTURE_CHECK', elapsedMs: capture.elapsedMs }] : []] })
  }
  if (rows.length + deterministic.length !== methods.maxRequests) throw issue('C2_SLOT_ACCOUNTING_REJECTED')
  return { schema: 'causetrail.c2.fixed-run.v1', method: methods, runnerSha256, cohort: { path: filename, sha256: expected },
    evidence: sealed.cases.map(({ sample, referenceSha256, familyDigest, captureAttestationSha256 }) =>
      ({ sample, referenceSha256, familyDigest, captureAttestationSha256 })), rows, deterministic, trace }
}

async function verifyPlan(filename: string, expected: string) {
  const plan = JSON.parse(pinned(filename, expected).toString('utf8')) as Awaited<ReturnType<typeof prepareC2Plan>>
  const runnerSha256 = byteSha(readFileSync(currentFile))
  const rebuilt = await prepareC2Plan(plan.cohort.path, plan.cohort.sha256, runnerSha256)
  // Latency is an observation. It does not affect evidence selection or the outbound bytes.
  const compare = (item: typeof plan) => ({ ...item, trace: item.trace.map(({ toolTimings, ...facts }) =>
    ({ ...facts, tools: toolTimings.map(row => row.kind) })) })
  assert.deepEqual(compare(plan), compare(rebuilt), 'C2_PLAN_READBACK_REJECTED')
  assert.ok(plan.trace.every(item => item.toolTimings.every(row => Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0)))
  return plan
}

async function ownerContext(filename: string, expected: string) {
  // Reuse the same verified Owner dialog and native-identity check as Extended.
  const exported = z.object({ owner: z.object({
    common: z.object({ path: z.string(), sha256: sha }).strict(),
    config: z.object({ path: z.string(), sha256: sha }).strict(),
    dialog: z.object({ path: z.string(), sha256: sha }).strict(),
  }).strict() }).passthrough().parse(JSON.parse(pinned(filename, expected).toString('utf8')))
  for (const pin of Object.values(exported.owner)) pinned(pin.path, pin.sha256)
  const common = await import(pathToFileURL(exported.owner.common.path).href)
  common.requireOwner()
  const dialog = await import(pathToFileURL(exported.owner.dialog.path).href)
  return { common, dialog, pins: exported.owner }
}

async function runApproved(filename: string, digest: string, plan: Awaited<ReturnType<typeof verifyPlan>>, ownerFile: string, ownerDigest: string) {
  if (ownerDigest !== 'beba65806b8617c6a134c3f2f301c1bcc5e9470999c69fcc854272eec6b28b40') throw issue('C2_OWNER_CONTRACT_REQUIRED')
  const { common, dialog, pins } = await ownerContext(ownerFile, ownerDigest)
  const directory = path.join(path.dirname(filename), path.basename(filename, '.json') + '.execution')
  await mkdir(directory)
  const now = Date.now(), expiresAt = new Date(now + methods.planTtlMs).toISOString()
  const review = { planSha256: digest, runnerSha256: plan.runnerSha256, cohort: plan.cohort.sha256, expiresAt, ...methods,
    actualPlannedRequests: plan.rows.length, skippedByDeterministicValidation: plan.deterministic.length,
    outboundsSha256: byteSha(JSON.stringify(plan.rows.map(row => row.bodySha256))),
    data: 'Approved T0 observations and bounded C2 facts only. No Reference, patch, tool command or source file content.' }
  const packet = { phase: 'APPROVE_BACKGROUND_RUN', nonce: randomBytes(16).toString('hex'),
    reviewSha256: common.canonicalSha(review), title: 'CauseTrail C2 diagnosis experiment', review: JSON.stringify(review, null, 2) }
  const shown = dialog.runOwnerDialog(packet, dialog.dialogWait({ issuedAt: new Date(now).toISOString(), expiresAt }))
  const save = (name: string, value: unknown) => publishRagDiagnosisBytes(directory, name, Buffer.from(JSON.stringify(value, null, 2) + '\n'))
  await save('dialog.json', shown.diagnostics)
  if (!shown.exitedCleanly || dialog.validateDecision(packet, shown.response) !== 'APPROVED') throw issue('C2_OWNER_APPROVAL_REQUIRED')
  const approvalSha = await save('approval.json', { ...shown.response, review })
  const authorize = () => {
    if (Date.now() >= Date.parse(expiresAt) || existsSync(path.join(directory, 'REVOKED'))) throw issue('C2_OWNER_APPROVAL_INVALIDATED')
    pinned(path.join(directory, 'approval.json'), approvalSha)
    pinned(filename, digest)
    pinned(currentFile, plan.runnerSha256)
    for (const pin of Object.values(pins)) pinned(pin.path, pin.sha256)
  }
  const credential = () => common.winPsJson("[Console]::WriteLine((ConvertTo-Json -InputObject ([Environment]::GetEnvironmentVariable('MINICODE_SUPERVISOR_API_KEY','User')) -Compress))")
  await collectFixedDiagnosisRows({ sha256: digest, output: path.join(directory, 'diagnosis-evidence'), authorize, credential, protocol: 'V2' }, plan.rows)
  return readback(filename, digest, plan)
}

async function readback(filename: string, digest: string, plan: Awaited<ReturnType<typeof verifyPlan>>) {
  const directory = path.join(path.dirname(filename), path.basename(filename, '.json') + '.execution')
  const output = path.join(directory, 'diagnosis-evidence')
  const collected = await verifyFixedDiagnosisCollection({ sha256: digest, output, protocol: 'V2' }, plan.rows)
  assert.equal(collected.results.length + plan.deterministic.length, methods.maxRequests)
  const measured = collected.results.map((row: {
    sample: string; arm: string; status: string; protocolV2?: { status: string; normalized?: {
      binding: unknown; hypotheses: { id: string; supportingEvidence: string[] }[];
    } };
    measurement?: { binding: unknown; hypotheses: unknown[] };
    durationMs: number; usage: unknown; sends: number;
  }) => {
    const { binding: _binding, ...answer } = row.protocolV2?.normalized ?? {}
    const diagnosis = row.protocolV2?.normalized ? answer : null
    const { binding: _measurementBinding, ...assessment } = row.measurement ?? {}
    const checks = row.arm === 'C' ? plan.trace.find(item => item.sample === row.sample)?.checks ?? [] : []
    const evidenceConflicts = diagnosis?.hypotheses?.flatMap(hypothesis => hypothesis.supportingEvidence.flatMap(id => {
      const ordinal = /^check-([1-9]\d*)$/.exec(id)
      const check = ordinal && checks[Number(ordinal[1]) - 1]
      return check && check.verdict !== 'SUPPORTS' ? [{ hypothesisId: hypothesis.id, evidenceId: id, recordedVerdict: check.verdict }] : []
    })) ?? []
    return { sample: row.sample, arm: row.arm, status: row.status, protocolV2: row.protocolV2?.status ?? 'NO_BODY',
      diagnosis, measurement: row.measurement ? assessment : null, evidenceConflicts, durationMs: row.durationMs, usage: row.usage, sends: row.sends }
  })
  const scored = [...plan.deterministic, ...measured]
  const opaque = (row: { sample: string; arm: string }) => byteSha(digest + row.sample + row.arm)
  const blind = scored.map(({ sample, arm, ...outcome }) => ({
    reviewId: opaque({ sample, arm }), referenceSha256: plan.evidence.find(row => row.sample === sample)?.referenceSha256,
    evidence: plan.rows.find(row => row.sample === sample && row.arm === arm)?.evidence ??
      plan.trace.find(row => row.sample === sample)?.checks, outcome,
  })).sort((a,b) => a.reviewId.localeCompare(b.reviewId))
  return { schema: 'causetrail.c2.scoring-packet.v1', status: 'COLLECTED_REQUIRES_INDEPENDENT_SCORING', planSha256: digest,
    rubric: methods.scorer, blind, key: scored.map(row => ({ reviewId: opaque(row), sample: row.sample, arm: row.arm })),
    trace: plan.trace, dispatchAttempts: collected.dispatchAttempts, unknownOutcomes: collected.unknownOutcomes }
}

async function main() {
  const [mode, filename, digest, target, ownerDigest, ...extra] = process.argv.slice(2)
  if (!filename || !digest || !path.isAbsolute(filename) || extra.length) throw issue('C2_ARGUMENTS_REJECTED')
  if (mode === 'prepare' && target && path.isAbsolute(target) && !ownerDigest) {
    const plan = await prepareC2Plan(filename, digest, byteSha(await readFile(currentFile)))
    const bytes = JSON.stringify(plan, null, 2) + '\n'
    await writeFile(target, bytes, { flag: 'wx' })
    console.log(JSON.stringify({ status: 'READY_FOR_REVIEW', plan: target, planSha256: byteSha(bytes), requests: plan.rows.length }))
    return
  }
  const plan = await verifyPlan(filename, digest)
  if (mode === 'verify' && !target) {
    console.log(JSON.stringify({ status: 'PASS_OFFLINE', requests: plan.rows.length, deterministic: plan.deterministic.length, modelRequests: 0 }))
    return
  }
  if (mode === 'run' && target && ownerDigest && path.isAbsolute(target)) await runApproved(filename, digest, plan, target, ownerDigest)
  else if (mode !== 'readback' || !target || !path.isAbsolute(target) || ownerDigest) throw issue('C2_ARGUMENTS_REJECTED')
  if (mode === 'readback' && target) {
    const { key, trace, ...blind } = await readback(filename, digest, plan)
    await writeFile(target, JSON.stringify(blind, null, 2) + '\n', { flag: 'wx' })
    await writeFile(target + '.custody.json', JSON.stringify({ planSha256: digest, key, trace }, null, 2) + '\n', { flag: 'wx' })
  }
  console.log(JSON.stringify({ status: 'COLLECTED_REQUIRES_INDEPENDENT_SCORING' }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  await main().catch(error => {
    console.error(/^[A-Z][A-Z0-9_]+$/.test(error?.message) ? error.message : 'C2_EXECUTION_STOPPED')
    process.exitCode = 1
  })
}
