import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { loadRealFailureDatasetCase } from '../scripts/run-shadow-diagnosis.js'

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const caseId = 'synthetic-binary-reader'
const evidencePath = 'evidence/synthetic.raw'

async function fixture(raw: Buffer) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dataset-raw-bytes-'))
  const identity = { case_id: caseId, task_id: 'synthetic-task', run_id: 'synthetic-run', attempt_id: 'synthetic-attempt' }
  const incident = { schema: 'causetrail.real_failure.incident.v1', ...identity }
  const input = { schema: 'causetrail.real_failure.diagnosis_input.v1', ...identity,
    observed_error: 'SYNTHETIC_BINARY_FAILURE', observed_first_error: 'SYNTHETIC_BINARY_FAILURE',
    last_confirmed_success_boundary: 'Synthetic fixture only', available_at_failure: true,
    posthoc_answers_included: false, evidence_refs: [evidencePath], unknowns: [], provenance_note: 'Synthetic T0 fixture' }
  const reference = { schema: 'causetrail.real_failure.reference_label.v1', case_id: caseId,
    root_cause: 'REFERENCE_ONLY_ROOT', fix: 'REFERENCE_ONLY_FIX', validation: 'SYNTHETIC_ONLY',
    label_status: 'ROOT_CAUSE_NOT_VERIFIED', not_a_live_reacceptance: true }
  const source = { case_id: caseId, original_path: 'synthetic-input.raw', original_exists: true,
    original_length: raw.length, original_sha256: hash(raw), copied_path: evidencePath,
    copy_redacted: false, evidence_type: 'failure_time_raw_record' }
  const manifest = { schema: 'causetrail.real_failure.evidence_manifest.v1', case_id: caseId, sources: [source] }
  const files = new Map<string, Buffer>([[evidencePath, raw]])
  for (const [name, value] of Object.entries({ 'incident.json': incident, 'diagnosis_input.json': input,
    'reference.json': reference, 'evidence_manifest.json': manifest })) {
    files.set(`cases/${caseId}/${name}`, Buffer.from(JSON.stringify(value)))
  }
  for (const [name, value] of Object.entries({ 'incidents.jsonl': incident, 'diagnosis_inputs.jsonl': input,
    'reference_labels.jsonl': reference, 'evidence_provenance.jsonl': source })) {
    files.set(name, Buffer.from(JSON.stringify(value) + '\n'))
  }
  const pins = { schema: 'causetrail.real_failure.sha256_manifest.v1',
    files: [...files].map(([name, bytes]) => ({ path: name, length: bytes.length, sha256: hash(bytes) })) }
  files.set('integrity/SHA256_MANIFEST.json', Buffer.from(JSON.stringify(pins)))
  for (const [name, bytes] of files) {
    const file = path.join(root, name)
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes, { flag: 'wx' })
  }
  return root
}

for (const [name, raw] of [
  ['UTF-16LE raw stderr', Buffer.from('wsl: \u8b66\u544a\r\n', 'utf16le')],
  ['arbitrary binary evidence', Buffer.from([0, 255, 254, 192, 175, 128])],
] as const) {
  it(`Dataset reader preserves ${name} without text coercion or Reference leakage`, async () => {
    const root = await fixture(raw)
    const result = await loadRealFailureDatasetCase(root, caseId)
    assert.equal(result.status, 'PASS_OFFLINE_DATASET_ADAPTER')
    assert.deepEqual(result.observations, [{ path: evidencePath, bytes: raw.length, sha256: hash(raw) }])
    assert.deepEqual(await readFile(path.join(root, evidencePath)), raw)
    assert.doesNotMatch(JSON.stringify(result.diagnosisInput), /REFERENCE_ONLY/)
    assert.equal(result.referenceLabel.root_cause, 'REFERENCE_ONLY_ROOT')
    assert.equal(result.modelCalls, 0)
    assert.equal(result.shadowRuntimeReplay, 'UNSUPPORTED_INFRASTRUCTURE_CASE_NOT_CODING_TRIAL')
  })
}

it('Dataset reader rejects binary byte or length tampering against original pins', async () => {
  const raw = Buffer.from([0, 255, 254, 192, 175, 128])
  const root = await fixture(raw), modified = Buffer.from(raw)
  modified[2] ^= 1
  await writeFile(path.join(root, evidencePath), modified)
  await assert.rejects(loadRealFailureDatasetCase(root, caseId), /DATASET_INTEGRITY_REJECTED/)
  await writeFile(path.join(root, evidencePath), Buffer.concat([raw, Buffer.from([0])]))
  await assert.rejects(loadRealFailureDatasetCase(root, caseId), /DATASET_INTEGRITY_REJECTED/)
})

it('Dataset reader refuses lossy UTF-8 decoding of textual diagnosis metadata', async () => {
  const root = await fixture(Buffer.from([255]))
  await writeFile(path.join(root, 'cases', caseId, 'diagnosis_input.json'), Buffer.from([255, 254, 123]))
  await assert.rejects(loadRealFailureDatasetCase(root, caseId), /DATASET_TEXT_ENCODING_REJECTED/)
})
