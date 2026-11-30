import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import type { CommandExecutionResult, CommandExecutor } from '../src/execution/types.js'
import { createTrustedValidatorExecution, inspectValidatorReadOnlyAssets } from '../src/multi-agent/validator-trusted-execution.js'
import { createWindowsValidatorSession } from '../src/multi-agent/windows-independent-validator-session.js'
import { inspectIndependentCodingSnapshotV1 } from '../src/multi-agent/independent-coding-validator-v1.js'
import type { CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const source = 'export const candidate = 1\n'
const binding: CodingBinding = { taskId: 'lease-task', runId: 'lease-run', domainAttemptId: 'domain-a',
  planDigest: 'a'.repeat(64), planRevision: 1, handoffDigest: 'b'.repeat(64), stepId: 'B', attemptId: 'attempt-b', approvalRef: 'approval-a' }
async function setup(hook?: () => void, cleanupStatus: CommandExecutionResult['cleanupStatus'] = 'success') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'validator-lease-'))
  const candidatePath = path.join(root, 'candidate.mjs')
  await writeFile(candidatePath, source, { flag: 'wx' })
  let dispatches = 0
  const executor: CommandExecutor = { backend: 'docker', async execute(request) {
    hook?.(); request.beforeDispatch?.(); dispatches++
    return { backend: 'docker', exitCode: 0, stdout: 'CONTROL_TEST_OK\n', stderr: '',
      stdoutBytes: 16, stderrBytes: 0, stdoutTruncated: false, stderrTruncated: false,
      timedOut: false, durationMs: 1, cleanupStatus, sandbox: {
        profile: 'causetrail-linux-docker-candidate-v1', taskId: request.taskId!, runId: request.runId!,
        imageId: 'sha256:' + 'e'.repeat(64), configurationDigest: 'd'.repeat(64),
        proof: 'OFFLINE_DOCKER_PROTOCOL', formalAcceptance: 'NOT_VERIFIED' } }
  } }
  const runner = "console.log('CONTROL_TEST_OK')"
  const options = { mode: 'OFFLINE_PROTOCOL' as const, taskId: binding.taskId, runId: binding.runId,
    candidatePath, candidateSha256: sha(source), executor, definition: {
      program: process.execPath, programSha256: sha(await readFile(process.execPath)), runner, runnerSha256: sha(runner),
      candidateLogicalPath: 'src/candidate.mjs', dependencies: [], timeoutMs: 2000, maxOutputBytes: 4096,
      expectedStdoutSha256: sha('CONTROL_TEST_OK\n'), expectedStderrSha256: sha('') } }
  return { root, options, dispatches: () => dispatches }
}

it('private execution challenge binds candidate, full attempt, runtime and lease; receipt consumes once', async () => {
  const app = await setup(), gate = createTrustedValidatorExecution(app.options)
  const challenge = gate.prepare(binding, sha(source))
  assert.equal(challenge.runtimeSha256, app.options.definition.programSha256)
  assert.equal(challenge.candidateSha256, sha(source))
  assert.match(challenge.nonce, /^[a-f0-9-]{36}$/)
  assert.throws(() => gate.prepare(binding, sha(source)), /CHALLENGE_REPLAY/)
  const receipt = await gate.run(binding, sha(source))
  assert.equal(receipt.challenge, challenge)
  assert.equal(receipt.executionId, challenge.executionId)
  assert.throws(() => gate.assertCurrent(binding, sha(source), structuredClone(receipt)), /PRIVATE_RECEIPT/)
  assert.throws(() => gate.assertCurrent({ ...binding, attemptId: 'other-attempt' }, sha(source), receipt), /PRIVATE_RECEIPT/)
  gate.consume(binding, sha(source), receipt)
  gate.assertCurrent(binding, sha(source), receipt)
  assert.throws(() => gate.consume(binding, sha(source), receipt), /RECEIPT_REPLAY/)
})

