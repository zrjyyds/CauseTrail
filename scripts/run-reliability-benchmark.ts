import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  HardenedEvaluationAdapter,
  makeS0Record,
  PreHardeningEvaluationAdapter,
  type ScenarioExecution,
  type VersionEvaluationAdapter,
} from './reliability/adapters.js'
import {
  assertCanonicalPlan,
  assertCanonicalAggregationReady,
  assertFrozenPlanCounts,
  canonicalKey,
  createCanonicalExecutionIdentity,
  createCanonicalOutputRoot,
  createExecutionOutputRoot,
  createUnsupportedRecord,
  loadFrozenCapabilityMatrix,
  buildCanonicalExecutionPlan,
  type CanonicalExecutionIdentity,
  type CanonicalPlanSlot,
  type FrozenCapabilityMatrix,
} from './reliability/canonical.js'
import { loadManifest } from './reliability/manifest.js'
import { assertCanonicalManifestDigest, rawManifestFileSha256 } from './reliability/manifest-integrity.js'
import { writeBenchmarkOutputs } from './reliability/metrics.js'
import { assertValidBenchmarkRunRecord } from './reliability/schema.js'
import { assertTimingIntegrity } from './reliability/timing.js'
import { BenchmarkToolingError } from './reliability/tooling-errors.js'
import { assertS6CanonicalExecutorReady } from './reliability/s6-hk05.js'
import type { BenchmarkManifest, BenchmarkRunRecord, VariantId } from './reliability/benchmark-types.js'
import {
  createBenchmarkTempRoot,
  createDetachedWorktree,
  dependencyPreflight,
  installDependencies,
  removeDetachedWorktree,
  runCommand,
  verifyWorktreeClean,
} from './reliability/worktree.js'

export type CliOptions = {
  manifestPath: string
  capabilityMatrixPath: string
  variant?: VariantId
  scenario?: string
  replicates?: number
  dryRun: boolean
  preflight: boolean
  smoke: boolean
  full: boolean
  allowRealHardKill: boolean
  preserveAll: boolean
  outputRoot: string
  seed?: string
}

export const ORIGINAL_HARNESS_FREEZE_COMMIT = '5741a613175debdfadda5c0e3663c2683f73aa9e'
export const FROZEN_MANIFEST_DIGEST = 'sha256:14bfadb764b75529d53cc3a5f0bf619ee0a96c1690380fa97f7355b01adccf6b'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const defaultManifestPath = path.join(repoRoot, 'benchmarks', 'reliability', 'benchmark-v1.manifest.json')
const defaultOutputRoot = path.resolve(repoRoot, '..', 'outputs', 'phase-9.6-reliability-evaluation')
const defaultCapabilityMatrixPath = path.join(defaultOutputRoot, 'implementation-smoke-1791176922906-ef646c08', 'capability-matrix.json')
const sensitiveSentinels = [
  'SECRET_REAL_KILL_SENTINEL',
  'PRIVATE_CONTEXT_SENTINEL',
  'SECRET_TOOL_PAYLOAD_SENTINEL',
  'SECRET_RESUME_BINDING_SENTINEL',
]

