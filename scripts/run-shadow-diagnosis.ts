import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { runShadow, shadowInputFromCapture } from '../src/multi-agent/shadow-diagnosis.js'
import { HistoryStore } from '../src/web/history-store.js'
import { loadCapturedRun } from '../src/web/capture-view.js'
import { referenceHash, referenceIds } from '../src/web/diagnostic-reference-input.js'
import { runDiagnosticDemo } from './run-diagnostic-demo.js'
import { verifyReferenceSources, type Adjudication } from '../src/web/diagnostic-reference.js'
import { loadControlledFaultInput } from '../src/web/controlled-fault-input.js'
import { z } from 'zod'
import { projectionHash } from '../src/web/diagnostic-reference-input.js'

const datasetId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,139}$/)
const datasetIdentity = { case_id: datasetId, task_id: z.string().min(1), run_id: z.string().min(1), attempt_id: z.string().min(1) }
const datasetDiagnosis = z.object({ schema: z.literal('causetrail.real_failure.diagnosis_input.v1'), ...datasetIdentity,
  observed_error: z.string(), observed_first_error: z.string(), last_confirmed_success_boundary: z.string(),
  available_at_failure: z.literal(true), posthoc_answers_included: z.literal(false),
  evidence_refs: z.array(z.string()).min(1), unknowns: z.array(z.string()), provenance_note: z.string() }).strict()
const datasetSha256 = z.string().regex(/^[a-f0-9]{64}$/)
const datasetSource = z.object({ original_path: z.string(), original_exists: z.boolean(), original_sha256: z.string().nullable(),
  copied_path: z.string().nullable(), evidence_type: z.string() }).passthrough()
const datasetReviewSource = datasetSource.extend({ case_id: datasetId, original_exists: z.literal(true),
  original_length: z.number().int().nonnegative(), original_sha256: datasetSha256, copied_path: z.string(),
  copy_redacted: z.boolean(), evidence_type: z.enum(['failure_time_raw_record', 'failure_observation_excerpt', 'posthoc_reference']) })
const datasetReview = z.object({ case_id: datasetId, batch_id: datasetId, base_diagnosis_sha256: datasetSha256,
  diagnosis_input: datasetDiagnosis, sources: z.array(datasetReviewSource).min(1),
  reference_annotation: z.object({ root_cause_status: z.string().min(1), legacy_reference_index_binding: z.object({
    reference_file_sha256: datasetSha256, reference_index_row_sha256: datasetSha256 }).strict().optional() }).passthrough(),
  canonical_case_id: datasetId.optional() }).passthrough()

const datasetByteHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const datasetText = (bytes: Buffer): string => {
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('DATASET_TEXT_ENCODING_REJECTED')
  return text
}

// Raw evidence may be UTF-16 or binary; text decoding is only for UTF-8 metadata.
async function readDatasetBytes(root: string, relative: string): Promise<Buffer> {
  const absolute = path.resolve(root, relative), base = await realpath(root)
  const parts = path.relative(root, absolute).split(path.sep)
  if (parts.some(part => !part || part === '..') || path.isAbsolute(path.relative(root, absolute))) throw new Error('EVIDENCE_PATH_REJECTED')
  let current = path.resolve(root)
  if ((await lstat(current)).isSymbolicLink()) throw new Error('EVIDENCE_LINK_REJECTED')
  for (const part of parts) {
    current = path.join(current, part)
    if ((await lstat(current)).isSymbolicLink()) throw new Error('EVIDENCE_LINK_REJECTED')
  }
  const local = path.relative(base, await realpath(absolute))
  if (local.startsWith('..') || path.isAbsolute(local)) throw new Error('EVIDENCE_PATH_REJECTED')
  const handle = await open(absolute, 'r')
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size > 2 * 1024 * 1024) throw new Error('EVIDENCE_SIZE_REJECTED')
    const buffer = Buffer.alloc(before.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const after = await handle.stat()
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs) throw new Error('EVIDENCE_CHANGED_DURING_READ')
    return buffer.subarray(0, bytesRead)
  } finally { await handle.close() }
}