it('GO rechecks expiry and candidate bytes after the challenge, before an executor dispatch', async () => {
  let now = Date.now()
  const app = await setup(() => { now += 100 })
  const gate = createTrustedValidatorExecution({ ...app.options, clock: () => new Date(now), validForMs: 50 })
  gate.prepare(binding, sha(source))
  await assert.rejects(gate.run(binding, sha(source)), /CHALLENGE_EXPIRED/)
  assert.equal(app.dispatches(), 0)
  const changed = await setup()
  const other = createTrustedValidatorExecution(changed.options)
  other.prepare(binding, sha(source))
  await writeFile(changed.options.candidatePath, 'changed')
  await assert.rejects(other.run(binding, sha(source)), /CANDIDATE_BINDING/)
  assert.equal(changed.dispatches(), 0)
})

it('expired receipt and a cancelled challenge cannot become checkpoint authority', async () => {
  let now = Date.now()
  const app = await setup(), gate = createTrustedValidatorExecution({ ...app.options, clock: () => new Date(now), validForMs: 100 })
  const receipt = await gate.run(binding, sha(source)); now += 100
  assert.throws(() => gate.consume(binding, sha(source), receipt), /CHALLENGE_EXPIRED/)
  const controller = new AbortController(), cancelled = createTrustedValidatorExecution({ ...app.options, signal: controller.signal })
  cancelled.prepare(binding, sha(source)); controller.abort(new Error('SYNTHETIC_CANCEL'))
  await assert.rejects(cancelled.run(binding, sha(source)), /SYNTHETIC_CANCEL/)
  assert.equal(app.dispatches(), 1)
})

for (const status of ['failed', 'skipped', 'not_required'] as const) {
  it(`OFFLINE Docker test source rejects cleanup ${status}`, async () => {
    const app = await setup(undefined, status)
    await assert.rejects(createTrustedValidatorExecution(app.options).run(binding, sha(source)),
      status === 'not_required' ? /OFFLINE_SANDBOX_RECEIPT_REQUIRED/ : /TEST_EXECUTION_REJECTED/)
  })
}

it('large fixed assets are read back from installation validator-assets and confer no authority', async () => {
  const app = await setup(), directory = path.join(app.root, 'validator-assets')
  await mkdir(directory)
  const compiler = Buffer.alloc(1048577, 97), compilerPath = path.join(directory, 'compiler.mjs')
  await writeFile(compilerPath, compiler, { flag: 'wx' })
  const manifest = { protocol: 'causetrail-validator-readonly-assets-v1' as const, installationDigest: 'a'.repeat(64),
    directory: 'validator-assets' as const, files: [{ path: 'compiler.mjs', bytes: compiler.length, sha256: sha(compiler) }] }
  const inspected = inspectValidatorReadOnlyAssets(app.root, manifest)
  assert.equal(inspected.source, 'FILE_READBACK_NOT_PROTECTED_AUTHORITY')
  assert.equal(inspected.formalAcceptance, 'NOT_VERIFIED')
  assert.throws(() => inspectValidatorReadOnlyAssets(app.root, { ...manifest,
    files: [{ ...manifest.files[0], sha256: '0'.repeat(64) }] }), /ASSET_READBACK/)
  await link(compilerPath, path.join(directory, 'alias.mjs'))
  assert.throws(() => inspectValidatorReadOnlyAssets(app.root, manifest), /REGULAR_FILE/)
})

it('Windows validator session binds fresh nonce/candidate/tests and expires without accepting JSON authority', () => {
  let now = Date.now()
  const snapshot = { request: { digest: 'a'.repeat(64), expiresAt: new Date(now + 1000).toISOString() },
    binding, policy: { expectedAfterSha256: sha(source) }, trustedTestDefinitionDigest: 'b'.repeat(64), artifacts: [] } as never
  const session = createWindowsValidatorSession(snapshot, 'OFFLINE_SID', { clock: () => new Date(now), validForMs: 100 })
  assert.equal(session.binding.candidateSha256, sha(source))
  assert.equal(session.binding.testDefinitionDigest, 'b'.repeat(64))
  session.request('OFFLINE_SID'); now += 100
  assert.throws(() => session.consume('OFFLINE_SID', {}), /SESSION_EXPIRED/)
})

it('snapshot runtime test source cannot be constructed from serialized JSON', async () => {
  await assert.rejects(inspectIndependentCodingSnapshotV1({} as never,
    { trustedTestExecution: { run() {}, assertCurrent() {}, consume() {}, prepare() {} } as never }), /CAPABILITY_REQUIRED/)
})
