import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  AggregateScenarioMetrics,
  BenchmarkManifest,
  BenchmarkRunRecord,
  ResultClassification,
  VariantId,
} from './benchmark-types.js'
import { assertValidBenchmarkRunRecord } from './schema.js'

const CLASSIFICATIONS: ResultClassification[] = [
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

function finite(values: Array<number | null | undefined>): number[] {
  return values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
}

export function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!
}

export function sampleStandardDeviation(values: number[]): number | null {
  if (values.length < 2) return null
  const average = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance = values.reduce((sum, value) => sum + ((value - average) ** 2), 0) / (values.length - 1)
  return Math.sqrt(variance)
}

export function percentile(values: number[], percentileValue: number, minimumSampleSize = 10): number | null {
  if (values.length < minimumSampleSize) return null
  const sorted = [...values].sort((a, b) => a - b)
  const position = (sorted.length - 1) * percentileValue
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]!
  const weight = position - lower
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * weight
}

export function calculateEvidenceCompleteness(
  evidence: Record<string, unknown>,
  requiredFields: string[],
): number {
  if (requiredFields.length === 0) return 1
  const valid = requiredFields.filter(field => {
    const value = evidence[field]
    return value !== undefined && value !== null && value !== ''
  }).length
  return valid / requiredFields.length
}

export function failureAttributable(args: {
  evidence: Record<string, unknown>
  sideEffectApplicable: boolean
}): boolean {
  const required = ['fault_stage', 'component', 'attempt', 'process', 'reason_code']
  if (args.sideEffectApplicable) required.push('side_effect')
  return required.every(field => {
    const value = args.evidence[field]
    return value !== undefined && value !== null && value !== ''
  })
}

export function countManualInterventions(events: Array<{
  type?: string
  manual?: boolean
}>): number {
  const interventionTypes = new Set([
    'manual_state_edit',
    'manual_lock_delete',
    'manual_lease_edit',
    'manual_fence_edit',
    'manual_manifest_edit',
    'manual_workspace_repair',
    'manual_retry',
    'controller_repair',
  ])
  return events.filter(event => event.manual === true || (event.type !== undefined && interventionTypes.has(event.type))).length
}

