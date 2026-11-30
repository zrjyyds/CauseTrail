import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { appendReviewedDataset } from '../scripts/append-causetrail-real-failure-dataset.mjs'

const reservedId = 'linux-s1-v2-sudo-interactive-authentication'
const manifestName = 'integrity/SHA256_MANIFEST.json'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
const jsonl = values => Buffer.from(`${values.map(value => JSON.stringify(value)).join('\r\n')}\r\n`)
const parseRows = bytes => bytes.toString('utf8').trim().split(/\r?\n/).map(JSON.parse)

async function put(root, name, bytes) {
  const target = path.join(root, name)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, bytes)
}

async function snapshot(root) {
  const files = {}
  async function visit(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + entry.name
      if (entry.isDirectory()) await visit(path.join(directory, entry.name), `${name}/`)
      else files[name] = sha(await readFile(path.join(directory, entry.name)))
    }
  }
  await visit(root)
  return Object.fromEntries(Object.entries(files).sort(([left], [right]) => left.localeCompare(right)))
}

function incident(id) {
  return { schema: 'causetrail.real_failure.incident.v1', case_id: id, task_id: 'synthetic-task',
    run_id: 'synthetic-run', attempt_id: `attempt-${id}`, title: 'Synthetic retained failure' }
}

function input(id) {
  return { schema: 'causetrail.real_failure.diagnosis_input.v1', case_id: id, task_id: 'synthetic-task',
    run_id: 'synthetic-run', attempt_id: `attempt-${id}`, available_at_failure: true,
    posthoc_answers_included: false, observed_error: 'SYNTHETIC_FAILURE', evidence_refs: [] }
}

async function fixture() {
  // Entirely synthetic. Retain the unique temporary directory for inspection.
  const temp = await mkdtemp(path.join(os.tmpdir(), 'causetrail-dataset-append-test-'))
  const root = path.join(temp, 'dataset'), backup = path.join(temp, 'baseline-backup')
  const ids = ['old-case', reservedId]
  const originals = new Map([
    ['DATASET_CARD.md', Buffer.from('# Synthetic dataset\r\n\r\nRetained UTF-8: 原始证据。\r\n')],
    ['incidents.jsonl', jsonl(ids.map(incident))],
    ['diagnosis_inputs.jsonl', jsonl(ids.map(input))],
    ['reference_labels.jsonl', jsonl(ids.map(id => ({ case_id: id, root_cause_status: 'PARTIAL' })))],
    ['evidence_provenance.jsonl', jsonl([{ case_id: 'old-case', copied_path: 'evidence/retained.txt' }])],
    ['evidence/retained.txt', Buffer.from('SYNTHETIC_ORIGINAL_BYTES\r\n')],
  ])
  for (const id of ids) {
    originals.set(`cases/${id}/incident.json`, json(incident(id)))
    originals.set(`cases/${id}/diagnosis_input.json`, json(input(id)))
    originals.set(`cases/${id}/reference.json`, json({ case_id: id, root_cause_status: 'PARTIAL' }))
    originals.set(`cases/${id}/evidence_manifest.json`, json({ case_id: id, sources: [] }))
  }
  const manifest = json({ schema: 'causetrail.real_failure.sha256_manifest.v1', files: [...originals].map(([name, bytes]) =>
    ({ path: name, length: bytes.length, sha256: sha(bytes) })) })
  for (const target of [root, backup]) {
    for (const [name, bytes] of originals) await put(target, name, bytes)
    await put(target, manifestName, manifest)
  }
  const source = path.join(temp, 'synthetic-source.txt')
  const sourceBytes = Buffer.from('SYNTHETIC_FAILURE\nfixed original evidence\n')
  await writeFile(source, sourceBytes)
  const planPath = path.join(temp, 'reviewed-plan.json')
  const plan = { schema: 'causetrail.real_failure.append_plan.v1', batch_id: 'synthetic-batch',
    expected_manifest_sha256: sha(manifest), cases: [], reviews: [], occurrences: [] }
  const addition = (id = 'new-case') => ({ incident: incident(id), diagnosis_input: input(id),
    reference: { case_id: id, root_cause_status: 'VERIFIED' },
    sources: [{ path: source, sha256: sha(sourceBytes), kind: 'raw', event_time_utc: '2026-11-05T00:00:00Z' }] })
  return { temp, root, backup, originals, source, planPath, plan, addition,
    savePlan: () => writeFile(planPath, json(plan)) }
}

