import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BenchmarkManifest,
  BenchmarkScenario,
  ResultClassification,
  ScenarioId,
  VariantId,
} from './benchmark-types.js'

const SCENARIO_IDS: ScenarioId[] = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']
const VARIANT_IDS: VariantId[] = ['PRE_HARDENING', 'HARDENED']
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isScenario(value: unknown): value is BenchmarkScenario {
  if (!isRecord(value)) return false
  return isString(value.id)
    && SCENARIO_IDS.includes(value.id as ScenarioId)
    && isString(value.name)
    && isString(value.objective)
    && isString(value.fault_class)
    && (value.fault_point === null || isString(value.fault_point))
    && isString(value.expected_evidence_level)
    && typeof value.real_hard_kill === 'boolean'
    && Array.isArray(value.applicable_metrics)
    && value.applicable_metrics.every(isString)
    && Array.isArray(value.safety_requirements)
    && value.safety_requirements.every(isString)
}

export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, canonicalize(value[key])]),
  )
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

export function manifestDigest(manifest: BenchmarkManifest): string {
  return 'sha256:' + createHash('sha256').update(canonicalJson(manifest)).digest('hex')
}

export function validateManifest(value: unknown): string[] {
  const errors: string[] = []
  if (!isRecord(value)) return ['manifest must be an object']
  if (value.benchmark_version !== 'BENCHMARK_V1') errors.push('benchmark_version must be BENCHMARK_V1')
  if (value.manifest_schema_version !== 1) errors.push('manifest_schema_version must be 1')
  if (!isString(value.fixture_version)) errors.push('fixture_version is required')

  if (!Array.isArray(value.variants) || value.variants.length !== 2) {
    errors.push('variants must contain exactly PRE_HARDENING and HARDENED')
  } else {
    const ids = value.variants.map(item => isRecord(item) ? item.id : undefined)
    for (const id of VARIANT_IDS) {
      if (!ids.includes(id)) errors.push('missing variant ' + id)
    }
    for (const item of value.variants) {
      if (!isRecord(item) || !isString(item.id) || !isString(item.commit) || !/^[0-9a-f]{40}$/.test(item.commit)) {
        errors.push('variant must have an exact 40-character commit')
      }
    }
  }

  if (!Array.isArray(value.seed_series) || value.seed_series.length !== 10 || value.seed_series.some(seed => !isString(seed))) {
    errors.push('seed_series must contain ten non-empty seed IDs')
  }

  if (!isRecord(value.repetitions)) {
    errors.push('repetitions must be an object')
  } else {
    for (const id of SCENARIO_IDS) {
      const expected = id === 'S6' ? 5 : 10
      if (value.repetitions[id] !== expected) errors.push('repetitions.' + id + ' must be ' + expected)
    }
  }

  if (!Array.isArray(value.scenarios) || value.scenarios.length !== SCENARIO_IDS.length) {
    errors.push('scenarios must contain S0-S8 exactly once')
  } else {
    const scenarios = value.scenarios.filter(isScenario)
    if (scenarios.length !== value.scenarios.length) errors.push('scenario schema is invalid')
    const ids = scenarios.map(item => item.id)
    for (const id of SCENARIO_IDS) {
      if (ids.filter(candidate => candidate === id).length !== 1) errors.push('scenario ' + id + ' must appear exactly once')
    }
    const hardKill = scenarios.filter(item => item.real_hard_kill).map(item => item.id)
    if (hardKill.length !== 1 || hardKill[0] !== 'S6') errors.push('only S6 may be real_hard_kill')
  }

  if (!Array.isArray(value.required_recovery_evidence_fields) || value.required_recovery_evidence_fields.length !== 11 || value.required_recovery_evidence_fields.some(field => !isString(field))) {
    errors.push('required_recovery_evidence_fields must contain exactly eleven fields')
  }

  if (!Array.isArray(value.result_classifications) || value.result_classifications.join('|') !== CLASSIFICATIONS.join('|')) {
    errors.push('result_classifications are not frozen BENCHMARK_V1 values')
  }

  const boundaries = value.boundaries
  if (!isRecord(boundaries)) {
    errors.push('boundaries are required')
  } else {
    if (boundaries.real_provider !== false) errors.push('real_provider must be false')
    if (boundaries.victim_child_processes !== false) errors.push('victim_child_processes must be false')
    if (boundaries.distributed_ownership !== false) errors.push('distributed_ownership must be false')
    if (JSON.stringify(boundaries.real_hard_kill_scenarios) !== JSON.stringify(['S6'])) errors.push('only S6 is allowed as a real hard-kill scenario')
    if (boundaries.canonical_benchmark_requires_exact_commits !== true) errors.push('canonical runs must require exact commits')
    if (boundaries.smoke_is_canonical !== false) errors.push('smoke must not be canonical')
  }

  return errors
}

export async function loadManifest(manifestPath: string): Promise<{ manifest: BenchmarkManifest; digest: string }> {
  const absolutePath = path.resolve(manifestPath)
  const value = JSON.parse(await readFile(absolutePath, 'utf8')) as unknown
  const errors = validateManifest(value)
  if (errors.length > 0) throw new Error('Invalid BENCHMARK_V1 manifest:\\n' + errors.join('\\n'))
  const manifest = value as BenchmarkManifest
  return { manifest, digest: manifestDigest(manifest) }
}

export function scenarioById(manifest: BenchmarkManifest, id: ScenarioId): BenchmarkScenario {
  const scenario = manifest.scenarios.find(item => item.id === id)
  if (!scenario) throw new Error('Unknown scenario ' + id)
  return scenario
}

export function variantById(manifest: BenchmarkManifest, id: VariantId) {
  const variant = manifest.variants.find(item => item.id === id)
  if (!variant) throw new Error('Unknown variant ' + id)
  return variant
}
