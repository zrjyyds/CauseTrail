import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { describe, it } from 'node:test'
import os from 'node:os'
import path from 'node:path'

import {
  assertS6CanonicalExecutorReady,
  executeExactPidKill,
  executeS6CanonicalRoute,
  RecordingKillExecutor,
  S6_CANONICAL_READINESS,
  validateS6PreKill,
  type S6PreKillContext,
} from '../scripts/reliability/s6-hk05.js'
import {
  assertHistoricalHK05Runner,
  executeS6ProductionGraphShadow,
  invokeHistoricalHK05Runner,
} from '../scripts/reliability/s6-production-bridge.js'
import {
  BenchmarkToolingError,
  classifyScenarioDriverError,
} from '../scripts/reliability/tooling-errors.js'

function validContext(overrides: Partial<S6PreKillContext> = {}): S6PreKillContext {
  const targetPid = process.pid + 1000
  return {
    canonical_intent: true,
    allow_real_hard_kill: true,
    platform: 'win32',
    target_pid: targetPid,
    spawned_pid: targetPid,
    controller_pid: process.pid,
    parent_pid: process.ppid,
    child_exit_code: null,
    run_id: 's6-shadow-run',
    event_run_id: 's6-shadow-run',
    nonce: 's6-shadow-nonce',
    event_nonce: 's6-shadow-nonce',
    process_instance_id: 'process-a-shadow',
    victim_role: 'PROCESS_A',
    event_process_instance_id: 'process-a-shadow',
    process_epoch: 7,
    event_process_epoch: 7,
    fixture_root: 'C:\\temp\\s6-shadow',
    state_root: 'C:\\temp\\s6-shadow\\durable',
    workspace_root: 'C:\\temp\\s6-shadow\\workspace',
    crash_barrier_reached: true,
    writer_gate_owner: { process_instance_id: 'process-a-shadow' },
    direct_child: true,
    victim_child_process_count: 0,
    real_provider_call_count: 0,
    ...overrides,
  }
}