async function assertRejectedWithoutMutation(state, expected) {
  await state.savePlan()
  const before = await snapshot(state.root), backupBefore = await snapshot(state.backup)
  await assert.rejects(appendReviewedDataset(state.planPath, state.backup, state.root), expected)
  assert.deepEqual(await snapshot(state.root), before, 'No dataset file or manifest may change on refusal')
  assert.deepEqual(await snapshot(state.backup), backupBefore, 'Baseline backup must remain untouched')
}

async function legacyReferenceFixture(differentRootCause = false) {
  const state = await fixture()
  const indexed = { case_id: 'old-case', root_cause_status: 'PARTIAL', root_cause: 'SYNTHETIC_RETAINED_ROOT' }
  const reference = { root_cause: differentRootCause ? 'SYNTHETIC_DIFFERENT_ROOT' : indexed.root_cause,
    posthoc_evidence_refs: ['evidence/retained.txt'], case_id: indexed.case_id, root_cause_status: indexed.root_cause_status }
  state.originals.set('cases/old-case/reference.json', json(reference))
  state.originals.set('reference_labels.jsonl', jsonl(parseRows(state.originals.get('reference_labels.jsonl'))
    .map(row => row.case_id === 'old-case' ? indexed : row)))
  const manifest = json({ schema: 'causetrail.real_failure.sha256_manifest.v1', files: [...state.originals]
    .map(([name, bytes]) => ({ path: name, length: bytes.length, sha256: sha(bytes) })) })
  for (const root of [state.root, state.backup]) {
    for (const name of ['cases/old-case/reference.json', 'reference_labels.jsonl']) await put(root, name, state.originals.get(name))
    await put(root, manifestName, manifest)
  }
  state.plan.expected_manifest_sha256 = sha(manifest)
  state.plan.reviews.push({ case_id: 'old-case',
    base_diagnosis_sha256: sha(state.originals.get('cases/old-case/diagnosis_input.json')),
    diagnosis_input: input('old-case'), sources: state.addition().sources,
    reference_annotation: { legacy_reference_index_binding: {
      reference_file_sha256: sha(state.originals.get('cases/old-case/reference.json')),
      reference_index_row_sha256: sha(Buffer.from(JSON.stringify(indexed))) } } })
  return state
}

async function referenceOnlyFixture(existingReview = false, sourceType = 'failure_time_raw_record') {
  const state = await fixture()
  const original = { ...input(reservedId), evidence_refs: ['evidence/sudo-failure.txt'] }
  const bytes = Buffer.from('SYNTHETIC_SUDO_FAILURE\n')
  const source = { case_id: reservedId, original_path: state.source, original_exists: true,
    original_length: bytes.length, original_sha256: sha(bytes), copied_path: original.evidence_refs[0],
    copy_redacted: false, evidence_type: sourceType }
  state.originals.set(original.evidence_refs[0], bytes)
  state.originals.set(`cases/${reservedId}/diagnosis_input.json`, json(original))
  state.originals.set('diagnosis_inputs.jsonl', jsonl(['old-case', reservedId].map(id => id === reservedId ? original : input(id))))
  state.originals.set(`cases/${reservedId}/evidence_manifest.json`, json({ case_id: reservedId, sources: [source,
    { ...source, copied_path: 'evidence/retained.txt', evidence_type: 'posthoc_legacy_validation' }] }))
  if (existingReview) state.originals.set('case_reviews.jsonl', jsonl([{ case_id: reservedId }]))
  const manifest = json({ schema: 'causetrail.real_failure.sha256_manifest.v1', files: [...state.originals]
    .map(([name, value]) => ({ path: name, length: value.length, sha256: sha(value) })) })
  for (const root of [state.root, state.backup]) {
    for (const [name, value] of state.originals) await put(root, name, value)
    await put(root, manifestName, manifest)
  }
  state.plan.expected_manifest_sha256 = sha(manifest)
  state.plan.reviews.push({ case_id: reservedId, reference_only: true,
    base_diagnosis_sha256: sha(state.originals.get(`cases/${reservedId}/diagnosis_input.json`)),
    sources: state.addition().sources.map(spec => ({ ...spec, kind: 'posthoc' })),
    reference_annotation: { root_cause_status: 'PARTIALLY_SUPPORTED', validation: 'SYNTHETIC_POSTHOC_ONLY' } })
  return state
}

