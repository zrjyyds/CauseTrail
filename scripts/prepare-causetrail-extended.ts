import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { loadRealFailureDatasetCase } from './run-shadow-diagnosis.js'
import { byteSha, diagnosisEndpoint, diagnosisModel, prepareDiagnosticRow, verifyExperimentCollection, type DiagnosticRow } from './causetrail-experiment-diagnosis.js'
import { readExtendedPlan } from './causetrail-extended-run.js'

const [output] = process.argv.slice(2)
assert.ok(output && path.isAbsolute(output) && process.argv.length === 3)
const source = fileURLToPath(new URL('../', import.meta.url)), outputs = path.resolve(source, '../outputs')
const dataset = path.join(outputs, 'causetrail-real-failure-dataset-v1')
const artifacts = path.join(outputs, 'causetrail-final-product-experiments-20261127-01')
const prior = path.join(outputs, 'causetrail-p2-3-final-e2-e3-20261127-04')
const pin = (filename: string) => ({ path: filename, sha256: byteSha(readFileSync(filename)) })
const json = (filename: string) => JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''))
const jsonl = (filename: string) => readFileSync(filename, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
const write = (filename: string, value: unknown) => writeFileSync(path.join(output, filename), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const count = (values: readonly string[]) => Object.fromEntries([...new Set(values)].sort().map(key => [key, values.filter(value => value === key).length]))
const original = path.join(dataset, 'integrity/SHA256_MANIFEST.json')
const manifest = pin(original)
const indexed = new Map<string, string>(json(original).files.map((row: { path: string; sha256: string }) => [row.path, row.sha256]))
for (const name of ['incidents.jsonl', 'failure_occurrences.jsonl', 'case_reviews.jsonl']) assert.equal(pin(path.join(dataset, name)).sha256, indexed.get(name))
const incidents = jsonl(path.join(dataset, 'incidents.jsonl')) as { case_id: string; completeness: string; component: string; phase: string; authenticity: string }[]
const occurrences = jsonl(path.join(dataset, 'failure_occurrences.jsonl'))
assert.equal(new Set(incidents.map(row => row.case_id)).size, incidents.length)
assert.ok(occurrences.every(row => incidents.some(caseRow => row.case_id === caseRow.case_id)))

const legacyMapping = pin(path.join(artifacts, 'E2_T0_PROJECTIONS/score-only/CASE_MAP.json'))
assert.equal(legacyMapping.sha256, '06875d655468a568f7f9ff5e1f150f52387e93a838f1d9dc59ee77c6b45c957c')
const legacy = new Map<string, string>(json(legacyMapping.path).map((row: { sample: string; datasetCaseId: string }) => [row.datasetCaseId, row.sample]))
const legacyScores = [pin(path.join(artifacts, 'E2_E3_RECOVERY_POSTS/PILOT_SCORED.json')), pin(path.join(artifacts, 'E2_FINAL_E3_T0/E2_FINAL_SCORED.json'))]
assert.deepEqual(legacyScores.map(item => item.sha256), ['d87260021b7de28a417dc9e4454a0343eb750f875db34235eb1248ea4040dc6c',
  'f8c5aa5efe4cefb6fec57720c451a3667611e22cc887175cc1d9b9dd0632be37'])
const oldScores = legacyScores.flatMap(item => json(item.path).rows)
const old = await verifyExperimentCollection({ plan: path.join(artifacts, 'E2_E3_ISOLATED_POSTS/EXPERIMENT_POST_PLAN.json'),
  sha256: '86ba58873a858f3d375928756845368376b10123ce5e24dab65306897b0367c2', output: path.join(prior, 'diagnosis-experiment-evidence') })
const oldRows = [...old.recovered, ...old.previous, ...old.collected.results.filter((row: { group: string }) => row.group === 'EVALUATION')]
assert.equal(oldScores.length, 27)
assert.equal(oldRows.length, 27)
for (const score of oldScores) {
  const row = oldRows.find(x => x.sample === score.sample && x.arm === score.arm)
  assert.ok(row && row.rawSha256 === score.rawSha256)
}

const verifiedReference = new Set(['VERIFIED', 'VERIFIED_LOCAL', 'VERIFIED_LOCAL_BRANCH', 'VERIFIED_LOCAL_RECONSTRUCTION',
  'EXACT_EXPRESSION_WINPS51_INVOCATIONINFO_VERIFIED_OFFLINE', 'EXACT_PREFIX_OFFLINE_INVOCATIONINFO_VERIFIED',
  'VERIFIED_LITERAL_MASK_ROOT_CAUSE_RETAINED_AFTER_REAL_ROOT_RECOVERY', 'VERIFIED_OFFLINE_EXACT_EXPRESSION_AND_REAL_CLR_TYPES',
  'VERIFIED_OFFLINE_WITH_LATER_EXACT_EVENT_PID_EVIDENCE', 'VERIFIED_ORIGINAL_BYTES_WINPS51_DEFAULT_VS_STRICT_UTF8_REPRO',
  'VERIFIED_POSTHOC_EXACT_LOOP_REPRO', 'VERIFIED_SOURCE_AND_REAL_WINPS51_READONLY_PARENT_PREDICATE'])
const project = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/https?:\/\/[^\s"'<>]+/gi, '[URL]')
  .replace(/(?:[a-z]:[\\/]|\\\\|\/mnt\/[a-z]\/|\/home\/)[^\s"',;)<>]+/gi, '[PATH]')
  .replace(/\b(?:sk-|ghp_|eyJ)[\w.+/-]+/gi, '[REDACTED]')
  .replace(/\b(?:Bearer\s+|(?:api.?key|password|secret|Authorization)\s*[:=]\s*)[^\s"',;)<>]+/gi, '[REDACTED]')
  .replace(/\b[a-f0-9]{40,}\b/gi, '[DIGEST]').replace(/\s+/g, ' ').trim().slice(0, 240)
const isLater = /post[ -]?hoc|after (?:the )?(?:fix|repair|recovery)|subsequent (?:repair|recovery)|后验|修复后|后续修复/i
const kind = (component: string, phase: string) => {
  const text = component + ' ' + phase
  if (/provider|supervisor|executor.*settlement|TLS|DIAGNOSIS_EXPERIMENT/i.test(text)) return 'MODEL_OR_DIAGNOSIS'
  if (/validator|checkpoint/i.test(text)) return 'VALIDATOR_OR_CHECKPOINT'
  if (/docker|wsl|container|sandbox/i.test(text)) return 'SANDBOX_OR_TRANSPORT'
  if (/source|build|dataset|collect|aggregat|typescript/i.test(text)) return 'BUILD_OR_DATA'
  if (/deployment|authority|acl|permission|trust|grant|credential|identity|preclaim|claim/i.test(text)) return 'AUTHORITY_OR_DEPLOYMENT'
  return 'RUNTIME_OR_TOOL'
}

const inventory = [], rows: DiagnosticRow[] = [], scoreIndex = []
let ordinal = 10
for (const incident of incidents) {
  const c = await loadRealFailureDatasetCase(dataset, incident.case_id)
  const input = c.diagnosisInput, tier = c.referenceReview?.root_cause_status ?? String(c.referenceLabel.root_cause_status ?? c.referenceLabel.label_status)
  const historical = legacy.get(incident.case_id)
  const development = historical && ['sample-01', 'sample-02', 'sample-03', 'sample-09'].includes(historical)
    || ['diagnosis-pilot-prose-filter-cohort-stop', 'generic-candidate-property-access-compile-rejection'].includes(incident.case_id)
  const exposure = development ? 'KNOWN_DEVELOPMENT_CASE' : historical ? 'RESERVED_FOR_E2_RULES_ONLY' : 'HISTORICAL_EXPOSURE_NOT_VERIFIED'
  const t0Sources = c.evidenceManifest.sources.filter(row => input.evidence_refs.includes(row.copied_path!))
  const row = { caseId: incident.case_id, canonical: c.canonicalCaseId, module: incident.component, phase: incident.phase,
    category: kind(incident.component, incident.phase), origin: incident.authenticity, completeness: incident.completeness,
    t0: t0Sources.some(x => x.evidence_type === 'failure_time_raw_record') ? 'RETAINED_MACHINE_RECORD' : 'REVIEWED_EXCERPT_ONLY',
    referenceTier: tier, referenceScope: verifiedReference.has(tier) ? 'VERIFIED_REFERENCE' : 'DESCRIPTIVE_ONLY',
    exposure, inputDigest: c.inputDigest, referenceDigest: c.referenceDigest,
    sample: historical ?? null, eligibility: 'ELIGIBLE', reused: Boolean(historical) }
  inventory.push(row)
  if (c.canonicalCaseId !== incident.case_id) { row.eligibility = 'DUPLICATE'; continue }
  if (!historical) {
    const outer = project(input.observed_error)
    if (!outer || isLater.test(input.observed_error)) { row.eligibility = 'UNSAFE_OR_MISSING_OUTER_PROJECTION'; continue }
    const evidence = [{ id: 'outer', observation: outer }, ...[
      ['first', input.observed_first_error], ['boundary', input.last_confirmed_success_boundary],
      ...input.unknowns.map((value, i) => ['gap-' + (i + 1), value]),
    ].filter(([, value]) => Boolean(value && !isLater.test(value) && project(value))).slice(0, 11)
      .map(([id, value]) => ({ id, observation: project(value) }))]
    assert.ok(evidence.every(x => !/https?:\/\/|[a-z]:[\\/]|\b(?:sk-|ghp_|eyJ)[\w.-]+|\bBearer\s+\S{6,}/i.test(x.observation)))
    row.sample = 'sample-' + ordinal++
    rows.push(prepareDiagnosticRow(row.sample, 'A', 'EVALUATION', evidence.slice(0, 1)),
      prepareDiagnosticRow(row.sample, 'B', 'EVALUATION', evidence), prepareDiagnosticRow(row.sample, 'C', 'EVALUATION', evidence))
  }
  scoreIndex.push({ sample: row.sample, caseId: row.caseId, referenceDigest: row.referenceDigest, referenceScope: row.referenceScope,
    exposure: row.exposure, category: row.category, reused: row.reused })
}
assert.equal(pin(original).sha256, manifest.sha256)
const eligible = inventory.filter(row => row.eligibility === 'ELIGIBLE')
assert.equal(eligible.filter(row => row.reused).length, 9)
const inputTokens = oldScores.reduce((sum, row) => sum + (row.usage?.inputTokens ?? 0), 0)
const outputTokens = oldScores.reduce((sum, row) => sum + (row.usage?.outputTokens ?? 0), 0)
const estimated = { inputTokens: Math.round(inputTokens * rows.length / 26), outputTokens: Math.round(outputTokens * rows.length / 26),
  basis: 'Mean of 26 existing reported requests. Reasoning is included in reported output. No verified Yunbay unit price.' }
const review = { model: diagnosisModel, endpoint: diagnosisEndpoint, priorRequestsReused: 27, newRequests: rows.length,
  cases: eligible.length, verifiedReferenceCases: eligible.filter(row => row.referenceScope === 'VERIFIED_REFERENCE').length,
  descriptiveCases: eligible.filter(row => row.referenceScope === 'DESCRIPTIVE_ONLY').length, estimated,
  tools: [], stream: false, timeoutMs: 300000, retries: 0,
  outbound: 'Exact fixed POST rows only. Sanitized T0 observations, opaque sample binding and evidence roles. References and evidence paths are excluded.',
  duration: 'One launch. Approval valid for up to 24 hours; request deadlines unchanged.' }
mkdirSync(output)
write('CASE_INVENTORY.json', { manifest, cases: inventory.length, canonical: inventory.filter(row => row.eligibility !== 'DUPLICATE').length,
  occurrences: occurrences.length, receipts: readdirSync(path.join(dataset, 'integrity')).filter(name => name.endsWith('append-receipt.json')).length,
  indexedFiles: indexed.size, eligible: eligible.length, newCases: eligible.filter(row => !row.reused).length, review,
  modules: count(inventory.map(row => row.module ?? 'UNSPECIFIED')), types: count(inventory.map(row => row.category)),
  referenceTiers: count(inventory.map(row => row.referenceTier)), completeness: count(inventory.map(row => row.completeness ?? 'UNSPECIFIED')),
  t0: count(inventory.map(row => row.t0)), exposure: count(eligible.map(row => row.exposure)), inventory })
write('SCORE_INDEX.json', { legacyScores, legacyMapping, rows: scoreIndex })
const entry = path.join(output, 'EXTENDED_RUNNER.mjs')
await build({ entryPoints: [path.join(source, 'scripts/causetrail-extended-run.ts')], outfile: entry, target: 'node20', platform: 'node',
  format: 'esm', bundle: true, banner: { js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);' } })
const owner = { common: pin(path.join(prior, 'Handoff-Common.mjs')), dialog: pin(path.join(prior, 'Owner-Approval.mjs')),
  config: pin(path.join(prior, 'HANDOFF_INPUTS.json')) }
write('EXTENDED_POST_PLAN.json', { schema: 'causetrail.extended-e2-fixed-posts.v1', owner, review,
  scoreIndexSha256: pin(path.join(output, 'SCORE_INDEX.json')).sha256, rows })
const plan = pin(path.join(output, 'EXTENDED_POST_PLAN.json'))
readExtendedPlan(plan.path, plan.sha256)
const config = json(owner.config.path)
assert.equal(pin(config.node.path).sha256, config.node.sha256)
const runner = pin(entry)
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const program = `if ((Get-FileHash -LiteralPath ${quote(entry)}).Hash -ine ${quote(runner.sha256)} -or (Get-FileHash -LiteralPath ${quote(config.node.path)}).Hash -ine ${quote(config.node.sha256)}) { exit 1 }; & ${quote(config.node.path)} ${quote(entry)} run ${quote(plan.sha256)}; exit $LASTEXITCODE`
writeFileSync(path.join(output, 'RUN_E2_EXTENDED.cmd'),
  ['@echo off', 'setlocal', `"${config.powershell.path}" -NoLogo -NoProfile -Command "${program}"`, 'exit /b %ERRORLEVEL%', ''].join('\r\n'), { flag: 'wx' })
console.log(JSON.stringify({ status: 'READY_FOR_OWNER_APPROVAL', runner, plan, review, newModelRequests: 0 }))
