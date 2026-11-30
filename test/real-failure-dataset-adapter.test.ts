import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { it } from 'node:test'
import { loadRealFailureDatasetCase } from '../scripts/run-shadow-diagnosis.js'
import { referenceHash } from '../src/web/diagnostic-reference-input.js'

const dataset = fileURLToPath(new URL('../../outputs/causetrail-real-failure-dataset-v1/', import.meta.url))
const caseId = 'linux-s1-v2-sudo-interactive-authentication'
const legacyId = 'deploy-b185-lsa-policy-mask-0800'
const parse = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ''))

async function fixture(selectedId = caseId) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'real-failure-adapter-'))
  const manifest = parse(await readFile(path.join(dataset, 'cases', selectedId, 'evidence_manifest.json'), 'utf8'))
  const names = ['incidents.jsonl', 'diagnosis_inputs.jsonl', 'reference_labels.jsonl', 'evidence_provenance.jsonl',
    'integrity/SHA256_MANIFEST.json', ...['incident.json', 'diagnosis_input.json', 'reference.json', 'evidence_manifest.json']
      .map(name => `cases/${selectedId}/${name}`), ...manifest.sources.map((entry: { copied_path: string }) => entry.copied_path)]
  for (const name of names) {
    const target = path.join(root, name)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, await readFile(path.join(dataset, name)), { flag: 'wx' })
  }
  // Each fixture begins with the preserved historical case, independently of later real review batches.
  const pinPath = path.join(root, 'integrity/SHA256_MANIFEST.json')
  const pins = parse(await readFile(pinPath, 'utf8'))
  pins.files = pins.files.filter((pin: { path: string }) => pin.path !== 'case_reviews.jsonl')
  await writeFile(pinPath, JSON.stringify(pins))
  return root
}

async function pinText(root: string, name: string, text: string) {
  await writeFile(path.join(root, name), text)
  const pinPath = path.join(root, 'integrity/SHA256_MANIFEST.json')
  const pins = parse(await readFile(pinPath, 'utf8'))
  pins.files = pins.files.filter((pin: { path: string }) => pin.path.replaceAll('\\', '/') !== name)
  pins.files.push({ path: name, length: Buffer.byteLength(text), sha256: referenceHash(text) })
  await writeFile(pinPath, JSON.stringify(pins))
}

async function reviewedFixture() {
  const root = await fixture(legacyId)
  const inputText = await readFile(path.join(root, 'cases', legacyId, 'diagnosis_input.json'), 'utf8')
  const originalInput = parse(inputText)
  const legacySourceName = originalInput.evidence_refs[0]
  const observationName = `evidence/${legacyId}__test-review-observation.json`
  const posthocName = `evidence/${legacyId}__test-review-posthoc.txt`
  const originalReport = 'Observed LsaOpenPolicy access denial. REFERENCE_ONLY_REVIEWED_ROOT and repair are posthoc.'
  const observation = JSON.stringify({ schema: 'causetrail.real_failure.observation_excerpt.v1', case_id: legacyId,
    source_sha256: referenceHash(originalReport), excerpts: ['Observed LsaOpenPolicy access denial.'],
    limitation: 'Retrospective report excerpt, not raw OS evidence.' })
  const posthoc = 'REFERENCE_ONLY_REVIEWED_ROOT and repair must remain outside the diagnosis input.'
  const sources = [
    { case_id: legacyId, original_path: 'synthetic/reported-failure.md', original_exists: true,
      original_length: Buffer.byteLength(originalReport), original_sha256: referenceHash(originalReport),
      copied_path: observationName, copy_redacted: true, evidence_type: 'failure_observation_excerpt',
      event_time_utc: 'UNKNOWN', trust_scope: 'Only the reviewed report observation is input.' },
    { case_id: legacyId, original_path: 'synthetic/posthoc-reference.md', original_exists: true,
      original_length: Buffer.byteLength(posthoc), original_sha256: referenceHash(posthoc),
      copied_path: posthocName, copy_redacted: false, evidence_type: 'posthoc_reference',
      event_time_utc: 'POSTHOC_NOT_FAILURE_TIME', trust_scope: 'Reference only.' }
  ]
  await pinText(root, observationName, observation)
  await pinText(root, posthocName, posthoc)
  const provenance = await readFile(path.join(root, 'evidence_provenance.jsonl'), 'utf8')
  await pinText(root, 'evidence_provenance.jsonl', provenance + sources.map(source => JSON.stringify(source) + '\n').join(''))
  const review = { case_id: legacyId, batch_id: 'test-review-batch', base_diagnosis_sha256: referenceHash(inputText),
    diagnosis_input: { ...originalInput, evidence_refs: [observationName],
      provenance_note: 'Only the later reviewed observation projection is input; historical bytes are retained.' },
    sources, reference_annotation: { root_cause_status: 'ROOT_CAUSE_SUPPORTED_OFFLINE', root_cause: 'REFERENCE_ONLY_REVIEWED_ROOT' },
    canonical_case_id: 'windows-run-b185-workspace-se-security-privilege' }
  await pinText(root, 'case_reviews.jsonl', JSON.stringify(review) + '\n')
  return { root, review, originalInput, legacySourceName, observationName, posthocName }
}