function usage(): string {
  return [
    'Usage: tsx scripts/run-reliability-benchmark.ts [options]',
    '--manifest <path> --capability-matrix <path>',
    '--variant <PRE_HARDENING|HARDENED> --scenario <S0-S8>',
    '--dry-run --preflight --smoke --full --allow-real-hard-kill --preserve-all',
    '--replicates <n> --output-root <path> --seed <seed>',
  ].join('\n')
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    manifestPath: defaultManifestPath,
    capabilityMatrixPath: defaultCapabilityMatrixPath,
    dryRun: false,
    preflight: false,
    smoke: false,
    full: false,
    allowRealHardKill: false,
    preserveAll: false,
    outputRoot: defaultOutputRoot,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const next = argv[index + 1]
    switch (argument) {
      case '--manifest':
        if (!next) throw new Error('--manifest requires a path')
        options.manifestPath = path.resolve(next)
        index += 1
        break
      case '--capability-matrix':
        if (!next) throw new Error('--capability-matrix requires a path')
        options.capabilityMatrixPath = path.resolve(next)
        index += 1
        break
      case '--variant':
        if (next !== 'PRE_HARDENING' && next !== 'HARDENED') throw new Error('--variant must be PRE_HARDENING or HARDENED')
        options.variant = next
        index += 1
        break
      case '--scenario':
        if (!next) throw new Error('--scenario requires an ID')
        options.scenario = next
        index += 1
        break
      case '--replicates':
        if (!next || !/^\d+$/.test(next)) throw new Error('--replicates must be a non-negative integer')
        options.replicates = Number(next)
        index += 1
        break
      case '--output-root':
        if (!next) throw new Error('--output-root requires a path')
        options.outputRoot = path.resolve(next)
        index += 1
        break
      case '--seed':
        if (!next) throw new Error('--seed requires a value')
        options.seed = next
        index += 1
        break
      case '--dry-run':
        options.dryRun = true
        break
      case '--preflight':
        options.preflight = true
        break
      case '--smoke':
        options.smoke = true
        break
      case '--full':
        options.full = true
        break
      case '--allow-real-hard-kill':
        options.allowRealHardKill = true
        break
      case '--preserve-all':
        options.preserveAll = true
        break
      case '--help':
      case '-h':
        console.log(usage())
        process.exit(0)
        break
      default:
        throw new Error('Unknown argument: ' + argument)
    }
  }
  return options
}

export function validateFullModeOptions(options: CliOptions, preflight = options.preflight || options.dryRun): void {
  if (!options.full) throw new Error('FULL_MODE_REQUIRED')
  if (options.smoke) throw new Error('FULL_AND_SMOKE_ARE_MUTUALLY_EXCLUSIVE')
  if (options.variant || options.scenario || options.replicates !== undefined || options.seed) {
    throw new Error('FULL_MODE_REQUIRES_FROZEN_MANIFEST_SELECTION')
  }
  if (!preflight && !options.allowRealHardKill) throw new Error('FULL_MODE_REQUIRES_EXPLICIT_REAL_HARD_KILL_PERMISSION')
  if (!preflight && process.platform !== 'win32') throw new Error('FULL_MODE_REQUIRES_WINDOWS_FOR_S6')
}

function selectedSeeds(manifest: BenchmarkManifest, options: CliOptions): string[] {
  if (options.seed) return [options.seed]
  return manifest.seed_series.slice(0, options.replicates ?? 1)
}

function adapterFor(
  variant: VariantId,
  manifest: BenchmarkManifest,
  worktreePath: string,
): VersionEvaluationAdapter {
  return variant === 'PRE_HARDENING'
    ? new PreHardeningEvaluationAdapter(repoRoot, manifest, worktreePath)
    : new HardenedEvaluationAdapter(repoRoot, manifest, worktreePath)
}

async function collectFiles(root: string, current = root): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(current, entry.name)
    if (entry.isDirectory()) files.push(...await collectFiles(root, full))
    else files.push(path.relative(root, full))
  }
  return files
}

export async function scanSensitive(root: string): Promise<{ matches: number; categories: string[] }> {
  const categories = new Set<string>()
  let matches = 0
  for (const relative of await collectFiles(root)) {
    const full = path.join(root, relative)
    const content = await readFile(full, 'utf8').catch(() => '')
    for (const sentinel of sensitiveSentinels) {
      if (content.includes(sentinel)) {
        matches += 1
        categories.add(sentinel)
      }
    }
  }
  return { matches, categories: [...categories].sort() }
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

export async function assertControllerBaseline(requireClean: boolean): Promise<string> {
  const head = await runCommand('git', ['rev-parse', 'HEAD'], repoRoot, 30000)
  if (head.code !== 0) throw new Error('Unable to read current controller HEAD')
  const currentHead = head.stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(currentHead)) throw new Error('Controller harness HEAD is invalid')
  const diffCheck = await runCommand('git', ['diff', '--check'], repoRoot, 30000)
  if (diffCheck.code !== 0) throw new Error('Current source has whitespace errors')
  if (requireClean) {
    const status = await runCommand('git', ['status', '--short'], repoRoot, 30000)
    if (status.code !== 0 || status.stdout.trim() !== '') throw new Error('Canonical controller source must be clean')
  }
  return currentHead
}

