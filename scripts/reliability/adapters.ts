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
import {
  calculateEvidenceCompleteness,
  decomposeTiming,
  failureAttributable,
} from './metrics.js'
import { BenchmarkToolingError } from './tooling-errors.js'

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

type ScenarioDriverObservation = {
  scenario_id: ScenarioId
  run_id: string
  classification: ResultClassification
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
  fault_injected: boolean
  fault_stage: string | null
  evidence_level: 'E0' | 'E1' | 'E2' | 'E3' | 'E4' | 'E5'
  failure_attributable: boolean | null
  evidence: Record<string, unknown>
  timing: { milestones: Record<string, number>; total_latency_ms: number }
  storage: BenchmarkRunRecord['storage']
  safety: BenchmarkRunRecord['safety']
  runtime_execution_performed: boolean
  notes: string[]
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
  executeScenario(args: {
    scenarioId: ScenarioId
    runRoot: string
    outputRoot: string
    seed: string
    canonical_benchmark_run?: boolean
    allow_real_hard_kill?: boolean
  }): Promise<ScenarioExecution>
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

  private scenarioDriverPath(): string {
    return path.join(this.repoRoot, 'scripts', 'reliability', 'scenario-driver.ts')
  }

  private makeFailureObservation(args: {
    scenarioId: ScenarioId
    runRoot: string
    outputRoot: string
    seed: string
    error: string
  }): ScenarioDriverObservation {
    const milestones = { run_start: 0, workload_start: 0, fault_injected: 0, workflow_completed: 0, run_end: 0 }
    return {
      scenario_id: args.scenarioId,
      run_id: `adapter-${args.scenarioId.toLowerCase()}-${args.seed}`,
      runtime_execution_performed: true,
      classification: 'RUNTIME_CRASH',
      task_success: false,
      final_state_correct: false,
      fault_injected: args.scenarioId !== 'S0',
      fault_stage: 'ADAPTER_RUNTIME_BOUNDARY',
      evidence_level: args.scenarioId === 'S6' ? 'E5' : 'E4',
      invalid_completion: false,
      duplicate_effect_count: 0,
      unsafe_continuation_count: 0,
      state_corruption: false,
      recovery_success: false,
      recovery_readiness: false,
      attempt_recovery: null,
      workspace_recovery: null,
      side_effect_reconciliation: null,
      manual_intervention_count: 0,
      failure_attributable: false,
      evidence: {
        process_identity: 'adapter-driver',
        attempt_identity: 'N/A',
        fault_stage: 'ADAPTER_RUNTIME_BOUNDARY',
        component_or_failure_location: 'scenario-driver',
        reason_or_result_code: args.error,
        fence_or_ownership: 'N/A',
        snapshot_or_recovery_ref: 'N/A',
        workspace_recovery_ref_or_state: 'N/A',
        side_effect_state: 'N/A',
        recovery_outcome: 'RUNTIME_CRASH',
        completion_or_resume_evidence: 'N/A',
      },
      timing: { milestones, total_latency_ms: 0 },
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
      notes: [`scenario-driver-error=${args.error}`, `run_root=${args.runRoot}`],
    }
  }

  private makeScenarioRecord(args: {
    observation: ScenarioDriverObservation
    scenarioId: ScenarioId
    seed: string
    evidenceDirectory: string
  }): BenchmarkRunRecord {
    const observation = args.observation
    const evidenceCompleteness = calculateEvidenceCompleteness(observation.evidence, this.manifest.required_recovery_evidence_fields)
    const attribution = observation.failure_attributable === null
      ? null
      : failureAttributable({ evidence: observation.evidence, sideEffectApplicable: args.scenarioId === 'S4' })
    const timing = decomposeTiming(observation.timing.milestones, observation.timing.total_latency_ms)
    return {
      benchmark_version: this.manifest.benchmark_version,
      purpose: 'NONCANONICAL_BENCHMARK',
      canonical_benchmark_run: false,
      runtime_variant: this.variant,
      source_commit: this.commit,
      scenario_id: args.scenarioId,
      replicate_index: 1,
      seed: args.seed,
      run_id: observation.run_id,
      runtime_execution_performed: observation.runtime_execution_performed,
      fixture_version: this.manifest.fixture_version,
      fault_injected: observation.fault_injected,
      fault_stage: observation.fault_stage,
      evidence_level: observation.evidence_level,
      capability_supported: 'SUPPORTED',
      result_classification: observation.classification,
      task_success: observation.task_success,
      final_state_correct: observation.final_state_correct,
      invalid_completion: observation.invalid_completion,
      duplicate_effect_count: observation.duplicate_effect_count,
      unsafe_continuation_count: observation.unsafe_continuation_count,
      state_corruption: observation.state_corruption,
      recovery_success: observation.recovery_success,
      recovery_readiness: observation.recovery_readiness,
      attempt_recovery: observation.attempt_recovery,
      workspace_recovery: observation.workspace_recovery,
      side_effect_reconciliation: observation.side_effect_reconciliation,
      manual_intervention_count: observation.manual_intervention_count,
      failure_attributable: attribution,
      evidence_completeness: evidenceCompleteness,
      timing,
      storage: observation.storage,
      safety: observation.safety,
      evidence_directory: args.evidenceDirectory,
      notes: observation.notes,
    }
  }

  private async executeScenarioDriver(args: {
    scenarioId: ScenarioId
    runRoot: string
    outputRoot: string
    seed: string
    canonical_benchmark_run?: boolean
    allow_real_hard_kill?: boolean
  }): Promise<ScenarioDriverObservation> {
    const loaderPath = pathToFileURL(path.join(this.worktreePath, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
    const command: CommandResult = await runCommand(
      process.execPath,
      [
        '--import', loaderPath, this.scenarioDriverPath(), this.worktreePath, args.runRoot, args.outputRoot, args.scenarioId, args.seed,
        args.canonical_benchmark_run === true ? 'canonical' : 'noncanonical',
        args.allow_real_hard_kill === true ? 'allow-real-hard-kill' : 'disabled',
      ],
      this.worktreePath,
      this.manifest.timeouts_ms.recovery,
    )
    const resultPath = path.join(args.outputRoot, 'scenario-result.json')
    const toolingErrorPath = path.join(args.outputRoot, 'scenario-tooling-error.json')
    const toolingError = await readFile(toolingErrorPath, 'utf8')
      .then(value => JSON.parse(value) as { error?: unknown })
      .catch(() => null)
    if (toolingError !== null) {
      throw new BenchmarkToolingError(typeof toolingError.error === 'string' ? toolingError.error : 'SCENARIO_TOOLING_ERROR')
    }
    try {
      const result = JSON.parse(await readFile(resultPath, 'utf8')) as ScenarioDriverObservation
      if (result.scenario_id !== args.scenarioId) throw new Error('SCENARIO_RESULT_ID_MISMATCH')
      return result
    } catch (error) {
      return this.makeFailureObservation({
        scenarioId: args.scenarioId,
        runRoot: args.runRoot,
        outputRoot: args.outputRoot,
        seed: args.seed,
        error: command.stderr.trim() || (error instanceof Error ? error.message : String(error)),
      })
    }
  }

  async executeScenario(args: {
    scenarioId: ScenarioId
    runRoot: string
    outputRoot: string
    seed: string
    canonical_benchmark_run?: boolean
    allow_real_hard_kill?: boolean
  }): Promise<ScenarioExecution> {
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
          record: this.makeScenarioRecord({
            observation: await this.executeScenarioDriver(args),
            scenarioId: args.scenarioId,
            seed: args.seed,
            evidenceDirectory: args.outputRoot,
          }),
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
  canonicalExecutionId?: string
}): BenchmarkRunRecord {
  const supported = args.adapter.classifyCapability('S0')
  const passed = supported === 'SUPPORTED' && args.observation.task_success && args.observation.final_state_correct
  const purpose = args.purpose ?? 'IMPLEMENTATION_SMOKE'
  if (purpose === 'CANONICAL_BENCHMARK' && !args.canonicalExecutionId) {
    throw new Error('CANONICAL_S0_EXECUTION_ID_REQUIRED')
  }
  if (purpose === 'CANONICAL_BENCHMARK') {
    const normalizedEvidencePath = path.normalize(args.evidenceDirectory).toLowerCase()
    const forbiddenSmokeMarkers = [
      'implementation-smoke',
      'tooling-repair-smoke',
      'adapter-repair-smoke',
      'phase9.5',
      'phase-9.5',
    ]
    if (forbiddenSmokeMarkers.some(marker => normalizedEvidencePath.includes(marker))) {
      throw new Error('CANONICAL_S0_SMOKE_EVIDENCE_PATH_FORBIDDEN')
    }
  }
  const classification: ResultClassification = passed ? 'PASS' : supported !== 'SUPPORTED' ? supported : 'RUNTIME_CRASH'
  const canonicalRunId = purpose === 'CANONICAL_BENCHMARK'
    ? `${args.canonicalExecutionId}:BENCHMARK_V1:${args.adapter.variant}:S0:${args.replicateIndex}`
    : args.observation.run_id
  return {
    benchmark_version: args.manifest.benchmark_version,
    purpose,
    canonical_benchmark_run: purpose === 'CANONICAL_BENCHMARK',
    runtime_variant: args.adapter.variant,
    source_commit: args.adapter.commit,
    scenario_id: 'S0',
    replicate_index: args.replicateIndex,
    seed: args.seed,
    run_id: canonicalRunId,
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
      milestones: {
        run_start: args.observation.timing.run_start,
        workload_start: args.observation.timing.workload_start,
        run_end: args.observation.timing.run_end,
      },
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
    ...(purpose === 'CANONICAL_BENCHMARK' ? { canonical_execution_id: args.canonicalExecutionId } : {}),
    notes: [
      purpose === 'IMPLEMENTATION_SMOKE'
        ? 'IMPLEMENTATION_SMOKE only; not a canonical benchmark result'
        : purpose === 'CANONICAL_BENCHMARK'
          ? 'Canonical S0 control record'
          : 'Noncanonical S0 control record',
      'real_provider_calls=' + args.observation.real_provider_calls,
      'victim_child_processes=' + args.observation.child_process_count,
      ...(args.observation.error ? [args.observation.error] : []),
    ],
  }
}
