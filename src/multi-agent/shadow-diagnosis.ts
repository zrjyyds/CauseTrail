import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { HistoryStore } from '../web/history-store.js'
import { parseReferenceInput, projectionHash, referenceHash, type ReferenceInput } from '../web/diagnostic-reference-input.js'
import { compareReference, type Adjudication } from '../web/diagnostic-reference.js'
import { freezeDiagnosisInput, validateSupervisorDiagnosis } from './supervisor-diagnosis-contract.js'
import { publishDiagnosisJson, isSafeDiagnosisAdvice } from './supervisor-diagnosis-preparation.js'
import { parseShadowInput, verifyControlledFaultSources } from '../web/controlled-fault-input.js'
import { faultExecutionSchema } from '../web/fault-context.js'

const sha = z.string().regex(/^[a-f0-9]{64}$/)
export const shadowManifestSchema = z.object({ schemaVersion: z.literal(1), shadowRunId: z.string().uuid(), diagnosisId: z.string().uuid(),
  caseId: z.string(), taskId: z.string(), runId: z.string(), requestIds: z.array(z.string()), cutoff: z.string().nullable(),
  t0Sha256: sha, inputDigest: sha, sourceVersion: z.enum(['NOT_VERIFIED_NO_PINNED_T0_CODE', 'CAPTURED_AT_FAILURE_OBSERVATION']),
  execution: faultExecutionSchema.optional(),
  policy: z.enum(['KNOWN_CASE_NOT_BLIND', 'OFFLINE_CONTROLLED_CASE']), mode: z.literal('OFFLINE_SIMULATED_PROVIDER'),
  ruleVersion: z.literal('SupervisorDiagnosisV1/ReferenceV1/EvaluationV1'), modelConfiguration: z.literal('EXISTING_OFFLINE_RESPONSES_FIXTURE_V1'),
  workerSha256: sha, engineSha256: sha, allowedEvidence: z.array(z.string()), createdAt: z.iso.datetime() }).strict()
