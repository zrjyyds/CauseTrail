import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createLocalProcessWorkerIO, type LocalProcessEvent, type LocalProcessScenario } from '../src/multi-agent/trial-local-process.js'
import { createSupervisedTrialTransport } from '../src/multi-agent/trial-worker-supervision.js'
import { runTrialWindowsValidatorGate } from '../src/multi-agent/trial-windows-validator-gate.js'
import type { IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import { createTrialTerminalInteraction } from '../src/multi-agent/trial-terminal-interaction.js'
import { runInteractiveOfflineJointController, runTrustedLiveJointController } from '../src/multi-agent/trial-joint-controller.js'

const sid = 'S-1-5-21-111-222-333-444'
const snapshot = { binding: { taskId: 'process-fixture-task', runId: 'process-fixture-run' }, request: { digest: 'fixture-request' },
  authorization: { payload: { authorizationId: 'fixture-authorization' } }, artifacts: [],
} as unknown as IndependentCodingSnapshot
const validation = { protocol: 'minicode-independent-coding-validator-v1', mode: 'OFFLINE_TEST_ONLY',
  acceptance: 'VALIDATOR_ACCEPTED', execution: 'EXECUTION_COMPLETED', test: 'TEST_COMMAND_PASSED',
  reason: 'FIXED_CRITERIA_AND_CURRENT_FILES_VERIFIED', requestDigest: 'fixture-request', authorizationId: 'fixture-authorization' }

for (const scenario of ['normal', 'nonzero', 'early', 'hang', 'disconnect', 'bad-ready', 'bad-pid', 'replay',
  'fake-exit', 'tree', 'orphan', 'cleanup-failure', 'cancel', 'observation-failure'] as const) {
  it(`real owned local process, NOT independent Validator: ${scenario}`, { timeout: 40000 }, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'controlled-process-v2-'))
    const events: LocalProcessEvent[] = []
    const cancellation = new AbortController()
    const local = await createLocalProcessWorkerIO({ mode: 'LOCAL_PROCESS_TEST_ONLY', tempRoot: root,
      nodePath: process.execPath, expectedFixtureSid: sid, scenario: scenario === 'cancel' ? 'hang' : scenario === 'observation-failure' ? 'normal' : scenario,
      runtimeMs: scenario === 'tree' || scenario === 'orphan' ? 4000 : 700,
      observe(event) {
        events.push(event)
        if (scenario === 'observation-failure' && event.kind === 'WORKER_OBSERVED') throw new Error('TEST_ONLY_OBSERVATION_FAILURE')
        if (scenario === 'cancel' && event.kind === 'APPLICATION_START_ALLOWED') setTimeout(() => cancellation.abort(), 50)
      } })
    const io = { ...local.io, serve: (dispatch: Parameters<typeof local.io.serve>[0], lost: () => void) => local.io.serve(async (body, peer) => {
      const response = await dispatch(body, peer)
      return JSON.parse(body).operation === 'REQUEST' ? JSON.stringify({ ...JSON.parse(response), fixtureValidation: validation }) : response
    }, lost) }
    const transfer = createSupervisedTrialTransport(sid, io)
    const run = runTrialWindowsValidatorGate(snapshot, { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid,
      transport: transfer }, scenario === 'cancel' ? cancellation.signal : undefined)
    let rejected = false
    try { await run } catch { rejected = true }
    try { await local.close() } catch { rejected = true }
    const state = local.readState()
    await writeFile(path.join(root, 'lifecycle.json'), JSON.stringify({ scenario, source: local.source,
      windowsIdentity: local.windowsIdentity, osSuspendedCreation: local.osSuspendedCreation, state, rejected, events }, null, 2))
    assert.equal(rejected, scenario !== 'normal')
    assert.equal(local.source, 'REAL_LOCAL_PROCESS_TEST_ONLY')
    assert.equal(local.windowsIdentity, 'NOT_VERIFIED')
    const created = events.find(event => event.kind === 'OS_PROCESS_CREATED')
    assert.ok(created?.pid && created.ownerPid)
    assert.notEqual(created.pid, process.pid)
    assert.notEqual(created.pid, created.ownerPid)
    assert.equal(events.filter(event => event.kind === 'OWNER_CLOSED').length, 1)
    const cleaned = events.find(event => event.kind === 'OS_CLEANUP_OBSERVED')
    assert.equal(cleaned?.terminated, true)
    assert.deepEqual(cleaned.remaining, [])
    if (scenario === 'normal') {
      assert.equal(state.consumed, true)
      assert.equal(cleaned.forced, false)
      assert.equal(events.find(event => event.kind === 'OS_PROCESS_EXIT')?.exitCode, 0)
      assert.ok(events.findIndex(event => event.kind === 'APPLICATION_READY') < events.findIndex(event => event.kind === 'APPLICATION_START_ALLOWED'))
    }
    if (scenario === 'nonzero') assert.equal(events.find(event => event.kind === 'OS_PROCESS_EXIT')?.exitCode, 7)
    if (scenario === 'bad-pid' || scenario === 'bad-ready' || scenario === 'early') {
      assert.equal(events.some(event => event.kind === 'APPLICATION_START_ALLOWED'), false)
    }
    if (scenario === 'tree' || scenario === 'orphan') {
      const descendant = events.find(event => event.kind === 'DESCENDANT_HANDLE')
      assert.equal(descendant?.parentPid, created.pid)
      assert.ok(descendant?.pid && descendant.startTicks)
      assert.equal(cleaned.forced, true)
      if (scenario === 'orphan') assert.equal(events.find(event => event.kind === 'OS_PROCESS_EXIT')?.cause, 'NATURAL')
    }
    if (scenario === 'cancel') assert.ok(events.some(event => event.kind === 'CANCEL_REQUESTED'))
    if (scenario === 'hang') assert.ok(events.some(event => event.kind === 'RUNTIME_TIMEOUT'))
  })
}

it('local owner accepts no foreign PID, external program, mode or arbitrary scenario', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'controlled-scope-v2-'))
  const base = { mode: 'LOCAL_PROCESS_TEST_ONLY' as const, tempRoot: root, nodePath: process.execPath,
    expectedFixtureSid: sid, observe() {} }
  await assert.rejects(createLocalProcessWorkerIO({ ...base, nodePath: path.join(root, 'other.exe') }), /SCOPE/)
  await assert.rejects(createLocalProcessWorkerIO({ ...base, scenario: 'foreign-pid' as LocalProcessScenario }), /SCOPE/)
  await assert.rejects(createLocalProcessWorkerIO({ ...base, mode: 'LIVE' as 'LOCAL_PROCESS_TEST_ONLY' }), /SCOPE/)
})

it('non-TTY cannot create real terminal interaction or start interactive joint preparation', async () => {
  assert.notEqual(process.stdin.isTTY && process.stdout.isTTY, true)
  assert.throws(() => createTrialTerminalInteraction('UNUSED'), /TRUSTED_TERMINAL/)
  await assert.rejects(runInteractiveOfflineJointController({} as never), /TRUSTED_TERMINAL/)
  assert.throws(() => runTrustedLiveJointController(), /NOT_VERIFIED/)
})