async function assertFrozenManifestDigest(digest: string, manifestPath: string): Promise<void> {
  await assertCanonicalManifestDigest({
    manifestPath,
    observedCanonicalDigest: digest,
    expectedCanonicalDigest: FROZEN_MANIFEST_DIGEST,
    rawFileSha256: await rawManifestFileSha256(manifestPath),
  })
}

async function capabilityMatrix(manifest: BenchmarkManifest, adapters: VersionEvaluationAdapter[]): Promise<unknown> {
  return {
    benchmark_version: manifest.benchmark_version,
    generated_for: 'IMPLEMENTATION_SMOKE',
    variants: adapters.map(adapter => adapter.capabilityProbe()),
  }
}

function planFor(manifest: BenchmarkManifest, matrix: FrozenCapabilityMatrix): CanonicalPlanSlot[] {
  const plan = buildCanonicalExecutionPlan(manifest, matrix)
  assertCanonicalPlan(manifest, plan)
  assertFrozenPlanCounts(plan)
  return plan
}

async function loadPlan(manifest: BenchmarkManifest, capabilityMatrixPath: string): Promise<{ matrix: FrozenCapabilityMatrix; plan: CanonicalPlanSlot[] }> {
  const matrix = await loadFrozenCapabilityMatrix(capabilityMatrixPath, manifest)
  return { matrix, plan: planFor(manifest, matrix) }
}

