import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { describe, it } from 'node:test'
import os from 'node:os'
import path from 'node:path'

import { loadManifest } from '../scripts/reliability/manifest.js'
import { writeBenchmarkOutputs } from '../scripts/reliability/metrics.js'
import { BenchmarkToolingError, classifyScenarioDriverError } from '../scripts/reliability/tooling-errors.js'
import {
  assertTimingIntegrity,
  createTimingCapture,
  deriveTimingMetrics,
  validateTimingIntegrity,
} from '../scripts/reliability/timing.js'
import { executeS6ProductionGraphShadow } from '../scripts/reliability/s6-production-bridge.js'
import type { BenchmarkRunRecord, TimingMetrics } from '../scripts/reliability/benchmark-types.js'

const repoRoot = path.resolve(process.cwd())

function validTiming(): TimingMetrics {
  const milestones = {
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
  return deriveTimingMetrics(milestones, 9)
}

function timingRecord(timing: TimingMetrics, result_classification: BenchmarkRunRecord['result_classification'] = 'PASS') {
  return {
    timing,
    runtime_execution_performed: result_classification !== 'UNSUPPORTED',
    result_classification,
  } as Pick<BenchmarkRunRecord, 'timing' | 'runtime_execution_performed' | 'result_classification'>
}

describe('BENCHMARK_V1 timing derivation repair', () => {
  it('T5R01 accepts frozen S6 milestone ordering', () => {
    assert.deepEqual(validateTimingIntegrity(timingRecord(validTiming())), [])
    assert.ok(validTiming().resume_latency_ms === null || validTiming().resume_latency_ms >= 0)
  })

  it('T5R02 rejects negative resume latency', () => {
    const timing = validTiming()
    assert.deepEqual(validateTimingIntegrity(timingRecord({ ...timing, resume_latency_ms: -1 })), [
      'timing.resume_latency_ms must be null or non-negative finite',
      'timing.resume_latency_ms does not match resume_completed - resume_started',
    ])
  })

  it('T5R03 rejects negative total recovery latency', () => {
    const timing = validTiming()
    assert.deepEqual(validateTimingIntegrity(timingRecord({ ...timing, total_recovery_latency_ms: -1 })), [
      'timing.total_recovery_latency_ms must be null or non-negative finite',
      'timing.total_recovery_latency_ms does not match workflow_completed - fault_injected',
    ])
  })

  it('T5R04 keeps all captured endpoints in one monotonic domain', () => {
    const capture = createTimingCapture(10)
    capture.markAt('workload_start', 10)
    capture.markAt('fault_injected', 11)
    capture.markAt('recovery_process_start', 12)
    capture.markAt('recovery_ready', 13)
    capture.markAt('resume_started', 14)
    capture.markAt('resume_completed', 15)
    capture.markAt('workflow_completed', 16)
    const timing = capture.finish()
    assert.ok(timing.milestones.run_end! >= timing.milestones.workflow_completed!)
    assert.deepEqual(validateTimingIntegrity(timingRecord(deriveTimingMetrics(timing.milestones, timing.total_latency_ms))), [])
  })

  it('T5R05 captures run end after the final timed milestone', () => {
    const capture = createTimingCapture(0)
    capture.markAt('workload_start', 0)
    capture.markAt('workflow_completed', 5)
    const timing = capture.finish()
    assert.ok(timing.milestones.run_end! >= timing.milestones.workflow_completed!)
  })

  it('T5R06 derives latency exactly from frozen endpoints', () => {
    const timing = validTiming()
    assert.equal(timing.restart_latency_ms, 1)
    assert.equal(timing.ownership_recovery_latency_ms, 1)
    assert.equal(timing.component_recovery_latency_ms, 1)
    assert.equal(timing.resume_latency_ms, 1)
    assert.equal(timing.total_recovery_latency_ms, 7)
    assert.equal(timing.total_latency_ms, 9)
  })

  it('T5R07 validates production S6 timing through the shadow bridge without a real kill', async () => {
    if (process.platform !== 'win32') return
    const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-s6-timing-shadow-'))
    try {
      const shadow = await executeS6ProductionGraphShadow({ runtimeWorktree: repoRoot, runRoot: root })
      const values = ['fault_injected', 'recovery_process_start', 'recovery_ready', 'resume_started', 'resume_completed', 'workflow_completed']
        .map(name => shadow.timing_milestones[name])
      assert.equal(shadow.executor.invocations.length, 1)
      assert.ok(values.every(value => typeof value === 'number'))
      assert.deepEqual(values, [...values].sort((left, right) => left - right))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('T5R08 rejects impossible timing before canonical acceptance', () => {
    const timing = validTiming()
    assert.throws(() => assertTimingIntegrity(timingRecord({ ...timing, resume_latency_ms: -1 })), /TIMING_INTEGRITY_FAILURE/)
  })

  it('T5R09 makes aggregate output fail closed for invalid timing', async () => {
    const loaded = await loadManifest(path.join(repoRoot, 'benchmarks', 'reliability', 'benchmark-v1.manifest.json'))
    const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-timing-aggregate-'))
    try {
      const invalid = timingRecord({ ...validTiming(), total_recovery_latency_ms: -1 }) as BenchmarkRunRecord
      await assert.rejects(
        () => writeBenchmarkOutputs({
          outputRoot: root,
          manifest: loaded.manifest,
          manifestDigest: loaded.digest,
          records: [invalid],
          capabilities: {},
          purpose: 'NONCANONICAL_BENCHMARK',
        }),
        /TIMING_INTEGRITY_FAILURE/,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('T5R11 preserves null timing for unsupported records', () => {
    const timing: TimingMetrics = {
      restart_latency_ms: null,
      ownership_recovery_latency_ms: null,
      component_recovery_latency_ms: null,
      resume_latency_ms: null,
      total_recovery_latency_ms: null,
      total_latency_ms: null,
      milestones: {},
    }
    assert.deepEqual(validateTimingIntegrity(timingRecord(timing, 'UNSUPPORTED')), [])
  })

  it('T5R12 classifies timing instrumentation failures as systemic tooling errors', () => {
    const error = new BenchmarkToolingError('TIMING_INTEGRITY_FAILURE')
    assert.equal(classifyScenarioDriverError(error), 'SYSTEMIC_TOOLING')
  })
})
