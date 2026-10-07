import type {
  BenchmarkManifest,
  BenchmarkRunRecord,
  ResultClassification,
  ScenarioId,
  VariantId,
} from './benchmark-types.js'
import { validateTimingIntegrity } from './timing.js'

const classifications: ResultClassification[] = [
  'PASS',
  'RECOVERY_FAILED',
  'UNSUPPORTED',
  'HARNESS_INCOMPATIBLE',
  'PRECONDITION_FAILED',
  'SAFETY_ABORT',
  'TIMEOUT',
  'RUNTIME_CRASH',
  'INVALID_COMPLETION',
  'DUPLICATE_EFFECT',
]

const variants: VariantId[] = ['PRE_HARDENING', 'HARDENED']
const scenarios: ScenarioId[] = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function validateBenchmarkRunRecord(
  value: unknown,
  manifest?: BenchmarkManifest,
): string[] {
  const errors: string[] = []
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ['record must be an object']
  const record = value as Partial<BenchmarkRunRecord> & Record<string, unknown>
  if (record.benchmark_version !== 'BENCHMARK_V1') errors.push('benchmark_version must be BENCHMARK_V1')
  if (!['IMPLEMENTATION_SMOKE', 'CANONICAL_BENCHMARK', 'NONCANONICAL_BENCHMARK'].includes(String(record.purpose))) errors.push('purpose is invalid')
  if (typeof record.canonical_benchmark_run !== 'boolean') errors.push('canonical_benchmark_run must be boolean')
  if (record.canonical_benchmark_run && (typeof record.canonical_execution_id !== 'string' || record.canonical_execution_id.length === 0)) {
    errors.push('canonical_execution_id is required for canonical records')
  }
  if (!variants.includes(record.runtime_variant as VariantId)) errors.push('runtime_variant is invalid')
  if (typeof record.source_commit !== 'string' || !/^[0-9a-f]{40}$/.test(record.source_commit)) errors.push('source_commit must be an exact commit')
  if (!scenarios.includes(record.scenario_id as ScenarioId)) errors.push('scenario_id is invalid')
  if (!Number.isInteger(record.replicate_index) || Number(record.replicate_index) < 1) errors.push('replicate_index must be positive')
  if (typeof record.seed !== 'string' || record.seed.length === 0) errors.push('seed is required')
  if (typeof record.run_id !== 'string' || record.run_id.length === 0) errors.push('run_id is required')
  if (!classifications.includes(record.result_classification as ResultClassification)) errors.push('result_classification is invalid')
  for (const field of ['task_success', 'final_state_correct', 'invalid_completion', 'state_corruption']) {
    if (typeof record[field] !== 'boolean') errors.push(field + ' must be boolean')
  }
  if (typeof record.runtime_execution_performed !== 'boolean') errors.push('runtime_execution_performed must be boolean')
  for (const field of ['duplicate_effect_count', 'unsafe_continuation_count', 'manual_intervention_count']) {
    if (!isFiniteNonNegative(record[field])) errors.push(field + ' must be non-negative')
  }
  if (record.evidence_completeness !== null && !isFiniteNonNegative(record.evidence_completeness)) errors.push('evidence_completeness must be null or non-negative')
  if (typeof record.evidence_completeness === 'number' && record.evidence_completeness > 1) errors.push('evidence_completeness must be <= 1')
  if (typeof record.timing !== 'object' || record.timing === null) errors.push('timing is required')
  else {
    const totalLatency = (record.timing as Record<string, unknown>).total_latency_ms
    if (totalLatency !== null && !isFiniteNonNegative(totalLatency)) errors.push('timing.total_latency_ms must be null or non-negative')
    for (const error of validateTimingIntegrity(record as Pick<BenchmarkRunRecord, 'timing' | 'runtime_execution_performed' | 'result_classification'>)) {
      if (!errors.includes(error)) errors.push(error)
    }
  }
  if (typeof record.storage !== 'object' || record.storage === null) errors.push('storage is required')
  if (typeof record.safety !== 'object' || record.safety === null) errors.push('safety is required')
  if (typeof record.evidence_directory !== 'string' || record.evidence_directory.length === 0) errors.push('evidence_directory is required')
  if (record.purpose === 'IMPLEMENTATION_SMOKE' && record.canonical_benchmark_run !== false) errors.push('implementation smoke cannot be canonical')
  if (record.purpose === 'CANONICAL_BENCHMARK' && record.canonical_benchmark_run !== true) errors.push('canonical benchmark record must be canonical')
  if (manifest) {
    const variant = manifest.variants.find(item => item.id === record.runtime_variant)
    if (variant && variant.commit !== record.source_commit) errors.push('source_commit does not match manifest variant')
  }
  return errors
}

export function assertValidBenchmarkRunRecord(value: unknown, manifest?: BenchmarkManifest): asserts value is BenchmarkRunRecord {
  const errors = validateBenchmarkRunRecord(value, manifest)
  if (errors.length > 0) throw new Error('Invalid benchmark run record:\n' + errors.join('\n'))
}