async function runSmoke(options: CliOptions, manifest: BenchmarkManifest, manifestDigest: string): Promise<string> {
  await assertControllerBaseline(false)
  const outputRoot = path.join(options.outputRoot, 'implementation-smoke-' + Date.now() + '-' + randomUUID().slice(0, 8))
  await mkdir(outputRoot, { recursive: true })
  const tempRoot = await createBenchmarkTempRoot()
  const worktrees: Array<{ variant: VariantId; path: string }> = []
  const records: BenchmarkRunRecord[] = []
  const preflights: unknown[] = []
  const smokeFailures: string[] = []
  try {
    for (const variant of ['PRE_HARDENING', 'HARDENED'] as VariantId[]) {
      const created = await createDetachedWorktree({
        repoRoot,
        benchmarkTempRoot: tempRoot,
        outputsRoot: options.outputRoot,
        variant,
        manifest,
      })
      worktrees.push({ variant, path: created.path })
      const adapter = adapterFor(variant, manifest, created.path)
      const preflight = await adapter.preflight(true)
      preflights.push(preflight)
      const seed = selectedSeeds(manifest, options)[0] ?? manifest.seed_series[0]!
      const runRoot = path.join(tempRoot, variant.toLowerCase() + '-smoke')
      const evidenceRoot = path.join(outputRoot, variant.toLowerCase())
      await mkdir(runRoot, { recursive: true })
      await mkdir(evidenceRoot, { recursive: true })
      const observation = await adapter.runS0Smoke({
        manifest,
        worktreePath: created.path,
        runRoot,
        outputRoot: evidenceRoot,
        seed,
      })
      const record = makeS0Record({
        manifest,
        adapter,
        observation,
        replicateIndex: 1,
        seed,
        evidenceDirectory: evidenceRoot,
      })
      records.push(record)
      if (record.result_classification !== 'PASS') {
        smokeFailures.push(variant + ': ' + (observation.error ?? record.result_classification))
      }
      if (observation.real_provider_calls !== 0 || observation.child_process_count !== 0) {
        smokeFailures.push(variant + ': provider/child-process boundary violated')
      }
    }
    const capabilities = await capabilityMatrix(manifest, [
      adapterFor('PRE_HARDENING', manifest, worktrees[0]!.path),
      adapterFor('HARDENED', manifest, worktrees[1]!.path),
    ])
    await writeBenchmarkOutputs({
      outputRoot,
      manifest,
      manifestDigest,
      records,
      capabilities,
      purpose: 'IMPLEMENTATION_SMOKE',
    })
    await writeJson(path.join(outputRoot, 'preflight.json'), preflights)
    await writeJson(path.join(outputRoot, 'smoke-summary.json'), {
      purpose: 'IMPLEMENTATION_SMOKE',
      canonical_benchmark_run: false,
      records: records.length,
      pass_count: records.filter(record => record.result_classification === 'PASS').length,
      failures: smokeFailures,
      real_provider_calls: 0,
      victim_child_processes: 0,
      safe_additional_smoke: 'NONE',
    })
    const security = await scanSensitive(outputRoot)
    await writeJson(path.join(outputRoot, 'security-scan.json'), security)
    if (security.matches !== 0) smokeFailures.push('sensitive sentinel match detected')
    if (smokeFailures.length > 0) throw new Error('Implementation smoke failed: ' + smokeFailures.join('; '))
    for (const worktree of worktrees) {
      if (!await verifyWorktreeClean(worktree.path)) throw new Error('Benchmark worktree became dirty: ' + worktree.variant)
    }
    return outputRoot
  } finally {
    if (!options.preserveAll) {
      for (const worktree of [...worktrees].reverse()) {
        await removeDetachedWorktree({
          repoRoot,
          worktreePath: worktree.path,
          benchmarkTempRoot: tempRoot,
          outputsRoot: options.outputRoot,
        }).catch(() => undefined)
      }
    } else if (worktrees.length > 0) {
      await writeJson(path.join(outputRoot, 'preserved-worktrees.json'), worktrees)
    }
  }
}

async function runFullPreflight(options: CliOptions, manifest: BenchmarkManifest, digest: string): Promise<string> {
  validateFullModeOptions(options, true)
  const harnessCommit = await assertControllerBaseline(false)
  await assertFrozenManifestDigest(digest, options.manifestPath)
  const { matrix, plan } = await loadPlan(manifest, options.capabilityMatrixPath)
  const identity = createCanonicalExecutionIdentity({
    harness_commit: harnessCommit,
    manifest_digest: digest,
    manifest,
  })
  const outputRoot = await createExecutionOutputRoot({
    parent_root: options.outputRoot,
    identity,
    source_root: repoRoot,
    outputs_root: defaultOutputRoot,
    prefix: 'tooling-repair-smoke',
  })
  const counts = plan.reduce((result, slot) => {
    result[slot.capability] += 1
    return result
  }, { SUPPORTED: 0, UNSUPPORTED: 0, HARNESS_INCOMPATIBLE: 0 } as Record<'SUPPORTED' | 'UNSUPPORTED' | 'HARNESS_INCOMPATIBLE', number>)
  await writeJson(path.join(outputRoot, 'provenance.json'), {
    purpose: 'TOOLING_REPAIR_PREFLIGHT',
    canonical_benchmark_run: false,
    benchmark_version: manifest.benchmark_version,
    harness_commit: harnessCommit,
    manifest_digest: digest,
    pre_hardening_commit: manifest.variants.find(variant => variant.id === 'PRE_HARDENING')?.commit,
    hardened_commit: manifest.variants.find(variant => variant.id === 'HARDENED')?.commit,
    execution_id: identity.execution_id,
    real_provider: false,
    victim_child_processes: false,
    records_produced: 0,
  })
  await writeJson(path.join(outputRoot, 'capability-matrix.json'), matrix)
  await writeJson(path.join(outputRoot, 'canonical-plan.json'), { plan, counts, record_slots: plan.length })
  await writeJson(path.join(outputRoot, 'preflight-summary.json'), {
    purpose: 'TOOLING_REPAIR_PREFLIGHT',
    canonical_benchmark_run: false,
    canonical_records: 0,
    runtime_replicates_started: 0,
    s6_hard_kills: 0,
    real_provider_calls: 0,
    plan_slots: plan.length,
    executable_slots: counts.SUPPORTED,
    unsupported_slots: counts.UNSUPPORTED,
    harness_incompatible_slots: counts.HARNESS_INCOMPATIBLE,
    worktrees_created: false,
  })
  const security = await scanSensitive(outputRoot)
  await writeJson(path.join(outputRoot, 'security-scan.json'), security)
  if (security.matches !== 0) throw new Error('TOOLING_PREFLIGHT_SENSITIVE_MATCH')
  return outputRoot
}