async function referenceVariantFixture() {
  const fixture = await reviewedFixture()
  const { root, review, posthocName } = fixture
  const referenceName = `cases/${legacyId}/reference.json`
  const reference = parse(await readFile(path.join(root, referenceName), 'utf8'))
  const referenceText = '\uFEFF' + JSON.stringify({ ...reference, posthoc_evidence_refs: [posthocName] }) + '\n'
  await pinText(root, referenceName, referenceText)
  const lines = (await readFile(path.join(root, 'reference_labels.jsonl'), 'utf8')).replace(/^\uFEFF/, '')
    .split(/\r?\n/).filter(Boolean)
  const originalRow = lines.find(line => parse(line).case_id === legacyId)!
  // Exercise both BOM rules: the case file retains its BOM, the first index row excludes the file BOM.
  await pinText(root, 'reference_labels.jsonl', '\uFEFF' + [originalRow, ...lines.filter(line => line !== originalRow)].join('\r\n') + '\r\n')
  const boundReview = { ...review, reference_annotation: { ...review.reference_annotation,
    legacy_reference_index_binding: { reference_file_sha256: referenceHash(referenceText), reference_index_row_sha256: referenceHash(originalRow) } } }
  await pinText(root, 'case_reviews.jsonl', JSON.stringify(boundReview) + '\n')
  return { ...fixture, review: boundReview, referenceName, referenceText, originalRow }
}

it('Dataset V1 loads the real infrastructure occurrence with isolated reference labels and zero model calls', async () => {
  const value = await loadRealFailureDatasetCase(dataset, caseId)
  assert.equal(value.status, 'PASS_OFFLINE_DATASET_ADAPTER')
  assert.equal(value.diagnosisInput.run_id, 'ca4624afc46a57161a0d278d')
  assert.equal(value.diagnosisInput.posthoc_answers_included, false)
  assert.equal(value.observations.length, 3)
  assert.equal(value.evidenceManifest.sources.filter(source => source.evidence_type === 'failure_time_raw_record').length, 6)
  assert.equal(value.modelCalls, 0)
  assert.equal(value.shadowRuntimeReplay, 'UNSUPPORTED_INFRASTRUCTURE_CASE_NOT_CODING_TRIAL')
  assert.equal(value.reviewApplied, false)
  assert.equal(value.referenceReview, null)
  assert.equal(value.canonicalCaseId, caseId)
  assert.equal('root_cause' in value.diagnosisInput, false)
  assert.equal('fix' in value.diagnosisInput, false)
  assert.equal(JSON.stringify(value.diagnosisInput).includes(value.referenceLabel.root_cause), false)
  assert.equal(JSON.stringify(value.diagnosisInput).includes(value.referenceLabel.fix), false)
})

it('Dataset adapter rejects a posthoc evidence reference in the diagnosis input', async () => {
  const root = await fixture()
  const inputPath = path.join(root, 'cases', caseId, 'diagnosis_input.json')
  const input = parse(await readFile(inputPath, 'utf8'))
  const manifest = parse(await readFile(path.join(root, 'cases', caseId, 'evidence_manifest.json'), 'utf8'))
  const posthoc = manifest.sources.find((entry: { evidence_type: string }) => entry.evidence_type.startsWith('posthoc_'))
  assert.ok(posthoc)
  input.evidence_refs.push(posthoc.copied_path)
  await writeFile(inputPath, JSON.stringify(input))
  await assert.rejects(loadRealFailureDatasetCase(root, caseId), /DATASET_POSTHOC_INPUT_REJECTED/)
})

