import type { BenchmarkRunRecord, TimingMetrics } from './benchmark-types.js'

export const FROZEN_TIMING_MILESTONE_ORDER = [
  'run_start',
  'workload_start',
  'fault_injected',
  'recovery_process_start',
  'ownership_recovered',
  'components_recovered',
  'recovery_ready',
  'resume_started',
  'resume_completed',
  'workflow_completed',
  'run_end',
] as const

type TimingMilestoneName = typeof FROZEN_TIMING_MILESTONE_ORDER[number]

const DERIVED_TIMING_ENDPOINTS = [
  ['restart_latency_ms', 'fault_injected', 'recovery_process_start'],
  ['ownership_recovery_latency_ms', 'recovery_process_start', 'ownership_recovered'],
  ['component_recovery_latency_ms', 'ownership_recovered', 'components_recovered'],
  ['resume_latency_ms', 'resume_started', 'resume_completed'],
  ['total_recovery_latency_ms', 'fault_injected', 'workflow_completed'],
] as const

const TIMING_METRIC_NAMES = [
  'restart_latency_ms',
  'ownership_recovery_latency_ms',
  'component_recovery_latency_ms',
  'resume_latency_ms',
  'total_recovery_latency_ms',
  'total_latency_ms',
] as const

type ScenarioTiming = Readonly<{
  milestones: Record<string, number>
  total_latency_ms: number
}>

export type TimingCapture = Readonly<{
  milestones: Record<string, number>
  mark: (name: TimingMilestoneName) => number
  markAt: (name: TimingMilestoneName, value: number) => number
  finish: () => ScenarioTiming
}>

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0
}

export function createTimingCapture(start: number): TimingCapture {
  if (!isFiniteNumber(start)) throw new Error('TIMING_CAPTURE_START_INVALID')
  const milestones: Record<string, number> = { run_start: start }
  const markAt = (name: TimingMilestoneName, value: number): number => {
    if (!isFiniteNumber(value)) throw new Error(`TIMING_MILESTONE_INVALID:${name}`)
    if (name in milestones) throw new Error(`TIMING_MILESTONE_DUPLICATE:${name}`)
    milestones[name] = value
    return value
  }
  return Object.freeze({
    milestones,
    mark: (name: TimingMilestoneName) => markAt(name, performance.now()),
    markAt,
    finish: () => {
      if (!('run_end' in milestones)) markAt('run_end', performance.now())
      return Object.freeze({
        milestones: { ...milestones },
        total_latency_ms: milestones.run_end! - milestones.run_start!,
      })
    },
  })
}

export function materializeScenarioTiming(start: number, milestones: Record<string, number>): ScenarioTiming {
  const capture = createTimingCapture(start)
  for (const [name, value] of Object.entries(milestones)) {
    if (name === 'run_start') continue
    if (!FROZEN_TIMING_MILESTONE_ORDER.includes(name as TimingMilestoneName)) {
      throw new Error(`TIMING_MILESTONE_UNKNOWN:${name}`)
    }
    capture.markAt(name as TimingMilestoneName, value)
  }
  return capture.finish()
}

function nearlyEqual(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-9
}

export function deriveTimingMetrics(
  milestones: Record<string, number>,
  totalLatencyMs: number,
): TimingMetrics {
  const delta = (from: string, to: string): number | null => {
    const start = milestones[from]
    const end = milestones[to]
    return isFiniteNumber(start) && isFiniteNumber(end) ? end - start : null
  }
  return {
    restart_latency_ms: delta('fault_injected', 'recovery_process_start'),
    ownership_recovery_latency_ms: delta('recovery_process_start', 'ownership_recovered'),
    component_recovery_latency_ms: delta('ownership_recovered', 'components_recovered'),
    resume_latency_ms: delta('resume_started', 'resume_completed'),
    total_recovery_latency_ms: delta('fault_injected', 'workflow_completed'),
    total_latency_ms: totalLatencyMs,
    milestones,
  }
}

export function validateTimingIntegrity(record: Pick<BenchmarkRunRecord, 'timing' | 'runtime_execution_performed' | 'result_classification'>): string[] {
  const errors: string[] = []
  const timing = record.timing
  if (typeof timing !== 'object' || timing === null) return ['timing is required']
  const milestones = timing.milestones
  if (typeof milestones !== 'object' || milestones === null || Array.isArray(milestones)) return ['timing.milestones must be an object']

  const unsupported = (record.result_classification === 'UNSUPPORTED' || record.result_classification === 'HARNESS_INCOMPATIBLE')
    && record.runtime_execution_performed === false
  if (unsupported) {
    for (const name of TIMING_METRIC_NAMES) {
      if (timing[name] !== null) errors.push(`timing.${name} must be null for ${record.result_classification}`)
    }
    if (Object.keys(milestones).length > 0) errors.push('timing.milestones must be empty for unsupported records')
    return errors
  }

  for (const name of TIMING_METRIC_NAMES) {
    const value = timing[name]
    if (value !== null && !isNonNegativeFinite(value)) errors.push(`timing.${name} must be null or non-negative finite`)
  }

  for (const [name, value] of Object.entries(milestones)) {
    if (!FROZEN_TIMING_MILESTONE_ORDER.includes(name as TimingMilestoneName)) {
      errors.push(`timing.milestones.${name} is not a frozen milestone`)
    } else if (!isFiniteNumber(value)) {
      errors.push(`timing.milestones.${name} must be finite`)
    }
  }

  let previousName: string | null = null
  let previousValue: number | null = null
  for (const name of FROZEN_TIMING_MILESTONE_ORDER) {
    const value = milestones[name]
    if (!isFiniteNumber(value)) continue
    if (previousValue !== null && value < previousValue) {
      errors.push(`timing.milestones.${name} precedes ${previousName}`)
    }
    previousName = name
    previousValue = value
  }

  if (timing.total_latency_ms !== null && isFiniteNumber(milestones.run_start) && isFiniteNumber(milestones.run_end)
    && !nearlyEqual(timing.total_latency_ms, milestones.run_end - milestones.run_start)) {
    errors.push('timing.total_latency_ms does not match run_end - run_start')
  }

  for (const [metric, from, to] of DERIVED_TIMING_ENDPOINTS) {
    const start = milestones[from]
    const end = milestones[to]
    const value = timing[metric]
    if (isFiniteNumber(start) && isFiniteNumber(end)) {
      if (value === null) errors.push(`timing.${metric} is required when ${from} and ${to} are present`)
      else if (!nearlyEqual(value, end - start)) errors.push(`timing.${metric} does not match ${to} - ${from}`)
    } else if (value !== null) {
      errors.push(`timing.${metric} must be null when ${from} or ${to} is absent`)
    }
  }

  if (timing.total_latency_ms !== null && (!isFiniteNumber(milestones.run_start) || !isFiniteNumber(milestones.run_end))) {
    errors.push('timing.total_latency_ms requires run_start and run_end')
  }
  return errors
}

export function assertTimingIntegrity(record: Pick<BenchmarkRunRecord, 'timing' | 'runtime_execution_performed' | 'result_classification'>): void {
  const errors = validateTimingIntegrity(record)
  if (errors.length > 0) throw new Error('TIMING_INTEGRITY_FAILURE:\n' + errors.join('\n'))
}
