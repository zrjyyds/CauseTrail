import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { codingFinalPending, codingMetrics, setupCodingFixture } from './coding-e2e-fixture.js'
import { getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
const guard = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
process.env.MINICODE_P0_B_TEST_GUARD = guard

export const CALCULATOR_BEFORE = 'export function add(a: number, b: number): number { return a - b }\n'
export const CALCULATOR_AFTER = 'export function add(a: number, b: number): number { return a + b }\n'
export const CALCULATOR_TEST = [
  "import assert from 'node:assert/strict'",
  'const files = JSON.parse(process.env.MINICODE_CODING_FILES)',
  "const source = files['src/calculator.ts']",
  "const match = /^export function add\\(a: number, b: number\\): number \\{ return a ([+-]) b \\}\\n$/.exec(source)",
  "assert.ok(match, 'Only the reviewed calculator grammar is executable')",
  "const add = new Function(source.replaceAll(': number', '').replace('export ', '') + ';return add')()",
  'assert.equal(add(2, 3), 5)', 'assert.equal(add(-2, 3), 1)', 'assert.equal(add(0, 0), 0)',
  "console.log('CODING_V2_CALCULATOR_TEST_PASS tests=3')", '',
].join('\n')

it('Coding V2: signed fixed plan -> existing Coordinator/Runtime -> real pinned write/test -> Checkpoint Validator', async t => {
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/calculator.ts', initial: CALCULATOR_BEFORE,
    fixed: CALCULATOR_AFTER, runner: CALCULATOR_TEST } })
  t.after(() => app.dispose())
  assert.ok(app.v2Host)
  assert.equal(app.v2Host.request.protocol, 'coding-authorization-v2')
  const pending = (await codingFinalPending(app)).pending!
  assert.equal(pending.result.deterministicValidation, 'PASS')
  const artifacts = getSingleStepCodingEvidence(pending.result, app.domain)
  assert.equal(artifacts.length, 2)
  const change = artifacts.find(artifact => artifact.kind === 'FILE_CHANGE')!
  const test = artifacts.find(artifact => artifact.kind === 'TEST_COMMAND')!
  assert.equal(change.kind, 'FILE_CHANGE')
  if (change.kind !== 'FILE_CHANGE' || test.kind !== 'TEST_COMMAND') throw new Error('Trusted evidence required')
  assert.equal(await app.source(), CALCULATOR_AFTER)
  assert.equal(change.path, 'src/calculator.ts')
  assert.equal(change.authorization?.requestDigest, app.v2Host.request.digest)
  assert.equal(change.authorization?.authorizationId, app.v2Authorization?.signed.payload.authorizationId)
  assert.match(change.diff!, /\+export function add.*a \+ b/)
  assert.equal(test.exitCode, 0)
  assert.match(test.stdout, /CODING_V2_CALCULATOR_TEST_PASS tests=3/)
  assert.equal(test.snapshotInvocation?.runnerSha256, codingSha256(CALCULATOR_TEST))
  assert.equal(app.v2Host.readState().operations, 2)
  assert.equal(app.v2Host.readState().mutations, 1)
  assert.equal(app.v2Host.readState().executions, 1)
  assert.equal(app.v2Host.readState().repairs, 0)
  await app.approve(pending.result, pending.checkpointId)
  const done = await app.coordinator.run()
  assert.equal(done.status, 'completed')
  const budget = (await codingMetrics(app)).ledger
  assert.equal(budget.consumed.tool_calls, 2)
  assert.ok(Object.values(budget.reserved).every(value => value === 0))
  const evidence = { protocol: 'coding-authorization-v2', mode: 'OFFLINE_TEST_ONLY', request: app.v2Host.request, authorization: app.v2Authorization,
    v2Budget: app.v2Host.readState(), runtimeBudget: budget, artifacts, checkpointValidation: pending.result.checkpoints,
    trace: app.domain.trace.read(), status: done.status, realApiRequests: 0, productionReviewerKeyUsed: false }
  t.diagnostic('CODING_V2_OFFLINE_E2E_EVIDENCE=' + JSON.stringify(evidence))
})
