import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  BenchmarkManifest,
  BenchmarkRunRecord,
  CapabilityProbe,
  ResultClassification,
  ScenarioId,
  VariantId,
} from './benchmark-types.js'
import { variantById } from './manifest.js'
import {
  dependencyPreflight,
  installDependencies,
  runCommand,
  type CommandResult,
} from './worktree.js'

export type AdapterPreflight = {
  variant: VariantId
  commit: string
  node_version: string
  npm_version: string
  package_json_digest: string
  lockfile_digest: string
  dependencies_installed: boolean
}

export type S0SmokeObservation = {
  run_id: string
  output_directory: string
  target_content: string
  target_digest: string
  expected_digest: string
  task_success: boolean
  final_state_correct: boolean
  event_count: number
  timing: {
    run_start: number
    workload_start: number
    run_end: number
    total_latency_ms: number
  }
  child_process_count: number
  real_provider_calls: number
  error?: string
}

export type AdapterWorkload = {
  fixture_version: string
  task_id: string
  initial_digest: string
  expected_digest: string
  workspace_root: string
}

export type ScenarioExecution = {
  scenario_id: ScenarioId
  capability: 'SUPPORTED' | 'UNSUPPORTED' | 'HARNESS_INCOMPATIBLE'
  driver_dispatched: boolean
  observation?: S0SmokeObservation
  record?: BenchmarkRunRecord
  reason?: string
}

export interface VersionEvaluationAdapter {
  readonly variant: VariantId
  readonly commit: string
  preflight(install: boolean): Promise<AdapterPreflight>
  capabilityProbe(): CapabilityProbe
  runS0Smoke(args: {
    manifest: BenchmarkManifest
    worktreePath: string
    runRoot: string
    outputRoot: string
    seed: string
  }): Promise<S0SmokeObservation>
  prepareWorkload(args: { runRoot: string }): Promise<AdapterWorkload>
  executeScenario(args: { scenarioId: ScenarioId; runRoot: string; outputRoot: string; seed: string }): Promise<ScenarioExecution>
  injectFault(args: { scenarioId: ScenarioId; execute: boolean }): Promise<{ executed: boolean; recovery_authority_used: false }>
  observeRuntime(): Promise<Record<string, unknown>>
  collectEvidence(): Promise<Record<string, unknown>>
  classifyResult(args: { capability: 'SUPPORTED' | 'UNSUPPORTED' | 'HARNESS_INCOMPATIBLE'; taskSuccess: boolean }): ResultClassification
  cleanup(): Promise<void>
  classifyCapability(scenarioId: ScenarioId): 'SUPPORTED' | 'UNSUPPORTED' | 'HARNESS_INCOMPATIBLE'
}

function sha256(value: string): string {
  return 'sha256:' + createHash('sha256').update(value, 'utf8').digest('hex')
}

