import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { investigateDiagnosis } from '../src/multi-agent/active-diagnosis.js'
import { inspectTokenBudgetJournal } from '../src/multi-agent/trial-token-budget.js'
import { byteSha } from './causetrail-experiment-diagnosis.js'

const outputs = path.resolve(import.meta.dirname, '../../outputs')
const [target, ...extra] = process.argv.slice(2)
assert.ok(target && !extra.length && path.dirname(target) === outputs)
const previous = path.join(outputs, 'causetrail-final-product-experiments-20261127-01')
const recovered = path.join(previous, 'E2_EXTENDED_RECOVERY_20261127')
const local = 'C:\\Users\\anan\\AppData\\Local\\CauseTrail\\runs'
async function checked(file: string, expected: string) {
  const bytes = await readFile(file)
  assert.equal(byteSha(bytes), expected)
  return bytes
}
const json = async (file: string, sha256: string) => JSON.parse((await checked(file, sha256)).toString('utf8'))
const legacy = await json(path.join(previous, 'E2_E3_ISOLATED_POSTS/EXPERIMENT_POST_PLAN.json'), '86ba58873a858f3d375928756845368376b10123ce5e24dab65306897b0367c2')
const plan = await json(path.join(recovered, 'EXTENDED_POST_PLAN.json'), 'beba65806b8617c6a134c3f2f301c1bcc5e9470999c69fcc854272eec6b28b40')
const index = await json(path.join(recovered, 'SCORE_INDEX.json'), plan.scoreIndexSha256)
const results = await json(path.join(recovered, 'FINAL_SCORED.json'), '3a95053ff819f189f3afe6cea805a348321db128587e1042cc82cb45efc2fb73')
const projected = [...legacy.rows.slice(0, 27), ...plan.rows].filter((row: { arm: string }) => row.arm === 'C')
assert.equal(projected.length, 72)
await mkdir(target)
await mkdir(path.join(target, 'evidence'))
const origins: { file: string; sha256: string }[] = []
async function copy(name: string, source: string, sha256: string) {
  const file = 'evidence/' + name
  await writeFile(path.join(target, file), await checked(source, sha256), { flag: 'wx' })
  origins.push({ file: source, sha256 })
  return { file, sha256 }
}
async function writeDerived(name: string, value: unknown) {
  const bytes = JSON.stringify(value, null, 2) + '\n'
  const file = 'evidence/' + name
  await writeFile(path.join(target, file), bytes, { flag: 'wx' })
  return { file, sha256: byteSha(bytes) }
}

// These cases select archived inputs, not outcomes. Probe decisions run against bound bytes.
const selections = [
  { sample: 'sample-01', runId: '8175631990b8467dae6a9e87bc9812fb', role: 'SUPERVISOR' as const,
    sha256: '373ec1e58031d90341974973750b72be4d81db9652be133291da770c6c61ec49' },
  { sample: 'sample-02', runId: '9c71efc55e944481a441cf9016c6ac98', role: 'EXECUTOR' as const,
    sha256: '7957b9125d243d7d02e4e51ff65096d4fae592a6c878bfd4505d4a9a57186688' },
  { sample: 'sample-03', runId: 'd9c41644d6aa4c23acdc64cc381cbf40', role: 'EXECUTOR' as const,
    sha256: '1676535660baf157badf7bf4568a6b790e52f78deb162b5d914adb0f17275ed0' },
]
const active = new Map<string, Awaited<ReturnType<typeof investigateDiagnosis>>>()
for (const entry of selections) {
  const file = path.join(local, entry.runId, 'run-budget-v2.jsonl')
  const source = await copy(entry.sample + '-ledger.jsonl', file, entry.sha256)
  const taskId = 'CAUSETRAIL_USER_PROXY_' + entry.runId
  const { state } = inspectTokenBudgetJournal((await checked(file, entry.sha256)).toString('utf8'), taskId, entry.runId)
  const requests = state.requests.filter(row => row.role === entry.role && row.dispatched)
  assert.equal(requests.length, 1)
  const request = requests[0]!
  const subject = { taskId, runId: entry.runId, attemptId: request.attemptId }
  const probes: Parameters<typeof investigateDiagnosis>[2][number][] = [{ kind: 'MODEL_LEDGER', source, role: entry.role, requestId: request.requestId }]
  if (entry.sample === 'sample-02') {
    const filename = path.join(outputs, 'causetrail-p2-3-executor-evidence-20261127-01/ACTUAL_FAILURE_READBACK.json')
    const digest = '747b2efb5f1aae66b483d3cb221a974225e9a854a3fbe012e461b58b05f299a5'
    const readback = await json(filename, digest)
    assert.equal(readback.runId, subject.runId)
    assert.equal(readback.executor.responseSha256, request.responseSha256)
    origins.push({ file: filename, sha256: digest })
    probes.push({ kind: 'HTTP_BOUNDARY', source: await writeDerived(entry.sample + '-http.json', {
      ...subject, requestId: request.requestId, phase: readback.executor.failurePhase,
      httpStatus: readback.executor.httpStatus, complete: readback.executor.failurePhase === 'BODY_RECEIVED',
      rawResponseSha256: readback.executor.responseSha256,
    }) })
  } else if (entry.sample === 'sample-03') {
    const filename = path.join(outputs, 'causetrail-p2-3-multifile-evidence-20261127-01/ACTUAL_FAILURE_READBACK.json')
    const digest = 'c5fc48cac9937f6ef41e554d521c8ba12b1553235faab4afbc7e61e1e9e36a58'
    const readback = await json(filename, digest)
    assert.equal(readback.runId, subject.runId)
    const write = readback.files.find((item: { role: string }) => item.role === 'WRITE')
    assert.equal(write.actual.path, path.join(local, entry.runId, 'workspace', write.path))
    origins.push({ file: filename, sha256: digest })
    probes.push({ kind: 'FILE_PIN', source: await copy('observed-write.ts', write.actual.path, write.actual.sha256), expectedSha256: write.oldAdapterPin })
  }
  active.set(entry.sample, await investigateDiagnosis(target, subject, probes))
}

