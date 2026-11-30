import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { createOfflineCodingV2Host } from '../src/multi-agent/coding-v2-trusted-host.js'
import { signOfflineCodingV2 } from '../src/multi-agent/coding-authorization-v2.js'
import { codingSha256, withCodingBinding, type CodingArtifact, type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createIndependentCodingValidatorV1, validateAndApproveCodingV1, type IndependentCodingValidatorOptions } from '../src/multi-agent/independent-coding-validator-v1.js'
import type { CheckpointControlResult } from '../src/multi-agent/checkpoint-control-decision-bridge.js'

const before = 'export function add(a: number, b: number): number { return a - b }\n'
const after = 'export function add(a: number, b: number): number { return a + b }\n'
const runner = [
  "import assert from 'node:assert/strict'",
  'const files = JSON.parse(process.env.MINICODE_CODING_FILES)',
  "const source = files['src/calculator.ts']",
  "assert.equal(source, 'export function add(a: number, b: number): number { return a + b }\\n')",
  "const add = new Function(source.replaceAll(': number', '').replace('export ', '') + ';return add')()",
  'assert.equal(add(2, 3), 5)', 'assert.equal(add(-2, 3), 1)',
  "console.log('INDEPENDENT_VALIDATOR_REAL_TEST_PASS')", '',
].join('\n')
const guard = new URL('./coding-v2-network-guard.mjs', import.meta.url).href

async function fixture(t: TestContext, failTest = false, marker = false) {
  let clockOverride: Date | undefined
  const clock = () => clockOverride ?? new Date()
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-independent-validator-'))
  await mkdir(path.join(root, 'src'))
  const script = runner + (failTest ? 'process.exitCode = 1\n' : '')
    + (marker ? "import fs from 'node:fs'; fs.writeFileSync('executed.txt','1')\n" : '')
  await writeFile(path.join(root, 'src/calculator.ts'), before)
  await writeFile(path.join(root, 'check.mjs'), script)
  if (marker) await writeFile(path.join(root, 'executed.txt'), '0')
  const keys = generateKeyPairSync('ed25519')
  const binding: CodingBinding = { taskId: 'validator-calculator', runId: 'validator-run', planDigest: codingSha256('fixed-plan'),
    planRevision: 1, domainAttemptId: 'domain-attempt', handoffDigest: codingSha256('handoff'), stepId: 'A', attemptId: 'attempt-1', approvalRef: 'review-ref' }
  const host = await createOfflineCodingV2Host({ ...binding, clock, workspaceRoot: root, reviewerKeyId: 'test-validator-reviewer', reviewerPublicKey: keys.publicKey,
    files: [{ path: 'src/calculator.ts', access: 'WRITE', sha256: codingSha256(before) }, { path: 'check.mjs', access: 'READ', sha256: codingSha256(script) },
      ...(marker ? [{ path: 'executed.txt', access: 'WRITE' as const, sha256: codingSha256('0') }] : [])],
    budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0,
      maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 },
    command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 8192 }, nodeOptions: '--import=' + guard })
  t.after(async () => { host.close(); await rm(root, { recursive: true, force: true }) })
  const authorization = signOfflineCodingV2(host.request, 'test-validator-reviewer', keys.privateKey, 'APPROVED', 'Fixed calculator only')
  host.authorize(authorization)
  const invoke = (tool: string, input: unknown) => withCodingBinding(binding, () => host.definitions.find(item => item.name === tool)!.run(input, { cwd: root }))
  const changed = await invoke('write_file', { path: 'src/calculator.ts', content: after })
  const tested = await invoke('run_command', { command: process.execPath, args: ['check.mjs'], cwd: '.' })
  const artifacts = [...changed.codingEvidence!, ...tested.codingEvidence!]
  const options: IndependentCodingValidatorOptions = { request: host.request, authorization, reviewerKeyId: 'test-validator-reviewer',
    reviewerPublicKey: keys.publicKey, binding, clock,
    testOutputs: marker ? [{ path: 'executed.txt', beforeSha256: codingSha256('0'), afterSha256: codingSha256('1') }] : [],
    integration: { authority: host.authority, policy: { workspaceRoot: root,
      targetPath: 'src/calculator.ts', expectedBeforeSha256: codingSha256(before), expectedAfterSha256: codingSha256(after),
      testCommand: { command: process.execPath, args: ['check.mjs'], cwd: '.' }, testFiles: [{ path: 'check.mjs', sha256: codingSha256(script) }] } }, readState: host.readState }
  const replace = (index: number, fields: Record<string, unknown>) => {
    const { evidenceId: _id, ...record } = artifacts[index]
    return artifacts.map((item, position) => position === index ? host.authority.issue({ ...record, ...fields } as Parameters<typeof host.authority.issue>[0]) : item)
  }
  return { root, host, options, artifacts, replace, tested, expire: () => { clockOverride = new Date(host.request.expiresAt) } }
}

