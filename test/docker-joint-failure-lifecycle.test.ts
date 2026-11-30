import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import ts from 'typescript'
import { createTrialFailureEvidence, type TrialControllerEvidenceBinding } from '../src/multi-agent/trial-failure-telemetry.js'

const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const binding = { taskDigest: 'a'.repeat(64), sourceSha256: 'b'.repeat(64), runnerSha256: 'c'.repeat(64) }
const controller: TrialControllerEvidenceBinding = { taskId: 'offline-task', runId: 'offline-run', initialAttemptId: 'offline-run-attempt-A',
  grantId: '7c9a2d4e-8b1f-4c6a-9d3e-5f7081b2c4d6', installationDigest: 'd'.repeat(64), taskGrantDigest: 'e'.repeat(64),
  nodeSha256: 'f'.repeat(64), entrySha256: '0'.repeat(64) }
async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docker-risk-evidence-'))
  return { root, evidence: createTrialFailureEvidence(root, binding, controller) }
}

it('START failure is frozen with uncertain consumption before any cleanup; second failure cannot overwrite T0', async () => {
  const { root, evidence } = await setup()
  evidence.controllerStage('START_REQUESTED')
  const failure = Object.assign(new Error('permission denied synthetic-secret'), { code: 'EACCES', errno: -13, syscall: 'open' })
  const pin = evidence.freezeControllerFailure(failure)!
  evidence.controllerStage('CLEANUP')
  evidence.freezeControllerFailure(new Error('DOCKER_JOINT_CLEANUP_UNCONFIRMED'))
  const bytes = await readFile(path.join(root, 'failure-evidence', pin.file))
  assert.equal(hash(bytes), pin.sha256)
  const record = JSON.parse(bytes.toString('utf8'))
  assert.equal(record.stage, 'START_REQUESTED')
  assert.equal(record.authorization.start, 'ATTEMPTED_CONSUMPTION_UNKNOWN')
  assert.equal(record.authorization.replayAllowed, false)
  assert.equal(record.error.firstUnderlyingError, 'EACCES')
  assert.equal(bytes.includes(Buffer.from('synthetic-secret')), false)
  assert.equal(record.binding.taskId, controller.taskId)
  const report = evidence.finish('NOT_COMPLETED', 'CLI_EXCEPTION')
  assert.equal(report.controllerFirstFailure!.sha256, pin.sha256)
})

it('real EEXIST during run initialization retains START verification and never claims DERIVE consumption', async () => {
  const { root, evidence } = await setup()
  evidence.controllerStage('START_REQUESTED'); evidence.controllerStage('START_VERIFIED'); evidence.controllerStage('RUN_INITIALIZATION')
  await mkdir(path.join(root, 'workspace'))
  let failure: unknown
  try { await mkdir(path.join(root, 'workspace')) } catch (error) { failure = error }
  assert.ok(failure)
  evidence.freezeControllerFailure(failure)
  const saved = JSON.parse(await readFile(path.join(root, 'failure-evidence/controller-first-failure.json'), 'utf8'))
  assert.equal(saved.error.firstUnderlyingError, 'EEXIST')
  assert.equal(saved.authorization.start, 'CONFIRMED_BY_PROTECTED_GETTER')
  assert.equal(saved.authorization.derive, 'NOT_ATTEMPTED_IN_THIS_PROCESS')
})

it('DERIVE timeout keeps consumption unknown and records fixed replay refusal', async () => {
  const { root, evidence } = await setup()
  evidence.controllerStage('START_VERIFIED'); evidence.controllerStage('DERIVE_REQUESTED')
  evidence.freezeControllerFailure(new Error('CONTROLLER_DOCKER_DELEGATION_TIMEOUT'))
  const record = JSON.parse(await readFile(path.join(root, 'failure-evidence/controller-first-failure.json'), 'utf8'))
  assert.equal(record.authorization.derive, 'ATTEMPTED_CONSUMPTION_UNKNOWN')
  assert.equal(record.automaticRetry, false)
  assert.equal(record.formalAcceptance, 'NOT_VERIFIED')
})

it('failure report describes the actual signed request limits rather than historical one-request defaults', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'docker-risk-budget-'))
  const evidence = createTrialFailureEvidence(root, binding, controller, { maxRunTokens: 500000, maxSupervisorRequests: 5,
    maxExecutorRequests: 15, maxOutputTokensPerRequest: 4096, maxAutomaticRetries: 0, maxModelRequestDurationMs: 300000,
    maxRunDurationMs: 3600000, maxToolExecutionDurationMs: 120000, maxValidatorDurationMs: 600000, warningThreshold: 0.8 })
  const record = JSON.parse(await readFile(path.join(root, 'failure-evidence/binding.json'), 'utf8'))
  assert.equal(record.requestLimits.total, 20)
  assert.equal(record.requestLimits.timeoutMs, 300000)
  assert.equal(evidence.finish('NOT_COMPLETED').budget.totalRemaining, 20)
})