describe('S6 canonical adapter safety and executor bridge', () => {
  it('reports the complete canonical readiness contract', () => {
    assert.doesNotThrow(() => assertS6CanonicalExecutorReady())
    assert.equal(S6_CANONICAL_READINESS.post_kill_successor_route, 'PHASE_9_5_HK05')
    assert.equal(S6_CANONICAL_READINESS.production_exact_pid_executor, true)
    assert.equal(S6_CANONICAL_READINESS.normalized_record_path, true)
  })

  it('keeps noncanonical and unauthorized paths fail-closed before any executor call', async () => {
    const executor = new RecordingKillExecutor()
    assert.deepEqual(validateS6PreKill(validContext({ canonical_intent: false })), { ok: false, reason: 'CANONICAL_INTENT_REQUIRED' })
    assert.deepEqual(validateS6PreKill(validContext({ allow_real_hard_kill: false })), { ok: false, reason: 'REAL_FAULT_DISABLED' })
    await assert.rejects(() => executeExactPidKill(validContext({ canonical_intent: false }), executor), /CANONICAL_INTENT_REQUIRED/)
    assert.equal(executor.invocations.length, 0)
  })

  it('enforces Windows, direct-child, victim-child, provider, barrier, and identity gates', () => {
    const cases: Array<[Partial<S6PreKillContext>, string]> = [
      [{ platform: 'linux' }, 'WINDOWS_REQUIRED'],
      [{ direct_child: false }, 'DIRECT_CHILD_REQUIRED'],
      [{ victim_child_process_count: 1 }, 'VICTIM_CHILD_PROCESS_PRESENT'],
      [{ real_provider_call_count: 1 }, 'REAL_PROVIDER_CALL_DETECTED'],
      [{ crash_barrier_reached: false }, 'CRASH_BARRIER_NOT_REACHED'],
      [{ process_epoch: 7, event_process_epoch: 8 }, 'PROCESS_EPOCH_MISMATCH'],
      [{ spawned_pid: process.pid }, 'PID_SPAWN_MISMATCH'],
    ]
    for (const [override, reason] of cases) {
      assert.deepEqual(validateS6PreKill(validContext(override)), { ok: false, reason })
    }
  })

  it('selects the canonical route, invokes the injected executor exactly once, and preserves the successor seam', async () => {
    const executor = new RecordingKillExecutor()
    let successorCalls = 0
    const route = await executeS6CanonicalRoute({
      context: validContext(),
      executor,
      postKill: async ({ request, kill_result }) => {
        successorCalls += 1
        assert.equal(request.pid, validContext().target_pid)
        assert.equal(kill_result.exit_code, 0)
        return {
          success: true,
          recovery_route: 'PHASE_9_5_HK05_PROCESS_B_RECOVERY',
          evidence: {
            a1: 'INTERRUPTED',
            a2: 'RESUMED',
            workspace: 'RECOVERED',
            side_effect: 'RECONCILED_ALREADY_APPLIED',
          },
        }
      },
    })

    assert.equal(successorCalls, 1)
    assert.equal(route.kill_invocation_count, 1)
    assert.equal(route.normalized.scenario_id, 'S6')
    assert.equal(route.normalized.classification, 'PASS')
    assert.equal(route.normalized.runtime_execution_performed, true)
    assert.equal(route.normalized.post_kill_route, 'PHASE_9_5_HK05_PROCESS_B_RECOVERY')
    assert.equal(executor.invocations.length, 1)
    const invocation = executor.invocations[0]
    assert.ok(invocation)
    assert.equal(invocation.executable, 'taskkill.exe')
    assert.deepEqual(invocation.args, ['/PID', String(validContext().target_pid), '/F'])
    assert.equal(invocation.shell, false)
    assert.equal(invocation.args.includes('/IM'), false)
    assert.equal(invocation.args.includes('/T'), false)
  })

  it('exposes the reusable Phase 9.5.6 controller route without starting it', async () => {
    const harness: unknown = await import('../scripts/run-real-kill-restart-e2e.js')
    assertHistoricalHK05Runner(harness)
    assert.equal(typeof harness.runRealKillRestartScenario, 'function')
  })

  it('constructs the production HK05 graph against the selected Runtime root', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-s6-production-graph-'))
    try {
      const shadow = await executeS6ProductionGraphShadow({
        runtimeWorktree: process.cwd(),
        runRoot: root,
      })
      assert.equal(typeof shadow.graph.runner.runRealKillRestartScenario, 'function')
      assert.equal(shadow.route.normalized.scenario_id, 'S6')
      assert.equal(shadow.route.normalized.classification, 'PASS')
      assert.equal(shadow.executor.invocations.length, 1)
      assert.equal(shadow.historical_result.shadow, true)
      assert.equal(shadow.successor_invocation_count, 1)
      const timing = ['fault_injected', 'recovery_process_start', 'recovery_ready', 'resume_started', 'resume_completed', 'workflow_completed']
        .map(name => shadow.timing_milestones[name])
      assert.ok(timing.every(value => typeof value === 'number'))
      assert.deepEqual(timing, [...timing].sort((left, right) => left - right))
      assert.deepEqual(shadow.executor.invocations[0]?.args, [
        '/PID',
        String(shadow.executor.invocations[0]?.request.pid),
        '/F',
      ])
      assert.equal(shadow.executor.invocations[0]?.executable, 'taskkill.exe')
      assert.equal(shadow.executor.invocations[0]?.shell, false)
      assert.equal(shadow.executor.invocations[0]?.args.includes('/IM'), false)
      assert.equal(shadow.executor.invocations[0]?.args.includes('/T'), false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects a missing production callable as systemic tooling failure', () => {
    assert.throws(() => assertHistoricalHK05Runner({}), error => error instanceof BenchmarkToolingError)
    assert.equal(classifyScenarioDriverError(new BenchmarkToolingError('missing')), 'SYSTEMIC_TOOLING')
    assert.equal(classifyScenarioDriverError(new TypeError('runtime failure')), 'RUNTIME_FAILURE')
  })

  it('converts a production binding TypeError into a systemic tooling error', async () => {
    const runner = {
      runRealKillRestartScenario: async () => {
        throw new TypeError('runner.runRealKillRestartScenario is not a function')
      },
    }
    await assert.rejects(
      () => invokeHistoricalHK05Runner(runner, { output_root: 'C:\\temp\\s6-output', fixture_root: 'C:\\temp\\s6-fixture' }),
      error => error instanceof BenchmarkToolingError && error.code === 'BENCHMARK_TOOLING_SYSTEMIC_ERROR',
    )
  })
})