/** Read only the machine evidence eligible at failure time. This path never opens Reference. */
export async function openDatasetFailureTimeReader(dataset: string, manifestSha256: string) {
  const read = (name: string) => readDatasetBytes(dataset, name)
  const json = (bytes: Buffer) => JSON.parse(datasetText(bytes).replace(/^\uFEFF/, ''))
  const integrity = await read('integrity/SHA256_MANIFEST.json')
  if (datasetByteHash(integrity) !== datasetSha256.parse(manifestSha256)) throw new Error('DATASET_INTEGRITY_REJECTED')
  const manifest = z.object({ schema: z.literal('causetrail.real_failure.sha256_manifest.v1'), files: z.array(z.object({
    path: z.string(), length: z.number().int().nonnegative(), sha256: datasetSha256,
  }).strict()) }).parse(json(integrity))
  const index = new Map(manifest.files.map(item => [item.path.replaceAll('\\', '/'), item]))
  if (index.size !== manifest.files.length) throw new Error('DATASET_DUPLICATE_PIN_REJECTED')
  const pinned = async (file: string) => {
    const bytes = await read(file)
    const record = index.get(file)
    if (!record || record.length !== bytes.length || record.sha256 !== datasetByteHash(bytes)) throw new Error('DATASET_INTEGRITY_REJECTED')
    return bytes
  }
  const lines = async (file: string) => datasetText(await pinned(file)).replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
  const reviews = (await lines('case_reviews.jsonl')).map(line => {
    const record = JSON.parse(line)
    // Validate only the observation side of the review record.
    return datasetReview.omit({ reference_annotation: true }).strip().parse(record)
  })
  const provenance = (await lines('evidence_provenance.jsonl')).map(line => datasetSource.parse(JSON.parse(line)))
  const claims = (await lines('diagnosis_inputs.jsonl')).map(line => datasetDiagnosis.parse(JSON.parse(line)))
  return async (caseId: string) => {
    datasetId.parse(caseId)
    const base = await pinned(`cases/${caseId}/diagnosis_input.json`)
    const input = datasetDiagnosis.parse(json(base))
    const candidates = claims.filter(item => item.case_id === caseId)
    if (input.case_id !== caseId || candidates.length !== 1 || projectionHash(candidates[0]) !== projectionHash(input)) {
      throw new Error('DATASET_INDEX_BINDING_REJECTED')
    }
    const history = reviews.filter(item => item.case_id === caseId)
    if (history.some(item => item.base_diagnosis_sha256 !== referenceHash(datasetText(base))
      || Object.keys(datasetIdentity).some(key => item.diagnosis_input[key as keyof typeof datasetIdentity] !== input[key as keyof typeof datasetIdentity]))) {
      throw new Error('DATASET_REVIEW_BINDING_REJECTED')
    }
    const latest = history.at(-1)
    const projection = latest?.diagnosis_input ?? input
    const inventory = latest?.sources ?? z.object({ case_id: z.literal(caseId), sources: z.array(datasetSource) })
      .parse(json(await pinned(`cases/${caseId}/evidence_manifest.json`))).sources
    const observations = []
    const omissions = []
    for (const file of projection.evidence_refs) {
      const candidates = inventory.filter(item => item.copied_path === file)
      if (!/^evidence\/[a-zA-Z0-9_.-]+$/.test(file) || candidates.length !== 1) throw new Error('DATASET_OBSERVATION_REFERENCE_REJECTED')
      const source = candidates[0]!
      const records = provenance.filter(item => item.copied_path === file)
      if (!records.some(item => item.original_path === source.original_path && item.original_sha256 === source.original_sha256
        && item.evidence_type === source.evidence_type)) throw new Error('DATASET_PROVENANCE_BINDING_REJECTED')
      if (!['failure_time_raw_record', 'failure_observation_excerpt'].includes(source.evidence_type)) {
        throw new Error('DATASET_POSTHOC_INPUT_REJECTED')
      }
      if (source.evidence_type !== 'failure_time_raw_record' || source.copy_redacted === true) {
        omissions.push({ file, reason: 'NOT_ORIGINAL_MACHINE_BYTES' })
        continue
      }
      const bytes = await pinned(file)
      if (datasetByteHash(bytes) !== source.original_sha256) {
        omissions.push({ file, reason: 'ORIGINAL_BYTE_HASH_NOT_ESTABLISHED' })
        continue
      }
      observations.push({ file, label: path.win32.basename(source.original_path.replaceAll('/', '\\')), sha256: datasetByteHash(bytes), bytes })
    }
    return { caseId, canonicalCaseId: latest?.canonical_case_id ?? caseId, projection, observations, omissions }
  }
}

