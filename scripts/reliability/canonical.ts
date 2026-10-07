import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type {
  BenchmarkManifest,
  BenchmarkRunRecord,
  CapabilityProbe,
  CapabilityStatus,
  ScenarioId,
  VariantId,
} from './benchmark-types.js'
import { scenarioById, variantById } from './manifest.js'
import { assertValidBenchmarkRunRecord } from './schema.js'
import { assertTimingIntegrity } from './timing.js'

export type FrozenCapabilityMatrix = {
  benchmark_version: 'BENCHMARK_V1'
  generated_for?: string
  variants: CapabilityProbe[]
}

export type CanonicalPlanSlot = {
  key: string
  variant: VariantId
  source_commit: string
  scenario_id: ScenarioId
  replicate_index: number
  seed: string
  capability: CapabilityStatus
  execution_required: boolean
  expected_evidence_level: string
  timeout_ms: number
  fault_class: string
  fault_point: string | null
  real_hard_kill: boolean
}

export type CanonicalExecutionIdentity = {
  execution_id: string
  benchmark_version: 'BENCHMARK_V1'
  harness_commit: string
  manifest_digest: string
  pre_hardening_commit: string
  hardened_commit: string
  started_at: string
}

const VARIANTS: VariantId[] = ['PRE_HARDENING', 'HARDENED']
const SCENARIOS: ScenarioId[] = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']

export const canonicalKey = (slot: Pick<CanonicalPlanSlot, 'variant' | 'scenario_id' | 'replicate_index'>): string =>
  `BENCHMARK_V1:${slot.variant}:${slot.scenario_id}:${slot.replicate_index}`

function capabilityFor(matrix: FrozenCapabilityMatrix, variant: VariantId, scenario: ScenarioId): CapabilityStatus {
  const probe = matrix.variants.find(item => item.variant === variant)
  if (!probe) throw new Error('Capability matrix is missing variant ' + variant)
  const capability = probe.capabilities[scenario]
  if (capability !== 'SUPPORTED' && capability !== 'UNSUPPORTED' && capability !== 'HARNESS_INCOMPATIBLE') {
    throw new Error(`Capability matrix has invalid ${variant}/${scenario} status`)
  }
  return capability
}

export async function loadFrozenCapabilityMatrix(filePath: string, manifest: BenchmarkManifest): Promise<FrozenCapabilityMatrix> {
  const value = JSON.parse(await readFile(path.resolve(filePath), 'utf8')) as FrozenCapabilityMatrix
  if (value.benchmark_version !== manifest.benchmark_version || !Array.isArray(value.variants)) {
    throw new Error('Frozen capability matrix does not match BENCHMARK_V1')
  }
  for (const variant of manifest.variants) {
    const probe = value.variants.find(item => item.variant === variant.id)
    if (!probe || probe.commit !== variant.commit) throw new Error('Frozen capability matrix commit mismatch for ' + variant.id)
    for (const scenario of SCENARIOS) {
      if (!(scenario in probe.capabilities)) throw new Error(`Frozen capability matrix is missing ${variant.id}/${scenario}`)
    }
  }
  return value
}

export function buildCanonicalExecutionPlan(
  manifest: BenchmarkManifest,
  matrix: FrozenCapabilityMatrix,
): CanonicalPlanSlot[] {
  const slots: CanonicalPlanSlot[] = []
  for (const variant of VARIANTS) {
    const source = variantById(manifest, variant)
    for (const scenario of manifest.scenarios) {
      const capability = capabilityFor(matrix, variant, scenario.id)
      const repetitions = manifest.repetitions[scenario.id]
      for (let replicateIndex = 1; replicateIndex <= repetitions; replicateIndex += 1) {
        slots.push({
          key: canonicalKey({ variant, scenario_id: scenario.id, replicate_index: replicateIndex }),
          variant,
          source_commit: source.commit,
          scenario_id: scenario.id,
          replicate_index: replicateIndex,
          seed: manifest.seed_series[replicateIndex - 1]!,
          capability,
          execution_required: capability === 'SUPPORTED',
          expected_evidence_level: scenario.expected_evidence_level,
          timeout_ms: manifest.timeouts_ms[scenario.real_hard_kill ? 'overall' : 'recovery']!,
          fault_class: scenario.fault_class,
          fault_point: scenario.fault_point,
          real_hard_kill: scenario.real_hard_kill,
        })
      }
    }
  }
  assertCanonicalPlan(manifest, slots)
  return slots
}

export function assertCanonicalPlan(manifest: BenchmarkManifest, plan: CanonicalPlanSlot[]): void {
  const expectedPerVariant = Object.values(manifest.repetitions).reduce((sum, value) => sum + value, 0)
  const keys = new Set(plan.map(slot => slot.key))
  if (plan.length !== expectedPerVariant * VARIANTS.length) throw new Error('CANONICAL_PLAN_CARDINALITY_MISMATCH')
  if (keys.size !== plan.length) throw new Error('CANONICAL_PLAN_DUPLICATE_KEY')
  for (const variant of VARIANTS) {
    const variantSlots = plan.filter(slot => slot.variant === variant)
    if (variantSlots.length !== expectedPerVariant) throw new Error('CANONICAL_PLAN_VARIANT_CARDINALITY_MISMATCH:' + variant)
    for (const scenario of manifest.scenarios) {
      const count = variantSlots.filter(slot => slot.scenario_id === scenario.id).length
      if (count !== manifest.repetitions[scenario.id]) throw new Error(`CANONICAL_PLAN_SCENARIO_CARDINALITY_MISMATCH:${variant}/${scenario.id}`)
    }
  }
}

