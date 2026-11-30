import assert from 'node:assert/strict'
import { it } from 'node:test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { assertTrustedCandidateExecution, bindTrustedCandidateApplication, candidateExecutionReceipt, createTrustedCandidateExecution,
  type CandidateExecutionLaunch } from '../src/multi-agent/trusted-candidate-execution.js'
import type { CommandExecutionRequest } from '../src/execution/types.js'
import { offlineCandidateExecution } from './trusted-candidate-execution-fixture.js'

const binding = { taskId: 't2-task', runId: 't2-run', domainAttemptId: 'domain', planDigest: 'plan', planRevision: 1,
  handoffDigest: 'handoff', stepId: 'B', attemptId: 'attempt-B', approvalRef: 'approval' }
const request = (): CommandExecutionRequest => ({ command: process.execPath, args: ['--eval', 'fixed'], workingDirectory: process.cwd(),
  environment: { MINICODE_CODING_FILES: '{"data/source.mjs":"fixed"}' }, timeoutMs: 1000, maxOutputBytes: 4096,
  beforeDispatch: () => undefined })

it('requires an issuer-branded trusted adapter, not a JSON or structural substitute', () => {
  for (const value of [undefined, {}, { bind: () => undefined }]) assert.throws(() => assertTrustedCandidateExecution(value), /ADAPTER_REQUIRED/)
})

it('native proof cannot launch without a current authority-owned application', async () => {
  let launches = 0
  const adapter = createTrustedCandidateExecution({ program: process.execPath,
    programSha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'), workspaceRoot: process.cwd(),
    expectedSid: 'S-1-5-21-1-2-3-1036', forbiddenSids: [], proof: 'WINDOWS_EXTERNAL_TOKEN',
    launch: async () => { launches++; throw new Error('MUST_NOT_LAUNCH') } })
  assert.throws(() => bindTrustedCandidateApplication(adapter, {} as never, {} as never), /APPLICATION_CAPABILITY_REQUIRED/)
  await assert.rejects(adapter.bind(binding).execute(request()), /APPROVED_APPLICATION_REQUIRED/)
  assert.equal(launches, 0)
})

it('binds external observation to exact dispatch and copies no Controller callbacks or capabilities', async () => {
  const fixture = offlineCandidateExecution(process.cwd())
  const executor = fixture.adapter.bind(binding)
  const result = await executor.execute(request())
  const receipt = candidateExecutionReceipt(result)!
  assert.equal(receipt.proof, 'OFFLINE_MOCK')
  assert.equal(receipt.pid, 4242)
  assert.equal(receipt.cleanup, 'CONFIRMED')
  assert.equal(receipt.requestDigest, fixture.dispatches[0].requestDigest)
  assert.deepEqual(fixture.dispatches[0].binding, binding)
  assert.equal('beforeDispatch' in fixture.dispatches[0], false)
  assert.equal('trace' in fixture.dispatches[0], false)
  assert.equal('credentials' in fixture.dispatches[0], false)
  assert.equal(Object.isFrozen(fixture.dispatches[0].environment), true)
  assert.equal(candidateExecutionReceipt({ ...result }), undefined)
  assert.deepEqual(fixture.state, { starts: 1, cleanups: 1, confirmations: 1 })
  await assert.rejects(executor.execute(request()), /REPLAY_REJECTED/)
})

const identityAttacks: Record<string, (launch: CandidateExecutionLaunch) => CandidateExecutionLaunch> = {
  sid: launch => ({ ...launch, observation: { ...launch.observation, sid: 'S-1-5-21-1-2-3-1033' } }),
  elevation: launch => ({ ...launch, observation: { ...launch.observation, elevated: true } }),
  proof: launch => ({ ...launch, observation: { ...launch.observation, proof: 'WINDOWS_EXTERNAL_TOKEN' } }),
  digest: launch => ({ ...launch, observation: { ...launch.observation, requestDigest: 'wrong' } }),
  binding: launch => ({ ...launch, observation: { ...launch.observation, bindingDigest: 'wrong' } }),
  assets: launch => ({ ...launch, observation: { ...launch.observation, assetsVerified: false } }),
  pid: launch => ({ ...launch, process: { ...launch.process, token: { ...launch.process.token, pid: 999 } } }),
}
for (const [name, configure] of Object.entries(identityAttacks)) it('rejects before START: ' + name, async () => {
  const fixture = offlineCandidateExecution(process.cwd(), configure)
  await assert.rejects(fixture.adapter.bind(binding).execute(request()), /EXTERNAL_IDENTITY_OR_ASSET_REJECTED/)
  assert.equal(fixture.state.starts, 0)
  assert.equal(fixture.state.cleanups, 1)
})

