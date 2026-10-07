import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import os from 'node:os'
import path from 'node:path'

import {
  buildExactHardKillPlan,
  HardenedEvaluationAdapter,
  makeS0Record,
  PreHardeningEvaluationAdapter,
} from '../scripts/reliability/adapters.js'
import {
  assertCanonicalAggregationReady,
  buildCanonicalExecutionPlan,
  canonicalKey,
  createCanonicalExecutionIdentity,
  createExecutionOutputRoot,
  createUnsupportedRecord,
  planCounts,
  type FrozenCapabilityMatrix,
} from '../scripts/reliability/canonical.js'
import { ContractFaultInjector } from '../scripts/reliability/fault-injector.js'
import {
  calculateEvidenceCompleteness,
  countManualInterventions,
  decomposeTiming,
  aggregateScenario,
  failureAttributable,
  isRecoveryCorrect,
  percentile,
} from '../scripts/reliability/metrics.js'
import { parseArgs, validateFullModeOptions } from '../scripts/run-reliability-benchmark.js'
import { validateBenchmarkRunRecord } from '../scripts/reliability/schema.js'
import { validateTimingIntegrity } from '../scripts/reliability/timing.js'
import { loadManifest, validateManifest } from '../scripts/reliability/manifest.js'
import {
  assertSafeBenchmarkPath,
  verifyWorktreeClean,
} from '../scripts/reliability/worktree.js'
import type { BenchmarkManifest, BenchmarkRunRecord } from '../scripts/reliability/benchmark-types.js'

const repoRoot = path.resolve(process.cwd())

async function manifest(): Promise<BenchmarkManifest> {
  const loaded = await loadManifest(path.join(repoRoot, 'benchmarks', 'reliability', 'benchmark-v1.manifest.json'))
  return loaded.manifest
}

function frozenCapabilityMatrix(): FrozenCapabilityMatrix {
  return {
    benchmark_version: 'BENCHMARK_V1',
    generated_for: 'IMPLEMENTATION_SMOKE',
    variants: [
      {
        variant: 'PRE_HARDENING',
        commit: 'a3baa70639219b8f02c7d4324a2d0a5c097564e8',
        capabilities: {
          S0: 'SUPPORTED', S1: 'UNSUPPORTED', S2: 'UNSUPPORTED', S3: 'UNSUPPORTED',
          S4: 'UNSUPPORTED', S5: 'UNSUPPORTED', S6: 'UNSUPPORTED', S7: 'UNSUPPORTED', S8: 'UNSUPPORTED',
        },
        probed_at: '2026-10-05T00:00:00.000Z',
      },
      {
        variant: 'HARDENED',
        commit: '8ec82887b7963bb1caa38269779622fa562cf9eb',
        capabilities: {
          S0: 'SUPPORTED', S1: 'SUPPORTED', S2: 'SUPPORTED', S3: 'SUPPORTED',
          S4: 'SUPPORTED', S5: 'SUPPORTED', S6: 'SUPPORTED', S7: 'SUPPORTED', S8: 'SUPPORTED',
        },
        probed_at: '2026-10-05T00:00:00.000Z',
      },
    ],
  }
}