for (const attack of ['reference-in-input', 'evidence-drift', 'cross-case', 'index-drift', 'unbound-provenance'] as const) {
  it(`Dataset adapter rejects ${attack} without executing Shadow or models`, async () => {
    const root = await fixture()
    const inputPath = path.join(root, 'cases', caseId, 'diagnosis_input.json')
    if (attack === 'reference-in-input' || attack === 'cross-case') {
      const input = parse(await readFile(inputPath, 'utf8'))
      if (attack === 'reference-in-input') input.root_cause = 'REFERENCE_ANSWER_MUST_NOT_BE_ACCEPTED'
      else input.run_id = 'different-run'
      await writeFile(inputPath, JSON.stringify(input))
    }
    if (attack === 'evidence-drift') await writeFile(path.join(root, `evidence/${caseId}__0001-context.stderr`), 'CHANGED')
    if (attack === 'index-drift' || attack === 'unbound-provenance') {
      const filename = attack === 'index-drift' ? 'diagnosis_inputs.jsonl' : 'evidence_provenance.jsonl'
      await writeFile(path.join(root, filename), '')
      const manifestPath = path.join(root, 'integrity/SHA256_MANIFEST.json')
      const manifest = parse(await readFile(manifestPath, 'utf8'))
      const pin = manifest.files.find((entry: { path: string }) => entry.path === filename)
      pin.sha256 = referenceHash(''); pin.length = 0
      await writeFile(manifestPath, JSON.stringify(manifest))
    }
    await assert.rejects(loadRealFailureDatasetCase(root, caseId), attack === 'cross-case' ? /DATASET_CASE_BINDING_REJECTED/
      : attack === 'index-drift' ? /DATASET_INDEX_BINDING_REJECTED/
        : attack === 'unbound-provenance' ? /DATASET_PROVENANCE_BINDING_REJECTED/
          : attack === 'evidence-drift' ? /DATASET_INTEGRITY_REJECTED/ : /Unrecognized key/)
  })
}

it('Dataset adapter validates preserved legacy manifest/provenance fields without rewriting historical evidence', async () => {
  const root = await fixture(legacyId)
  const manifest = parse(await readFile(path.join(root, 'cases', legacyId, 'evidence_manifest.json'), 'utf8'))
  assert.equal('case_id' in manifest.sources[0], false)
  const before = await readFile(path.join(root, 'cases', legacyId, 'diagnosis_input.json'), 'utf8')
  const value = await loadRealFailureDatasetCase(root, legacyId)
  assert.equal(value.reviewApplied, false)
  assert.deepEqual(value.diagnosisInput, parse(before))
  assert.equal(await readFile(path.join(root, 'cases', legacyId, 'diagnosis_input.json'), 'utf8'), before)

  const provenance = (await readFile(path.join(root, 'evidence_provenance.jsonl'), 'utf8')).replace(/^\uFEFF/, '')
    .split(/\r?\n/).filter(Boolean).map(parse)
  provenance.find(row => row.case_id === legacyId).original_sha256 = '0'.repeat(64)
  await pinText(root, 'evidence_provenance.jsonl', provenance.map(row => JSON.stringify(row) + '\n').join(''))
  await assert.rejects(loadRealFailureDatasetCase(root, legacyId), /DATASET_PROVENANCE_BINDING_REJECTED/)
})