it('Validator V1: real signed write/test is independently accepted and consumed once', async t => {
  const app = await fixture(t), validator = createIndependentCodingValidatorV1(app.options)
  const state = app.host.readState()
  const accepted = await validator.validate(app.artifacts)
  assert.equal(accepted.execution, 'EXECUTION_COMPLETED')
  assert.equal(accepted.test, 'TEST_COMMAND_PASSED')
  assert.equal(accepted.acceptance, 'VALIDATOR_ACCEPTED', accepted.reason)
  assert.equal(app.artifacts[1].kind, 'TEST_COMMAND')
  assert.equal(app.tested.ok, true)
  validator.consumeAcceptance(accepted)
  assert.throws(() => validator.consumeAcceptance(accepted), /CONSUMED/)
  assert.deepEqual(app.host.readState(), state)
  t.diagnostic(JSON.stringify({ accepted, artifacts: app.artifacts, budget: state, realApiRequests: 0 }))
})

type Attack = { name: string; alter: (app: Awaited<ReturnType<typeof fixture>>) => Promise<readonly CodingArtifact[]> | readonly CodingArtifact[] }
for (const phase of ['before validation', 'before consumption']) it('Validator rejects expired authorization ' + phase, async t => {
  const app = await fixture(t), validator = createIndependentCodingValidatorV1(app.options)
  const state = app.host.readState()
  if (phase === 'before validation') {
    app.expire()
    const rejected = await validator.validate(app.artifacts)
    assert.equal(rejected.acceptance, 'VALIDATOR_REJECTED')
    assert.match(rejected.reason, /LEASE|EXPIRED/)
  } else {
    const accepted = await validator.validate(app.artifacts)
    assert.equal(accepted.acceptance, 'VALIDATOR_ACCEPTED')
    app.expire()
    assert.throws(() => validator.consumeAcceptance(accepted), /LEASE|EXPIRED/)
    assert.throws(() => validator.consumeAcceptance(accepted), /CONSUMED/)
  }
  assert.deepEqual(app.host.readState(), state)
})

for (const failure of ['explicit rejection', 'exception', 'unknown shape', 'missing result', 'partial approval']) {
  it('Checkpoint failure safe: ' + failure, async t => {
    const app = await fixture(t), validator = createIndependentCodingValidatorV1(app.options)
    const state = app.host.readState()
    const result = await validateAndApproveCodingV1(validator, app.artifacts, async () => {
      if (failure === 'exception') throw new Error('CONTROL_FAILURE')
      const value = failure === 'explicit rejection' ? { ok: false, code: 'DENIED', controlDecisionAccepted: false, checkpointApproved: false }
        : failure === 'missing result' ? undefined : failure === 'partial approval' ? { ok: true } : { status: 'PASS' }
      return value as CheckpointControlResult
    })
    assert.equal(result.validation.acceptance, 'VALIDATOR_ACCEPTED')
    assert.equal(result.checkpoint, 'NOT_CONFIRMED')
    assert.throws(() => validator.consumeAcceptance(result.validation), /CONSUMED/)
    assert.equal((await validator.validate(app.artifacts)).acceptance, 'VALIDATOR_REJECTED')
    assert.deepEqual(app.host.readState(), state)
  })
}

