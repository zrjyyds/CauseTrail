import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, createPublicKey } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { CommandExecutionResult, CommandExecutor } from '../src/execution/types.js'
import { createTrustedValidatorExecution, inspectTrustedValidatorExecution,
  type TrustedValidatorTestDefinition } from '../src/multi-agent/validator-trusted-execution.js'
import { createIndependentCodingValidatorV1, validateAndApproveCodingV1 } from '../src/multi-agent/independent-coding-validator-v1.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createWindowsValidatorSession } from '../src/multi-agent/windows-independent-validator-session.js'
import type { CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'

const sha = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
const programSha256 = sha(await readFile(process.execPath))
const candidate = 'export function add(a,b) { return a+b }\n'
const runner = `import assert from 'node:assert/strict';
import {expected} from './trusted/criteria.mjs';
const source=JSON.parse(process.env.MINICODE_CODING_FILES)['src/add.mjs'];
const add=new Function(source.replace('export ','')+';return add')();
assert.equal(add(2,3),expected); console.log('TRUSTED_ARITHMETIC_CHECK_COMPLETED');`
const dependency = 'export const expected=5;\n'
const binding: CodingBinding = { taskId: 'validator-task', runId: 'validator-run', domainAttemptId: 'domain-a',
  planDigest: 'a'.repeat(64), planRevision: 1, handoffDigest: 'b'.repeat(64), stepId: 'B',
  attemptId: 'attempt-b', approvalRef: 'approval-a' }

async function fixture(source = candidate, customRunner = runner) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'validator-control-test-'))
  const candidatePath = path.join(root, 'candidate.mjs')
  await writeFile(candidatePath, source, { flag: 'wx' })
  const definition: TrustedValidatorTestDefinition = { program: process.execPath, programSha256,
    runner: customRunner, runnerSha256: sha(customRunner), candidateLogicalPath: 'src/add.mjs',
    dependencies: [{ path: 'trusted/criteria.mjs', content: dependency, sha256: sha(dependency) }],
    timeoutMs: 2000, maxOutputBytes: 4096,
    expectedStdoutSha256: sha('TRUSTED_ARITHMETIC_CHECK_COMPLETED\n'), expectedStderrSha256: sha('') }
  const options = { mode: 'LOCAL_PROCESS_TEST_ONLY' as const, taskId: binding.taskId, runId: binding.runId,
    candidatePath, candidateSha256: sha(source), definition }
  return { root, candidatePath, definition, options }
}