it('Legacy provenance may omit case_id only for a globally unique shared origin; wrong identities and reviews still reject', async () => {
  const root = await fixture(legacyId)
  const rows = (await readFile(path.join(root, 'evidence_provenance.jsonl'), 'utf8')).replace(/^\uFEFF/, '')
    .split(/\r?\n/).filter(Boolean).map(parse)
  const target = rows.find(row => row.case_id === legacyId)
  delete target.case_id
  const save = () => pinText(root, 'evidence_provenance.jsonl', rows.map(row => JSON.stringify(row) + '\n').join(''))
  await save()
  assert.equal((await loadRealFailureDatasetCase(root, legacyId)).reviewApplied, false)

  target.case_id = 'different-case'
  await save()
  await assert.rejects(loadRealFailureDatasetCase(root, legacyId), /DATASET_PROVENANCE_BINDING_REJECTED/)
  delete target.case_id
  rows.push({ ...target })
  await save()
  await assert.rejects(loadRealFailureDatasetCase(root, legacyId), /DATASET_PROVENANCE_BINDING_REJECTED/)

  const reviewed = await reviewedFixture()
  const provenance = (await readFile(path.join(reviewed.root, 'evidence_provenance.jsonl'), 'utf8')).replace(/^\uFEFF/, '')
    .split(/\r?\n/).filter(Boolean).map(parse)
  delete provenance.find(row => row.copied_path === reviewed.observationName).case_id
  await pinText(reviewed.root, 'evidence_provenance.jsonl', provenance.map(row => JSON.stringify(row) + '\n').join(''))
  await assert.rejects(loadRealFailureDatasetCase(reviewed.root, legacyId), /DATASET_PROVENANCE_BINDING_REJECTED/)
})

it('Dataset reader applies the reviewed observation projection and separates both reference generations', async () => {
  const { root, review, originalInput, legacySourceName, observationName } = await reviewedFixture()
  const value = await loadRealFailureDatasetCase(root, legacyId)
  assert.equal(value.reviewApplied, true)
  assert.equal(value.reviewBatchId, review.batch_id)
  assert.equal(value.baseDiagnosisSha256, review.base_diagnosis_sha256)
  assert.equal(value.canonicalCaseId, review.canonical_case_id)
  assert.deepEqual(value.referenceReview, review.reference_annotation)
  assert.deepEqual(value.diagnosisInput, review.diagnosis_input)
  assert.deepEqual(value.observations.map(entry => entry.path), [observationName])
  assert.equal(value.evidenceManifest.sources.some(source => source.copied_path === legacySourceName), false)
  assert.equal(JSON.stringify(value.diagnosisInput).includes('REFERENCE_ONLY_REVIEWED_ROOT'), false)
  assert.equal(JSON.stringify(value.diagnosisInput).includes(value.referenceLabel.fix), false)
  assert.equal(value.modelCalls, 0)
  assert.deepEqual(parse(await readFile(path.join(root, 'cases', legacyId, 'diagnosis_input.json'), 'utf8')), originalInput)
})

it('Dataset reader selects the last appended review while keeping a case with no matching review unchanged', async () => {
  const { root, review } = await reviewedFixture()
  const later = { ...review, batch_id: 'second-review', reviewed_at_utc: '2000-01-01T00:00:00Z',
    diagnosis_input: { ...review.diagnosis_input, unknowns: ['Latest appended reviewed observation.'] } }
  await pinText(root, 'case_reviews.jsonl', [review, later].map(row => JSON.stringify(row) + '\n').join(''))
  const value = await loadRealFailureDatasetCase(root, legacyId)
  assert.equal(value.reviewBatchId, 'second-review')
  assert.deepEqual(value.diagnosisInput.unknowns, later.diagnosis_input.unknowns)

  const sudoRoot = await fixture()
  await pinText(sudoRoot, 'case_reviews.jsonl', JSON.stringify(review) + '\n')
  const sudo = await loadRealFailureDatasetCase(sudoRoot, caseId)
  assert.equal(sudo.reviewApplied, false)
  assert.equal(sudo.referenceReview, null)
  assert.equal(sudo.observations.length, 3)
})

it('Dataset reader accepts only the reviewed exact historical reference-index variant, retaining the case-file reference', async () => {
  const { root, review, referenceText, posthocName } = await referenceVariantFixture()
  const value = await loadRealFailureDatasetCase(root, legacyId)
  assert.equal(value.referenceIndexVariantApplied, true)
  assert.deepEqual(value.referenceLabel, parse(referenceText))
  assert.deepEqual(value.referenceLabel.posthoc_evidence_refs, [posthocName])
  assert.deepEqual(value.referenceReview, review.reference_annotation)
  assert.equal(value.diagnosisInput.evidence_refs.includes(posthocName), false)
})