it('appends reviewed synthetic cases while retaining old case bytes and every old JSONL prefix', async () => {
  const state = await fixture(), beforeBackup = await snapshot(state.backup)
  state.plan.cases.push(state.addition())
  state.plan.occurrences.push({ occurrence_id: 'new-case-attempt-one', case_id: 'new-case',
    observed_error: 'SYNTHETIC_FAILURE' })
  await state.savePlan()
  const result = await appendReviewedDataset(state.planPath, state.backup, state.root)
  assert.deepEqual(result, { status: 'PASS_OFFLINE_REVIEWED_DATASET_APPEND', cases: 3,
    addedCases: 1, reviews: 0, occurrences: 1, modelCalls: 0 })
  for (const [name, bytes] of state.originals) {
    const after = await readFile(path.join(state.root, name))
    if (name.endsWith('.jsonl') || name === 'DATASET_CARD.md') {
      assert.deepEqual(after.subarray(0, bytes.length), bytes, `${name} must retain the exact old byte prefix`)
    } else assert.deepEqual(after, bytes, `${name} must remain byte-identical`)
  }
  assert.deepEqual(await snapshot(state.backup), beforeBackup)
  const incidents = parseRows(await readFile(path.join(state.root, 'incidents.jsonl')))
  assert.deepEqual(incidents.map(row => row.case_id), ['old-case', reservedId, 'new-case'])
  const newInput = JSON.parse(await readFile(path.join(state.root, 'cases/new-case/diagnosis_input.json'), 'utf8'))
  assert.equal(newInput.evidence_refs.length, 1)
  assert.deepEqual(await readFile(path.join(state.root, newInput.evidence_refs[0])), await readFile(state.source))
  const manifest = JSON.parse(await readFile(path.join(state.root, manifestName), 'utf8'))
  for (const pin of manifest.files) {
    const bytes = await readFile(path.join(state.root, pin.path))
    assert.equal(bytes.length, pin.length)
    assert.equal(sha(bytes), pin.sha256)
  }
  assert.equal(Object.keys(await snapshot(state.root)).length, manifest.files.length + 1)
})

it('rejects an existing case and a duplicate within one plan before any dataset write', async () => {
  for (const ids of [['new-case', 'old-case'], ['new-case', 'new-case']]) {
    const state = await fixture()
    state.plan.cases.push(...ids.map(id => state.addition(id)))
    await assertRejectedWithoutMutation(state, /DATASET_DUPLICATE_CASE_REJECTED/)
  }
})

it('rejects changed reviewed source bytes even after an earlier case has been staged', async () => {
  const state = await fixture()
  state.plan.cases.push(state.addition('first-case'))
  const changed = path.join(state.temp, 'changed-source.txt')
  await writeFile(changed, 'SYNTHETIC_ORIGINAL')
  const item = state.addition('second-case')
  item.sources = [{ path: changed, sha256: sha(Buffer.from('SYNTHETIC_ORIGINAL')), kind: 'raw' }]
  state.plan.cases.push(item)
  await writeFile(changed, 'SYNTHETIC_CHANGED_AFTER_REVIEW')
  await assertRejectedWithoutMutation(state, /DATASET_REVIEWED_SOURCE_CHANGED/)
})

it('rejects expected-manifest, baseline-content and backup mismatches without any dataset write', async () => {
  for (const mismatch of ['manifest', 'content', 'backup-manifest', 'backup-content']) {
    const state = await fixture()
    state.plan.cases.push(state.addition())
    if (mismatch === 'manifest') state.plan.expected_manifest_sha256 = '0'.repeat(64)
    if (mismatch === 'content') await writeFile(path.join(state.root, 'evidence/retained.txt'), 'SYNTHETIC_DRIFT')
    if (mismatch === 'backup-manifest') await writeFile(path.join(state.backup, manifestName), '{}\n')
    if (mismatch === 'backup-content') await writeFile(path.join(state.backup, 'evidence/retained.txt'), 'SYNTHETIC_BACKUP_DRIFT')
    const errors = { manifest: /DATASET_CONCURRENT_MANIFEST_CHANGE/, content: /DATASET_BASELINE_INTEGRITY_REJECTED/,
      'backup-manifest': /DATASET_BACKUP_MANIFEST_MISMATCH/, 'backup-content': /DATASET_BACKUP_CONTENT_MISMATCH/ }
    await assertRejectedWithoutMutation(state, errors[mismatch])
  }
})

