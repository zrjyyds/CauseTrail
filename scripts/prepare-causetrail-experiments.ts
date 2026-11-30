import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { byteSha, readExperimentPlan, rowKey, type DiagnosticRow } from './causetrail-experiment-diagnosis.js'

const source = fileURLToPath(new URL('../', import.meta.url))
const [output] = process.argv.slice(2)
assert.ok(output && path.isAbsolute(output) && process.argv.length === 3)
const outputs = path.resolve(source, '../outputs')
const artifacts = path.join(outputs, 'causetrail-final-product-experiments-20261127-01')
const prior = path.join(outputs, 'causetrail-p2-3-final-e2-e3-20261127-03')
const evidence = path.join(prior, 'diagnosis-experiment-evidence')
const pin = (filename: string) => {
  assert.ok(lstatSync(filename).isFile())
  const raw = readFileSync(filename)
  return { path: filename, bytes: raw.length, sha256: byteSha(raw) }
}

const plan = pin(path.join(artifacts, 'E2_E3_RECOVERY_POSTS', 'EXPERIMENT_POST_PLAN.json'))
assert.equal(plan.sha256, 'd27eccc4d59dbe6fcdc6508449abf1e194302315e4548ebac1e77633c7fbdfe1')
const terminal = pin(path.join(prior, 'owner-one-click-evidence', 'terminal.BLOCKED.json'))
assert.equal(terminal.sha256, 'ec1f2812a8babf7f8d7638112226cbbaa98036dabbf7c535fc5acec879deee8d')
const original = JSON.parse(readFileSync(plan.path, 'utf8'))
const rows = original.rows as DiagnosticRow[]
const priorFormal = { plan, terminal, evidence: rows.slice(9, 14).map((row, index) => {
  const directory = path.join(evidence, rowKey(row))
  return { sample: row.sample, arm: row.arm, dispatch: pin(path.join(directory, 'dispatch.json')),
    result: pin(path.join(directory, 'result.json')), response: index === 4 ? null : pin(path.join(directory, 'response.bin')) }
}) }

mkdirSync(output)
const runner = path.join(output, 'DIAGNOSIS_RUNNER.mjs')
await build({ entryPoints: [path.join(source, 'scripts/causetrail-experiment-diagnosis.ts')], outfile: runner,
  platform: 'node', target: 'node20', bundle: true, format: 'esm',
  banner: { js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);' } })
const review = {
  ...original.review, inheritedFormalHttpResponses: 4, inheritedUnknownAttempts: 1, evaluationRequests: 13,
  maximumPhysicalRequests: 25, runner: pin(runner),
  requests: rows.slice(14).map(({ sample, arm, group, bodySha256 }) => ({ sample, arm, group, bodySha256 })),
  outbound: 'Only the 14 POSTs in review.requests, byte-identical to the unsent prior rows. Original T0 and Signal K scopes remain fixed.',
  recoveryPolicy: 'One attempt per independent row. A socket failure, incomplete response, or unknown send is sealed and counted without resending. Other fixed rows continue. Lost authorization, secret rejection, or unverifiable evidence stops the Run. Coding depends on its own bound Signal K diagnosis and verified accounting, regardless of E2 sample quality.',
}
const bytes = Buffer.from(JSON.stringify({ schema: 'causetrail.experiments-fixed-posts.v3', runner: pin(runner), review, priorFormal, rows }, null, 2) + '\n')
const { pending, recovered, previous } = await readExperimentPlan(bytes, byteSha(bytes))
const filename = path.join(output, 'EXPERIMENT_POST_PLAN.json')
writeFileSync(filename, bytes, { flag: 'wx' })
writeFileSync(path.join(output, 'FORMAL_PROGRESS.json'), JSON.stringify({ planSha256: byteSha(bytes), inheritedPilot: recovered.length,
  attempts: previous.length, returned: previous.filter(row => row.status !== 'SEND_OUTCOME_UNKNOWN').length,
  unknown: previous.filter(row => row.status === 'SEND_OUTCOME_UNKNOWN').length, previous,
  pending: pending.map(({ sample, arm, group, bodySha256 }) => ({ sample, arm, group, bodySha256 })) }, null, 2) + '\n', { flag: 'wx' })
console.log(JSON.stringify({ status: 'FROZEN_OFFLINE', plan: pin(filename), pending: pending.length,
  inheritedPilot: recovered.length, inheritedFormal: previous.length, modelRequests: 0 }))
