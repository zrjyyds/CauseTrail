import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import path from 'node:path'

import {
  buildExactHardKillPlan,
  makeS0Record,
  PreHardeningEvaluationAdapter,
} from '../scripts/reliability/adapters.js'
import { ContractFaultInjector } from '../scripts/reliability/fault-injector.js'
import {
  calculateEvidenceCompleteness,
  countManualInterventions,
  decomposeTiming,
  failureAttributable,
  isRecoveryCorrect,
  percentile,
} from '../scripts/reliability/metrics.js'
import { validateBenchmarkRunRecord } from '../scripts/reliability/schema.js'
import { loadManifest, validateManifest } from '../scripts/reliability/manifest.js'
import {
  assertSafeBenchmarkPath,
  verifyWorktreeClean,
} from '../scripts/reliability/worktree.js'
import type { BenchmarkManifest } from '../scripts/reliability/benchmark-types.js'

const repoRoot = path.resolve(process.cwd())

async function manifest(): Promise<BenchmarkManifest> {
  const loaded = await loadManifest(path.join(repoRoot, 'benchmarks', 'reliability', 'benchmark-v1.manifest.json'))
  return loaded.manifest
}

describe('BENCHMARK_V1 manifest', () => {
  it('validates exact variants, scenarios, repetitions and evidence denominator', async () => {
    const loaded = await loadManifest(path.join(repoRoot, 'benchmarks', 'reliability', 'benchmark-v1.manifest.json'))
    assert.deepEqual(validateManifest(loaded.manifest), [])
    assert.equal(loaded.manifest.variants[0]!.commit.length, 40)
    assert.equal(loaded.manifest.scenarios.length, 9)
    assert.equal(loaded.manifest.repetitions.S6, 5)
    assert.equal(loaded.manifest.repetitions.S0, 10)
    assert.equal(loaded.manifest.required_recovery_evidence_fields.length, 11)
    assert.match(loaded.digest, /^sha256:[0-9a-f]{64}$/)
    assert.equal(loaded.manifest.workload.initial_digest, 'sha256:5c62e091b8c0565f1bafad0dad5934276143ae2ccef7a5381e8ada5b1a8d26d2')
    assert.equal(loaded.manifest.workload.expected_digest, 'sha256:4ae81572f06e1b88fd5ced7a1a000945432e83e1551e6f721ee9c00b8cc33260')
  })
})

describe('benchmark metrics', () => {
  it('freezes evidence completeness to the required field denominator', () => {
    assert.equal(calculateEvidenceCompleteness({ a: 1, b: 'ok', c: null }, ['a', 'b', 'c', 'd']), 0.5)
    assert.equal(calculateEvidenceCompleteness({}, []), 1)
  })

  it('handles N/A side-effect attribution and manual intervention events', () => {
    const complete = {
      fault_stage: 'stage',
      component: 'writer-gate',
      attempt: 'A1',
      process: 'A',
      reason_code: 'CRASH',
      side_effect: 'O1',
    }
    assert.equal(failureAttributable({ evidence: complete, sideEffectApplicable: true }), true)
    assert.equal(failureAttributable({ evidence: { ...complete, side_effect: undefined }, sideEffectApplicable: false }), true)
    assert.equal(countManualInterventions([{ type: 'controller_observed' }, { type: 'manual_lock_delete' }, { manual: true }]), 2)
  })

  it('decomposes recovery timing and suppresses small-sample p95', () => {
    const timing = decomposeTiming({
      fault_injected: 10,
      recovery_process_start: 20,
      ownership_recovered: 30,
      components_recovered: 45,
      resume_started: 50,
      resume_completed: 65,
      workflow_completed: 70,
    }, 100)
    assert.equal(timing.restart_latency_ms, 10)
    assert.equal(timing.ownership_recovery_latency_ms, 10)
    assert.equal(timing.component_recovery_latency_ms, 15)
    assert.equal(timing.resume_latency_ms, 15)
    assert.equal(timing.total_recovery_latency_ms, 60)
    assert.equal(percentile([1, 2, 3], 0.95), null)
    assert.ok(Math.abs(percentile(Array.from({ length: 10 }, (_, index) => index + 1), 0.95)! - 9.55) < 0.001)
  })

  it('requires the full recovery correctness contract', () => {
    const valid = isRecoveryCorrect({
      finalStateCorrect: true,
      attemptLineageValid: true,
      ownershipFenceValid: true,
      workspaceValid: true,
      duplicateEffectCount: 0,
      completionEvidenceValid: true,
      manualInterventionCount: 0,
    })
    assert.equal(valid, true)
    assert.equal(isRecoveryCorrect({
      finalStateCorrect: true,
      attemptLineageValid: true,
      duplicateEffectCount: 1,
      manualInterventionCount: 0,
    }), false)
  })
})