it('records a legacy review additively without rewriting old case files or old diagnosis rows', async () => {
  const state = await fixture(), backupBefore = await snapshot(state.backup)
  const reviewed = input('old-case')
  reviewed.observed_error = 'SYNTHETIC_REVIEWED_OBSERVATION'
  state.plan.reviews.push({ case_id: 'old-case',
    base_diagnosis_sha256: sha(state.originals.get('cases/old-case/diagnosis_input.json')),
    diagnosis_input: reviewed, sources: state.addition().sources })
  await state.savePlan()
  const result = await appendReviewedDataset(state.planPath, state.backup, state.root)
  assert.equal(result.reviews, 1)
  assert.equal(result.addedCases, 0)
  for (const [name, bytes] of state.originals) {
    const after = await readFile(path.join(state.root, name))
    if (name === 'evidence_provenance.jsonl' || name === 'DATASET_CARD.md') assert.deepEqual(after.subarray(0, bytes.length), bytes)
    else assert.deepEqual(after, bytes, `Review must not rewrite ${name}`)
  }
  const [review] = parseRows(await readFile(path.join(state.root, 'case_reviews.jsonl')))
  assert.equal(review.case_id, 'old-case')
  assert.equal(review.diagnosis_input.observed_error, reviewed.observed_error)
  assert.deepEqual(await snapshot(state.backup), backupBefore)
})

it('rejects a review based on changed old diagnosis bytes before any dataset write', async () => {
  const state = await fixture()
  state.plan.cases.push(state.addition())
  state.plan.reviews.push({ case_id: 'old-case', base_diagnosis_sha256: '0'.repeat(64),
    diagnosis_input: input('old-case'), sources: state.addition().sources })
  await assertRejectedWithoutMutation(state, /DATASET_REVIEW_BASE_REJECTED/)
})

it('accepts a pinned legacy reference pair differing only in posthoc refs and preserves every old JSONL prefix', async () => {
  const state = await legacyReferenceFixture(), backupBefore = await snapshot(state.backup)
  state.plan.cases.push(state.addition())
  await state.savePlan()
  const result = await appendReviewedDataset(state.planPath, state.backup, state.root)
  assert.equal(result.reviews, 1)
  assert.equal(result.addedCases, 1)
  for (const [name, bytes] of state.originals) {
    const after = await readFile(path.join(state.root, name))
    if (name.endsWith('.jsonl') || name === 'DATASET_CARD.md') assert.deepEqual(after.subarray(0, bytes.length), bytes)
    else assert.deepEqual(after, bytes, `Pinned legacy reference review must preserve ${name}`)
  }
  const [review] = parseRows(await readFile(path.join(state.root, 'case_reviews.jsonl')))
  assert.deepEqual(review.reference_annotation, state.plan.reviews[0].reference_annotation)
  assert.deepEqual(await snapshot(state.backup), backupBefore)
})

it('rejects forged legacy reference hashes or a substantive root-cause mismatch before any write', async () => {
  for (const mismatch of ['file-hash', 'index-row-hash', 'root-cause']) {
    const state = await legacyReferenceFixture(mismatch === 'root-cause')
    state.plan.cases.push(state.addition())
    const binding = state.plan.reviews[0].reference_annotation.legacy_reference_index_binding
    if (mismatch === 'file-hash') binding.reference_file_sha256 = '0'.repeat(64)
    if (mismatch === 'index-row-hash') binding.reference_index_row_sha256 = '0'.repeat(64)
    await assertRejectedWithoutMutation(state, mismatch === 'root-cause'
      ? /DATASET_REVIEW_REFERENCE_CONTENT_MISMATCH/ : /DATASET_REVIEW_REFERENCE_VARIANT_REJECTED/)
  }
})