it('Dataset reader rejects file/row byte drift and causal-field differences despite reference-only variant declarations', async () => {
  for (const attack of ['file-bytes', 'row-bytes', 'root-cause'] as const) {
    const { root, review, referenceName, referenceText, originalRow } = await referenceVariantFixture()
    if (attack === 'file-bytes') await pinText(root, referenceName, referenceText + ' ')
    if (attack === 'row-bytes') {
      const index = await readFile(path.join(root, 'reference_labels.jsonl'), 'utf8')
      await pinText(root, 'reference_labels.jsonl', index.replace(originalRow, ' ' + originalRow))
    }
    if (attack === 'root-cause') {
      const reference = parse(referenceText)
      reference.root_cause = 'A_DIFFERENT_CAUSAL_CLAIM_CANNOT_BE_LEGACY_METADATA'
      const changed = JSON.stringify(reference)
      await pinText(root, referenceName, changed)
      review.reference_annotation.legacy_reference_index_binding.reference_file_sha256 = referenceHash(changed)
      await pinText(root, 'case_reviews.jsonl', JSON.stringify(review) + '\n')
    }
    await assert.rejects(loadRealFailureDatasetCase(root, legacyId), /DATASET_INDEX_BINDING_REJECTED/)
  }
})

it('A reviewed reference-only variant cannot excuse any diagnosis index difference', async () => {
  const { root } = await referenceVariantFixture()
  const rows = (await readFile(path.join(root, 'diagnosis_inputs.jsonl'), 'utf8')).replace(/^\uFEFF/, '')
    .split(/\r?\n/).filter(Boolean).map(parse)
  rows.find(row => row.case_id === legacyId).observed_error = 'DIFFERENT_FAILURE_OBSERVATION'
  await pinText(root, 'diagnosis_inputs.jsonl', rows.map(row => JSON.stringify(row) + '\n').join(''))
  await assert.rejects(loadRealFailureDatasetCase(root, legacyId), /DATASET_INDEX_BINDING_REJECTED/)
})

for (const attack of ['base-sha', 'case_id', 'task_id', 'run_id', 'attempt_id', 'source-case', 'review-pin',
  'source-bytes', 'source-provenance', 'posthoc-in-input', 'legacy-full-report', 'historical-input-drift'] as const) {
  it(`Dataset reviewed projection rejects ${attack} without executing providers`, async () => {
    const { root, review, observationName, posthocName, legacySourceName } = await reviewedFixture()
    let rejection: RegExp = /DATASET_REVIEW_BINDING_REJECTED/
    if (attack === 'base-sha') { review.base_diagnosis_sha256 = '0'.repeat(64); rejection = /DATASET_REVIEW_BASE_REJECTED/ }
    if (attack === 'case_id' || attack === 'task_id' || attack === 'run_id' || attack === 'attempt_id') {
      review.diagnosis_input[attack] = 'different-identity'
    }
    if (attack === 'source-case') review.sources[0].case_id = 'different-case'
    if (attack === 'review-pin') {
      await writeFile(path.join(root, 'case_reviews.jsonl'), JSON.stringify({ ...review, batch_id: 'changed-batch' }) + '\n')
      rejection = /DATASET_INTEGRITY_REJECTED/
    } else {
      if (attack === 'source-bytes') {
        await writeFile(path.join(root, observationName), 'CHANGED')
        rejection = /DATASET_INTEGRITY_REJECTED/
      }
      if (attack === 'source-provenance') {
        review.sources[0].trust_scope = 'CHANGED_WITHOUT_BOUND_PROVENANCE'
        rejection = /DATASET_PROVENANCE_BINDING_REJECTED/
      }
      if (attack === 'posthoc-in-input') {
        review.diagnosis_input.evidence_refs.push(posthocName)
        rejection = /DATASET_POSTHOC_INPUT_REJECTED/
      }
      if (attack === 'legacy-full-report') {
        review.diagnosis_input.evidence_refs = [legacySourceName]
        rejection = /DATASET_OBSERVATION_REFERENCE_REJECTED/
      }
      if (attack === 'historical-input-drift') {
        await writeFile(path.join(root, 'cases', legacyId, 'diagnosis_input.json'), 'CHANGED')
        rejection = /Unexpected token/
      }
      await pinText(root, 'case_reviews.jsonl', JSON.stringify(review) + '\n')
    }
    await assert.rejects(loadRealFailureDatasetCase(root, legacyId), rejection)
  })
}