const attacks: Attack[] = [
  { name: 'wrong aggregate snapshot digest with correct individual hashes', alter: app => app.replace(1, {
    snapshotInvocation: { ...(app.artifacts[1].kind === 'TEST_COMMAND' ? app.artifacts[1].snapshotInvocation : {}), fileSnapshotsSha256: '0'.repeat(64) } }) },
  { name: 'missing input snapshots', alter: app => app.replace(1, { inputFileSnapshots: undefined }) },
  { name: 'tampered input snapshot content', alter: app => app.replace(1, { inputFileSnapshots: [{ path: 'src/calculator.ts', content: 'PASS', sha256: codingSha256(after) }] }) },
  { name: 'self-reported PASS without test evidence', alter: app => [app.artifacts[0]] },
  { name: 'JSON copy impersonates trusted host', alter: app => structuredClone(app.artifacts) },
  { name: 'test exit code one', alter: app => app.replace(1, { exitCode: 1 }) },
  { name: 'timeout', alter: app => app.replace(1, { timedOut: true }) },
  { name: 'unknown process outcome', alter: app => app.replace(1, { executionOutcome: 'UNKNOWN' }) },
  { name: 'unapproved changed path', alter: app => app.replace(0, { path: 'src/other.ts' }) },
  { name: 'wrong final snapshot hash', alter: app => app.replace(0, { after: { content: after, sha256: codingSha256('wrong') } }) },
  { name: 'wrong diff', alter: app => app.replace(0, { diff: 'PASS' }) },
  { name: 'another task', alter: app => app.replace(1, { binding: { ...app.options.binding, taskId: 'other-task' } }) },
  { name: 'another attempt', alter: app => app.replace(1, { binding: { ...app.options.binding, attemptId: 'other-attempt' } }) },
  { name: 'another handoff', alter: app => app.replace(1, { binding: { ...app.options.binding, handoffDigest: codingSha256('other') } }) },
  { name: 'another plan revision', alter: app => app.replace(1, { binding: { ...app.options.binding, planRevision: 2 } }) },
  { name: 'another authorization', alter: app => app.artifacts.map(item => ({ ...item, authorization: { ...item.authorization!, authorizationId: 'other' } })) },
  { name: 'unapproved command arguments', alter: app => app.replace(1, { args: ['other.mjs'] }) },
  { name: 'unapproved cwd', alter: app => app.replace(1, { cwd: os.tmpdir() }) },
  { name: 'missing test snapshots', alter: app => app.replace(1, { filesAfter: [] }) },
  { name: 'tampered stdout', alter: app => app.replace(1, { stdout: 'PASS' }) },
  { name: 'file changed after test', alter: async app => { await writeFile(path.join(app.root, 'src/calculator.ts'), before); return app.artifacts } },
  { name: 'runner changed after test', alter: async app => { await writeFile(path.join(app.root, 'check.mjs'), 'PASS'); return app.artifacts } },
  { name: 'extra unapproved file', alter: async app => { await writeFile(path.join(app.root, 'unapproved.txt'), 'UNAPPROVED'); return app.artifacts } },
  { name: 'extra unapproved directory', alter: async app => { await mkdir(path.join(app.root, 'extra')); return app.artifacts } },
]
for (const attack of attacks) it('Validator V1 rejects ' + attack.name, async t => {
  const app = await fixture(t), artifacts = await attack.alter(app)
  const state = app.host.readState(), file = await readFile(path.join(app.root, 'src/calculator.ts'))
  const validator = createIndependentCodingValidatorV1(app.options)
  const rejected = await validator.validate(artifacts)
  assert.equal(rejected.acceptance, 'VALIDATOR_REJECTED', JSON.stringify(rejected))
  assert.throws(() => validator.consumeAcceptance(rejected), /ACCEPTANCE_REQUIRED/)
  assert.deepEqual(app.host.readState(), state)
  assert.deepEqual(await readFile(path.join(app.root, 'src/calculator.ts')), file)
})