const supplement = path.join(outputs, 'causetrail-diagnosis-optimization-20261128')
const proofPath = path.join(supplement, 'WORKBENCH_T0_RECONSTRUCTION.json')
const proofDigest = '46fba8eb126d2cc9f1e2b7a173f226422ee62f9bf4cc9fcaac90dcc951330703'
const proof = await json(proofPath, proofDigest)
origins.push({ file: proofPath, sha256: proofDigest })
const files = ['src/label.ts', 'src/queue.ts']
const modules = await Promise.all(files.map(async file => [file, (await readFile(path.join(supplement, 'compiler-only', file))).toString('utf8')] as const))
assert.equal(byteSha(JSON.stringify(modules)), proof.candidateSha256)
const modulePins = await Promise.all(modules.map(async ([module, bytes]) => ({ module,
  source: await copy(path.basename(module), path.join(supplement, 'compiler-only', module), byteSha(bytes)) })))
const ordinary = await investigateDiagnosis(target, { taskId: 'CAUSETRAIL_USER_PROXY_' + proof.runId, runId: proof.runId, attemptId: proof.attemptId },
  [{ kind: 'LOCAL_TS_IMPORTS', files: modulePins }])

const rows = projected.map((row: { sample: string; evidence: { id: string }[] }) => {
  const item = index.rows.find((item: { sample: string }) => item.sample === row.sample)
  assert.ok(item)
  const scores = results.rows.filter((score: { sample: string }) => score.sample === row.sample)
  assert.equal(scores.length, 3)
  return { sample: row.sample, caseId: item.caseId, referenceScope: item.referenceScope, exposure: 'DEVELOPMENT_REGRESSION',
    t0EvidenceIds: row.evidence.map(item => item.id), activeInvestigation: active.get(row.sample) ?? null,
    status: active.get(row.sample)?.status ?? 'NO_SAFE_MACHINE_CHECK_MAPPED',
    historical: Object.fromEntries(scores.map((score: { arm: string; root: string }) => [score.arm, score.root])),
  }
})
assert.equal(rows.filter(row => row.referenceScope === 'VERIFIED_REFERENCE').length, 39)
assert.equal(rows.filter(row => row.referenceScope === 'VERIFIED_REFERENCE' && row.historical.B !== 'MATCH' && row.historical.C !== 'MATCH').length, 28)
const output = { scope: 'DEVELOPMENT_REGRESSION', realModelRequests: 0, referencesRead: 0, rows, origins,
  supplementalDevelopmentCase: { runId: proof.runId, active: ordinary, pinnedReplay: proof.replay },
  count: { total: rows.length, verified: 39, probedHistorical: active.size, deterministicallyConfirmed: [...active.values()].filter(item => item.confirmed).length,
    historicalWithoutActiveProbe: rows.length - active.size } }
await writeFile(path.join(target, 'DEVELOPMENT_ACTIVE_REPLAY.json'), JSON.stringify(output, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ ...output.count, checked: [...active], supplemental: ordinary.checks, realModelRequests: 0 }))