it('installed Controller establishes evidence before START and initializes workspace only after protected confirmation', async () => {
  const entry = await readFile('src/multi-agent/docker-joint-controller-entry.ts', 'utf8')
  const block = entry.slice(entry.indexOf('export async function runInstalledDockerJointController'))
  assert.ok(block.indexOf('createTrialFailureEvidence(') < block.indexOf('await claimProtectedDockerJointTaskStart('))
  assert.ok(block.indexOf("controllerStage('START_VERIFIED')") < block.indexOf('await initializeRun('))
  assert.match(block, /observeFailure: evidence\.freezeControllerFailure/)
  const source = await readFile('src/multi-agent/trial-coding-application-session.ts', 'utf8')
  assert.ok(source.indexOf('options.observeFailure?.(error)') < source.indexOf("finishObservation(domain.status"))
})

it('actual application finally preserves primary exception when cleanup also rejects and fails on cleanup alone', async () => {
  const source = await readFile('src/multi-agent/trial-coding-application-session.ts', 'utf8')
  const ast = ts.createSourceFile('session.ts', source, ts.ScriptTarget.Latest, true)
  let finalizer: ts.Block | undefined, helper: ts.FunctionDeclaration | undefined
  const visit = (node: ts.Node) => {
    if (ts.isTryStatement(node) && node.finallyBlock?.getText(ast).includes('await closeTrialApplication(')) finalizer = node.finallyBlock
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'closeTrialApplication') helper = node
    ts.forEachChild(node, visit)
  }
  visit(ast); assert.ok(finalizer); assert.ok(helper)
  const body = ts.transpileModule(`${helper.getText(ast)}
  async function inject(firstFailure, cancelExecution, finishObservation) {
    const domain={status:'FAILED'}, dockerJoint=true, host={close(){}};
    try { if(firstFailure) throw firstFailure; return 'returned'; } finally ${finalizer.getText(ast)}
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const run = new Function(body + '; return inject;')() as (first: unknown, close: () => Promise<void>, observe: () => void) => Promise<unknown>
  const primary = new Error('VALIDATOR_TEST_FAILED'), cleanup = new Error('DOCKER_JOINT_CLEANUP_UNCONFIRMED'), events: string[] = []
  await assert.rejects(run(primary, async () => { events.push('cleanup'); throw cleanup }, () => events.push('capture')), error => {
    assert.ok(error instanceof AggregateError); assert.equal(error.errors[0], primary); assert.equal(error.errors[1], cleanup); return true
  })
  assert.deepEqual(events, ['capture', 'cleanup'])
  await assert.rejects(run(undefined, async () => { throw cleanup }, () => {}), error => error === cleanup)
})

it('actual installed Controller attempts close even when its cleanup journal fails', async () => {
  const source = await readFile('src/multi-agent/docker-joint-controller-entry.ts', 'utf8')
  const start = source.indexOf("  try { evidence.controllerStage('CLEANUP') }")
  const freeze = source.indexOf('    if (firstError) evidence.freezeControllerFailure(firstError)', start)
  const end = source.lastIndexOf('  try {', freeze)
  assert.ok(start > 0 && end > start)
  const body = ts.transpileModule(`async function inject(firstError, evidence, execution) {
    ${source.slice(start, end)}
    if (firstError) throw firstError;
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const run = new Function(body + '; return inject;')() as (first: unknown, evidence: { controllerStage(): void }, execution: { close(): Promise<void> }) => Promise<void>
  const primary = new Error('VALIDATOR_TEST_FAILED'), journal = new Error('EIO'), cleanup = new Error('DOCKER_JOINT_CLEANUP_UNCONFIRMED')
  let closed = 0
  await assert.rejects(run(primary, { controllerStage() { throw journal } }, { async close() { closed++; throw cleanup } }), error => {
    assert.ok(error instanceof AggregateError)
    assert.ok(error.errors[0] instanceof AggregateError)
    assert.equal(error.errors[0].errors[0], primary)
    assert.equal(error.errors[0].errors[1], journal)
    assert.equal(error.errors[1], cleanup)
    return true
  })
  assert.equal(closed, 1)
})