describe('benchmark safety and classification', () => {
  it('requires explicit Windows exact-PID hard-kill authorization', () => {
    assert.throws(() => buildExactHardKillPlan({ pid: 1234, allowRealHardKill: false, platform: 'win32' }), /REAL_FAULT_DISABLED/)
    const plan = buildExactHardKillPlan({ pid: 1234, allowRealHardKill: true, platform: 'win32' })
    assert.deepEqual(plan, { command: 'taskkill.exe', args: ['/PID', '1234', '/F'], shell: false })
    assert.equal(plan.args.includes('/IM'), false)
    assert.equal(plan.args.includes('/T'), false)
  })

  it('distinguishes unsupported capability from a runtime failure record', async () => {
    const loaded = await manifest()
    const adapter = new PreHardeningEvaluationAdapter(repoRoot, loaded, repoRoot)
    assert.equal(adapter.classifyCapability('S1'), 'UNSUPPORTED')
    const record = makeS0Record({
      manifest: loaded,
      adapter,
      observation: {
        run_id: 'smoke-test',
        output_directory: 'C:\\temp\\evidence',
        target_content: 'Q',
        target_digest: loaded.workload.expected_digest,
        expected_digest: loaded.workload.expected_digest,
        task_success: true,
        final_state_correct: true,
        event_count: 2,
        timing: { run_start: 0, workload_start: 1, run_end: 2, total_latency_ms: 2 },
        child_process_count: 0,
        real_provider_calls: 0,
      },
      replicateIndex: 1,
      seed: 'seed-000',
      evidenceDirectory: 'C:\\temp\\evidence',
    })
    assert.equal(record.result_classification, 'PASS')
    assert.equal(record.canonical_benchmark_run, false)
    assert.equal(record.purpose, 'IMPLEMENTATION_SMOKE')
  })

  it('protects worktree cleanup paths and leaves a clean exact-commit worktree observable', async () => {
    const tempRoot = path.join(repoRoot, '.benchmark-temp-test')
    assert.throws(() => assertSafeBenchmarkPath(repoRoot, tempRoot, repoRoot, path.join(repoRoot, 'outputs')), /outside the benchmark temp root/)
    assert.throws(() => assertSafeBenchmarkPath(path.parse(repoRoot).root, tempRoot, repoRoot, path.join(repoRoot, 'outputs')), /outside the benchmark temp root/)
    assert.equal(typeof verifyWorktreeClean, 'function')
  })

  it('keeps fault injection separate from recovery authority', async () => {
    const injector = new ContractFaultInjector({
      S0: { scenario_id: 'S0', fault_class: 'NONE', fault_stage: null, real_hard_kill: false, safety_requirements: [] },
      S1: { scenario_id: 'S1', fault_class: 'GRACEFUL_INTERRUPTION', fault_stage: 'QUIESCING', real_hard_kill: false, safety_requirements: [] },
      S2: { scenario_id: 'S2', fault_class: 'PROCESS_INTERRUPTION', fault_stage: 'ACTIVE_ATTEMPT', real_hard_kill: false, safety_requirements: [] },
      S3: { scenario_id: 'S3', fault_class: 'WORKSPACE_DRIFT', fault_stage: 'WORKSPACE_VALIDATION', real_hard_kill: false, safety_requirements: [] },
      S4: { scenario_id: 'S4', fault_class: 'SIDEEFFECT_AMBIGUITY', fault_stage: 'AFTER_WRITE_BEFORE_COMPLETION', real_hard_kill: false, safety_requirements: [] },
      S5: { scenario_id: 'S5', fault_class: 'STALE_OWNER', fault_stage: 'WRITER_GATE_HELD', real_hard_kill: false, safety_requirements: [] },
      S6: { scenario_id: 'S6', fault_class: 'REAL_OS_HARD_KILL', fault_stage: 'AFTER_EXACT_WRITE_BEFORE_COMPLETION', real_hard_kill: true, safety_requirements: ['win32'] },
      S7: { scenario_id: 'S7', fault_class: 'INVALID_RESUME', fault_stage: 'RESUME_BOUNDARY', real_hard_kill: false, safety_requirements: [] },
      S8: { scenario_id: 'S8', fault_class: 'STALE_FENCE', fault_stage: 'POST_SUCCESSOR_FENCE', real_hard_kill: false, safety_requirements: [] },
    })
    const dry = await injector.inject({ scenarioId: 'S6', execute: false })
    assert.equal(dry.executed, false)
    assert.equal(dry.recovery_authority_used, false)
    await assert.rejects(() => injector.inject({ scenarioId: 'S6', execute: true, pid: 1234, platform: 'win32' }), /REAL_FAULT_DISABLED/)
  })

  it('validates the runtime result schema and rejects canonical smoke records', async () => {
    const loaded = await manifest()
    const adapter = new PreHardeningEvaluationAdapter(repoRoot, loaded, repoRoot)
    const record = makeS0Record({
      manifest: loaded,
      adapter,
      observation: {
        run_id: 'schema-test',
        output_directory: 'C:\\temp\\schema',
        target_content: 'Q',
        target_digest: loaded.workload.expected_digest,
        expected_digest: loaded.workload.expected_digest,
        task_success: true,
        final_state_correct: true,
        event_count: 1,
        timing: { run_start: 0, workload_start: 1, run_end: 2, total_latency_ms: 2 },
        child_process_count: 0,
        real_provider_calls: 0,
      },
      replicateIndex: 1,
      seed: 'seed-000',
      evidenceDirectory: 'C:\\temp\\schema',
    })
    assert.deepEqual(validateBenchmarkRunRecord(record, loaded), [])
    assert.notDeepEqual(validateBenchmarkRunRecord({ ...record, canonical_benchmark_run: true }, loaded), [])
  })
})