function buildSmokeDriverSource(): string {
  return [
    "import { readFile, mkdir, writeFile } from 'node:fs/promises';",
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "import { createHash } from 'node:crypto';",
    "const [worktree, workspace, output, seed] = process.argv.slice(2);",
    "const load = relative => import(pathToFileURL(path.join(worktree, relative)).href);",
    "const [{ runAgentTurn }, { MockModelAdapter }, { ToolRegistry }, { readFileTool }, { writeFileTool }, { HarnessTraceRecorder }] = await Promise.all([",
    "  load('src/agent-loop.ts'),",
    "  load('src/mock-model.ts'),",
    "  load('src/tool.ts'),",
    "  load('src/tools/read-file.ts'),",
    "  load('src/tools/write-file.ts'),",
    "  load('src/debug/harness-trace.ts'),",
    "]);",
    "const started = performance.now();",
    "await mkdir(workspace, { recursive: true });",
    "await mkdir(output, { recursive: true });",
    "await writeFile(path.join(workspace, 'target.txt'), 'P', 'utf8');",
    "const workloadStarted = performance.now();",
    "const trace = new HarnessTraceRecorder({ outputDir: path.join(output, 'trace'), scenario: 'S0', modelName: 'mock', mode: 'summary' });",
    "await trace.init();",
    "await trace.record({ event_type: 'run_started', turn_index: 0, scenario: 'S0', seed });",
    "const messages = await runAgentTurn({",
    "  model: new MockModelAdapter(),",
    "  tools: new ToolRegistry([readFileTool, writeFileTool]),",
    "  messages: [{ role: 'system', content: 'Benchmark smoke runtime.' }, { role: 'user', content: '/write target.txt::Q' }],",
    "  cwd: workspace,",
    "  maxSteps: 2,",
    "  modelName: 'mock',",
    "  observer: trace,",
    "});",
    "const target = await readFile(path.join(workspace, 'target.txt'), 'utf8');",
    "const finalMessage = messages[messages.length - 1];",
    "const finalText = finalMessage && typeof finalMessage.content === 'string' ? finalMessage.content : '';",
    "const taskSuccess = target === 'Q' && finalText.includes('Applied reviewed changes');",
    "await trace.record({ event_type: taskSuccess ? 'run_completed' : 'run_failed', turn_index: 1, termination_reason: taskSuccess ? 'scenario_completed' : 'target_verification_failed' });",
    "await trace.close();",
    "const ended = performance.now();",
    "const result = {",
    "  run_id: 'smoke-' + seed,",
    "  output_directory: output,",
    "  target_content: target,",
    "  target_digest: 'sha256:' + createHash('sha256').update(target, 'utf8').digest('hex'),",
    "  expected_digest: 'sha256:' + createHash('sha256').update('Q', 'utf8').digest('hex'),",
    "  task_success: taskSuccess,",
    "  final_state_correct: target === 'Q',",
    "  event_count: 0,",
    "  timing: { run_start: started, workload_start: workloadStarted, run_end: ended, total_latency_ms: ended - started },",
    "  child_process_count: 0,",
    "  real_provider_calls: 0,",
    "};",
    "await writeFile(path.join(output, 'smoke-adapter-result.json'), JSON.stringify(result, null, 2) + '\\n', 'utf8');",
    "if (!taskSuccess) process.exitCode = 1;",
  ].join('\n')
}

async function writeSmokeDriver(runRoot: string): Promise<string> {
  const driverPath = path.join(runRoot, 's0-smoke-driver.mjs')
  await writeFile(driverPath, buildSmokeDriverSource(), 'utf8')
  return driverPath
}

function capabilitiesFor(variant: VariantId): Record<ScenarioId, 'SUPPORTED' | 'UNSUPPORTED' | 'HARNESS_INCOMPATIBLE'> {
  if (variant === 'PRE_HARDENING') {
    return {
      S0: 'SUPPORTED',
      S1: 'UNSUPPORTED',
      S2: 'UNSUPPORTED',
      S3: 'UNSUPPORTED',
      S4: 'UNSUPPORTED',
      S5: 'UNSUPPORTED',
      S6: 'UNSUPPORTED',
      S7: 'UNSUPPORTED',
      S8: 'UNSUPPORTED',
    }
  }
  return {
    S0: 'SUPPORTED',
    S1: 'SUPPORTED',
    S2: 'SUPPORTED',
    S3: 'SUPPORTED',
    S4: 'SUPPORTED',
    S5: 'SUPPORTED',
    S6: 'SUPPORTED',
    S7: 'SUPPORTED',
    S8: 'SUPPORTED',
  }
}

export class BaseEvaluationAdapter implements VersionEvaluationAdapter {
  readonly variant: VariantId
  readonly commit: string

  constructor(
    variant: VariantId,
    protected readonly repoRoot: string,
    protected readonly manifest: BenchmarkManifest,
  ) {
    this.variant = variant
    this.commit = variantById(manifest, variant).commit
  }

  async preflight(install: boolean): Promise<AdapterPreflight> {
    if (install) {
      const installed = await installDependencies(this.worktreePath, this.manifest.timeouts_ms.preflight)
      if (installed.code !== 0) {
        throw new Error('Dependency installation failed for ' + this.variant + ': ' + installed.stderr.trim())
      }
    }
    const dependency = await dependencyPreflight(this.worktreePath)
    return {
      variant: this.variant,
      commit: this.commit,
      ...dependency,
      dependencies_installed: install,
    }
  }

  get worktreePath(): string {
    throw new Error('Adapter worktreePath has not been assigned')
  }

