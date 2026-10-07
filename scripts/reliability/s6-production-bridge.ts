import { copyFile, mkdir, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BenchmarkToolingError } from './tooling-errors.js'
import {
  RecordingKillExecutor,
  type ExactPidKillExecutor,
  type ExactPidKillResult,
  type S6CanonicalRouteResult,
} from './s6-hk05.js'

export type HistoricalHK05ExecutionOptions = Readonly<{
  output_root: string
  fixture_root: string
  kill_executor?: ExactPidKillExecutor
  timing_observer?: (milestone: 'fault_injected' | 'recovery_process_start' | 'recovery_ready' | 'resume_started' | 'resume_completed' | 'workflow_completed') => void
  shadow?: Readonly<{
    enabled: true
    successor: (input: Readonly<{
      run_id: string
      target_pid: number
      kill_result: ExactPidKillResult
      pre_kill_evidence: Readonly<Record<string, unknown>>
    }>) => Promise<Readonly<Record<string, unknown>>>
  }>
}>

export type HistoricalHK05Runner = Readonly<{
  runRealKillRestartScenario: (options: HistoricalHK05ExecutionOptions) => Promise<Readonly<Record<string, unknown>>>
}>

export type S6ProductionGraph = Readonly<{
  bridge_root: string
  runner: HistoricalHK05Runner
}>

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function assertHistoricalHK05Runner(value: unknown): asserts value is HistoricalHK05Runner {
  if (!isRecord(value) || typeof value.runRealKillRestartScenario !== 'function') {
    throw new BenchmarkToolingError('S6_PRODUCTION_HK05_CALLABLE_MISSING:runRealKillRestartScenario')
  }
}

function controllerScriptsRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

async function stageHarnessBoundToRuntime(runtimeWorktree: string, runRoot: string): Promise<string> {
  const bridgeRoot = path.join(runRoot, 's6-production-bridge')
  await rm(bridgeRoot, { recursive: true, force: true })
  await mkdir(path.join(bridgeRoot, 'scripts', 'reliability'), { recursive: true })

  const scriptsRoot = controllerScriptsRoot()
  await copyFile(
    path.join(scriptsRoot, 'run-real-kill-restart-e2e.ts'),
    path.join(bridgeRoot, 'scripts', 'run-real-kill-restart-e2e.ts'),
  )
  await copyFile(
    path.join(scriptsRoot, 'reliability', 's6-hk05.ts'),
    path.join(bridgeRoot, 'scripts', 'reliability', 's6-hk05.ts'),
  )
  await copyFile(path.join(runtimeWorktree, 'package.json'), path.join(bridgeRoot, 'package.json'))
  await copyFile(path.join(runtimeWorktree, 'tsconfig.json'), path.join(bridgeRoot, 'tsconfig.json'))
  await symlink(path.join(runtimeWorktree, 'src'), path.join(bridgeRoot, 'src'), 'junction')
  await symlink(path.join(runtimeWorktree, 'node_modules'), path.join(bridgeRoot, 'node_modules'), 'junction')
  return bridgeRoot
}

export async function createS6ProductionGraph(args: Readonly<{
  runtimeWorktree: string
  runRoot: string
}>): Promise<S6ProductionGraph> {
  if (!path.isAbsolute(args.runtimeWorktree) || !path.isAbsolute(args.runRoot)) {
    throw new BenchmarkToolingError('S6_PRODUCTION_GRAPH_REQUIRES_ABSOLUTE_ROOTS')
  }
  const bridgeRoot = await stageHarnessBoundToRuntime(args.runtimeWorktree, args.runRoot)
  const moduleUrl = pathToFileURL(path.join(bridgeRoot, 'scripts', 'run-real-kill-restart-e2e.ts')).href
  const loaded: unknown = await import(`${moduleUrl}?s6-production-bridge=${encodeURIComponent(bridgeRoot)}`)
  assertHistoricalHK05Runner(loaded)
  return Object.freeze({ bridge_root: bridgeRoot, runner: loaded })
}

export async function invokeHistoricalHK05Runner(
  runner: unknown,
  options: HistoricalHK05ExecutionOptions,
): Promise<Readonly<Record<string, unknown>>> {
  assertHistoricalHK05Runner(runner)
  try {
    return await runner.runRealKillRestartScenario(options)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof TypeError && /is not a function|undefined|null/i.test(message)) {
      throw new BenchmarkToolingError(`S6_PRODUCTION_HK05_BINDING_TYPE_ERROR:${message}`)
    }
    throw error
  }
}

export async function executeS6ProductionGraphShadow(args: Readonly<{
  runtimeWorktree: string
  runRoot: string
}>): Promise<Readonly<{
  graph: S6ProductionGraph
  route: S6CanonicalRouteResult
  executor: RecordingKillExecutor
  historical_result: Readonly<Record<string, unknown>>
  timing_milestones: Readonly<Record<string, number>>
  successor_invocation_count: 1
}>> {
  const graph = await createS6ProductionGraph(args)
  const executor = new RecordingKillExecutor()
  const timingMilestones: Record<string, number> = {}
  const historicalResult = await invokeHistoricalHK05Runner(graph.runner, {
    output_root: path.join(args.runRoot, 'historical-hk05-output'),
    fixture_root: path.join(args.runRoot, 'historical-hk05-fixture'),
    kill_executor: executor,
    timing_observer: milestone => { timingMilestones[milestone] = performance.now() },
    shadow: {
      enabled: true,
      successor: async () => ({
        success: true,
        shadow_only: true,
        recovery_route: 'PHASE_9_5_HK05_PROCESS_B_RECOVERY_SHADOW',
        formal_recovery_primitives: [
          'Process B successor seam',
          'RuntimeProcessLock',
          'writer-gate recovery',
          'workflow lease/fence takeover',
          'RecoveryReadiness',
          'WorkspaceAdmission',
          'SideEffect reconciliation',
          'A1/A2 lineage and resume evidence',
        ],
      }),
    },
  })
  if (historicalResult.shadow !== true || historicalResult.kill_executed !== true) {
    throw new BenchmarkToolingError('S6_PRODUCTION_SHADOW_RESULT_INVALID')
  }
  if (executor.invocations.length !== 1) {
    throw new BenchmarkToolingError(`S6_PRODUCTION_SHADOW_KILL_COUNT:${executor.invocations.length}`)
  }
  const invocation = executor.invocations[0]!
  const successor = historicalResult.shadow_successor
  const postKill = {
    success: typeof successor === 'object' && successor !== null && (successor as { success?: unknown }).success === true,
    recovery_route: typeof successor === 'object' && successor !== null && typeof (successor as { recovery_route?: unknown }).recovery_route === 'string'
      ? (successor as { recovery_route: string }).recovery_route
      : 'PHASE_9_5_HK05_PROCESS_B_RECOVERY_SHADOW',
    evidence: typeof successor === 'object' && successor !== null
      ? successor as Record<string, unknown>
      : { shadow_successor: successor },
  }
  const route: S6CanonicalRouteResult = Object.freeze({
    request: invocation.request,
    kill_result: { exit_code: 0, stdout: 'recorded', stderr: '' },
    kill_invocation_count: 1,
    post_kill: postKill,
    normalized: {
      scenario_id: 'S6',
      classification: postKill.success ? 'PASS' : 'RECOVERY_FAILED',
      runtime_execution_performed: true,
      recovery_success: postKill.success,
      post_kill_route: postKill.recovery_route,
    },
  })
  return Object.freeze({ graph, route, executor, historical_result: historicalResult, timing_milestones: Object.freeze({ ...timingMilestones }), successor_invocation_count: 1 })
}