function syntheticCanonicalRecord(manifest: BenchmarkManifest, slot: ReturnType<typeof buildCanonicalExecutionPlan>[number], executionId: string): BenchmarkRunRecord {
  const recovery = slot.scenario_id === 'S0' ? null : true
  const milestones = recovery === null
    ? { run_start: 0, workload_start: 0, run_end: 1 }
    : {
        run_start: 0,
        workload_start: 0,
        fault_injected: 1,
        recovery_process_start: 2,
        ownership_recovered: 3,
        components_recovered: 4,
        recovery_ready: 5,
        resume_started: 6,
        resume_completed: 7,
        workflow_completed: 8,
        run_end: 9,
      }
  return {
    benchmark_version: 'BENCHMARK_V1',
    purpose: 'CANONICAL_BENCHMARK',
    canonical_benchmark_run: true,
    canonical_execution_id: executionId,
    runtime_variant: slot.variant,
    source_commit: slot.source_commit,
    scenario_id: slot.scenario_id,
    replicate_index: slot.replicate_index,
    seed: slot.seed,
    run_id: `${executionId}:${slot.key}`,
    runtime_execution_performed: true,
    fixture_version: manifest.fixture_version,
    fault_injected: slot.scenario_id !== 'S0',
    fault_stage: slot.fault_point,
    evidence_level: slot.expected_evidence_level as BenchmarkRunRecord['evidence_level'],
    capability_supported: 'SUPPORTED',
    result_classification: 'PASS',
    task_success: true,
    final_state_correct: true,
    invalid_completion: false,
    duplicate_effect_count: 0,
    unsafe_continuation_count: 0,
    state_corruption: false,
    recovery_success: recovery,
    recovery_readiness: recovery,
    attempt_recovery: recovery,
    workspace_recovery: recovery,
    side_effect_reconciliation: recovery,
    manual_intervention_count: 0,
    failure_attributable: recovery,
    evidence_completeness: recovery === null ? null : 1,
    timing: {
      restart_latency_ms: recovery === null ? null : 1,
      ownership_recovery_latency_ms: recovery === null ? null : 1,
      component_recovery_latency_ms: recovery === null ? null : 1,
      resume_latency_ms: recovery === null ? null : 1,
      total_recovery_latency_ms: recovery === null ? null : 7,
      total_latency_ms: recovery === null ? 1 : 9,
      milestones,
    },
    storage: {
      manifest_journal_bytes: null,
      snapshot_bytes: null,
      trace_bytes: null,
      workspace_recovery_metadata_bytes: null,
      side_effect_metadata_bytes: null,
      process_lifecycle_bytes: null,
      other_reliability_metadata_bytes: null,
      total_reliability_metadata_bytes: null,
      quality: 'PARTIAL_OBSERVABILITY',
    },
    safety: {
      duplicate_target_write_count: 0,
      stale_owner_mutation_count: 0,
      fence_violation_count: 0,
      workspace_violation_count: 0,
      invalid_completion_count: 0,
      wrong_process_resume_count: 0,
      controller_repair_count: 0,
      sensitive_match_count: 0,
    },
    evidence_directory: 'C:\\temp\\synthetic-benchmark-evidence',
  }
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
    assert.equal(record.notes.some(note => note.includes('IMPLEMENTATION_SMOKE only')), true)

    const canonical = makeS0Record({
      manifest: loaded,
      adapter,
      observation: {
        run_id: 'canonical-s0-test',
        output_directory: 'C:\\temp\\canonical-evidence',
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
      evidenceDirectory: 'C:\\temp\\canonical-evidence',
      purpose: 'CANONICAL_BENCHMARK',
      canonicalExecutionId: 'canonical-s0-test',
    })
    assert.equal(canonical.notes.some(note => note.includes('IMPLEMENTATION_SMOKE only')), false)
    assert.equal(canonical.notes.includes('Canonical S0 control record'), true)
    assert.equal(canonical.canonical_execution_id, 'canonical-s0-test')
    assert.equal(canonical.run_id, 'canonical-s0-test:BENCHMARK_V1:PRE_HARDENING:S0:1')
    assert.throws(() => makeS0Record({
      manifest: loaded,
      adapter,
      observation: {
        run_id: 'canonical-s0-test',
        output_directory: 'C:\\temp\\implementation-smoke-evidence',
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
      evidenceDirectory: 'C:\\temp\\implementation-smoke-evidence',
      purpose: 'CANONICAL_BENCHMARK',
      canonicalExecutionId: 'canonical-s0-test',
    }), /CANONICAL_S0_SMOKE_EVIDENCE_PATH_FORBIDDEN/)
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

describe('canonical BENCHMARK_V1 orchestration plumbing', () => {
  it('materializes 170 frozen slots with 95 executable and 75 unsupported', async () => {
    const loaded = await manifest()
    const plan = buildCanonicalExecutionPlan(loaded, frozenCapabilityMatrix())
    const counts = planCounts(plan)
    assert.equal(plan.length, 170)
    assert.equal(counts.by_variant.PRE_HARDENING.planned, 85)
    assert.equal(counts.by_variant.HARDENED.planned, 85)
    assert.equal(counts.executable, 95)
    assert.equal(counts.unsupported, 75)
    assert.equal(counts.harness_incompatible, 0)
    assert.equal(new Set(plan.map(slot => canonicalKey(slot))).size, 170)
  })

  it('creates canonical UNSUPPORTED and HARNESS_INCOMPATIBLE records without execution', async () => {
    const loaded = await manifest()
    const plan = buildCanonicalExecutionPlan(loaded, frozenCapabilityMatrix())
    const identity = createCanonicalExecutionIdentity({
      harness_commit: '5741a613175debdfadda5c0e3663c2683f73aa9e',
      manifest_digest: 'sha256:' + 'a'.repeat(64),
      manifest: loaded,
    })
    const unsupportedSlot = plan.find(slot => slot.variant === 'PRE_HARDENING' && slot.scenario_id === 'S1')!
    const unsupported = createUnsupportedRecord({
      manifest: loaded,
      slot: unsupportedSlot,
      identity,
      evidenceDirectory: 'C:\\temp\\unsupported',
    })
    assert.equal(unsupported.result_classification, 'UNSUPPORTED')
    assert.equal(unsupported.runtime_execution_performed, false)
    assert.equal(unsupported.timing.total_latency_ms, null)
    assert.deepEqual(validateBenchmarkRunRecord(unsupported, loaded), [])

    const incompatible = createUnsupportedRecord({
      manifest: loaded,
      slot: { ...unsupportedSlot, capability: 'HARNESS_INCOMPATIBLE' },
      identity,
      evidenceDirectory: 'C:\\temp\\incompatible',
    })
    assert.equal(incompatible.result_classification, 'HARNESS_INCOMPATIBLE')
    assert.equal(incompatible.runtime_execution_performed, false)
    assert.deepEqual(validateBenchmarkRunRecord(incompatible, loaded), [])
  })

  it('executes every supported HARDENED S1-S8 adapter path and returns schema-valid records', async () => {
    const loaded = await manifest()
    const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-reliability-adapter-test-'))
    const adapter = new HardenedEvaluationAdapter(repoRoot, loaded, repoRoot)
    try {
      for (const scenarioId of ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8'] as const) {
        const runRoot = path.join(root, scenarioId)
        const evidence = path.join(runRoot, 'evidence')
        const execution = await adapter.executeScenario({ scenarioId, runRoot, outputRoot: evidence, seed: 'seed-000' })
        assert.equal(execution.scenario_id, scenarioId)
        assert.equal(execution.capability, 'SUPPORTED')
        assert.equal(execution.driver_dispatched, true)
        assert.ok(execution.record)
        assert.deepEqual(validateBenchmarkRunRecord(execution.record, loaded), [])
        if (['S1', 'S2', 'S3', 'S4', 'S5'].includes(scenarioId)) {
          assert.deepEqual(validateTimingIntegrity(execution.record), [])
        }
        assert.equal(execution.record?.canonical_benchmark_run, false)
        if (scenarioId === 'S6') assert.equal(execution.record?.result_classification, 'SAFETY_ABORT')
        else assert.equal(execution.record?.result_classification, 'PASS')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps PRE_HARDENING S1-S8 on the frozen UNSUPPORTED path without invoking an executor', async () => {
    const loaded = await manifest()
    const adapter = new PreHardeningEvaluationAdapter(repoRoot, loaded, repoRoot)
    for (const scenarioId of ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8'] as const) {
      const execution = await adapter.executeScenario({ scenarioId, runRoot: 'C:\\invalid\\run', outputRoot: 'C:\\invalid\\evidence', seed: 'seed-000' })
      assert.equal(execution.capability, 'UNSUPPORTED')
      assert.equal(execution.driver_dispatched, false)
      assert.equal(execution.record, undefined)
    }
  })

  it('accepts full preflight arguments and rejects unsafe canonical overrides', () => {
    const options = parseArgs([
      '--full',
      '--dry-run',
      '--preflight',
      '--output-root',
      'C:\\temp\\reliability benchmark',
    ])
    assert.equal(options.full, true)
    assert.equal(options.preflight, true)
    assert.doesNotThrow(() => validateFullModeOptions(options, true))
    assert.throws(() => validateFullModeOptions(parseArgs(['--full']), false), /EXPLICIT_REAL_HARD_KILL_PERMISSION/)
    assert.throws(() => validateFullModeOptions(parseArgs(['--full', '--replicates', '1']), true), /FROZEN_MANIFEST_SELECTION/)
  })

  it('creates a safe noncanonical output root and rejects collisions', async () => {
    const loaded = await manifest()
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'minicode-reliability-path-test-'))
    try {
      const identity = createCanonicalExecutionIdentity({
        harness_commit: '5741a613175debdfadda5c0e3663c2683f73aa9e',
        manifest_digest: 'sha256:' + 'b'.repeat(64),
        manifest: loaded,
      })
      const parent = path.join(tempRoot, 'parent with spaces')
      const first = await createExecutionOutputRoot({
        parent_root: parent,
        identity,
        source_root: repoRoot,
        outputs_root: path.join(tempRoot, 'outputs'),
        prefix: 'tooling-repair-smoke',
      })
      assert.match(first, /tooling-repair-smoke-/)
      assert.deepEqual(await readdir(first), [])
      await assert.rejects(() => createExecutionOutputRoot({
        parent_root: parent,
        identity,
        source_root: repoRoot,
        outputs_root: path.join(tempRoot, 'outputs'),
        prefix: 'tooling-repair-smoke',
      }), /CANONICAL_OUTPUT_ROOT_COLLISION/)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('keeps Attempt 4 artifacts out of a fresh Attempt 5 output root', async () => {
    const loaded = await manifest()
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'minicode-reliability-attempt-isolation-'))
    try {
      const previousRoot = path.join(tempRoot, 'benchmark-v1-canonical-canonical-1791277346045-fa8686ed')
      await mkdir(previousRoot, { recursive: true })
      await writeFile(path.join(previousRoot, 'results.csv'), 'historical-attempt-4\n', 'utf8')
      const identity = createCanonicalExecutionIdentity({
        harness_commit: '0275843ddc251aafd039401b5e38283d9c39dcbe',
        manifest_digest: 'sha256:' + 'e'.repeat(64),
        manifest: loaded,
      })
      const freshRoot = await createExecutionOutputRoot({
        parent_root: tempRoot,
        identity,
        source_root: repoRoot,
        outputs_root: path.join(tempRoot, 'outputs'),
        prefix: 'benchmark-v1-canonical',
      })
      assert.notEqual(freshRoot, previousRoot)
      assert.deepEqual(await readdir(freshRoot), [])
      assert.equal((await readdir(previousRoot)).includes('results.csv'), true)
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  it('blocks aggregation before 170 records and accepts exactly 170 synthetic records', async () => {
    const loaded = await manifest()
    const plan = buildCanonicalExecutionPlan(loaded, frozenCapabilityMatrix())
    const identity = createCanonicalExecutionIdentity({
      harness_commit: '5741a613175debdfadda5c0e3663c2683f73aa9e',
      manifest_digest: 'sha256:' + 'c'.repeat(64),
      manifest: loaded,
    })
    const records = plan.map(slot => slot.capability === 'SUPPORTED'
      ? syntheticCanonicalRecord(loaded, slot, identity.execution_id)
      : createUnsupportedRecord({
        manifest: loaded,
        slot,
        identity,
        evidenceDirectory: 'C:\\temp\\synthetic-unsupported',
      }))
    assert.throws(() => assertCanonicalAggregationReady({
      manifest: loaded,
      identity,
      plan,
      records: records.slice(0, 169),
    }), /170_RECORDS/)
    assert.doesNotThrow(() => assertCanonicalAggregationReady({ manifest: loaded, identity, plan, records }))
    const aggregate = aggregateScenario([records.find(record => record.result_classification === 'UNSUPPORTED')!])
    assert.equal(aggregate.total_latency_ms.mean, null)
    assert.equal(aggregate.total_latency_ms.p95, null)
  })

  it('rejects smoke records from canonical aggregation', async () => {
    const loaded = await manifest()
    const plan = buildCanonicalExecutionPlan(loaded, frozenCapabilityMatrix())
    const identity = createCanonicalExecutionIdentity({
      harness_commit: '5741a613175debdfadda5c0e3663c2683f73aa9e',
      manifest_digest: 'sha256:' + 'd'.repeat(64),
      manifest: loaded,
    })
    const records = plan.map(slot => slot.capability === 'SUPPORTED'
      ? syntheticCanonicalRecord(loaded, slot, identity.execution_id)
      : createUnsupportedRecord({ manifest: loaded, slot, identity, evidenceDirectory: 'C:\\temp\\evidence' }))
    const smoke = { ...records[0]!, purpose: 'IMPLEMENTATION_SMOKE' as const, canonical_benchmark_run: true }
    assert.throws(() => assertCanonicalAggregationReady({
      manifest: loaded,
      identity,
      plan,
      records: [smoke, ...records.slice(1)],
    }), /Invalid benchmark run record/)
  })
})