export function decomposeTiming(milestones: Record<string, number>, totalLatencyMs: number): {
  restart_latency_ms: number | null
  ownership_recovery_latency_ms: number | null
  component_recovery_latency_ms: number | null
  resume_latency_ms: number | null
  total_recovery_latency_ms: number | null
  total_latency_ms: number
  milestones: Record<string, number>
} {
  const delta = (from: string, to: string): number | null => {
    const start = milestones[from]
    const end = milestones[to]
    return typeof start === 'number' && typeof end === 'number' ? end - start : null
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

export function isRecoveryCorrect(args: {
  finalStateCorrect: boolean
  attemptLineageValid: boolean
  ownershipFenceValid?: boolean
  workspaceValid?: boolean
  duplicateEffectCount: number
  completionEvidenceValid?: boolean
  manualInterventionCount: number
}): boolean {
  return args.finalStateCorrect
    && args.attemptLineageValid
    && (args.ownershipFenceValid ?? true)
    && (args.workspaceValid ?? true)
    && args.duplicateEffectCount === 0
    && (args.completionEvidenceValid ?? true)
    && args.manualInterventionCount === 0
}

function rate(values: Array<boolean | null>, includeNull = false): number | null {
  const applicable = includeNull
    ? values.filter((value): value is boolean => typeof value === 'boolean')
    : values.filter((value): value is boolean => value !== null)
  return applicable.length === 0
    ? null
    : applicable.filter(Boolean).length / applicable.length
}

function countByClassification(records: BenchmarkRunRecord[]): Record<ResultClassification, number> {
  return Object.fromEntries(
    CLASSIFICATIONS.map(classification => [
      classification,
      records.filter(record => record.result_classification === classification).length,
    ]),
  ) as Record<ResultClassification, number>
}

export function aggregateScenario(records: BenchmarkRunRecord[]): AggregateScenarioMetrics {
  if (records.length === 0) throw new Error('Cannot aggregate an empty scenario')
  const first = records[0]!
  const latencies = finite(records.map(record => record.timing.total_latency_ms))
  const storage = finite(records.map(record => record.storage.total_reliability_metadata_bytes))
  return {
    variant: first.runtime_variant,
    scenario_id: first.scenario_id,
    sample_count: records.length,
    classification_counts: countByClassification(records),
    pass_count: records.filter(record => record.result_classification === 'PASS').length,
    unsupported_count: records.filter(record => record.result_classification === 'UNSUPPORTED').length,
    task_success_rate: rate(records.map(record => record.task_success)),
    final_state_correct_rate: rate(records.map(record => record.final_state_correct)),
    recovery_success_rate: rate(records.map(record => record.recovery_success)),
    invalid_completion_rate: rate(records.map(record => record.invalid_completion)),
    duplicate_effect_rate: records.length === 0
      ? null
      : records.filter(record => record.duplicate_effect_count > 0).length / records.length,
    manual_intervention_mean: mean(records.map(record => record.manual_intervention_count)),
    evidence_completeness_mean: mean(finite(records.map(record => record.evidence_completeness))),
    failure_attribution_rate: rate(records.map(record => record.failure_attributable)),
    total_latency_ms: {
      mean: mean(latencies),
      median: median(latencies),
      p95: percentile(latencies, 0.95, 10),
      sample_sd: sampleStandardDeviation(latencies),
    },
    storage_bytes_mean: mean(storage),
  }
}

export function aggregateAll(records: BenchmarkRunRecord[]): {
  by_scenario: AggregateScenarioMetrics[]
  by_variant: Record<VariantId, { sample_count: number; pass_count: number; unsupported_count: number }>
} {
  const byScenario = new Map<string, BenchmarkRunRecord[]>()
  for (const record of records) {
    const key = record.runtime_variant + ':' + record.scenario_id
    const list = byScenario.get(key) ?? []
    list.push(record)
    byScenario.set(key, list)
  }
  const by_scenario = [...byScenario.values()].map(aggregateScenario)
  const by_variant = Object.fromEntries(
    (['PRE_HARDENING', 'HARDENED'] as VariantId[]).map(variant => {
      const variantRecords = records.filter(record => record.runtime_variant === variant)
      return [variant, {
        sample_count: variantRecords.length,
        pass_count: variantRecords.filter(record => record.result_classification === 'PASS').length,
        unsupported_count: variantRecords.filter(record => record.result_classification === 'UNSUPPORTED').length,
      }]
    }),
  ) as Record<VariantId, { sample_count: number; pass_count: number; unsupported_count: number }>
  return { by_scenario, by_variant }
}

export function renderResultsCsv(records: BenchmarkRunRecord[]): string {
  const headers = [
    'benchmark_version',
    'purpose',
    'canonical_benchmark_run',
    'canonical_execution_id',
    'runtime_variant',
    'source_commit',
    'scenario_id',
    'replicate_index',
    'seed',
    'run_id',
    'runtime_execution_performed',
    'capability_supported',
    'result_classification',
    'task_success',
    'final_state_correct',
    'invalid_completion',
    'duplicate_effect_count',
    'unsafe_continuation_count',
    'state_corruption',
    'recovery_success',
    'evidence_completeness',
    'failure_attributable',
    'manual_intervention_count',
    'total_latency_ms',
    'security_match_count',
    'evidence_directory',
  ]
  const escape = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value)
    return /[",\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text
  }
  const rows = records.map(record => [
    record.benchmark_version,
    record.purpose,
    record.canonical_benchmark_run,
    record.canonical_execution_id,
    record.runtime_variant,
    record.source_commit,
    record.scenario_id,
    record.replicate_index,
    record.seed,
    record.run_id,
    record.runtime_execution_performed,
    record.capability_supported,
    record.result_classification,
    record.task_success,
    record.final_state_correct,
    record.invalid_completion,
    record.duplicate_effect_count,
    record.unsafe_continuation_count,
    record.state_corruption,
    record.recovery_success,
    record.evidence_completeness,
    record.failure_attributable,
    record.manual_intervention_count,
    record.timing.total_latency_ms,
    record.safety.sensitive_match_count,
    record.evidence_directory,
  ].map(escape).join(','))
  return [headers.join(','), ...rows].join('\n') + '\n'
}

function formatMetric(value: number | null): string {
  return value === null ? 'N/A' : value.toFixed(4)
}

export function renderBenchmarkMarkdown(
  manifest: BenchmarkManifest,
  records: BenchmarkRunRecord[],
  aggregate: ReturnType<typeof aggregateAll>,
  purpose: string,
): string {
  const rows = aggregate.by_scenario.map(item => [
    '| ' + item.scenario_id,
    item.variant,
    String(item.sample_count),
    String(item.pass_count),
    String(item.unsupported_count),
    formatMetric(item.final_state_correct_rate),
    formatMetric(item.recovery_success_rate),
    formatMetric(item.invalid_completion_rate),
    formatMetric(item.evidence_completeness_mean),
    formatMetric(item.total_latency_ms.mean) + ' |',
  ].join(' | '))
  return [
    '# Reliability Benchmark Report',
    '',
    '- benchmark_version: ' + manifest.benchmark_version,
    '- purpose: ' + purpose,
    '- canonical_benchmark_run: ' + records.some(record => record.canonical_benchmark_run),
    '- result_count: ' + records.length,
    '',
    '## Primary Result Table',
    '',
    '| Scenario | Variant | N | PASS | UNSUPPORTED | Final Correct | Recovery | Invalid Completion | Evidence Completeness | Mean Latency ms |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...(rows.length > 0 ? rows : ['| none | none | 0 | 0 | 0 | N/A | N/A | N/A | N/A | N/A |']),
    '',
    '## Safety',
    '',
    '- sensitive_match_count: ' + records.reduce((sum, record) => sum + record.safety.sensitive_match_count, 0),
    '- controller_repair_count: ' + records.reduce((sum, record) => sum + record.safety.controller_repair_count, 0),
    '- duplicate_target_write_count: ' + records.reduce((sum, record) => sum + record.safety.duplicate_target_write_count, 0),
    '',
    '## Scope',
    '',
    '- real_provider: false',
    '- victim_child_processes: false',
    '- real_hard_kill_scenarios: S6 only',
    '- full benchmark execution is not implied by smoke output',
    '',
  ].join('\n')
}

export function renderOverheadTable(records: BenchmarkRunRecord[]): string {
  const rows = (['runtime_latency_ms', 'metadata_bytes', 'snapshot_bytes', 'trace_bytes'] as const).map(metric => {
    const pre = records.filter(record => record.runtime_variant === 'PRE_HARDENING' && record.scenario_id === 'S0')
    const hardened = records.filter(record => record.runtime_variant === 'HARDENED' && record.scenario_id === 'S0')
    const values = (variantRecords: BenchmarkRunRecord[]): number[] => variantRecords.map(record => {
      if (metric === 'runtime_latency_ms') return record.timing.total_latency_ms ?? NaN
      if (metric === 'metadata_bytes') return record.storage.total_reliability_metadata_bytes ?? NaN
      if (metric === 'snapshot_bytes') return record.storage.snapshot_bytes ?? NaN
      return record.storage.trace_bytes ?? NaN
    }).filter(Number.isFinite)
    const preMean = mean(values(pre))
    const hardenedMean = mean(values(hardened))
    const delta = preMean !== null && hardenedMean !== null ? hardenedMean - preMean : null
    const relative = preMean !== null && preMean !== 0 && delta !== null ? delta / preMean : null
    return `| ${metric} | ${preMean === null ? 'N/A' : preMean} | ${hardenedMean === null ? 'N/A' : hardenedMean} | ${delta === null ? 'N/A' : delta} | ${relative === null ? 'N/A' : relative} |`
  })
  return [
    '| Metric | PRE_HARDENING | HARDENED | Delta | Relative Overhead |',
    '|---|---:|---:|---:|---:|',
    ...rows,
    '',
  ].join('\n')
}

export function renderFaultEvidenceMatrix(records: BenchmarkRunRecord[]): string {
  const rows = records.map(record => `| ${record.scenario_id} | ${record.runtime_variant} | ${record.fault_stage ?? 'NONE'} | ${record.result_classification} | ${record.evidence_level} | ${record.recovery_success === true ? 'YES' : record.recovery_success === false ? 'NO' : 'N/A'} | ${record.safety.duplicate_target_write_count === 0 ? 'YES' : 'NO'} | ${record.final_state_correct ? 'YES' : 'NO'} |`)
  return [
    '| Scenario | Variant | Fault | Result Classification | Evidence Level | Recovery Supported | Duplicate Prevented | Final State Correct |',
    '|---|---|---|---|---|---|---|---|',
    ...(rows.length > 0 ? rows : ['| N/A | N/A | N/A | N/A | N/A | N/A | N/A | N/A |']),
    '',
  ].join('\n')
}

export function renderPrimaryResultTable(records: BenchmarkRunRecord[]): string {
  const aggregate = aggregateAll(records)
  const format = (value: number | null): string => value === null ? 'N/A' : String(value)
  const rows = aggregate.by_scenario.map(item => `| ${item.scenario_id} | ${item.variant} | ${item.sample_count} | ${format(item.final_state_correct_rate)} | ${format(item.invalid_completion_rate)} | ${format(item.duplicate_effect_rate)} | ${format(item.total_latency_ms.mean)} | ${format(item.evidence_completeness_mean)} | ${format(item.manual_intervention_mean)} |`)
  return [
    '| Scenario | Variant | N | Correct Recovery | Invalid Completion | Duplicate Effect | Recovery Latency | Evidence Completeness | Manual Intervention |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|',
    ...rows,
    '',
  ].join('\n')
}

export async function writeBenchmarkOutputs(args: {
  outputRoot: string
  manifest: BenchmarkManifest
  manifestDigest: string
  records: BenchmarkRunRecord[]
  capabilities: unknown
  purpose: 'IMPLEMENTATION_SMOKE' | 'CANONICAL_BENCHMARK' | 'NONCANONICAL_BENCHMARK'
  canonicalExecutionId?: string
}): Promise<void> {
  for (const record of args.records) assertValidBenchmarkRunRecord(record, args.manifest)
  const aggregate = aggregateAll(args.records)
  const canonical = args.purpose === 'CANONICAL_BENCHMARK'
  if (canonical) {
    if (!args.canonicalExecutionId) throw new Error('CANONICAL_EXECUTION_ID_REQUIRED_FOR_OUTPUTS')
    if (args.records.some(record => record.canonical_execution_id !== args.canonicalExecutionId)) {
      throw new Error('CANONICAL_OUTPUT_EXECUTION_ID_MISMATCH')
    }
    if (args.records.some(record => record.purpose !== 'CANONICAL_BENCHMARK' || !record.canonical_benchmark_run)) {
      throw new Error('CANONICAL_OUTPUT_CONTAINS_NONCANONICAL_RECORD')
    }
  }
  await writeFile(path.join(args.outputRoot, 'manifest.json'), JSON.stringify({
    ...args.manifest,
    manifest_digest: args.manifestDigest,
  }, null, 2) + '\n', 'utf8')
  await writeFile(path.join(args.outputRoot, 'capability-matrix.json'), JSON.stringify(args.capabilities, null, 2) + '\n', 'utf8')
  await writeFile(path.join(args.outputRoot, 'results.jsonl'), args.records.map(record => JSON.stringify(record)).join('\n') + (args.records.length > 0 ? '\n' : ''), 'utf8')
  await writeFile(path.join(args.outputRoot, 'results.csv'), renderResultsCsv(args.records), 'utf8')
  await writeFile(path.join(args.outputRoot, 'aggregate_metrics.json'), JSON.stringify({
    benchmark_version: args.manifest.benchmark_version,
    manifest_digest: args.manifestDigest,
    purpose: args.purpose,
    canonical_benchmark_run: canonical,
    ...aggregate,
  }, null, 2) + '\n', 'utf8')
  await writeFile(path.join(args.outputRoot, 'benchmark_report.md'), renderBenchmarkMarkdown(args.manifest, args.records, aggregate, args.purpose), 'utf8')
  await writeFile(path.join(args.outputRoot, 'primary_result_table.md'), renderPrimaryResultTable(args.records), 'utf8')
  await writeFile(path.join(args.outputRoot, 'overhead_table.md'), renderOverheadTable(args.records), 'utf8')
  await writeFile(path.join(args.outputRoot, 'fault_evidence_matrix.md'), renderFaultEvidenceMatrix(args.records), 'utf8')
}