it('Validator V1 accepts only the fixed approved test marker transition', async t => {
  const app = await fixture(t, false, true)
  assert.equal(await readFile(path.join(app.root, 'executed.txt'), 'utf8'), '1')
  const validator = createIndependentCodingValidatorV1(app.options)
  const accepted = await validator.validate(app.artifacts)
  assert.equal(accepted.acceptance, 'VALIDATOR_ACCEPTED', accepted.reason)
  validator.consumeAcceptance(accepted)
})

it('Validator V1 rejects an undeclared test marker change', async t => {
  const app = await fixture(t, false, true)
  const rejected = await createIndependentCodingValidatorV1({ ...app.options, testOutputs: [] }).validate(app.artifacts)
  assert.equal(rejected.acceptance, 'VALIDATOR_REJECTED')
  assert.match(rejected.reason, /SNAPSHOTS/)
})

it('Validator V1 rejects a real failing test process', async t => {
  const app = await fixture(t, true)
  assert.equal(app.artifacts[1].kind, 'TEST_COMMAND')
  assert.equal(app.artifacts[1].exitCode, 1)
  const rejected = await createIndependentCodingValidatorV1(app.options).validate(app.artifacts)
  assert.equal(rejected.acceptance, 'VALIDATOR_REJECTED')
})

for (const attack of ['signature', 'public-key', 'budget', 'authorization', 'plan', 'binding'] as const) it('Validator V1 rejects trusted-input corruption: ' + attack, async t => {
  const app = await fixture(t)
  const options = { ...app.options }
  if (attack === 'signature') options.authorization = { ...options.authorization, signature: 'A'.repeat(86) }
  if (attack === 'public-key') options.reviewerPublicKey = generateKeyPairSync('ed25519').publicKey
  if (attack === 'budget') options.readState = () => ({ ...app.host.readState(), operations: 3 })
  if (attack === 'authorization') options.authorization = { ...options.authorization, payload: { ...options.authorization.payload, authorizationId: 'other' } }
  if (attack === 'plan') options.request = { ...options.request, scope: { ...options.request.scope, planRevision: 2 } }
  if (attack === 'binding') options.binding = { ...options.binding, handoffDigest: 'other' }
  const state = app.host.readState()
  const rejected = await createIndependentCodingValidatorV1(options).validate(app.artifacts)
  assert.equal(rejected.acceptance, 'VALIDATOR_REJECTED')
  assert.deepEqual(app.host.readState(), state)
})

it('Validator V1 rejects replay, including a new validator and concurrent submissions', async t => {
  const app = await fixture(t), validator = createIndependentCodingValidatorV1(app.options)
  const results = await Promise.all([validator.validate(app.artifacts), validator.validate(app.artifacts)])
  assert.equal(results.filter(item => item.acceptance === 'VALIDATOR_ACCEPTED').length, 1)
  assert.equal(results.filter(item => item.reason === 'VALIDATOR_REPLAY_REJECTED').length, 1)
  const replay = await createIndependentCodingValidatorV1(app.options).validate(app.artifacts)
  assert.equal(replay.reason, 'VALIDATOR_REPLAY_REJECTED')
  assert.throws(() => validator.consumeAcceptance(structuredClone(results[0])), /ACCEPTANCE_REQUIRED/)
})

it('Validator V1 rejects an old host evidence set used in another host', async t => {
  const old = await fixture(t), current = await fixture(t)
  const rejected = await createIndependentCodingValidatorV1(current.options).validate(old.artifacts)
  assert.equal(rejected.acceptance, 'VALIDATOR_REJECTED')
})

it('Validator V1 rechecks current files at final receipt consumption', async t => {
  const app = await fixture(t), validator = createIndependentCodingValidatorV1(app.options)
  const accepted = await validator.validate(app.artifacts)
  assert.equal(accepted.acceptance, 'VALIDATOR_ACCEPTED')
  await writeFile(path.join(app.root, 'src/calculator.ts'), before)
  assert.throws(() => validator.consumeAcceptance(accepted), /STALE/)
  assert.throws(() => validator.consumeAcceptance(accepted), /CONSUMED/)
})