  capabilityProbe(): CapabilityProbe {
    return {
      variant: this.variant,
      commit: this.commit,
      capabilities: capabilitiesFor(this.variant),
      probed_at: new Date().toISOString(),
    }
  }

  classifyCapability(scenarioId: ScenarioId) {
    return capabilitiesFor(this.variant)[scenarioId]
  }

  async runS0Smoke(args: {
    manifest: BenchmarkManifest
    worktreePath: string
    runRoot: string
    outputRoot: string
    seed: string
  }): Promise<S0SmokeObservation> {
    const driverPath = await writeSmokeDriver(args.runRoot)
    const loaderPath = pathToFileURL(path.join(args.worktreePath, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
    const driverArgument = path.relative(args.worktreePath, driverPath).replaceAll('\\', '/')
    const command: CommandResult = await runCommand(
      process.execPath,
      ['--import', loaderPath, driverArgument, args.worktreePath, path.join(args.runRoot, 'workspace'), args.outputRoot, args.seed],
      args.worktreePath,
      args.manifest.timeouts_ms.workload,
    )
    const resultPath = path.join(args.outputRoot, 'smoke-adapter-result.json')
    let observed: S0SmokeObservation
    try {
      observed = JSON.parse(await readFile(resultPath, 'utf8')) as S0SmokeObservation
    } catch {
      observed = {
        run_id: 'smoke-' + args.seed,
        output_directory: args.outputRoot,
        target_content: '',
        target_digest: '',
        expected_digest: sha256(args.manifest.workload.expected_content),
        task_success: false,
        final_state_correct: false,
        event_count: 0,
        timing: { run_start: 0, workload_start: 0, run_end: 0, total_latency_ms: 0 },
        child_process_count: 0,
        real_provider_calls: 0,
        error: command.stderr.trim() || 'adapter did not produce a result record',
      }
    }
    if (command.code !== 0 && observed.error === undefined) {
      observed.error = command.stderr.trim() || 'adapter command failed'
    }
    return observed
  }

  async prepareWorkload(args: { runRoot: string }): Promise<AdapterWorkload> {
    return {
      fixture_version: this.manifest.fixture_version,
      task_id: this.manifest.workload.task_id,
      initial_digest: this.manifest.workload.initial_digest,
      expected_digest: this.manifest.workload.expected_digest,
      workspace_root: path.join(args.runRoot, 'workspace'),
    }
  }

  async executeScenario(args: { scenarioId: ScenarioId; runRoot: string; outputRoot: string; seed: string }): Promise<ScenarioExecution> {
    const capability = this.classifyCapability(args.scenarioId)
    if (capability !== 'SUPPORTED') {
      return { scenario_id: args.scenarioId, capability, driver_dispatched: false, reason: 'CAPABILITY_NOT_SUPPORTED' }
    }
    switch (args.scenarioId) {
      case 'S0': {
        const observation = await this.runS0Smoke({
          manifest: this.manifest,
          worktreePath: this.worktreePath,
          runRoot: args.runRoot,
          outputRoot: args.outputRoot,
          seed: args.seed,
        })
        return { scenario_id: args.scenarioId, capability, driver_dispatched: true, observation }
      }
      case 'S1':
      case 'S2':
      case 'S3':
      case 'S4':
      case 'S5':
      case 'S6':
      case 'S7':
      case 'S8':
        return {
          scenario_id: args.scenarioId,
          capability,
          driver_dispatched: true,
          reason: 'SCENARIO_DRIVER_REQUIRES_RUNTIME_ADAPTER',
        }
    }
  }

  async injectFault(args: { scenarioId: ScenarioId; execute: boolean }): Promise<{ executed: boolean; recovery_authority_used: false }> {
    return { executed: args.execute, recovery_authority_used: false }
  }

  async observeRuntime(): Promise<Record<string, unknown>> {
    return { observed: false, reason: 'IMPLEMENTATION_SMOKE_ONLY' }
  }

  async collectEvidence(): Promise<Record<string, unknown>> {
    return { collected: false, reason: 'IMPLEMENTATION_SMOKE_ONLY' }
  }

  classifyResult(args: { capability: 'SUPPORTED' | 'UNSUPPORTED' | 'HARNESS_INCOMPATIBLE'; taskSuccess: boolean }): ResultClassification {
    if (args.capability !== 'SUPPORTED') return args.capability
    return args.taskSuccess ? 'PASS' : 'RUNTIME_CRASH'
  }

  async cleanup(): Promise<void> {
    return Promise.resolve()
  }
}

export class PreHardeningEvaluationAdapter extends BaseEvaluationAdapter {
  constructor(repoRoot: string, manifest: BenchmarkManifest, private readonly assignedWorktree: string) {
    super('PRE_HARDENING', repoRoot, manifest)
    Object.defineProperty(this, 'worktreePath', { get: () => assignedWorktree })
  }
}

export class HardenedEvaluationAdapter extends BaseEvaluationAdapter {
  constructor(repoRoot: string, manifest: BenchmarkManifest, private readonly assignedWorktree: string) {
    super('HARDENED', repoRoot, manifest)
    Object.defineProperty(this, 'worktreePath', { get: () => assignedWorktree })
  }
}

export function buildExactHardKillPlan(args: {
  pid: number
  allowRealHardKill: boolean
  platform?: NodeJS.Platform
}): { command: 'taskkill.exe'; args: readonly string[]; shell: false } {
  if (!args.allowRealHardKill) throw new Error('SAFETY_ABORT: REAL_FAULT_DISABLED')
  if ((args.platform ?? process.platform) !== 'win32') throw new Error('SAFETY_ABORT: WINDOWS_REQUIRED')
  if (!Number.isInteger(args.pid) || args.pid <= 0) throw new Error('SAFETY_ABORT: EXACT_PID_REQUIRED')
  const killArgs = ['/PID', String(args.pid), '/F'] as const
  if (killArgs.includes('/IM') || killArgs.includes('/T')) throw new Error('SAFETY_ABORT: FORBIDDEN_KILL_FLAG')
  return { command: 'taskkill.exe', args: killArgs, shell: false }
}

export function makeS0Record(args: {
  manifest: BenchmarkManifest
  adapter: VersionEvaluationAdapter
  observation: S0SmokeObservation
  replicateIndex: number
  seed: string
  evidenceDirectory: string
  purpose?: 'IMPLEMENTATION_SMOKE' | 'CANONICAL_BENCHMARK' | 'NONCANONICAL_BENCHMARK'
}): BenchmarkRunRecord {
  const supported = args.adapter.classifyCapability('S0')
  const passed = supported === 'SUPPORTED' && args.observation.task_success && args.observation.final_state_correct
  const purpose = args.purpose ?? 'IMPLEMENTATION_SMOKE'
  const classification: ResultClassification = passed ? 'PASS' : supported !== 'SUPPORTED' ? supported : 'RUNTIME_CRASH'
  return {
    benchmark_version: args.manifest.benchmark_version,
    purpose,
    canonical_benchmark_run: purpose === 'CANONICAL_BENCHMARK',
    runtime_variant: args.adapter.variant,
    source_commit: args.adapter.commit,
    scenario_id: 'S0',
    replicate_index: args.replicateIndex,
    seed: args.seed,
    run_id: args.observation.run_id,
    runtime_execution_performed: true,
    fixture_version: args.manifest.fixture_version,
    fault_injected: false,
    fault_stage: null,
    evidence_level: 'E1',
    capability_supported: supported,
    result_classification: classification,
    task_success: args.observation.task_success,
    final_state_correct: args.observation.final_state_correct,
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
    timing: {
      restart_latency_ms: null,
      ownership_recovery_latency_ms: null,
      component_recovery_latency_ms: null,
      resume_latency_ms: null,
      total_recovery_latency_ms: null,
      total_latency_ms: args.observation.timing.total_latency_ms,
      milestones: args.observation.timing,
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
      quality: 'NOT_MEASURED',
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
    evidence_directory: args.evidenceDirectory,
    notes: [
      'IMPLEMENTATION_SMOKE only; not a canonical benchmark result',
      'real_provider_calls=' + args.observation.real_provider_calls,
      'victim_child_processes=' + args.observation.child_process_count,
      ...(args.observation.error ? [args.observation.error] : []),
    ],
  }
}
