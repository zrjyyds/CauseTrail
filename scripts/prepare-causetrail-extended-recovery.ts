import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { byteSha, detectExperimentSecret, rowKey } from './causetrail-experiment-diagnosis.js'
import { inspectExtendedScope, readExtendedPlan } from './causetrail-extended-run.js'
import { projectionHash } from '../src/web/diagnostic-reference-input.js'

const [output] = process.argv.slice(2)
assert.ok(output && path.isAbsolute(output) && process.argv.length === 3)
const source = fileURLToPath(new URL('../', import.meta.url))
const outputs = path.resolve(source, '../outputs')
const original = path.join(outputs, 'causetrail-final-product-experiments-20261127-01', 'E2_EXTENDED_20261127')
const oldSha = '4f4ec3f257c6a09caa00071a5eee97b731dfc4c52e055610e178b3a178fe94b7'
const pin = (filename: string) => ({ path: filename, sha256: byteSha(readFileSync(filename)) })
const oldPlan = pin(path.join(original, 'EXTENDED_POST_PLAN.json'))
assert.equal(oldPlan.sha256, oldSha)
const old = readExtendedPlan(oldPlan.path, oldSha)
const dataRoot = path.join(outputs, 'causetrail-real-failure-dataset-v1')
const scoreBytes = readFileSync(path.join(original, 'SCORE_INDEX.json'))
assert.equal(byteSha(scoreBytes), old.scoreIndexSha256)
const index = JSON.parse(scoreBytes.toString('utf8'))
const labels = new Map<string, { caseId: string; referenceDigest: string }>(index.rows.map((row: { sample: string }) => [row.sample, row]))

const reviewRows = old.rows.map(row => {
  const entry = labels.get(row.sample)
  assert.ok(entry && /^[a-z0-9-]+$/.test(entry.caseId))
  const reference = JSON.parse(readFileSync(path.join(dataRoot, 'cases', entry.caseId, 'reference.json'), 'utf8').replace(/^\uFEFF/, ''))
  const input = JSON.parse(row.body).input
  assert.equal(projectionHash(reference), entry.referenceDigest)
  assert.ok(!/[a-z]:[\\/]|https?:\/\/|\b(?:referenceDigest|root_cause|posthoc_answers_included|evidence_refs)\b/i.test(input[1].content))
  const sourceText = row.evidence.map(item => item.observation).join('\n')
  // Check full label/fix text, rather than banning ordinary overlap in genuine T0 statements.
  const fullReferenceMatch = [reference.root_cause, reference.fix].some(text => typeof text === 'string' && text.length > 36 && sourceText.includes(text))
  return { row: rowKey(row), bodySha256: row.bodySha256, rule: detectExperimentSecret(Buffer.from(row.body)), fullReferenceMatch }
})
assert.ok(reviewRows.every(row => row.rule === null && !row.fullReferenceMatch), JSON.stringify(reviewRows.filter(row => row.rule || row.fullReferenceMatch)))
const oldOutput = path.join(original, 'diagnosis-evidence')
const attempted = 22
const prior = { plan: oldPlan, approval: pin(path.join(original, 'owner-approval', 'approval.json')), output: oldOutput, attempted,
  files: old.rows.slice(0, attempted).flatMap(row => {
    const root = path.join(oldOutput, rowKey(row))
    return readdirSync(root).sort().map(name => pin(path.join(root, name)))
  }) }
const remaining = old.rows.slice(attempted)
assert.equal(remaining.length, 167)
const observed = JSON.parse(readFileSync(path.join(original, 'EXTENDED_POST_PLAN.json'), 'utf8')).review
const inputTokens = Math.round(observed.estimated.inputTokens * remaining.length / old.rows.length)
const outputTokens = Math.round(observed.estimated.outputTokens * remaining.length / old.rows.length)
const review = { ...observed, newRequests: remaining.length, inheritedExtendedAttempts: attempted, priorRequestsReused: 27,
  estimated: { inputTokens, outputTokens, basis: observed.estimated.basis },
  outbound: 'Only the ordered 167 never-attempted POSTs after sample-17-a. All POST bytes and case assignments are identical to the first pack.',
  security: 'Prior sample-17-a body suppressed; exact detector branch unavailable. Later detections stop the run, retain metadata with rule ID and exclude all matching text.',
  oldPlanSha256: oldSha, remainingRequestSetSha256: byteSha(JSON.stringify(remaining.map(row => [rowKey(row), row.bodySha256]))) }
mkdirSync(output)
const write = (filename: string, data: unknown) => writeFileSync(path.join(output, filename), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
writeFileSync(path.join(output, 'SCORE_INDEX.json'), scoreBytes, { flag: 'wx' })
const next = path.join(output, 'EXTENDED_POST_PLAN.json')
write('EXTENDED_POST_PLAN.json', { ...old, schema: 'causetrail.extended-e2-fixed-posts.v2', prior, review })
const digest = pin(next).sha256
const readback = await inspectExtendedScope(readExtendedPlan(next, digest))
assert.equal(readback.pending.length, remaining.length)
assert.equal(readback.inherited.length, attempted)
write('OFFLINE_REQUEST_AUDIT.json', { planSha256: digest, originalPlanSha256: oldSha, rows: reviewRows,
  matched: reviewRows.length, changed: 0, inherited: readback.inherited.map(({ sample, arm, status, usage, httpStatus, durationMs }) =>
    ({ sample, arm, status, usage, httpStatus, durationMs })), pending: remaining.map(rowKey), newRealRequests: 0 })

const entry = path.join(output, 'EXTENDED_RUNNER.mjs')
await build({ entryPoints: [path.join(source, 'scripts/causetrail-extended-run.ts')], outfile: entry, target: 'node20', platform: 'node',
  format: 'esm', bundle: true, banner: { js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);' } })
const config = JSON.parse(readFileSync(old.owner.config.path, 'utf8'))
assert.equal(pin(config.node.path).sha256, config.node.sha256)
assert.equal(pin(config.powershell.path).sha256, config.powershell.sha256)
const runner = pin(entry)
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const program = `if ((Get-FileHash -LiteralPath ${quote(entry)}).Hash -ine ${quote(runner.sha256)} -or (Get-FileHash -LiteralPath ${quote(config.node.path)}).Hash -ine ${quote(config.node.sha256)}) { exit 1 }; & ${quote(config.node.path)} ${quote(entry)} run ${quote(digest)}; exit $LASTEXITCODE`
const launcher = path.join(output, 'RESUME_E2_EXTENDED.cmd')
writeFileSync(launcher, ['@echo off', 'setlocal', `"${config.powershell.path}" -NoLogo -NoProfile -Command "${program}"`,
  'exit /b %ERRORLEVEL%', ''].join('\r\n'), { flag: 'wx' })
console.log(JSON.stringify({ status: 'READY_FOR_OWNER_APPROVAL', plan: pin(next), launcher: pin(launcher), runner, review, newRealRequests: 0 }))