for (const change of ['program', 'cwd', 'shell', 'lease'] as const) it('rejects dispatch configuration: ' + change, async () => {
  const fixture = offlineCandidateExecution(process.cwd()), input = request()
  if (change === 'program') input.command = 'untrusted.exe'
  if (change === 'cwd') input.workingDirectory = 'other'
  if (change === 'shell') input.useShell = true
  if (change === 'lease') input.beforeDispatch = () => { throw new Error('LEASE_EXPIRED') }
  await assert.rejects(fixture.adapter.bind(binding).execute(input), /REJECTED|LEASE_EXPIRED/)
  assert.equal(fixture.dispatches.length, 0)
})

it('rechecks the lease after external observation and before START', async () => {
  const fixture = offlineCandidateExecution(process.cwd()), input = request()
  let checks = 0
  input.beforeDispatch = () => { if (++checks === 2) throw new Error('LEASE_EXPIRED_BEFORE_START') }
  await assert.rejects(fixture.adapter.bind(binding).execute(input), /LEASE_EXPIRED_BEFORE_START/)
  assert.equal(fixture.state.starts, 0)
  assert.equal(fixture.state.cleanups, 1)
})

it('rejects a wrong Node digest and reserved candidate identity without launching', async () => {
  const options = { program: process.execPath, programSha256: 'wrong', workspaceRoot: process.cwd(),
    expectedSid: 'S-1-5-21-1-2-3-9999', forbiddenSids: [] as string[], proof: 'OFFLINE_MOCK' as const,
    launch: async (): Promise<CandidateExecutionLaunch> => { throw new Error('MUST_NOT_LAUNCH') } }
  await assert.rejects(createTrustedCandidateExecution(options).bind(binding).execute(request()), /ASSET_OR_REQUEST_REJECTED/)
  assert.throws(() => createTrustedCandidateExecution({ ...options, forbiddenSids: [options.expectedSid] }), /SID_REJECTED/)
  assert.equal(createHash('sha256').update(readFileSync(process.execPath)).digest('hex').length, 64)
})

for (const fault of ['timeout', 'missing-result', 'abnormal-exit', 'cleanup', 'handles', 'descendants'] as const) {
  it('fails closed and attempts cleanup: ' + fault, async () => {
    const fixture = offlineCandidateExecution(process.cwd(), launch => {
      if (fault === 'timeout') return { ...launch, process: { ...launch.process, start: () => new Promise(() => undefined) } }
      if (fault === 'missing-result') return { ...launch, result: new Promise(() => undefined) }
      if (fault === 'abnormal-exit') return { ...launch, process: { ...launch.process,
        exited: Promise.resolve({ pid: 4242, exitCode: null, terminated: true, cause: 'NATURAL' }) } }
      if (fault === 'cleanup') return { ...launch, process: { ...launch.process,
        cleanup: async () => { fixture.state.cleanups++; return { pid: 4242, terminated: true, forced: true } } } }
      return { ...launch, confirmCleanup: async () => ({ handlesClosed: fault !== 'handles', descendantsRemaining: fault === 'descendants' ? 1 : 0 }) }
    })
    await assert.rejects(fixture.adapter.bind(binding).execute({ ...request(), timeoutMs: 30 }), /TIMEOUT|REJECTED/)
    assert.equal(fixture.state.cleanups, 1)
  })
}

it('cancels an active execution and cleans up without a successful receipt', async () => {
  const controller = new AbortController()
  const fixture = offlineCandidateExecution(process.cwd(), launch => ({ ...launch, process: { ...launch.process,
    start: async () => { controller.abort(); await new Promise(() => undefined) } } }), controller.signal)
  await assert.rejects(fixture.adapter.bind(binding).execute(request()), /CANCELLED/)
  assert.equal(fixture.state.cleanups, 1)
})

it('keeps a nonzero natural exit as a nonzero result, never a successful test', async () => {
  const fixture = offlineCandidateExecution(process.cwd(), launch => ({ ...launch,
    result: launch.result.then(result => ({ ...result, exitCode: 7 })), process: { ...launch.process,
      exited: Promise.resolve({ pid: 4242, exitCode: 7, terminated: true, cause: 'NATURAL' }) } }))
  const result = await fixture.adapter.bind(binding).execute(request())
  assert.equal(result.exitCode, 7)
  assert.equal(candidateExecutionReceipt(result)?.exitCode, 7)
})
