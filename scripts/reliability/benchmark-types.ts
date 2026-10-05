export type VariantId = 'PRE_HARDENING' | 'HARDENED'
export type ScenarioId = 'S0' | 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'S8'
export type EvidenceLevel = 'E0' | 'E1' | 'E2' | 'E3' | 'E4' | 'E5'
export type ResultClassification =
  | 'PASS'
  | 'RECOVERY_FAILED'
  | 'UNSUPPORTED'
  | 'HARNESS_INCOMPATIBLE'
  | 'PRECONDITION_FAILED'
  | 'SAFETY_ABORT'
  | 'TIMEOUT'
  | 'RUNTIME_CRASH'
  | 'INVALID_COMPLETION'
  | 'DUPLICATE_EFFECT'

export type BenchmarkVariant = {
  id: VariantId
  commit: string
  description: string
}

export type BenchmarkScenario = {
  id: ScenarioId
  name: string
  objective: string
  fault_class: string
  fault_point: string | null
  expected_evidence_level: EvidenceLevel
  real_hard_kill: boolean
  applicable_metrics: string[]
  safety_requirements: string[]
}

export type BenchmarkManifest = {
  benchmark_version: 'BENCHMARK_V1'
  manifest_schema_version: 1
  fixture_version: string
  workload: {
    task_id: string
    initial_content: string
    expected_content: string
    initial_digest: string
    expected_digest: string
  }
  variants: BenchmarkVariant[]
  seed_series: string[]
  repetitions: Record<ScenarioId, number>
  timeouts_ms: Record<string, number>
  scenarios: BenchmarkScenario[]
  required_recovery_evidence_fields: string[]
  result_classifications: ResultClassification[]
  metrics: Record<string, unknown>
  boundaries: {
    real_provider: false
    victim_child_processes: false
    distributed_ownership: false
    real_hard_kill_scenarios: ScenarioId[]
    allowed_kill_command: string
    forbidden_kill_flags: string[]
    canonical_benchmark_requires_exact_commits: true
    smoke_is_canonical: false
  }
}

export type CapabilityStatus = 'SUPPORTED' | 'UNSUPPORTED' | 'HARNESS_INCOMPATIBLE'

export type CapabilityProbe = {
  variant: VariantId
  commit: string
  capabilities: Record<ScenarioId, CapabilityStatus>
  probed_at: string
}

export type TimingMilestones = Partial<Record<
  | 'run_start'
  | 'workload_start'
  | 'fault_injected'
  | 'recovery_process_start'
  | 'ownership_recovered'
  | 'components_recovered'
  | 'recovery_ready'
  | 'resume_started'
  | 'resume_completed'
  | 'workflow_completed'
  | 'run_end',
  number
>>

export type TimingMetrics = {
  restart_latency_ms: number | null
  ownership_recovery_latency_ms: number | null
  component_recovery_latency_ms: number | null
  resume_latency_ms: number | null
  total_recovery_latency_ms: number | null
  total_latency_ms: number | null
  milestones: TimingMilestones
}

export type StorageMetrics = {
  manifest_journal_bytes: number | null
  snapshot_bytes: number | null
  trace_bytes: number | null
  workspace_recovery_metadata_bytes: number | null
  side_effect_metadata_bytes: number | null
  process_lifecycle_bytes: number | null
  other_reliability_metadata_bytes: number | null
  total_reliability_metadata_bytes: number | null
  quality: 'MEASURED' | 'NOT_MEASURED' | 'PARTIAL_OBSERVABILITY'
}

export type SafetyMetrics = {
  duplicate_target_write_count: number
  stale_owner_mutation_count: number
  fence_violation_count: number
  workspace_violation_count: number
  invalid_completion_count: number
  wrong_process_resume_count: number
  controller_repair_count: number
  sensitive_match_count: number
}

export type BenchmarkRunRecord = {
  benchmark_version: 'BENCHMARK_V1'
  purpose: 'IMPLEMENTATION_SMOKE' | 'CANONICAL_BENCHMARK' | 'NONCANONICAL_BENCHMARK'
  canonical_benchmark_run: boolean
  canonical_execution_id?: string
  runtime_variant: VariantId
  source_commit: string
  scenario_id: ScenarioId
  replicate_index: number
  seed: string
  run_id: string
  runtime_execution_performed: boolean
  fixture_version: string
  fault_injected: boolean
  fault_stage: string | null
  evidence_level: EvidenceLevel
  capability_supported: CapabilityStatus
  result_classification: ResultClassification
  task_success: boolean
  final_state_correct: boolean
  invalid_completion: boolean
  duplicate_effect_count: number
  unsafe_continuation_count: number
  state_corruption: boolean
  recovery_success: boolean | null
  recovery_readiness: boolean | null
  attempt_recovery: boolean | null
  workspace_recovery: boolean | null
  side_effect_reconciliation: boolean | null
  manual_intervention_count: number
  failure_attributable: boolean | null
  evidence_completeness: number | null
  timing: TimingMetrics
  storage: StorageMetrics
  safety: SafetyMetrics
  evidence_directory: string
  notes?: string[]
}

export type AggregateScenarioMetrics = {
  variant: VariantId
  scenario_id: ScenarioId
  sample_count: number
  classification_counts: Record<ResultClassification, number>
  pass_count: number
  unsupported_count: number
  task_success_rate: number | null
  final_state_correct_rate: number | null
  recovery_success_rate: number | null
  invalid_completion_rate: number | null
  duplicate_effect_rate: number | null
  manual_intervention_mean: number | null
  evidence_completeness_mean: number | null
  failure_attribution_rate: number | null
  total_latency_ms: { mean: number | null; median: number | null; p95: number | null; sample_sd: number | null }
  storage_bytes_mean: number | null
}