it('trusted control definition executes a real TEST_ONLY process without workspace test discovery', async test => {
  const app = await fixture()
  await writeFile(path.join(app.root, 'check.mjs'), "throw new Error('EXECUTOR_TEST_IS_NOT_AUTHORITY')")
  await writeFile(path.join(app.root, 'package.json'), '{"scripts":{"test":"echo PASS"}}')
  await unlink(path.join(app.root, 'check.mjs'))
  const gate = createTrustedValidatorExecution(app.options)
  const receipt = await gate.run(binding, sha(candidate))
  gate.assertCurrent(binding, sha(candidate), receipt)
  assert.equal(receipt.stdoutSha256, sha('TRUSTED_ARITHMETIC_CHECK_COMPLETED\n'))
  assert.equal(receipt.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(receipt.processTree, 'NOT_VERIFIED')
  assert.equal(receipt.mode, 'LOCAL_PROCESS_TEST_ONLY')
  assert.equal(inspectTrustedValidatorExecution(gate).liveEnabled, false)
  assert.equal(await readFile(path.join(receipt.workspacePath, 'trusted/criteria.mjs'), 'utf8'), dependency)
  assert.throws(() => gate.assertCurrent(binding, sha(candidate), structuredClone(receipt)), /PRIVATE_RECEIPT/)
  await assert.rejects(gate.run(binding, sha(candidate)), /REPLAY/)
  await writeFile(app.candidatePath, candidate.replace('a+b', 'a-b'))
  assert.throws(() => gate.assertCurrent(binding, sha(candidate), receipt), /CANDIDATE_BINDING/)
  test.diagnostic(JSON.stringify({ scope: 'REAL_LOCAL_NODE_TEST_ONLY_NOT_SANDBOX', receipt, fixture: app.root }))
})

for (const scenario of ['fake-pass', 'early-exit', 'exception', 'nonzero', 'timeout'] as const) {
  it(`real TEST_ONLY execution rejects ${scenario}`, async () => {
    const source = scenario === 'fake-pass' ? "console.log('PASS'); export function add(a,b){return a-b}\n" : candidate
    const selectedRunner = scenario === 'exception' ? "throw new Error('SYNTHETIC_FAILURE')"
      : scenario === 'early-exit' ? "console.log('PASS'); process.exit(0)"
        : scenario === 'nonzero' ? 'process.exit(7)' : scenario === 'timeout' ? 'setInterval(()=>{},1000)' : runner
    const app = await fixture(source, selectedRunner)
    const gate = createTrustedValidatorExecution({ ...app.options,
      definition: { ...app.definition, timeoutMs: scenario === 'timeout' ? 100 : 2000 } })
    await assert.rejects(gate.run(binding, sha(source)), error => {
      assert.equal((error as Error).message, 'VALIDATOR_TEST_EXECUTION_REJECTED')
      const result = (error as Error).cause as CommandExecutionResult
      if (scenario === 'timeout') assert.equal(result.timedOut, true)
      else if (scenario === 'early-exit') assert.equal(result.exitCode, 0)
      else if (scenario === 'nonzero') assert.equal(result.exitCode, 7)
      else assert.notEqual(result.exitCode, 0)
      return true
    })
  })
}

it('formal dispatch and serialized capabilities fail closed before any injected command', async () => {
  const app = await fixture(); let calls = 0
  const executor: CommandExecutor = { backend: 'docker', async execute() { calls++; throw new Error('MUST_NOT_DISPATCH') } }
  const gate = createTrustedValidatorExecution({ ...app.options, mode: 'FORMAL', executor })
  await assert.rejects(gate.run(binding, sha(candidate)), /STRICT_S1_BACKEND_NOT_ACCEPTED/)
  assert.equal(calls, 0)
  assert.throws(() => inspectTrustedValidatorExecution({ ...gate }), /CAPABILITY_REQUIRED/)
  assert.equal(inspectTrustedValidatorExecution(gate).formalAcceptance, 'NOT_VERIFIED')
})

it('candidate links, oversized bytes and untrusted definition pins are rejected', async () => {
  const app = await fixture()
  await link(app.candidatePath, path.join(app.root, 'candidate-alias.mjs'))
  await assert.rejects(createTrustedValidatorExecution(app.options).run(binding, sha(candidate)), /REGULAR_FILE/)
  const large = await fixture('x'.repeat(131073))
  await assert.rejects(createTrustedValidatorExecution(large.options).run(binding, sha('x'.repeat(131073))), /REGULAR_FILE/)
  assert.throws(() => createTrustedValidatorExecution({ ...app.options,
    definition: { ...app.definition, runnerSha256: '0'.repeat(64) } }), /DEFINITION/)
  assert.throws(() => createTrustedValidatorExecution({ ...app.options,
    definition: { ...app.definition, dependencies: [{ path: '../check.mjs', content: dependency, sha256: sha(dependency) }] } }), /DEPENDENCY/)
})

it('OFFLINE Docker protocol receipts bind task, run and backend configuration without formal authority', async () => {
  const app = await fixture(); let calls = 0
  const executor: CommandExecutor = { backend: 'docker', async execute(request) {
    calls++; request.beforeDispatch?.()
    return { backend: 'docker', exitCode: 0, stdout: 'TRUSTED_ARITHMETIC_CHECK_COMPLETED\n', stderr: '',
      stdoutBytes: 35, stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false,
      timedOut: false, durationMs: 1, cleanupStatus: 'success', sandbox: {
        profile: 'causetrail-linux-docker-candidate-v1', taskId: request.taskId!, runId: request.runId!,
        imageId: 'sha256:' + 'e'.repeat(64), configurationDigest: 'd'.repeat(64),
        proof: 'OFFLINE_DOCKER_PROTOCOL', formalAcceptance: 'NOT_VERIFIED' } }
  } }
  const gate = createTrustedValidatorExecution({ ...app.options, mode: 'OFFLINE_PROTOCOL', executor })
  const receipt = await gate.run(binding, sha(candidate))
  assert.equal(calls, 1); assert.equal(receipt.mode, 'OFFLINE_PROTOCOL')
  gate.assertCurrent(binding, sha(candidate), receipt)
  assert.throws(() => gate.assertCurrent({ ...binding, runId: 'other-run' }, sha(candidate), receipt), /PRIVATE_RECEIPT/)
})

it('the existing Validator requires its private trusted execution receipt before final Checkpoint', async test => {
  process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
  const initial = 'export function add(a,b) { return a-b }\n'
  const fixtureRunner = "import assert from 'node:assert/strict'; const files=JSON.parse(process.env.MINICODE_CODING_FILES); const add=new Function(files['src/add.mjs'].replace('export ','')+';return add')(); assert.equal(add(2,3),5)\n"
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/add.mjs', initial, fixed: candidate, runner: fixtureRunner } })
  test.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  const pending = (await codingFinalPending(app)).pending!
  const expectedBinding: CodingBinding = { taskId: app.context.run.task_id, runId: app.context.run.run_id,
    domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
    planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
    approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  const fixtureDefinition = await fixture()
  const gate = createTrustedValidatorExecution({ ...fixtureDefinition.options, taskId: expectedBinding.taskId,
    runId: expectedBinding.runId, candidatePath: app.sourcePath })
  const validator = createIndependentCodingValidatorV1({ request: app.v2Host.request, authorization: app.v2Authorization.signed,
    reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
    binding: expectedBinding, testBinding: { ...expectedBinding, stepId: 'B', attemptId: 'coding-attempt-B' },
    integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState, trustedTestExecution: gate,
    acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED', trustedTestDefinitionDigest: sha256Canonical(fixtureDefinition.definition) })
  const artifacts = getSingleStepCodingEvidence(pending.result, app.domain)
  const approved = await validateAndApproveCodingV1(validator, artifacts, () => app.approve(pending.result, pending.checkpointId))
  assert.equal(approved.validation.acceptance, 'VALIDATOR_ACCEPTED', approved.reason)
  assert.equal(approved.validation.acceptanceScope, 'INDEPENDENT_TEST_EXECUTION_REQUIRED')
  assert.equal(approved.validation.trustedTestExecution?.mode, 'LOCAL_PROCESS_TEST_ONLY')
  assert.equal(approved.checkpoint, 'CHECKPOINT_APPROVED')
  assert.throws(() => gate.consume({ ...expectedBinding, stepId: 'B', attemptId: 'coding-attempt-B' },
    sha(candidate), approved.validation.trustedTestExecution!), /RECEIPT_REPLAY/)
  assert.equal((await app.coordinator.run()).status, 'completed')
})

for (const scenario of ['missing source', 'wrong task', 'wrong run', 'missing definition pin', 'wrong definition pin', 'formal source missing'] as const) {
  it(`required independent test execution rejects ${scenario} before Checkpoint`, async test => {
    process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
    const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/add.mjs',
      initial: 'export function add(a,b) { return a-b }\n', fixed: candidate, runner } })
    test.after(() => app.dispose())
    assert.ok(app.v2Host && app.v2Authorization)
    const expectedBinding: CodingBinding = { taskId: app.context.run.task_id, runId: app.context.run.run_id,
      domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest,
      planRevision: app.candidate.planRevision, handoffDigest: app.domain.handoff.contract_digest,
      approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
    const source = await fixture()
    const gate = createTrustedValidatorExecution({ ...source.options,
      taskId: scenario === 'wrong task' ? 'another-task' : expectedBinding.taskId,
      runId: scenario === 'wrong run' ? 'another-run' : expectedBinding.runId })
    const request = scenario === 'formal source missing' ? { ...app.v2Host.request,
      formal: { version: 1 as const, executionMode: 'WINDOWS_NATIVE' as const, taskId: expectedBinding.taskId,
        runId: expectedBinding.runId, attemptId: expectedBinding.attemptId, approvalId: 'formal-probe',
        candidateSha256: sha(candidate), runnerSha256: sha(runner), snapshotSha256: 'a'.repeat(64) } } : app.v2Host.request
    const validator = createIndependentCodingValidatorV1({ request, authorization: app.v2Authorization.signed,
      reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
      binding: expectedBinding, integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState,
      ...(scenario === 'formal source missing' ? {} : { acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED' as const }),
      trustedTestExecution: ['missing source', 'formal source missing'].includes(scenario) ? undefined : gate,
      trustedTestDefinitionDigest: scenario === 'missing definition pin' ? undefined
        : scenario === 'wrong definition pin' ? '0'.repeat(64) : sha256Canonical(source.definition) })
    let approvals = 0
    const denied = await validateAndApproveCodingV1(validator, [], async () => { approvals++; throw new Error('MUST_NOT_APPROVE') })
    assert.equal(denied.validation.acceptance, 'VALIDATOR_REJECTED')
    assert.equal(denied.validation.acceptanceScope, 'INDEPENDENT_TEST_EXECUTION_REQUIRED')
    assert.match(denied.reason, ['missing source', 'formal source missing'].includes(scenario)
      ? /INDEPENDENT_TEST_EXECUTION_REQUIRED/ : /SOURCE_BINDING_REJECTED/)
    assert.equal(denied.checkpoint, 'NOT_CONFIRMED')
    assert.equal(approvals, 0)
    assert.equal(app.coordinator.readCurrent().finalTaskApproved, false)
  })
}

it('required independent source refuses JSON capability and a Windows result scope downgrade', async test => {
  process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/add.mjs',
    initial: 'export function add(a,b) { return a-b }\n', fixed: candidate, runner } })
  test.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  const forged = { run: async () => ({ exitCode: 0 }), assertCurrent() {} }
  assert.throws(() => createIndependentCodingValidatorV1({ request: app.v2Host!.request,
    authorization: app.v2Authorization!.signed, reviewerKeyId: 'offline-coding-v2-reviewer',
    reviewerPublicKey: createPublicKey(app.v2Authorization!.publicKeySpki), binding,
    integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host!.readState,
    acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED', trustedTestExecution: forged as never }), /CAPABILITY_REQUIRED/)
  const snapshot = { acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED', request: { digest: 'a'.repeat(64) },
    binding, authorization: { payload: { authorizationId: 'authorization' } }, artifacts: [] } as never
  const session = createWindowsValidatorSession(snapshot, 'OFFLINE_VALIDATOR_IDENTITY')
  const packet = session.request('OFFLINE_VALIDATOR_IDENTITY')
  assert.throws(() => session.consume('OFFLINE_VALIDATOR_IDENTITY', { binding: packet.binding, validation: {
    protocol: 'minicode-independent-coding-validator-v1', mode: 'OFFLINE_TEST_ONLY',
    acceptance: 'VALIDATOR_ACCEPTED', execution: 'EXECUTION_COMPLETED', test: 'TEST_COMMAND_PASSED',
    reason: 'FIXED_CRITERIA_AND_CURRENT_FILES_VERIFIED', requestDigest: 'a'.repeat(64), authorizationId: 'authorization',
    acceptanceScope: 'LEGACY_EVIDENCE_REVIEW' } }), /RESULT_REJECTED/)
  const claimed = createWindowsValidatorSession(snapshot, 'OFFLINE_VALIDATOR_IDENTITY')
  const claimedPacket = claimed.request('OFFLINE_VALIDATOR_IDENTITY')
  assert.throws(() => claimed.consume('OFFLINE_VALIDATOR_IDENTITY', { binding: claimedPacket.binding, validation: {
    protocol: 'minicode-independent-coding-validator-v1', mode: 'OFFLINE_TEST_ONLY',
    acceptance: 'VALIDATOR_ACCEPTED', execution: 'EXECUTION_COMPLETED', test: 'TEST_COMMAND_PASSED',
    reason: 'FIXED_CRITERIA_AND_CURRENT_FILES_VERIFIED', requestDigest: 'a'.repeat(64), authorizationId: 'authorization',
    acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED', trustedTestExecution: { mode: 'FORMAL', exitCode: 0 } } }),
  /INDEPENDENT_TEST_SOURCE_NOT_ACCEPTED/)
  test.diagnostic('Synthetic receipts only; no Windows identity or formal test execution was established.')
})