export function assertFrozenPlanCounts(plan: CanonicalPlanSlot[]): void {
  const counts = planCounts(plan)
  if (counts.total !== 170) throw new Error('CANONICAL_PLAN_TOTAL_MUST_BE_170')
  if (counts.executable !== 95) throw new Error('CANONICAL_PLAN_EXECUTABLE_MUST_BE_95')
  if (counts.unsupported !== 75) throw new Error('CANONICAL_PLAN_UNSUPPORTED_MUST_BE_75')
  if (counts.harness_incompatible !== 0) throw new Error('CANONICAL_PLAN_HARNESS_INCOMPATIBLE_MUST_BE_0')
  if (counts.by_variant.PRE_HARDENING.planned !== 85) throw new Error('CANONICAL_PLAN_PRE_MUST_BE_85')
  if (counts.by_variant.HARDENED.planned !== 85) throw new Error('CANONICAL_PLAN_HARDENED_MUST_BE_85')
}

export function planCounts(plan: CanonicalPlanSlot[]): {
  total: number
  executable: number
  unsupported: number
  harness_incompatible: number
  by_variant: Record<VariantId, { planned: number; executable: number; unsupported: number; harness_incompatible: number }>
} {
  const by_variant = Object.fromEntries(VARIANTS.map(variant => {
    const rows = plan.filter(slot => slot.variant === variant)
    return [variant, {
      planned: rows.length,
      executable: rows.filter(slot => slot.capability === 'SUPPORTED').length,
      unsupported: rows.filter(slot => slot.capability === 'UNSUPPORTED').length,
      harness_incompatible: rows.filter(slot => slot.capability === 'HARNESS_INCOMPATIBLE').length,
    }]
  })) as Record<VariantId, { planned: number; executable: number; unsupported: number; harness_incompatible: number }>
  return {
    total: plan.length,
    executable: plan.filter(slot => slot.execution_required).length,
    unsupported: plan.filter(slot => slot.capability === 'UNSUPPORTED').length,
    harness_incompatible: plan.filter(slot => slot.capability === 'HARNESS_INCOMPATIBLE').length,
    by_variant,
  }
}

export function createCanonicalExecutionIdentity(args: {
  harness_commit: string
  manifest_digest: string
  manifest: BenchmarkManifest
}): CanonicalExecutionIdentity {
  return {
    execution_id: `canonical-${Date.now()}-${randomUUID().slice(0, 8)}`,
    benchmark_version: args.manifest.benchmark_version,
    harness_commit: args.harness_commit,
    manifest_digest: args.manifest_digest,
    pre_hardening_commit: variantById(args.manifest, 'PRE_HARDENING').commit,
    hardened_commit: variantById(args.manifest, 'HARDENED').commit,
    started_at: new Date().toISOString(),
  }
}

export async function createExecutionOutputRoot(args: {
  parent_root: string
  identity: CanonicalExecutionIdentity
  source_root: string
  outputs_root: string
  prefix: string
}): Promise<string> {
  const parent = path.resolve(args.parent_root)
  const finalRoot = path.resolve(parent, `${args.prefix}-${args.identity.execution_id}`)
  if (finalRoot === path.resolve(args.source_root) || finalRoot === path.parse(finalRoot).root) {
    throw new Error('CANONICAL_OUTPUT_ROOT_PROTECTED')
  }
  if (finalRoot === path.resolve(args.outputs_root)) throw new Error('CANONICAL_OUTPUT_ROOT_COLLISION')
  await mkdir(parent, { recursive: true })
  try {
    await access(finalRoot)
    throw new Error('CANONICAL_OUTPUT_ROOT_COLLISION')
  } catch (error) {
    if (error instanceof Error && error.message === 'CANONICAL_OUTPUT_ROOT_COLLISION') throw error
  }
  await mkdir(finalRoot, { recursive: false })
  return finalRoot
}

export async function createCanonicalOutputRoot(args: {
  parent_root: string
  identity: CanonicalExecutionIdentity
  source_root: string
  outputs_root: string
}): Promise<string> {
  return createExecutionOutputRoot({ ...args, prefix: 'benchmark-v1-canonical' })
}

function nullTiming() {
  return {
    restart_latency_ms: null,
    ownership_recovery_latency_ms: null,
    component_recovery_latency_ms: null,
    resume_latency_ms: null,
    total_recovery_latency_ms: null,
    total_latency_ms: null,
    milestones: {},
  }
}

