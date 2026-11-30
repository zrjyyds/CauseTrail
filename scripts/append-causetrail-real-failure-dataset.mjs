/* global Buffer, URL, process, console */
import { createHash } from 'node:crypto'
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRoot = fileURLToPath(new URL('../../outputs/causetrail-real-failure-dataset-v1/', import.meta.url))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const parse = bytes => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
const encode = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
const rows = bytes => bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(JSON.parse)
const assert = (condition, code) => { if (!condition) throw new Error(code) }
const idPattern = /^[a-z0-9][a-z0-9-]{0,139}$/
const normalize = name => name.replaceAll('\\', '/')

/** Reviewed, append-only maintenance of the existing Dataset V1; no discovery,
 * model invocation, authority change or historical-case rewrite. */
export async function appendReviewedDataset(planPath, backupRoot, datasetRoot = defaultRoot) {
  const planBytes = await readFile(planPath)
  const plan = parse(planBytes)
  assert(plan.schema === 'causetrail.real_failure.append_plan.v1' && idPattern.test(plan.batch_id), 'DATASET_REVIEWED_PLAN_REQUIRED')
  const root = path.resolve(datasetRoot)
  assert(backupRoot && path.resolve(backupRoot) !== root, 'DATASET_SEPARATE_BACKUP_REQUIRED')
  const manifestName = 'integrity/SHA256_MANIFEST.json'
  const beforeBytes = await readFile(path.join(root, manifestName))
  assert(hash(beforeBytes) === plan.expected_manifest_sha256, 'DATASET_CONCURRENT_MANIFEST_CHANGE')
  assert(hash(await readFile(path.join(backupRoot, manifestName))) === hash(beforeBytes), 'DATASET_BACKUP_MANIFEST_MISMATCH')
  const before = parse(beforeBytes)
  const oldFiles = new Map()
  for (const pin of before.files) {
    const name = normalize(pin.path)
    assert(!oldFiles.has(name) && !name.includes('..') && !path.isAbsolute(name), 'DATASET_BAD_BASELINE_PATH')
    const bytes = await readFile(path.join(root, name))
    assert(bytes.length === pin.length && hash(bytes) === pin.sha256, 'DATASET_BASELINE_INTEGRITY_REJECTED')
    assert(hash(await readFile(path.join(backupRoot, name))) === pin.sha256, 'DATASET_BACKUP_CONTENT_MISMATCH')
    oldFiles.set(name, bytes)
  }
  const actualFiles = []
  async function walk(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      assert(!entry.isSymbolicLink(), 'DATASET_SYMLINK_REJECTED')
      const name = `${prefix}${entry.name}`
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), `${name}/`)
      else actualFiles.push(name)
    }
  }
  await walk(root)
  assert(actualFiles.length === oldFiles.size + 1 && actualFiles.every(name => name === manifestName || oldFiles.has(name)), 'DATASET_UNPINNED_FILE_REJECTED')
  const incidents = rows(oldFiles.get('incidents.jsonl'))
  const known = new Set(incidents.map(item => item.case_id))
  const additions = new Map()
  const appends = new Map()
  const sourcePins = new Map()
  const now = new Date().toISOString()
  const append = (name, value) => {
    const text = `${JSON.stringify(value)}\n`
    appends.set(name, (appends.get(name) ?? '') + text)
  }
  const add = (name, bytes) => {
    assert(!oldFiles.has(name) && !additions.has(name), 'DATASET_ADDITION_COLLISION')
    additions.set(name, bytes)
  }
  async function sources(caseId, specs, prefix) {
    const records = []
    for (const [index, spec] of specs.entries()) {
      assert(['raw', 'excerpt', 'posthoc'].includes(spec.kind), 'DATASET_EVIDENCE_KIND_REQUIRED')
      const original = await readFile(spec.path)
      const sha256 = hash(original)
      assert(spec.sha256 === sha256, 'DATASET_REVIEWED_SOURCE_CHANGED')
      sourcePins.set(spec.path, sha256)
      let copied = original
      if (spec.kind === 'excerpt') {
        assert(spec.quotes?.length && spec.quotes.every(quote => typeof quote === 'string' && quote.length > 0 && original.toString('utf8').includes(quote)), 'DATASET_EXCERPT_NOT_IN_SOURCE')
        copied = encode({ schema: 'causetrail.real_failure.observation_excerpt.v1', case_id: caseId,
          collected_at_utc: now, source_sha256: sha256, excerpts: spec.quotes,
          limitation: 'Retrospective selection of reported failure-time observations. Not an original T0 capture or raw OS trace; unselected report/reference contents are excluded.' })
      }
      const relative = `evidence/${caseId}__${prefix}-${index}-${spec.kind === 'posthoc' ? 'posthoc_' : ''}${path.basename(spec.path).replace(/[^a-zA-Z0-9_.-]/g, '_')}`
      add(relative, copied)
      const record = { case_id: caseId, original_path: spec.path, original_exists: true,
        original_length: original.length, original_sha256: sha256, copied_path: relative,
        copy_redacted: spec.kind === 'excerpt', collected_at_utc: now,
        event_time_utc: spec.kind === 'posthoc' ? 'POSTHOC_NOT_FAILURE_TIME' : spec.event_time_utc ?? 'UNKNOWN',
        evidence_type: spec.kind === 'raw' ? 'failure_time_raw_record' : spec.kind === 'excerpt' ? 'failure_observation_excerpt' : 'posthoc_reference',
        trust_scope: spec.kind === 'raw' ? 'Original retained bytes; collected retrospectively, not an assertion of contemporaneous Capture.'
          : spec.kind === 'excerpt' ? 'Only reviewed observation excerpts. Source is report-level; no unseen raw trace or independently verified root is implied.'
            : 'Reference only. Excluded from diagnosis input.' }
      records.push(record)
      append('evidence_provenance.jsonl', record)
    }
    return records
  }
  const diagnosis = (value, records) => {
    assert(value.available_at_failure === true && value.posthoc_answers_included === false && value.case_id && value.observed_error, 'DATASET_T0_DECLARATION_REQUIRED')
    return { ...value, evidence_refs: records.filter(record => !record.evidence_type.startsWith('posthoc_')).map(record => record.copied_path) }
  }
  for (const item of plan.cases ?? []) {
    const id = item.incident.case_id
    assert(idPattern.test(id) && !known.has(id), 'DATASET_DUPLICATE_CASE_REJECTED')
    known.add(id)
    assert(item.diagnosis_input.case_id === id && item.reference.case_id === id, 'DATASET_PLAN_CASE_BINDING_REJECTED')
    assert(['task_id', 'run_id', 'attempt_id'].every(key => item.incident[key] === item.diagnosis_input[key]), 'DATASET_PLAN_IDENTITY_REJECTED')
    const records = await sources(id, item.sources, plan.batch_id)
    const input = diagnosis(item.diagnosis_input, records)
    assert(input.evidence_refs.length, 'DATASET_NO_FAILURE_OBSERVATION')
    const objects = { 'incident.json': { ...item.incident, collected_at_utc: now }, 'diagnosis_input.json': input,
      'reference.json': item.reference, 'evidence_manifest.json': { schema: 'causetrail.real_failure.evidence_manifest.v1', case_id: id, collected_at_utc: now, sources: records } }
    for (const [name, value] of Object.entries(objects)) add(`cases/${id}/${name}`, encode(value))
    append('incidents.jsonl', objects['incident.json'])
    append('diagnosis_inputs.jsonl', input)
    append('reference_labels.jsonl', item.reference)
  }
  for (const item of plan.reviews ?? []) {
    const id = item.case_id
    const baseInputBytes = oldFiles.get(`cases/${id}/diagnosis_input.json`)
    assert(known.has(id) && baseInputBytes && item.base_diagnosis_sha256 === hash(baseInputBytes), 'DATASET_REVIEW_BASE_REJECTED')
    if (item.reference_only === true) {
      assert(Object.keys(item).every(key => ['case_id', 'base_diagnosis_sha256', 'reference_only', 'sources', 'reference_annotation'].includes(key)), 'DATASET_REFERENCE_ONLY_FIELDS_REJECTED')
      assert(Array.isArray(item.sources) && item.sources.length && item.sources.every(source => source.kind === 'posthoc')
        && typeof item.reference_annotation?.root_cause_status === 'string' && item.reference_annotation.root_cause_status.length, 'DATASET_REFERENCE_ONLY_POSTHOC_REQUIRED')
      const existingReviews = oldFiles.has('case_reviews.jsonl') ? rows(oldFiles.get('case_reviews.jsonl')) : []
      assert(!existingReviews.some(review => review.case_id === id) && plan.reviews.filter(review => review.case_id === id).length === 1, 'DATASET_REFERENCE_ONLY_EXISTING_REVIEW_REJECTED')
      const input = parse(baseInputBytes)
      const manifest = parse(oldFiles.get(`cases/${id}/evidence_manifest.json`))
      const inherited = manifest.sources.filter(source => !source.evidence_type.startsWith('posthoc_'))
      assert(manifest.case_id === id && input.case_id === id && inherited.every(source => source.case_id === id
        && ['failure_time_raw_record', 'failure_observation_excerpt'].includes(source.evidence_type))
        && input.evidence_refs.every(name => inherited.some(source => source.copied_path === name)), 'DATASET_REFERENCE_ONLY_BASE_SOURCES_REJECTED')
      const records = await sources(id, item.sources, `${plan.batch_id}-review`)
      append('case_reviews.jsonl', { ...item, sources: [...inherited, ...records], diagnosis_input: input,
        reviewed_at_utc: now, batch_id: plan.batch_id })
      continue
    }
    assert(id !== 'linux-s1-v2-sudo-interactive-authentication', 'DATASET_SUDO_CASE_RESERVED_FOR_EXISTING_TASK')
    const indexBinding = item.reference_annotation?.legacy_reference_index_binding
    if (indexBinding) {
      const referenceBytes = oldFiles.get(`cases/${id}/reference.json`)
      const indexRow = oldFiles.get('reference_labels.jsonl').toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
        .filter(Boolean).filter(line => JSON.parse(line).case_id === id)
      assert(indexRow.length === 1 && hash(referenceBytes) === indexBinding.reference_file_sha256
        && hash(Buffer.from(indexRow[0])) === indexBinding.reference_index_row_sha256, 'DATASET_REVIEW_REFERENCE_VARIANT_REJECTED')
      const fileReference = parse(referenceBytes)
      const rowReference = JSON.parse(indexRow[0])
      assert(rowReference.posthoc_evidence_refs === undefined && Array.isArray(fileReference.posthoc_evidence_refs)
        && fileReference.posthoc_evidence_refs.length > 0 && fileReference.posthoc_evidence_refs.every(value => typeof value === 'string' && value.length > 0), 'DATASET_REVIEW_REFERENCE_METADATA_REQUIRED')
      const withoutPosthoc = value => JSON.stringify(Object.fromEntries(Object.entries(value)
        .filter(([key]) => key !== 'posthoc_evidence_refs').sort(([a], [b]) => a.localeCompare(b))))
      assert(withoutPosthoc(fileReference) === withoutPosthoc(rowReference), 'DATASET_REVIEW_REFERENCE_CONTENT_MISMATCH')
    }
    const records = await sources(id, item.sources, `${plan.batch_id}-review`)
    const input = diagnosis(item.diagnosis_input, records)
    assert(input.case_id === id && input.evidence_refs.length, 'DATASET_REVIEW_BINDING_REJECTED')
    append('case_reviews.jsonl', { ...item, sources: records, diagnosis_input: input, reviewed_at_utc: now, batch_id: plan.batch_id })
  }
  const occurrenceIds = new Set(oldFiles.has('failure_occurrences.jsonl') ? rows(oldFiles.get('failure_occurrences.jsonl')).map(item => item.occurrence_id) : [])
  for (const occurrence of plan.occurrences ?? []) {
    assert(idPattern.test(occurrence.occurrence_id) && !occurrenceIds.has(occurrence.occurrence_id), 'DATASET_DUPLICATE_OCCURRENCE_REJECTED')
    assert(known.has(occurrence.case_id), 'DATASET_OCCURRENCE_CASE_REQUIRED')
    occurrenceIds.add(occurrence.occurrence_id)
    append('failure_occurrences.jsonl', { ...occurrence, collected_at_utc: now, batch_id: plan.batch_id })
  }
  add(`integrity/${plan.batch_id}-append-receipt.json`, encode({ schema: 'causetrail.real_failure.append_receipt.v1',
    batch_id: plan.batch_id, plan_sha256: hash(planBytes), previous_manifest_sha256: hash(beforeBytes),
    added_cases: (plan.cases ?? []).length, reviewed_cases: (plan.reviews ?? []).length,
    appended_occurrences: (plan.occurrences ?? []).length, model_calls: 0, collected_at_utc: now }))
  for (const [name, text] of appends) {
    const previous = oldFiles.get(name) ?? Buffer.alloc(0)
    assert(!previous.length || previous.at(-1) === 10, 'DATASET_JSONL_MISSING_FINAL_NEWLINE')
    additions.set(name, Buffer.concat([previous, Buffer.from(text)]))
  }
  const card = oldFiles.get('DATASET_CARD.md')
  additions.set('DATASET_CARD.md', Buffer.concat([card, Buffer.from(`\n## ${plan.batch_id} 增量审阅\n\n当前 ${known.size} 个 Case ID；本批新增 ${(plan.cases ?? []).length} 例，追加 ${(plan.reviews ?? []).length} 条旧例审阅、${(plan.occurrences ?? []).length} 条发生实例索引。历史 case 文件及 JSONL 旧字节前缀保留。独立题数须按审阅中的 canonical_case_id 去重；发生实例索引不等于新增故障次数。\n\n旧 diagnosis_inputs.jsonl 保留原引用，部分引用含事后报告。诊断消费必须经 run-shadow-diagnosis.ts --dataset-check 或 loadRealFailureDatasetCase 应用 case_reviews.jsonl 的安全观察投影；不得直接把旧整份来源报告交给模型。Reference 与 referenceReview 始终单独返回。\n\n后续收录沿用 build-causetrail-real-failure-dataset-v1.ps1 -AppendReviewedPlan <审核清单> -IncrementalBackupRoot <完整备份>。先冻结首错与来源 SHA256，再按根因去重：新题进入 cases，同族新发生只进 failure_occurrences.jsonl，历史纠偏只追加 case_reviews.jsonl。审核清单绑定旧 manifest SHA256、来源 SHA256和原诊断摘要，预检失败不写入；中途写入失败会使 manifest 不匹配，必须保持拒绝并从备份审阅恢复，不声明事务原子性。\n\n本批模型调用和历史运行重放均为0。数据可读取不等于已有 Shadow Runtime 或 Evaluation 已支持该故障类型；不得伪装 CodingTrial Capture。\n`)]))
  if (oldFiles.has('discovery-summary.json')) {
    const summary = parse(oldFiles.get('discovery-summary.json'))
    additions.set('discovery-summary.json', encode({ ...summary, collected_cases: known.size,
      last_increment: { batch_id: plan.batch_id, added_cases: (plan.cases ?? []).length,
        reviewed_cases: (plan.reviews ?? []).length, appended_occurrences: (plan.occurrences ?? []).length,
        note: 'Earlier discovery/root-status counters describe the historical collection. Current deduplicated eligibility and reviewed root status are in case_reviews.jsonl and the batch report.' } }))
  }
  // Validate everything before the first mutation, including concurrent source and dataset edits.
  for (const [source, digest] of sourcePins) assert(hash(await readFile(source)) === digest, 'DATASET_SOURCE_DRIFT_BEFORE_WRITE')
  assert(hash(await readFile(path.join(root, manifestName))) === hash(beforeBytes), 'DATASET_CONCURRENT_MANIFEST_CHANGE')
  for (const [name, bytes] of oldFiles) assert(hash(await readFile(path.join(root, name))) === hash(bytes), 'DATASET_CONCURRENT_CONTENT_CHANGE')
  for (const [name, bytes] of additions) {
    const target = path.join(root, name)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, bytes, { flag: oldFiles.has(name) ? 'w' : 'wx' })
  }
  const files = new Map([...oldFiles, ...additions])
  await writeFile(path.join(root, manifestName), encode({ schema: 'causetrail.real_failure.sha256_manifest.v1', generated_at_utc: now,
    files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([name, bytes]) => ({ path: name, length: bytes.length, sha256: hash(bytes) })) }))
  return { status: 'PASS_OFFLINE_REVIEWED_DATASET_APPEND', cases: known.size, addedCases: (plan.cases ?? []).length,
    reviews: (plan.reviews ?? []).length, occurrences: (plan.occurrences ?? []).length, modelCalls: 0 }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  appendReviewedDataset(process.argv[2], process.argv[3]).then(result => console.log(JSON.stringify(result)))
    .catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
}