async function persistCanonicalRecord(
  outputRoot: string,
  record: BenchmarkRunRecord,
  seenKeys: Set<string>,
  manifest: BenchmarkManifest,
): Promise<void> {
  try {
    assertTimingIntegrity(record)
    assertValidBenchmarkRunRecord(record, manifest)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('TIMING_INTEGRITY_FAILURE:')) {
      throw new BenchmarkToolingError(error.message)
    }
    throw error
  }
  const key = canonicalKey({
    variant: record.runtime_variant,
    scenario_id: record.scenario_id,
    replicate_index: record.replicate_index,
  })
  if (seenKeys.has(key)) throw new Error('CANONICAL_RECORD_COLLISION:' + key)
  seenKeys.add(key)
  await appendFile(path.join(outputRoot, 'results.jsonl'), JSON.stringify(record) + '\n', 'utf8')
}

async function normalizeScenarioExecution(args: {
  execution: ScenarioExecution
  slot: CanonicalPlanSlot
  identity: CanonicalExecutionIdentity
  manifest: BenchmarkManifest
  evidenceDirectory: string
}): Promise<BenchmarkRunRecord> {
  if (args.execution.record) {
    return {
      ...args.execution.record,
      purpose: 'CANONICAL_BENCHMARK',
      canonical_benchmark_run: true,
      canonical_execution_id: args.identity.execution_id,
      runtime_variant: args.slot.variant,
      source_commit: args.slot.source_commit,
      scenario_id: args.slot.scenario_id,
      replicate_index: args.slot.replicate_index,
      seed: args.slot.seed,
      evidence_directory: args.evidenceDirectory,
    }
  }
  if (args.execution.observation && args.slot.scenario_id === 'S0') {
    const adapter: VersionEvaluationAdapter = {
      variant: args.slot.variant,
      commit: args.slot.source_commit,
      preflight: async () => { throw new Error('not used') },
      capabilityProbe: () => { throw new Error('not used') },
      runS0Smoke: async () => args.execution.observation!,
      prepareWorkload: async () => { throw new Error('not used') },
      executeScenario: async () => args.execution,
      injectFault: async () => ({ executed: false, recovery_authority_used: false as const }),
      observeRuntime: async () => ({}),
      collectEvidence: async () => ({}),
      classifyResult: ({ capability, taskSuccess }) => capability === 'SUPPORTED' && taskSuccess ? 'PASS' : 'RUNTIME_CRASH',
      cleanup: async () => undefined,
      classifyCapability: () => 'SUPPORTED',
    }
    const record = makeS0Record({
      manifest: args.manifest,
      adapter,
      observation: args.execution.observation,
      replicateIndex: args.slot.replicate_index,
      seed: args.slot.seed,
      evidenceDirectory: args.evidenceDirectory,
      purpose: 'CANONICAL_BENCHMARK',
      canonicalExecutionId: args.identity.execution_id,
    })
    return record
  }
  throw new Error(`SCENARIO_EXECUTION_RECORD_MISSING:${args.slot.variant}/${args.slot.scenario_id}`)
}