/** Data-only Dataset V1 adapter. It does not relabel infrastructure failures as
 * CodingTrial captures, grant execution authority or send reference labels to a model. */
export async function loadRealFailureDatasetCase(dataset: string, caseId: string) {
  datasetId.parse(caseId)
  const readBytes = (name: string) => readDatasetBytes(dataset, name)
  const read = async (name: string) => datasetText(await readBytes(name))
  const json = (text: string) => JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
  const base = `cases/${caseId}`
  const names = ['incident.json', 'diagnosis_input.json', 'reference.json', 'evidence_manifest.json']
  const texts = await Promise.all(names.map(name => read(`${base}/${name}`)))
  const incident = z.object({ schema: z.literal('causetrail.real_failure.incident.v1'), ...datasetIdentity }).passthrough().parse(json(texts[0]))
  let diagnosisInput = datasetDiagnosis.parse(json(texts[1]))
  const referenceLabel = z.object({ schema: z.literal('causetrail.real_failure.reference_label.v1'), case_id: datasetId,
    root_cause: z.string(), fix: z.string(), validation: z.string(), label_status: z.string(), not_a_live_reacceptance: z.literal(true) }).passthrough().parse(json(texts[2]))
  let evidenceManifest = z.object({ schema: z.literal('causetrail.real_failure.evidence_manifest.v1'), case_id: datasetId,
    sources: z.array(datasetSource).min(1) }).passthrough().parse(json(texts[3]))
  if ([incident.case_id, diagnosisInput.case_id, referenceLabel.case_id, evidenceManifest.case_id].some(id => id !== caseId)
    || ['task_id', 'run_id', 'attempt_id'].some(key => incident[key] !== diagnosisInput[key as keyof typeof datasetIdentity])) {
    throw new Error('DATASET_CASE_BINDING_REJECTED')
  }
  if (diagnosisInput.evidence_refs.some(name => evidenceManifest.sources.some(source =>
    source.copied_path === name && source.evidence_type.startsWith('posthoc_')))) {
    throw new Error('DATASET_POSTHOC_INPUT_REJECTED')
  }
  const integrity = z.object({ schema: z.literal('causetrail.real_failure.sha256_manifest.v1'), files: z.array(z.object({
    path: z.string(), length: z.number().int().nonnegative(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()) }).passthrough()
    .parse(json(await read('integrity/SHA256_MANIFEST.json')))
  const pins = new Map(integrity.files.map(pin => [pin.path.replaceAll('\\', '/'), pin]))
  if (pins.size !== integrity.files.length) throw new Error('DATASET_DUPLICATE_PIN_REJECTED')
  const pinned = (name: string, value: string | Buffer) => {
    const pin = pins.get(name)
    const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
    if (!pin || pin.length !== bytes.length || pin.sha256 !== datasetByteHash(bytes)) throw new Error('DATASET_INTEGRITY_REJECTED')
  }
  names.forEach((name, index) => pinned(`${base}/${name}`, texts[index]))
  const reviewsName = 'case_reviews.jsonl'
  const reviews: z.infer<typeof datasetReview>[] = []
  if (pins.has(reviewsName)) {
    const text = await read(reviewsName)
    pinned(reviewsName, text)
    reviews.push(...text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
      .map(line => datasetReview.parse(json(line))).filter(review => review.case_id === caseId))
    for (const review of reviews) {
      if (review.base_diagnosis_sha256 !== referenceHash(texts[1])) throw new Error('DATASET_REVIEW_BASE_REJECTED')
      if (Object.keys(datasetIdentity).some(key => review.diagnosis_input[key as keyof typeof datasetIdentity]
        !== diagnosisInput[key as keyof typeof datasetIdentity]) || review.sources.some(source => source.case_id !== caseId)) {
        throw new Error('DATASET_REVIEW_BINDING_REJECTED')
      }
    }
  }
  const latest = reviews.at(-1)
  let referenceIndexVariantApplied = false
  for (const [filename, expected] of [['incidents.jsonl', incident], ['diagnosis_inputs.jsonl', diagnosisInput],
    ['reference_labels.jsonl', referenceLabel]] as const) {
    const text = await read(filename)
    pinned(filename, text)
    // Row hashes exclude CR/LF and only the index file's leading UTF-8 BOM.
    // The reference-file hash above and in the review still includes its original BOM bytes.
    const rows = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(line => ({ line,
      value: z.object({ case_id: datasetId }).passthrough().parse(json(line)) })).filter(row => row.value.case_id === caseId)
    if (rows.length !== 1) throw new Error('DATASET_INDEX_BINDING_REJECTED')
    if (projectionHash(rows[0].value) !== projectionHash(expected)) {
      const binding = latest?.reference_annotation.legacy_reference_index_binding
      const { posthoc_evidence_refs: posthocRefs, ...withoutPosthocRefs } = referenceLabel
      if (filename !== 'reference_labels.jsonl' || !binding || binding.reference_file_sha256 !== referenceHash(texts[2])
        || binding.reference_index_row_sha256 !== referenceHash(rows[0].line)
        || !Array.isArray(posthocRefs) || !posthocRefs.length || posthocRefs.some(name => typeof name !== 'string')
        || projectionHash(rows[0].value) !== projectionHash(withoutPosthocRefs)) {
        throw new Error('DATASET_INDEX_BINDING_REJECTED')
      }
      referenceIndexVariantApplied = true
    }
  }
  const provenanceText = await read('evidence_provenance.jsonl')
  pinned('evidence_provenance.jsonl', provenanceText)
  const provenance = provenanceText.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean)
    .map(line => z.object({ case_id: datasetId.optional(), copied_path: z.string().nullable() }).passthrough().parse(json(line)))
  const validateSources = async (sources: z.infer<typeof datasetSource>[], reviewed = false) => {
    const copiedPaths = sources.map(source => source.copied_path).filter(name => name !== null)
    if (new Set(copiedPaths).size !== copiedPaths.length) throw new Error('DATASET_DUPLICATE_SOURCE_REJECTED')
    for (const source of sources.filter(entry => entry.copied_path !== null)) {
      const name = source.copied_path!
      if (!/^evidence\/[a-zA-Z0-9_.-]+$/.test(name)) throw new Error('DATASET_OBSERVATION_REFERENCE_REJECTED')
      const bytes = await readBytes(name)
      pinned(name, bytes)
      if (source.copy_redacted === false && source.original_sha256 !== datasetByteHash(bytes)) throw new Error('DATASET_COPY_PROVENANCE_REJECTED')
      const pathRows = provenance.filter(entry => entry.copied_path === name)
      const unscopedLegacy = !reviewed && source.case_id === undefined && pathRows.length === 1
      const rows = pathRows.filter(entry => entry.case_id === caseId || unscopedLegacy && entry.case_id === undefined)
      // The original 14 manifests predate the shared source-row representation.
      // Their provenance has separate collection/trust notes, but must bind every common origin field.
      const legacyOrigin = (entry: Record<string, unknown>) => Object.fromEntries(
        ['original_path', 'original_exists', 'original_length', 'original_sha256', 'copied_path', 'evidence_type', 'event_time_utc']
          .map(key => [key, entry[key]]))
      const matches = rows.length === 1 && (reviewed || source.case_id !== undefined
        ? projectionHash(rows[0]) === projectionHash(source)
        : projectionHash(legacyOrigin(rows[0])) === projectionHash(legacyOrigin(source)))
      if (!matches) throw new Error('DATASET_PROVENANCE_BINDING_REJECTED')
      if (reviewed && source.evidence_type === 'failure_observation_excerpt') {
        const excerpt = z.object({ schema: z.literal('causetrail.real_failure.observation_excerpt.v1'), case_id: datasetId,
          source_sha256: datasetSha256, excerpts: z.array(z.string().min(1)).min(1) }).passthrough().parse(json(datasetText(bytes)))
        if (excerpt.case_id !== caseId || excerpt.source_sha256 !== source.original_sha256) throw new Error('DATASET_EXCERPT_BINDING_REJECTED')
      }
    }
  }
  const observe = async (input: typeof diagnosisInput, sources: z.infer<typeof datasetSource>[]) => {
    const result = []
    for (const name of input.evidence_refs) {
      const source = sources.find(entry => entry.copied_path === name)
      if (!/^evidence\/[a-zA-Z0-9_.-]+$/.test(name) || !source) throw new Error('DATASET_OBSERVATION_REFERENCE_REJECTED')
      if (source.evidence_type.startsWith('posthoc_')) throw new Error('DATASET_POSTHOC_INPUT_REJECTED')
      const bytes = await readBytes(name)
      pinned(name, bytes)
      result.push({ path: name, sha256: datasetByteHash(bytes), bytes: bytes.length })
    }
    return result
  }
  await validateSources(evidenceManifest.sources)
  let observations = await observe(diagnosisInput, evidenceManifest.sources)
  let referenceReview: z.infer<typeof datasetReview>['reference_annotation'] | null = null
  let reviewBatchId: string | null = null
  let canonicalCaseId = caseId
  for (const review of reviews) {
    await validateSources(review.sources, true)
    await observe(review.diagnosis_input, review.sources)
  }
  // Append order is the reviewed index order; timestamps do not override it.
  if (latest) {
    diagnosisInput = latest.diagnosis_input
    evidenceManifest = { ...evidenceManifest, sources: latest.sources }
    observations = await observe(diagnosisInput, evidenceManifest.sources)
    referenceReview = latest.reference_annotation
    reviewBatchId = latest.batch_id
    canonicalCaseId = latest.canonical_case_id ?? caseId
  }
  return { diagnosisInput, referenceLabel, evidenceManifest, observations,
    referenceReview, canonicalCaseId, reviewBatchId, reviewApplied: reviewBatchId !== null,
    referenceIndexVariantApplied,
    baseDiagnosisSha256: referenceHash(texts[1]),
    inputDigest: projectionHash(diagnosisInput), referenceDigest: projectionHash(referenceLabel),
    status: 'PASS_OFFLINE_DATASET_ADAPTER' as const, modelCalls: 0,
    shadowRuntimeReplay: 'UNSUPPORTED_INFRASTRUCTURE_CASE_NOT_CODING_TRIAL' as const,
    scope: 'DATASET_V1_BINDING_INTEGRITY_AND_INPUT_REFERENCE_SEPARATION_ONLY' as const }
}

export async function runCapturedFault(root: string, capture: string, caseId: string, directory: string) {
  const input = await loadControlledFaultInput(new HistoryStore(root, ''), capture, caseId)
  return runShadow(input, directory, { sourcesRoot: root })
}

export async function runShadowCase(bundle: string, caseId: typeof referenceIds[number], directory: string) {
  if (!referenceIds.includes(caseId)) throw new Error('SHADOW_CASE_REJECTED')
  const store = new HistoryStore(bundle, '')
  const raw = await store.readText(bundle, `t0/${caseId}.json`)
  const t0 = JSON.parse(raw)
  return runShadow(t0, directory, { loadReference: async () => {
    const index = await store.read(bundle, 'index.json')
    const entry = index.cases.find((item: { caseId: string }) => item.caseId === caseId)
    const referenceRaw = await store.readText(bundle, `adjudication/${caseId}.json`)
    if (!entry || entry.t0Sha256 !== referenceHash(raw) || entry.adjudicationSha256 !== referenceHash(referenceRaw)) throw new Error('SHADOW_REFERENCE_ARCHIVE_HASH_REJECTED')
    const reference = JSON.parse(referenceRaw) as Adjudication
    const sources = new HistoryStore(fileURLToPath(new URL('../../outputs', import.meta.url)), 'C:/MiniCodeValidatorE2ETest/controller')
    await verifyReferenceSources(sources, reference.evidence)
    return reference
  } })
}
export async function runControlledShadow(directory: string) {
  await mkdir(directory)
  const demo = await runDiagnosticDemo(directory, 'output')
  const store = new HistoryStore(directory, '')
  const capture = path.basename(demo.capture.directory)
  const detail = await loadCapturedRun(store, capture)
  const sources = await Promise.all(['manifest.json', 'observation.json', 'events.jsonl'].map(async name => ({ root: 'OUTPUTS' as const,
    path: `${capture}/${name}`, sha256: referenceHash(await store.readText(directory, `${capture}/${name}`)), evidenceIds: detail.evidence.map(entry => entry.id) })))
  const t0 = shadowInputFromCapture(detail, sources)
  const shadow = path.join(directory, 'shadow')
  return runShadow(t0, shadow, { policy: 'OFFLINE_CONTROLLED_CASE', loadReference: async () => {
    const { readSealedShadow } = await import('../src/multi-agent/shadow-diagnosis.js')
    const { manifest } = await readSealedShadow(shadow)
    const stream = t0.evidence.find(entry => entry.id === 'supervisor-stream')?.fields
    const witnessed = stream?.firstError === 'RESPONSES_OUTPUT_INVALID' && stream.outputShape === 'ARRAY' && stream.outputCount === 0
    return { schemaVersion: 1, referenceVersion: '1', caseId: t0.caseId, taskId: t0.summary.taskId, runId: t0.summary.runId,
      t0Sha256: manifest.t0Sha256, status: 'INSUFFICIENT_EVIDENCE', scope: 'OFFLINE_CONTROLLED_CASE', casePolicy: 'KNOWN_CASE_NOT_BLIND',
      boundary: { value: witnessed ? 'RESPONSES_OUTPUT_INVALID' : 'NOT_VERIFIED', verification: witnessed ? 'VERIFIED_BY_DETERMINISTIC_EVIDENCE' : 'INSUFFICIENT_EVIDENCE', method: 'Captured terminal ARRAY/0 plus bound Provider rejection; controlled case, not independent unknown cause' },
      root: { claim: 'NOT_VERIFIED', verification: 'INSUFFICIENT_EVIDENCE', independentReview: 'PENDING_INDEPENDENT_REVIEW', t0RootScorable: false, missing: ['No independent unknown-fault causal review'] },
      facts: [], reviewer: { identity: null, reviewedAt: null, source: 'DETERMINISTIC_CAPTURE_CHECK_NOT_HUMAN_REVIEW' }, evidence: sources.map(({ root, path, sha256 }) => ({ root, path, sha256 })),
      repair: 'NOT_RUN', secondaryEffects: [] }
  } })
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--workbench-compiler' && args.length === 2) {
    const { replayWorkbenchCompiler } = await import('./replay-workbench-compiler.js')
    const result = await replayWorkbenchCompiler(path.resolve(args[1]))
    console.log(JSON.stringify(result))
    if (result.status === 'NOT_VERIFIED') process.exitCode = 1
  } else {
    const operation = args[0] === '--dataset-check' && args.length === 3
      ? loadRealFailureDatasetCase(path.resolve(args[1]), args[2])
      : args[0] === '--controlled' && args.length === 2 ? runControlledShadow(path.resolve(args[1]))
      : args[0] === '--capture' && args.length === 5 ? runCapturedFault(path.resolve(args[1]), args[2], args[3], path.resolve(args[4]))
      : args[0] === '--known' && args.length === 4 ? runShadowCase(path.resolve(args[1]), args[2] as typeof referenceIds[number], path.resolve(args[3]))
        : Promise.reject(new Error('SHADOW_OFFLINE_ARGUMENTS_REQUIRED'))
    operation.then(result => { if ('shadowRuntimeReplay' in result) {
      console.log(JSON.stringify({ status: result.status, scope: result.scope, caseId: result.diagnosisInput.case_id,
        inputDigest: result.inputDigest, referenceDigest: result.referenceDigest,
        reviewApplied: result.reviewApplied, reviewBatchId: result.reviewBatchId, canonicalCaseId: result.canonicalCaseId,
        referenceIndexVariantApplied: result.referenceIndexVariantApplied,
        shadowRuntimeReplay: result.shadowRuntimeReplay, modelCalls: 0 })); return
    }; console.log(JSON.stringify({ status: result.status, source: 'OFFLINE_SIMULATED_PROVIDER', realModelRequests: 0,
      rootAccuracy: 'NOT_SCORABLE', codexBaseline: 'NOT_AVAILABLE', codexVsCauseTrail: 'NOT_COMPARABLE' })); if (result.status === 'SHADOW_EVIDENCE_INCOMPLETE' || result.status === 'REJECTED') process.exitCode = 1 })
      .catch(() => { process.stderr.write('SHADOW_OFFLINE_ENTRY_REJECTED\n'); process.exitCode = 1 })
  }
}