it('refuses the reserved sudo review and leaves every synthetic sudo case byte unchanged', async () => {
  const state = await fixture()
  state.plan.cases.push(state.addition())
  state.plan.reviews.push({ case_id: reservedId,
    base_diagnosis_sha256: sha(state.originals.get(`cases/${reservedId}/diagnosis_input.json`)),
    diagnosis_input: input(reservedId), sources: state.addition().sources })
  await assertRejectedWithoutMutation(state, /DATASET_SUDO_CASE_RESERVED_FOR_EXISTING_TASK/)
  for (const [name, bytes] of state.originals) {
    if (name.startsWith(`cases/${reservedId}/`)) assert.deepEqual(await readFile(path.join(state.root, name)), bytes)
  }
})

it('appends explicit reference-only recovery while retaining the exact sudo input and all old case/index bytes', async () => {
  const state = await referenceOnlyFixture(), backupBefore = await snapshot(state.backup)
  await state.savePlan()
  const result = await appendReviewedDataset(state.planPath, state.backup, state.root)
  assert.deepEqual(result, { status: 'PASS_OFFLINE_REVIEWED_DATASET_APPEND', cases: 2,
    addedCases: 0, reviews: 1, occurrences: 0, modelCalls: 0 })
  const [review] = parseRows(await readFile(path.join(state.root, 'case_reviews.jsonl')))
  const original = JSON.parse(state.originals.get(`cases/${reservedId}/diagnosis_input.json`))
  assert.deepEqual(review.diagnosis_input, original)
  assert.equal(review.reference_only, true)
  assert.deepEqual(review.sources.filter(source => !source.evidence_type.startsWith('posthoc_')).map(source => source.copied_path), original.evidence_refs)
  assert.equal(review.sources.filter(source => source.evidence_type === 'posthoc_reference').length, 1)
  assert.equal(review.sources.some(source => source.evidence_type === 'posthoc_legacy_validation'), false)
  for (const [name, bytes] of state.originals) {
    const after = await readFile(path.join(state.root, name))
    if (name === 'evidence_provenance.jsonl' || name === 'DATASET_CARD.md') assert.deepEqual(after.subarray(0, bytes.length), bytes)
    else assert.deepEqual(after, bytes, `Reference-only review must preserve ${name}`)
  }
  assert.deepEqual(await snapshot(state.backup), backupBefore)
})

it('rejects reference-only diagnosis/canonical edits, non-posthoc sources, missing bases and forged hashes before any write', async () => {
  for (const attack of ['diagnosis', 'canonical', 'raw', 'excerpt', 'missing-base', 'base-hash', 'nonexplicit']) {
    const state = await referenceOnlyFixture()
    const review = state.plan.reviews[0]
    if (attack === 'diagnosis') review.diagnosis_input = input(reservedId)
    if (attack === 'canonical') review.canonical_case_id = 'different-case'
    if (attack === 'raw' || attack === 'excerpt') review.sources[0].kind = attack
    if (attack === 'missing-base') review.case_id = 'missing-case'
    if (attack === 'base-hash') review.base_diagnosis_sha256 = '0'.repeat(64)
    if (attack === 'nonexplicit') review.reference_only = false
    const expected = ['diagnosis', 'canonical'].includes(attack) ? /DATASET_REFERENCE_ONLY_FIELDS_REJECTED/
      : ['raw', 'excerpt'].includes(attack) ? /DATASET_REFERENCE_ONLY_POSTHOC_REQUIRED/
        : attack === 'nonexplicit' ? /DATASET_SUDO_CASE_RESERVED_FOR_EXISTING_TASK/ : /DATASET_REVIEW_BASE_REJECTED/
    await assertRejectedWithoutMutation(state, expected)
  }
})

it('rejects reference-only updates over an existing review or duplicate planned review without mutation', async () => {
  for (const attack of ['existing', 'duplicate']) {
    const state = await referenceOnlyFixture(attack === 'existing')
    if (attack === 'duplicate') state.plan.reviews.push({ ...state.plan.reviews[0] })
    await assertRejectedWithoutMutation(state, /DATASET_REFERENCE_ONLY_EXISTING_REVIEW_REJECTED/)
  }
})

it('rejects unsupported inherited observation types instead of broadening the reader source contract', async () => {
  const state = await referenceOnlyFixture(false, 'unsupported_legacy_observation')
  await assertRejectedWithoutMutation(state, /DATASET_REFERENCE_ONLY_BASE_SOURCES_REJECTED/)
})