async function runCanonical(options: CliOptions, manifest: BenchmarkManifest, digest: string): Promise<string> {
  validateFullModeOptions(options, false)
  const harnessCommit = await assertControllerBaseline(true)
  await assertFrozenManifestDigest(digest, options.manifestPath)
  const { matrix, plan } = await loadPlan(manifest, options.capabilityMatrixPath)
  if (plan.some(slot => slot.real_hard_kill && slot.capability === 'SUPPORTED')) {
    assertS6CanonicalExecutorReady()
  }
  const identity = createCanonicalExecutionIdentity({
    harness_commit: harnessCommit,
    manifest_digest: digest,
    manifest,
  })
  const outputRoot = await createCanonicalOutputRoot({
    parent_root: options.outputRoot,
    identity,
    source_root: repoRoot,
    outputs_root: defaultOutputRoot,
  })
  await writeJson(path.join(outputRoot, 'provenance.json'), {
    purpose: 'CANONICAL_BENCHMARK',
    canonical_benchmark_run: true,
    benchmark_version: manifest.benchmark_version,
    harness_commit: harnessCommit,
    manifest_digest: digest,
    execution_id: identity.execution_id,
    started_at: identity.started_at,
    real_provider: false,
    victim_child_processes: false,
    plan_slots: plan.length,
  })
  await writeJson(path.join(outputRoot, 'canonical-plan.json'), plan)
  const tempRoot = await createBenchmarkTempRoot()
  const worktrees: Array<{ variant: VariantId; path: string }> = []
  const adapters = new Map<VariantId, VersionEvaluationAdapter>()
  const records: BenchmarkRunRecord[] = []
  const seenKeys = new Set<string>()
  try {
    for (const variant of ['PRE_HARDENING', 'HARDENED'] as VariantId[]) {
      const created = await createDetachedWorktree({
        repoRoot,
        benchmarkTempRoot: tempRoot,
        outputsRoot: options.outputRoot,
        variant,
        manifest,
      })
      if (!await verifyWorktreeClean(created.path)) throw new Error('BENCHMARK_SOURCE_CONTAMINATION:' + variant)
      worktrees.push({ variant, path: created.path })
      const adapter = adapterFor(variant, manifest, created.path)
      adapters.set(variant, adapter)
    }
    const preflights = []
    for (const variant of ['PRE_HARDENING', 'HARDENED'] as VariantId[]) {
      const worktree = worktrees.find(item => item.variant === variant)!
      const installed = await installDependencies(worktree.path, manifest.timeouts_ms.preflight)
      if (installed.code !== 0) throw new Error('Dependency installation failed for ' + variant)
      preflights.push(await dependencyPreflight(worktree.path))
    }
    await writeJson(path.join(outputRoot, 'dependency-preflight.json'), preflights)
    await writeFile(path.join(outputRoot, 'results.jsonl'), '', 'utf8')
    for (const slot of plan) {
      const evidenceDirectory = path.join(outputRoot, 'evidence', slot.variant, slot.scenario_id, String(slot.replicate_index))
      await mkdir(evidenceDirectory, { recursive: true })
      let record: BenchmarkRunRecord
      if (slot.capability !== 'SUPPORTED') {
        record = createUnsupportedRecord({ manifest, slot, identity, evidenceDirectory })
      } else {
        if (slot.real_hard_kill && (!options.allowRealHardKill || process.platform !== 'win32')) {
          throw new Error('SAFETY_ABORT: S6 real hard-kill gate not satisfied')
        }
        const adapter = adapters.get(slot.variant)!
        const runRoot = path.join(tempRoot, `${slot.variant.toLowerCase()}-${slot.scenario_id}-${slot.replicate_index}`)
        await mkdir(runRoot, { recursive: true })
        await adapter.prepareWorkload({ runRoot })
        await adapter.injectFault({ scenarioId: slot.scenario_id, execute: slot.scenario_id !== 'S0' })
        const execution = await adapter.executeScenario({
          scenarioId: slot.scenario_id,
          runRoot,
          outputRoot: evidenceDirectory,
          seed: slot.seed,
          canonical_benchmark_run: true,
          allow_real_hard_kill: options.allowRealHardKill,
        })
        record = await normalizeScenarioExecution({ execution, slot, identity, manifest, evidenceDirectory })
      }
      await persistCanonicalRecord(outputRoot, record, seenKeys, manifest)
      records.push(record)
    }
    assertCanonicalAggregationReady({ manifest, identity, plan, records })
    await writeBenchmarkOutputs({
      outputRoot,
      manifest,
      manifestDigest: digest,
      records,
      capabilities: matrix,
      purpose: 'CANONICAL_BENCHMARK',
      canonicalExecutionId: identity.execution_id,
    })
    const security = await scanSensitive(outputRoot)
    await writeJson(path.join(outputRoot, 'security-scan.json'), security)
    if (security.matches !== 0) throw new Error('CANONICAL_SENSITIVE_MATCH')
    return outputRoot
  } finally {
    if (!options.preserveAll) {
      for (const worktree of [...worktrees].reverse()) {
        await removeDetachedWorktree({
          repoRoot,
          worktreePath: worktree.path,
          benchmarkTempRoot: tempRoot,
          outputsRoot: options.outputRoot,
        }).catch(() => undefined)
      }
    } else if (worktrees.length > 0) {
      await writeJson(path.join(outputRoot, 'preserved-worktrees.json'), worktrees)
    }
  }
}

