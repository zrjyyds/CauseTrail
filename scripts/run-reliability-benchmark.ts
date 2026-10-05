import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  HardenedEvaluationAdapter,
  makeS0Record,
  PreHardeningEvaluationAdapter,
  type VersionEvaluationAdapter,
} from './reliability/adapters.js'
import { loadManifest } from './reliability/manifest.js'
import { writeBenchmarkOutputs } from './reliability/metrics.js'
import type { BenchmarkManifest, BenchmarkRunRecord, VariantId } from './reliability/benchmark-types.js'
import {
  createBenchmarkTempRoot,
  createDetachedWorktree,
  removeDetachedWorktree,
  runCommand,
  verifyWorktreeClean,
} from './reliability/worktree.js'

type CliOptions = {
  manifestPath: string
  variant?: VariantId
  scenario?: string
  replicates?: number
  dryRun: boolean
  smoke: boolean
  full: boolean
  allowRealHardKill: boolean
  preserveAll: boolean
  outputRoot: string
  seed?: string
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const defaultManifestPath = path.join(repoRoot, 'benchmarks', 'reliability', 'benchmark-v1.manifest.json')
const defaultOutputRoot = path.resolve(repoRoot, '..', 'outputs', 'phase-9.6-reliability-evaluation')
const sensitiveSentinels = [
  'SECRET_REAL_KILL_SENTINEL',
  'PRIVATE_CONTEXT_SENTINEL',
  'SECRET_TOOL_PAYLOAD_SENTINEL',
  'SECRET_RESUME_BINDING_SENTINEL',
]

function usage(): string {
  return [
    'Usage: tsx scripts/run-reliability-benchmark.ts [options]',
    '--manifest <path> --variant <PRE_HARDENING|HARDENED> --scenario <S0-S8>',
    '--dry-run --smoke --full --allow-real-hard-kill --preserve-all',
    '--replicates <n> --output-root <path> --seed <seed>',
  ].join('\n')
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    manifestPath: defaultManifestPath,
    dryRun: false,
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

async function assertCurrentBaseline(): Promise<void> {
  const head = await runCommand('git', ['rev-parse', 'HEAD'], repoRoot, 30000)
  if (head.code !== 0) throw new Error('Unable to read current HEAD')
  const expected = '8ec82887b7963bb1caa38269779622fa562cf9eb'
  if (head.stdout.trim() !== expected) throw new Error('Current source HEAD must remain ' + expected)
  const diffCheck = await runCommand('git', ['diff', '--check'], repoRoot, 30000)
  if (diffCheck.code !== 0) throw new Error('Current source has whitespace errors')
}

async function capabilityMatrix(manifest: BenchmarkManifest, adapters: VersionEvaluationAdapter[]): Promise<unknown> {
  return {
    benchmark_version: manifest.benchmark_version,
    generated_for: 'IMPLEMENTATION_SMOKE',
    variants: adapters.map(adapter => adapter.capabilityProbe()),
  }
}

async function runSmoke(options: CliOptions, manifest: BenchmarkManifest, manifestDigest: string): Promise<string> {
  await assertCurrentBaseline()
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
    } else {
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
    full_execution_enabled: false,
    real_hard_kill_enabled: options.allowRealHardKill,
  }, null, 2))
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv)
  const { manifest, digest } = await loadManifest(options.manifestPath)
  if (options.full) throw new Error('FULL_BENCHMARK_EXECUTION_DISABLED_IN_PHASE_9_6_1')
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