function nullStorage() {
  return {
    manifest_journal_bytes: null,
    snapshot_bytes: null,
    trace_bytes: null,
    workspace_recovery_metadata_bytes: null,
    side_effect_metadata_bytes: null,
    process_lifecycle_bytes: null,
    other_reliability_metadata_bytes: null,
    total_reliability_metadata_bytes: null,
    quality: 'NOT_MEASURED' as const,
  }
}

function zeroSafety() {
  return {
    duplicate_target_write_count: 0,
    stale_owner_mutation_count: 0,
    fence_violation_count: 0,
    workspace_violation_count: 0,
    invalid_completion_count: 0,
    wrong_process_resume_count: 0,
    controller_repair_count: 0,
    sensitive_match_count: 0,
  }
}

export function createUnsupportedRecord(args: {
  manifest: BenchmarkManifest
  slot: CanonicalPlanSlot
  identity: CanonicalExecutionIdentity
  evidenceDirectory: string
}): BenchmarkRunRecord {
  const scenario = scenarioById(args.manifest, args.slot.scenario_id)
  return {
    benchmark_version: args.manifest.benchmark_version,
    purpose: 'CANONICAL_BENCHMARK',
    canonical_benchmark_run: true,
    canonical_execution_id: args.identity.execution_id,
    runtime_variant: args.slot.variant,
    source_commit: args.slot.source_commit,
    scenario_id: args.slot.scenario_id,
    replicate_index: args.slot.replicate_index,
    seed: args.slot.seed,
    run_id: `${args.identity.execution_id}:${args.slot.key}`,
    fixture_version: args.manifest.fixture_version,
    runtime_execution_performed: false,
    fault_injected: false,
    fault_stage: scenario.fault_point,
    evidence_level: scenario.expected_evidence_level,
    capability_supported: args.slot.capability,
    result_classification: args.slot.capability,
    task_success: false,
    final_state_correct: false,
    invalid_completion: false,
    duplicate_effect_count: 0,
    unsafe_continuation_count: 0,
    state_corruption: false,
    recovery_success: null,
    recovery_readiness: null,
    attempt_recovery: null,
    workspace_recovery: null,
    side_effect_reconciliation: null,
    manual_intervention_count: 0,
    failure_attributable: null,
    evidence_completeness: null,
    timing: nullTiming(),
    storage: nullStorage(),
    safety: zeroSafety(),
    evidence_directory: args.evidenceDirectory,
    notes: ['canonical capability record; no Runtime execution performed'],
  }
}

export function assertCanonicalRecordSet(args: {
  manifest: BenchmarkManifest
  identity: CanonicalExecutionIdentity
  plan: CanonicalPlanSlot[]
  records: BenchmarkRunRecord[]
}): void {
  if (args.records.length !== args.plan.length) throw new Error('CANONICAL_RECORD_CARDINALITY_MISMATCH')
  const planKeys = new Set(args.plan.map(slot => slot.key))
  const planByKey = new Map(args.plan.map(slot => [slot.key, slot]))
  const recordKeys = new Set<string>()
  for (const record of args.records) {
    assertTimingIntegrity(record)
    assertValidBenchmarkRunRecord(record, args.manifest)
    if (record.canonical_execution_id !== args.identity.execution_id) throw new Error('CANONICAL_EXECUTION_ID_MISMATCH')
    const key = canonicalKey({
      variant: record.runtime_variant,
      scenario_id: record.scenario_id,
      replicate_index: record.replicate_index,
    })
    if (recordKeys.has(key)) throw new Error('CANONICAL_RECORD_COLLISION:' + key)
    recordKeys.add(key)
    if (!planKeys.has(key)) throw new Error('CANONICAL_RECORD_NOT_IN_PLAN:' + key)
    const slot = planByKey.get(key)!
    if (record.seed !== slot.seed) throw new Error('CANONICAL_RECORD_SEED_MISMATCH:' + key)
    if (record.capability_supported !== slot.capability) throw new Error('CANONICAL_RECORD_CAPABILITY_MISMATCH:' + key)
    if (slot.capability !== 'SUPPORTED') {
      if (record.result_classification !== slot.capability) throw new Error('CANONICAL_RECORD_UNSUPPORTED_CLASSIFICATION_MISMATCH:' + key)
      if (record.runtime_execution_performed) throw new Error('CANONICAL_UNSUPPORTED_RUNTIME_EXECUTION:' + key)
    }
  }
  if (recordKeys.size !== planKeys.size) throw new Error('CANONICAL_RECORD_PLAN_KEY_MISMATCH')
}

export function assertCanonicalAggregationReady(args: {
  manifest: BenchmarkManifest
  identity: CanonicalExecutionIdentity
  plan: CanonicalPlanSlot[]
  records: BenchmarkRunRecord[]
}): void {
  if (args.records.length !== 170) throw new Error('CANONICAL_AGGREGATION_REQUIRES_170_RECORDS')
  assertCanonicalRecordSet(args)
}

export function isCanonicalRootEmpty(root: string): Promise<boolean> {
  return stat(root).then(() => false).catch(() => true)
}