async function runDryRun(options: CliOptions, manifest: BenchmarkManifest, digest: string): Promise<void> {
  const scenarios = options.scenario ? manifest.scenarios.filter(scenario => scenario.id === options.scenario) : manifest.scenarios
  if (scenarios.length === 0) throw new Error('Unknown scenario: ' + options.scenario)
  console.log(JSON.stringify({
    benchmark_version: manifest.benchmark_version,
    manifest_digest: digest,
    mode: 'DRY_RUN',
    variants: manifest.variants,
    scenarios: scenarios.map(scenario => ({
      id: scenario.id,
      name: scenario.name,
      repetitions: manifest.repetitions[scenario.id],
      real_hard_kill: scenario.real_hard_kill,
      expected_evidence_level: scenario.expected_evidence_level,
    })),
    full_execution_enabled: true,
    real_hard_kill_enabled: options.allowRealHardKill,
  }, null, 2))
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv)
  const { manifest, digest } = await loadManifest(options.manifestPath)
  if (options.full) {
    if (options.dryRun || options.preflight) {
      const outputRoot = await runFullPreflight(options, manifest, digest)
      console.log(JSON.stringify({
        mode: 'TOOLING_REPAIR_PREFLIGHT',
        output_root: outputRoot,
        canonical_benchmark_run_count: 0,
        canonical_records: 0,
        runtime_replicates_started: 0,
        s6_real_hard_kill_benchmark_run_count: 0,
      }, null, 2))
      return
    }
    const outputRoot = await runCanonical(options, manifest, digest)
    console.log(JSON.stringify({
      mode: 'CANONICAL_BENCHMARK',
      output_root: outputRoot,
      canonical_benchmark_run_count: 1,
      full_benchmark_executed: true,
    }, null, 2))
    return
  }
  if (!options.dryRun && !options.smoke) options.dryRun = true
  if (options.dryRun) await runDryRun(options, manifest, digest)
  if (options.smoke) {
    const outputRoot = await runSmoke(options, manifest, digest)
    console.log(JSON.stringify({
      mode: 'IMPLEMENTATION_SMOKE',
      output_root: outputRoot,
      canonical_benchmark_run_count: 0,
      s6_real_hard_kill_benchmark_run_count: 0,
      full_benchmark_executed: false,
    }, null, 2))
  }
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? '')).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
