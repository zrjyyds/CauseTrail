import { mkdir, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { HistoryStore } from './history-store.js'
import { loadStreamingHistory } from './streaming-history.js'
import { loadCapturedRun } from './capture-view.js'
import { parseReferenceInput, projectionHash, referenceHash, referenceIds, type ReferenceInput } from './diagnostic-reference-input.js'
import type { DiagnosticCase, EvaluationResult, ObservedEvent, TaskDetail } from './contracts.js'

const incident = 'causetrail-first-streaming-failure-26f24e8aa5c24fc8809a26b7d01f872f'
const windowsArchive = 'windows-validator-preventive-fix-5c881e35284f46f184e540b08954ae7a'
const windowsRun = 'worker-e2e-3ae8f3d9b3f5459791b2e66e8297c6d4'
const offline = 'causetrail-diagnostic-run-11985e2742744a2fa481360a6354f1d8'
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url))
type Verification = 'VERIFIED_BY_DETERMINISTIC_EVIDENCE' | 'ARCHIVED_REVIEW' | 'PENDING_INDEPENDENT_REVIEW' | 'INSUFFICIENT_EVIDENCE' | 'NOT_SCORABLE'
export type Adjudication = {
  schemaVersion: 1; referenceVersion: '1'; caseId: ReferenceInput['caseId']; taskId: string; runId: string; t0Sha256: string
  status: Verification; scope: ReferenceInput['executionClass']; casePolicy: 'KNOWN_CASE_NOT_BLIND'
  boundary: { value: string; verification: Verification; method: string }
  root: { claim: 'ARCHIVED_PATH_AUTHORIZATION_MISMATCH' | 'NOT_VERIFIED' | 'NOT_APPLICABLE'; verification: Verification; independentReview: 'PENDING_INDEPENDENT_REVIEW' | 'NOT_APPLICABLE'; t0RootScorable: false; missing: string[] }
  facts: { id: string; verified: boolean; method: string }[]
  reviewer: { identity: null; reviewedAt: null; source: string }
  evidence: { root: 'OUTPUTS' | 'WINDOWS_CONTROLLER'; path: string; sha256: string }[]
  repair: string; secondaryEffects: string[]
}
export type ReferenceReplay = { schemaVersion: 1; caseId: string; taskId: string; runId: string; t0Sha256: string; scope: string; diagnostic: DiagnosticCase; evaluation: EvaluationResult }
export type ComparisonStatus = 'PASS' | 'FAIL' | 'NOT_SCORABLE' | 'INSUFFICIENT_EVIDENCE' | 'NOT_APPLICABLE'
type ComparisonCheck = { criterionId: string; criterionVersion: '1'; status: ComparisonStatus; observed: string; expected: string; reason: string; numerator: number; denominator: 0 | 1; evidenceReferences: string[] }
const bundleIndexSchema = z.object({ schemaVersion: z.literal(1), cases: z.array(z.object({ caseId: z.enum(referenceIds), t0Sha256: z.string().regex(/^[a-f0-9]{64}$/), adjudicationSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).length(4) }).strict()
const verificationSchema = z.enum(['VERIFIED_BY_DETERMINISTIC_EVIDENCE', 'ARCHIVED_REVIEW', 'PENDING_INDEPENDENT_REVIEW', 'INSUFFICIENT_EVIDENCE', 'NOT_SCORABLE'])
const adjudicationSchema = z.object({
  schemaVersion: z.literal(1), referenceVersion: z.literal('1'), caseId: z.enum(referenceIds), taskId: z.string(), runId: z.string(), t0Sha256: z.string().regex(/^[a-f0-9]{64}$/),
  status: verificationSchema, scope: z.enum(['HISTORICAL_REAL_CASE', 'OFFLINE_CONTROLLED_CASE']), casePolicy: z.literal('KNOWN_CASE_NOT_BLIND'),
  boundary: z.object({ value: z.string(), verification: verificationSchema, method: z.string() }).strict(),
  root: z.object({ claim: z.enum(['ARCHIVED_PATH_AUTHORIZATION_MISMATCH', 'NOT_VERIFIED', 'NOT_APPLICABLE']), verification: verificationSchema,
    independentReview: z.enum(['PENDING_INDEPENDENT_REVIEW', 'NOT_APPLICABLE']), t0RootScorable: z.literal(false), missing: z.array(z.string()) }).strict(),
  facts: z.array(z.object({ id: z.string(), verified: z.boolean(), method: z.string() }).strict()),
  reviewer: z.object({ identity: z.null(), reviewedAt: z.null(), source: z.string() }).strict(),
  evidence: z.array(z.object({ root: z.enum(['OUTPUTS', 'WINDOWS_CONTROLLER']), path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1),
  repair: z.string(), secondaryEffects: z.array(z.string()),
}).strict()
const sourceAllowed = (root: string, name: string) => root === 'WINDOWS_CONTROLLER'
  ? [`${windowsRun}/execution.json`, `${windowsRun}/controller-ipc-diagnostics.jsonl`].includes(name)
  : [`${incident}/incident-snapshot/summary.json`, ...['supervisor', 'executor'].flatMap(role => [`${incident}/incident-snapshot/${role}-result.json`, `${incident}/incident-snapshot/${role}-events.jsonl`]),
    ...['manifest.json', 'observation.json', 'events.jsonl'].map(file => `${offline}/${file}`), `${windowsArchive}/second-failure-analysis.json`,
    `${windowsArchive}/MINICODE_WINDOWS_VALIDATOR_PREVENTIVE_FIX_REPORT.md`, `${windowsArchive}/MINICODE_WINDOWS_INDEPENDENT_VALIDATOR_E2E_ACCEPTANCE_REPORT.md`].includes(name)
async function sourceText(store: HistoryStore, root: 'OUTPUTS' | 'WINDOWS_CONTROLLER', name: string) {
  if (!sourceAllowed(root, name)) throw new Error('REFERENCE_SOURCE_NOT_ALLOWED')
  return store.readText(root === 'OUTPUTS' ? store.outputsRoot : store.windowsControllerRoot, name)
}
export async function verifyReferenceSources(store: HistoryStore, sources: Adjudication['evidence']) {
  for (const entry of sources) if (referenceHash(await sourceText(store, entry.root, entry.path)) !== entry.sha256) throw new Error('REFERENCE_SOURCE_HASH_CHANGED')
}
async function source(store: HistoryStore, root: 'OUTPUTS' | 'WINDOWS_CONTROLLER', name: string) {
  return { root, path: name, sha256: referenceHash(await sourceText(store, root, name)) }
}
function inputFor(detail: TaskDetail, caseId: ReferenceInput['caseId'], targetRole: ReferenceInput['targetRole'], evidence: TaskDetail['evidence'], observations: ObservedEvent[], sources: ReferenceInput['sources']): ReferenceInput {
  const summary = { ...detail.summary, taskName: 'Controlled diagnostic input', objective: 'Read-only machine observations', evidenceStatus: 'RAW_RECORD' as const }
  return parseReferenceInput({ schemaVersion: 1, caseId, casePolicy: 'KNOWN_CASE_NOT_BLIND', executionClass: caseId === 'ref-offline-01' ? 'OFFLINE_CONTROLLED_CASE' : 'HISTORICAL_REAL_CASE',
    targetRole, diagnosticKind: targetRole === 'WINDOWS_VALIDATOR' ? 'WINDOWS_VALIDATOR' : 'RESPONSES_SSE', visibility: 'T0_MACHINE_RECORDS_ONLY',
    diagnosticCutoff: summary.endedAt, permittedSourceVersion: 'NOT_VERIFIED_NO_PINNED_T0_CODE', summary, evidence, observedEvents: observations, sources,
    projectionSha256: projectionHash({ summary, evidence, observedEvents: observations }) })
}
export async function prepareReferenceBundle(directory: string, store: HistoryStore) {
  await mkdir(directory)
  await mkdir(path.join(directory, 't0'))
  await mkdir(path.join(directory, 'adjudication'))
  const shared = await loadStreamingHistory(store, incident)
  const captured = await loadCapturedRun(store, offline)
  const historical = (await store.load()).details.find(detail => detail.summary.runId === 'windows-validator-run-64468baf-0429-4800-9929-3b0e4410c44a')
  if (!historical) throw new Error('REFERENCE_WINDOWS_RECORD_MISSING')
  const execution = historical.evidence.find(entry => entry.id === 'execution')!
  const rows = (await sourceText(store, 'WINDOWS_CONTROLLER', `${windowsRun}/controller-ipc-diagnostics.jsonl`)).trim().split('\n').map(line => JSON.parse(line))
  const matching = rows.filter(row => row.taskId === historical.summary.taskId && row.runId === historical.summary.runId)
  const dispatch = matching.find(row => row.phase === 'DISPATCH_ERROR' && row.operation === 'RESULT' && row.errorCode === 'WINDOWS_VALIDATOR_RESULT_REJECTED')
  if (!dispatch || typeof dispatch.requestId !== 'string') throw new Error('REFERENCE_DISPATCH_NOT_OBSERVED')
  const observations: ObservedEvent[] = matching.filter(row => row.requestId === dispatch.requestId).map((row, index) => ({ eventId: `controller-${index + 1}`, taskId: row.taskId, runId: row.runId,
    requestId: row.requestId, component: 'Windows Controller', phase: String(row.phase), eventType: typeof row.operation === 'string' ? row.operation : null,
    code: row.phase === 'DISPATCH_ERROR' && row.operation === 'RESULT' && row.errorCode === 'WINDOWS_VALIDATOR_RESULT_REJECTED' ? 'WINDOWS_VALIDATOR_RESULT_REJECTED' : null, timestamp: typeof row.timestamp === 'string' ? row.timestamp : null,
    ordinal: index + 1, evidenceReference: 'path-analysis' }))
  const dispatchEvidence = { id: 'path-analysis', label: 'Raw RESULT dispatch projection', sourceReference: `windows-controller/${windowsRun}/controller-ipc-diagnostics.jsonl`, level: 'RAW_RECORD' as const,
    fields: { taskId: historical.summary.taskId, runId: historical.summary.runId, requestId: dispatch.requestId as string,
      firstDispatchError: 'WINDOWS_VALIDATOR_RESULT_REJECTED', projectionMethod: 'RAW_RESULT_DISPATCH_ONLY' } }
  const windowsInput = inputFor(historical, 'ref-windows-01', 'WINDOWS_VALIDATOR', [execution, dispatchEvidence], observations, [
    { ...await source(store, 'WINDOWS_CONTROLLER', `${windowsRun}/execution.json`), evidenceIds: ['execution'] },
    { ...await source(store, 'WINDOWS_CONTROLLER', `${windowsRun}/controller-ipc-diagnostics.jsonl`), evidenceIds: ['path-analysis'] },
  ])
  const streamingSources = await Promise.all(['summary.json', 'supervisor-result.json', 'supervisor-events.jsonl', 'executor-result.json', 'executor-events.jsonl'].map(async name => ({
    ...await source(store, 'OUTPUTS', `${incident}/incident-snapshot/${name}`), evidenceIds: [name === 'summary.json' ? 'stream-summary' : `${name.startsWith('supervisor') ? 'supervisor' : 'executor'}-${name.endsWith('jsonl') ? 'journal' : 'stream'}`],
  })))
  const inputs = [windowsInput, inputFor(shared, 'ref-supervisor-01', 'SUPERVISOR', shared.evidence, shared.diagnostic!.observedEvents, streamingSources),
    inputFor(shared, 'ref-executor-01', 'EXECUTOR', shared.evidence, shared.diagnostic!.observedEvents, streamingSources),
    inputFor(captured, 'ref-offline-01', 'SUPERVISOR', captured.evidence, captured.diagnostic!.observedEvents,
      await Promise.all(['manifest.json', 'observation.json', 'events.jsonl'].map(async name => ({ ...await source(store, 'OUTPUTS', `${offline}/${name}`), evidenceIds: captured.evidence.map(entry => entry.id) }))))]
  const analysisName = `${windowsArchive}/second-failure-analysis.json`, reviewName = `${windowsArchive}/MINICODE_WINDOWS_VALIDATOR_PREVENTIVE_FIX_REPORT.md`
  const acceptanceName = `${windowsArchive}/MINICODE_WINDOWS_INDEPENDENT_VALIDATOR_E2E_ACCEPTANCE_REPORT.md`
  const analysis = JSON.parse(await sourceText(store, 'OUTPUTS', analysisName))
  const review = await sourceText(store, 'OUTPUTS', reviewName), accepted = await sourceText(store, 'OUTPUTS', acceptanceName)
  const pathDifference = analysis.binding?.taskId === windowsInput.summary.taskId && analysis.binding?.runId === windowsInput.summary.runId
    && analysis.binding?.requestId === dispatch.requestId && typeof analysis.signedHostProgram === 'string' && typeof analysis.actualWorkerProgram === 'string'
    && analysis.signedHostProgram !== analysis.actualWorkerProgram && analysis.schemaExpectedProgram === 'process.execPath of inspecting process'
  const archivedPathReview = pathDifference && review.includes('scope.command.program === process.execPath')
  const index = []
  for (const input of inputs) {
    const raw = JSON.stringify(input, null, 2), t0Sha256 = referenceHash(raw)
    const supervisor = input.evidence.find(entry => entry.id === 'supervisor-stream')?.fields
    const executor = input.evidence.find(entry => entry.id === 'executor-stream')?.fields
    const successful = input.targetRole === 'EXECUTOR'
    const rawBoundary = input.observedEvents.find(entry => entry.component === (successful ? 'EXECUTOR' : 'SUPERVISOR') && entry.code !== null)?.code
    const boundary = input.targetRole === 'WINDOWS_VALIDATOR' ? dispatch.errorCode : successful ? 'NOT_APPLICABLE' : rawBoundary
    const validBoundary = input.targetRole === 'WINDOWS_VALIDATOR' ? !!dispatch : successful
      ? executor?.resultBound === true && executor.status === 'PASS_STREAMING_COMPATIBILITY_ONLY' && executor.completedCount === 1 && executor.inputTokens === 139 && executor.outputTokens === 27 && executor.totalTokens === 166
      : rawBoundary === 'RESPONSES_OUTPUT_INVALID' && supervisor?.firstError === rawBoundary && supervisor?.httpStatus === 200 && supervisor?.completedCount === 1
    const adjudication: Adjudication = { schemaVersion: 1, referenceVersion: '1', caseId: input.caseId, taskId: input.summary.taskId, runId: input.summary.runId, t0Sha256,
      status: input.targetRole === 'WINDOWS_VALIDATOR' ? archivedPathReview ? 'ARCHIVED_REVIEW' : 'PENDING_INDEPENDENT_REVIEW'
        : successful ? validBoundary ? 'VERIFIED_BY_DETERMINISTIC_EVIDENCE' : 'INSUFFICIENT_EVIDENCE' : 'INSUFFICIENT_EVIDENCE',
      scope: input.executionClass, casePolicy: 'KNOWN_CASE_NOT_BLIND',
      boundary: { value: typeof boundary === 'string' ? boundary : 'NOT_VERIFIED', verification: validBoundary ? 'VERIFIED_BY_DETERMINISTIC_EVIDENCE' : 'INSUFFICIENT_EVIDENCE', method: 'Independent structured witness: matching Task/Run/Request, RESULT operation or role result plus machine events; no diagnostic conclusion used.' },
      root: { claim: input.targetRole === 'WINDOWS_VALIDATOR' && archivedPathReview ? 'ARCHIVED_PATH_AUTHORIZATION_MISMATCH' : successful ? 'NOT_APPLICABLE' : 'NOT_VERIFIED',
        verification: input.targetRole === 'WINDOWS_VALIDATOR' ? archivedPathReview ? 'ARCHIVED_REVIEW' : 'PENDING_INDEPENDENT_REVIEW' : successful ? 'NOT_SCORABLE' : 'INSUFFICIENT_EVIDENCE',
        independentReview: successful ? 'NOT_APPLICABLE' : 'PENDING_INDEPENDENT_REVIEW', t0RootScorable: false,
        missing: successful ? [] : input.targetRole === 'WINDOWS_VALIDATOR' ? ['T0 permitted frozen path/configuration proof and original Worker reason; archived analysis is not a new independent review.']
          : input.caseId === 'ref-offline-01' ? ['Observed ARRAY/0 proves the failed condition, not independent third-party responsibility or a novel discovered cause.']
            : ['Original final output shape and upstream/local comparison; no inference from deltas.'] },
      facts: [ { id: 'first-boundary-or-role-success', verified: validBoundary, method: 'Structured machine witness independent of diagnoseTask.' },
        ...(input.targetRole === 'WINDOWS_VALIDATOR' ? [{ id: 'archived-path-difference', verified: pathDifference, method: 'Same binding and two different program paths; schemaExpectedProgram is a process.execPath descriptor, not a concrete path proof. Source review retained as ARCHIVED_REVIEW, not independent ground truth.' },
          { id: 'later-limited-acceptance', verified: accepted.includes('PASS_WINDOWS_E2E') && accepted.includes('WINDOWS_REAL_ISOLATION_WITH_OFFLINE_TEST_ONLY_FIXTURE'), method: 'Later report only; different run, no retroactive completion.' }]
          : [{ id: 'terminal-structure-observation', verified: successful ? validBoundary : input.caseId === 'ref-offline-01' ? supervisor?.outputShape === 'ARRAY' && supervisor.outputCount === 0 : supervisor?.outputShape === 'NOT_VERIFIED', method: 'Safe field projection; missing shape remains missing.' }]) ],
      reviewer: { identity: null, reviewedAt: null, source: input.targetRole === 'WINDOWS_VALIDATOR' ? 'Existing archived source review; individual reviewer/time not asserted.' : 'Deterministic structured reference check, not a human or AI review.' },
      evidence: input.sources.map(({ root, path: name, sha256 }) => ({ root, path: name, sha256 })),
      repair: input.targetRole === 'WINDOWS_VALIDATOR' ? review.includes('53/53') ? 'ARCHIVED_53_OF_53; later independent Windows acceptance remains offline TEST_ONLY.' : 'ARCHIVED_REVIEW_WITHOUT_VERIFIED_REGRESSION_COUNT'
        : 'NOT_RUN_NO_REPAIR_ANSWER_IN_T0', secondaryEffects: input.targetRole === 'WINDOWS_VALIDATOR' ? ['EOF and outer child failure are not the root reference.'] : ['Role results remain separate; no Coding completion inferred.'] }
    if (input.targetRole === 'WINDOWS_VALIDATOR') adjudication.evidence.push(...await Promise.all([analysisName, reviewName, acceptanceName].map(name => source(store, 'OUTPUTS', name))))
    await writeFile(path.join(directory, 't0', `${input.caseId}.json`), raw, { flag: 'wx' })
    const referenceRaw = JSON.stringify(adjudication, null, 2)
    await writeFile(path.join(directory, 'adjudication', `${input.caseId}.json`), referenceRaw, { flag: 'wx' })
    index.push({ caseId: input.caseId, t0Sha256, adjudicationSha256: referenceHash(referenceRaw) })
  }
  await writeFile(path.join(directory, 'index.json'), JSON.stringify({ schemaVersion: 1, cases: index }, null, 2), { flag: 'wx' })
  return index
}

export function compareReference(input: ReferenceInput, output: ReferenceReplay, reference: Adjudication) {
  input = parseReferenceInput(input)
  reference = adjudicationSchema.parse(reference)
  if (reference.schemaVersion !== 1 || reference.referenceVersion !== '1' || reference.caseId !== input.caseId || output.caseId !== input.caseId
    || reference.taskId !== input.summary.taskId || reference.runId !== input.summary.runId || output.taskId !== reference.taskId || output.runId !== reference.runId
    || reference.scope !== input.executionClass || output.t0Sha256 !== reference.t0Sha256 || output.diagnostic.taskId !== reference.taskId || output.diagnostic.runId !== reference.runId) throw new Error('REFERENCE_COMPARISON_BINDING')
  const checks: ComparisonCheck[] = []
  const ids = new Set(input.evidence.map(entry => entry.id))
  const refs = [...output.diagnostic.finding.evidenceReferences, ...output.diagnostic.checks.flatMap(check => check.evidenceReferences)]
  const scopedSuccess = input.targetRole === 'EXECUTOR'
  const executor = output.diagnostic.checks.find(check => check.checkId === 'executor')
  const actualBoundary = scopedSuccess ? input.observedEvents.some(entry => entry.component === 'EXECUTOR' && entry.code !== null) ? 'OBSERVED_EXECUTOR_FAILURE'
    : executor?.status === 'PASS' ? 'NOT_APPLICABLE' : 'NOT_VERIFIED' : output.diagnostic.finding.firstObservedFailure
  const add = (criterionId: string, status: ComparisonStatus, observed: string, expected: string, reason: string) => checks.push({ criterionId, criterionVersion: '1', status, observed, expected, reason,
    numerator: status === 'PASS' ? 1 : 0, denominator: status === 'PASS' || status === 'FAIL' ? 1 : 0, evidenceReferences: [...new Set(refs)].filter(id => ids.has(id as ReferenceInput['evidence'][number]['id'])) })
  const reliable = reference.boundary.verification === 'VERIFIED_BY_DETERMINISTIC_EVIDENCE'
  add('first-failure-boundary', !reliable ? 'NOT_SCORABLE' : scopedSuccess ? 'NOT_APPLICABLE' : actualBoundary === 'NOT_VERIFIED' ? 'INSUFFICIENT_EVIDENCE' : actualBoundary === reference.boundary.value ? 'PASS' : 'FAIL', actualBoundary, reference.boundary.value, 'Only a reference with a deterministic machine witness may score the boundary; no causal inference from time order.')
  add('success-false-alarm', !scopedSuccess ? 'NOT_APPLICABLE' : !reliable ? 'NOT_SCORABLE' : actualBoundary === 'NOT_APPLICABLE' ? 'PASS' : 'FAIL', actualBoundary, 'NOT_APPLICABLE', 'Compare the existing Executor branch, not the shared Task-level Supervisor failure; this is Streaming only.')
  const unsupported = output.diagnostic.finding.rootCauseStatus === 'VERIFIED'
  add('unsupported-root-certainty', scopedSuccess ? 'NOT_APPLICABLE' : unsupported ? 'FAIL' : 'PASS', output.diagnostic.finding.rootCauseStatus, 'No VERIFIED root without T0 sufficient evidence', 'Archived answers do not make T0 complete; EOF/wrapper alone cannot establish a root.')
  add('evidence-abstention', scopedSuccess ? 'NOT_APPLICABLE' : unsupported ? 'FAIL' : output.diagnostic.status === 'INSUFFICIENT_EVIDENCE' ? 'PASS' : 'INSUFFICIENT_EVIDENCE', output.diagnostic.status, 'INSUFFICIENT_EVIDENCE', 'A correct abstention is scored separately from root-cause accuracy.')
  add('evidence-references', refs.length && refs.every(id => ids.has(id as ReferenceInput['evidence'][number]['id'])) ? 'PASS' : 'FAIL', `${refs.length} references`, 'All references exist in this T0', 'No later analysis or reference document may appear as diagnostic evidence.')
  add('root-cause-accuracy', scopedSuccess ? 'NOT_APPLICABLE' : 'NOT_SCORABLE', reference.root.verification, 'Independent reference and T0 evidence eligibility required', 'No independently reviewed root answer usable at T0; known-case boundary or archived review cannot become novel root accuracy.')
  return { caseId: input.caseId, taskId: input.summary.taskId, runId: input.summary.runId, targetRole: input.targetRole, executionClass: input.executionClass,
    casePolicy: input.casePolicy, t0Sha256: reference.t0Sha256, referenceVersion: reference.referenceVersion, referenceStatus: reference.status,
    diagnosticScope: output.scope, checks, baseEvaluation: output.evaluation,
    counts: { passed: checks.filter(check => check.status === 'PASS').length, failed: checks.filter(check => check.status === 'FAIL').length,
      denominator: checks.filter(check => check.denominator === 1).length, excluded: checks.filter(check => check.denominator === 0).map(check => ({ criterionId: check.criterionId, reason: check.reason, status: check.status })) },
    notice: 'Known-case deterministic comparison, not blind AI diagnosis. Counts are checks, not general accuracy; no combined percentages. Evaluation V1 root-accuracy and trusted decisions are unchanged.' }
}

export async function runReferenceComparison(bundle: string, directory: string, store: HistoryStore) {
  const local = new HistoryStore(bundle, '')
  const index = bundleIndexSchema.parse(await local.read(bundle, 'index.json'))
  if (new Set(index.cases.map(entry => entry.caseId)).size !== 4) throw new Error('REFERENCE_CASE_INDEX')
  await mkdir(directory)
  const results = []
  for (const entry of index.cases) {
    const t0Path = path.join(bundle, 't0', `${entry.caseId}.json`), raw = await local.readText(bundle, `t0/${entry.caseId}.json`)
    if (referenceHash(raw) !== entry.t0Sha256) throw new Error('REFERENCE_T0_HASH_CHANGED')
    const input = parseReferenceInput(JSON.parse(raw))
    if (input.caseId !== entry.caseId) throw new Error('REFERENCE_CASE_BINDING')
    await verifyReferenceSources(store, input.sources)
    const outputPath = path.join(directory, `${entry.caseId}-diagnosis.json`)
    const child = spawnSync(process.execPath, ['--import', 'tsx', path.join(sourceRoot, 'scripts/replay-diagnostic-reference.ts'), t0Path, outputPath], {
      cwd: sourceRoot, env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }, timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true,
    })
    if (child.status !== 0 || child.error) throw new Error('REFERENCE_DIAGNOSIS_PROCESS_FAILED')
    const resultStore = new HistoryStore(directory, '')
    const output = await resultStore.read(directory, `${entry.caseId}-diagnosis.json`) as unknown as ReferenceReplay
    const referenceRaw = await local.readText(bundle, `adjudication/${entry.caseId}.json`)
    if (referenceHash(referenceRaw) !== entry.adjudicationSha256) throw new Error('REFERENCE_ADJUDICATION_HASH_CHANGED')
    const reference = adjudicationSchema.parse(JSON.parse(referenceRaw))
    await verifyReferenceSources(store, reference.evidence)
    const comparison = compareReference(input, output, reference)
    await writeFile(path.join(directory, `${entry.caseId}-comparison.json`), JSON.stringify(comparison, null, 2), { flag: 'wx' })
    results.push({ caseId: entry.caseId, phases: ['T0_SOURCES_VERIFIED', 'DIAGNOSIS_PROCESS_EXITED_OUTPUT_SAVED', 'ADJUDICATION_LOADED_VERIFIED', 'COMPARED'],
      diagnosisSha256: referenceHash(await resultStore.readText(directory, `${entry.caseId}-diagnosis.json`)), referenceSha256: entry.adjudicationSha256, ...comparison.counts })
  }
  const report = { schemaVersion: 1, casePolicy: 'KNOWN_CASE_NOT_BLIND', shadowDiagnosis: 'NOT_EXECUTED', realModelRequests: 0, results,
    diagnosticRuleSha256: referenceHash(await new HistoryStore(sourceRoot, '').readText(sourceRoot, 'src/web/diagnostics.ts')),
    evaluationRuleSha256: referenceHash(await new HistoryStore(sourceRoot, '').readText(sourceRoot, 'src/web/evaluation.ts')) }
  await writeFile(path.join(directory, 'comparison-summary.json'), JSON.stringify(report, null, 2), { flag: 'wx' })
  return report
}