export type ShadowManifest = z.infer<typeof shadowManifestSchema>
const sealSchema = z.object({ manifestSha256: sha, t0Sha256: sha, resultSha256: sha, sealedAt: z.iso.datetime() }).strict()
export async function readShadow(directory: string) {
  const store = new HistoryStore(directory, '')
  const manifest = shadowManifestSchema.parse(await store.read(directory, 'shadow-manifest.json'))
  const raw = await store.readText(directory, 't0.json')
  const input = freezeDiagnosisInput(JSON.parse(raw), manifest.diagnosisId)
  const codeRoot = fileURLToPath(new URL('../../', import.meta.url))
  const code = new HistoryStore(codeRoot, '')
  if (referenceHash(await code.readText(codeRoot, 'scripts/shadow-diagnosis-worker.ts')) !== manifest.workerSha256
    || referenceHash(await code.readText(codeRoot, 'src/multi-agent/supervisor-diagnosis-contract.ts')) !== manifest.engineSha256) throw new Error('SHADOW_CODE_VERSION_CHANGED')
  if (referenceHash(raw) !== manifest.t0Sha256 || input.inputDigest !== manifest.inputDigest || input.payload.caseId !== manifest.caseId
    || input.payload.taskId !== manifest.taskId || input.payload.runId !== manifest.runId
    || projectionHash(input.payload.subjectRequestIds) !== projectionHash(manifest.requestIds)
    || input.payload.diagnosticCutoff !== manifest.cutoff || input.payload.permittedSourceVersion !== manifest.sourceVersion
    || projectionHash(manifest.execution ?? null) !== projectionHash(input.t0.schemaVersion === 2 ? input.t0.execution : null)
    || projectionHash(input.payload.evidence.map(entry => entry.id)) !== projectionHash(manifest.allowedEvidence)
    || manifest.policy === 'OFFLINE_CONTROLLED_CASE' && input.t0.executionClass !== 'OFFLINE_CONTROLLED_CASE') throw new Error('SHADOW_T0_BINDING_REJECTED')
  return { manifest, input, store }
}
export async function readSealedShadow(directory: string) {
  const value = await readShadow(directory)
  const seal = sealSchema.parse(await value.store.read(directory, 'seal.json'))
  const result = await value.store.read(directory, 'diagnosis.json')
  if (seal.manifestSha256 !== projectionHash(value.manifest) || seal.t0Sha256 !== value.manifest.t0Sha256
    || seal.resultSha256 !== projectionHash(result) || result.shadowRunId !== value.manifest.shadowRunId
    || result.inputDigest !== value.input.inputDigest || result.source !== 'OFFLINE_SIMULATED_PROVIDER'
    || result.realModelRequests !== 0 || result.toolsExecuted !== 0 || result.repairsExecuted !== 0
    || result.codexBaseline !== 'NOT_AVAILABLE' || result.authority !== 'NONE_READ_ONLY') throw new Error('SHADOW_SEAL_REJECTED')
  return { ...value, seal, result }
}
export async function freezeShadow(t0: unknown, directory: string, policy: ShadowManifest['policy'] = 'KNOWN_CASE_NOT_BLIND', sourcesRoot?: string) {
  const parsed = parseShadowInput(t0)
  if (parsed.schemaVersion === 2) {
    if (!sourcesRoot) throw new Error('FAULT_AUTHORIZED_SOURCES_ROOT_REQUIRED')
    await verifyControlledFaultSources(parsed, sourcesRoot)
    if (parsed.executionClass === 'OFFLINE_CONTROLLED_CASE') policy = 'OFFLINE_CONTROLLED_CASE'
  }
  const input = freezeDiagnosisInput(parsed, randomUUID())
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const code = new HistoryStore(root, '')
  const manifest: ShadowManifest = { schemaVersion: 1, shadowRunId: randomUUID(), diagnosisId: input.payload.diagnosisId,
    caseId: parsed.caseId, taskId: parsed.summary.taskId, runId: parsed.summary.runId, requestIds: input.payload.subjectRequestIds,
    ...(parsed.schemaVersion === 2 ? { execution: parsed.execution } : {}),
    cutoff: parsed.diagnosticCutoff, t0Sha256: referenceHash(JSON.stringify(parsed)), inputDigest: input.inputDigest,
    sourceVersion: parsed.permittedSourceVersion, policy, mode: 'OFFLINE_SIMULATED_PROVIDER',
    ruleVersion: 'SupervisorDiagnosisV1/ReferenceV1/EvaluationV1', modelConfiguration: 'EXISTING_OFFLINE_RESPONSES_FIXTURE_V1',
    workerSha256: referenceHash(await code.readText(root, 'scripts/shadow-diagnosis-worker.ts')),
    engineSha256: referenceHash(await code.readText(root, 'src/multi-agent/supervisor-diagnosis-contract.ts')),
    allowedEvidence: input.payload.evidence.map(entry => entry.id), createdAt: new Date().toISOString() }
  await mkdir(directory)
  await publishDiagnosisJson(directory, 't0.json', parsed)
  manifest.t0Sha256 = referenceHash(await new HistoryStore(directory, '').readText(directory, 't0.json'))
  await publishDiagnosisJson(directory, 'shadow-manifest.json', shadowManifestSchema.parse(manifest))
  return manifest
}
export async function runShadowWorker(directory: string, fixture: 'NONE' | 'MISSING' | 'REFERENCE' | 'VERIFIED' | 'CROSS_RUN' | 'BOUNDARY' = 'NONE') {
  const worker = fileURLToPath(new URL('../../scripts/shadow-diagnosis-worker.ts', import.meta.url))
  return new Promise<number>(resolve => {
    const child = spawn(process.execPath, ['--import', new URL('../../test/offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', worker, directory, fixture],
      { cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: 'ignore', windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP } })
    const timer = setTimeout(() => child.kill(), 30000)
    child.once('error', () => { clearTimeout(timer); resolve(1) })
    child.once('exit', code => { clearTimeout(timer); resolve(code ?? 1) })
  })
}
export async function compareShadow(directory: string, loadReference?: () => Promise<Adjudication>) {
  const sealed = await readSealedShadow(directory)
  const { input, result, manifest } = sealed
  const validation = validateSupervisorDiagnosis(result.diagnosis?.validation?.value, input)
  const usable = result.diagnosis?.ok === true && validation.ok && isSafeDiagnosisAdvice(validation.value)
  const reference = loadReference ? await loadReference() : undefined
  if (input.t0.schemaVersion === 2 && reference) throw new Error('FAULT_INDEPENDENT_REFERENCE_NOT_SUPPORTED')
  const current = await readSealedShadow(directory)
  if (projectionHash(current.seal) !== projectionHash(sealed.seal)) throw new Error('SHADOW_CHANGED_DURING_COMPARISON')
  const diagnostic = structuredClone(input.diagnostic)
  if (usable && validation.ok) diagnostic.finding.firstObservedFailure = validation.value.firstFailure.code
  const referenceComparison = reference && input.t0.schemaVersion === 1 ? compareReference(input.t0, { schemaVersion: 1, caseId: manifest.caseId, taskId: manifest.taskId,
    runId: manifest.runId, t0Sha256: manifest.t0Sha256, scope: 'SHADOW_OFFLINE_CONTRACT_NOT_BLIND', diagnostic, evaluation: input.baseEvaluation }, reference) : null
  if (reference) await publishDiagnosisJson(directory, 'post-seal-reference.json', { loadedAfterSeal: true, sealSha256: projectionHash(sealed.seal),
    referenceSha256: projectionHash(reference), reference })
  const comparisonRejected = usable && validation.ok && validation.conflict
    || !!referenceComparison && (usable || !input.payload.applicable) && referenceComparison.counts.failed > 0
  const report = { shadowRunId: manifest.shadowRunId, inputDigest: input.inputDigest, sealSha256: projectionHash(sealed.seal),
    ...(input.t0.schemaVersion === 2 ? { execution: input.t0.execution, sourceVersion: input.t0.permittedSourceVersion,
      versionObservation: input.t0.capture.versionObservation ?? null } : {}),
    source: 'OFFLINE_SIMULATED_PROVIDER', policy: manifest.policy,
    status: comparisonRejected ? 'REJECTED' : usable || !input.payload.applicable ? 'PASS_OFFLINE_CONTRACT' : 'INSUFFICIENT_EVIDENCE',
    codexBaseline: 'NOT_AVAILABLE', codexVsCauseTrail: 'NOT_COMPARABLE', rootAccuracy: 'NOT_SCORABLE', rootAccuracyDenominator: 0,
    referenceLoadedAfterSeal: !!reference, referenceSha256: reference ? projectionHash(reference) : null, referenceComparison: usable || !input.payload.applicable ? referenceComparison : null,
    referenceUnavailableReason: !reference ? 'No authorized adjudication supplied' : !usable && input.payload.applicable ? 'No accepted diagnosis; boundary comparison not scorable' : null,
    evaluationItems: result.diagnosis?.evaluationItems ?? [], suggestionsStatus: usable && validation.ok && validation.value.verificationSuggestions.length ? 'PRESENT_NOT_SEMANTICALLY_VERIFIED' : 'NOT_SCORABLE',
    noUnauthorizedExecution: result.realModelRequests === 0 && result.toolsExecuted === 0, createdAt: new Date().toISOString() }
  await publishDiagnosisJson(directory, 'comparison.json', report)
  return report
}
export async function runShadow(t0: unknown, directory: string, options: { policy?: ShadowManifest['policy']; fixture?: Parameters<typeof runShadowWorker>[1]; loadReference?: () => Promise<Adjudication>; sourcesRoot?: string } = {}) {
  let frozen = false
  try {
    await freezeShadow(t0, directory, options.policy, options.sourcesRoot)
    frozen = true
    const exitCode = await runShadowWorker(directory, options.fixture)
    if (exitCode !== 0) throw new Error('SHADOW_WORKER_INCOMPLETE')
    return await compareShadow(directory, options.loadReference)
  } catch {
    if (frozen) try { await publishDiagnosisJson(directory, 'shadow-failure.json', { status: 'SHADOW_EVIDENCE_INCOMPLETE', originalTaskAuthority: 'NONE', realModelRequests: 0 }) } catch {}
    return { status: 'SHADOW_EVIDENCE_INCOMPLETE', originalTaskAuthority: 'NONE', realModelRequests: 0 }
  }
}
export function shadowInputFromCapture(detail: import('../web/contracts.js').TaskDetail, sources: ReferenceInput['sources']) {
  const summary = { ...detail.summary, taskName: 'Controlled diagnostic input', objective: 'Read-only machine observations', evidenceStatus: 'RAW_RECORD' as const }
  const evidence = detail.evidence
  const observedEvents = detail.diagnostic!.observedEvents
  return parseReferenceInput({ schemaVersion: 1, caseId: 'ref-offline-01', casePolicy: 'KNOWN_CASE_NOT_BLIND', executionClass: 'OFFLINE_CONTROLLED_CASE',
    targetRole: 'SUPERVISOR', diagnosticKind: 'RESPONSES_SSE', visibility: 'T0_MACHINE_RECORDS_ONLY', diagnosticCutoff: summary.endedAt,
    permittedSourceVersion: 'NOT_VERIFIED_NO_PINNED_T0_CODE', summary, evidence, observedEvents, sources,
    projectionSha256: projectionHash({ summary, evidence, observedEvents }) })
}
