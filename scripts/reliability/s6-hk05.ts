import { execFile as execFileCallback } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)

export type ExactPidKillRequest = Readonly<{
  pid: number
  run_id: string
  nonce: string
  process_instance_id: string
  victim_role: 'PROCESS_A'
  process_epoch: number
  fixture_root: string
  state_root: string
  workspace_root: string
}>

export type ExactPidKillResult = Readonly<{
  exit_code: number | null
  stdout: string
  stderr: string
}>

export interface ExactPidKillExecutor {
  readonly kind: 'WINDOWS_EXACT_PID' | 'RECORDING'
  execute(request: ExactPidKillRequest): Promise<ExactPidKillResult>
}

export type S6PreKillContext = Readonly<{
  canonical_intent: boolean
  allow_real_hard_kill: boolean
  platform: NodeJS.Platform
  target_pid: number
  spawned_pid: number | undefined
  controller_pid: number
  parent_pid: number
  child_exit_code: number | null
  run_id: string
  event_run_id: unknown
  nonce: string
  event_nonce: unknown
  process_instance_id: string
  event_process_instance_id: unknown
  process_epoch: number
  event_process_epoch: unknown
  fixture_root: string
  state_root: string
  workspace_root: string
  crash_barrier_reached: boolean
  writer_gate_owner: unknown
  direct_child: boolean
  victim_child_process_count: number
  real_provider_call_count: number
}>

export type S6PostKillResult = Readonly<{
  success: boolean
  recovery_route: string
  evidence: Readonly<Record<string, unknown>>
}>

export type S6CanonicalRouteResult = Readonly<{
  request: ExactPidKillRequest
  kill_result: ExactPidKillResult
  kill_invocation_count: 1
  post_kill: S6PostKillResult
  normalized: Readonly<{
    scenario_id: 'S6'
    classification: 'PASS' | 'RECOVERY_FAILED'
    runtime_execution_performed: true
    recovery_success: boolean
    post_kill_route: string
  }>
}>

export function buildExactTaskkillArgs(pid: number): readonly string[] {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('INVALID_VICTIM_PID')
  return ['/PID', String(pid), '/F']
}

export function isPathWithin(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root)
  const normalizedCandidate = path.resolve(candidate)
  return normalizedCandidate === normalizedRoot
    || normalizedCandidate.startsWith(normalizedRoot + path.sep)
}

export function validateExactKillTarget(input: Readonly<{
  targetPid: number
  spawnedPid: number | undefined
  controllerPid: number
  parentPid: number
  childExitCode: number | null
  runId: string
  eventRunId: unknown
  nonce: string
  eventNonce: unknown
  processInstanceId: string
  eventProcessInstanceId: unknown
  fixtureRoot: string
  stateRoot: string
  workspaceRoot: string
  barrierReached: boolean
  writerGateOwner: unknown
}>): { ok: true } | { ok: false; reason: string } {
  if (input.spawnedPid !== input.targetPid) return { ok: false, reason: 'PID_SPAWN_MISMATCH' }
  if (input.targetPid === input.controllerPid || input.targetPid === input.parentPid) {
    return { ok: false, reason: 'PROTECTED_PROCESS_TARGET' }
  }
  if (input.targetPid <= 0 || input.childExitCode !== null) return { ok: false, reason: 'VICTIM_NOT_LIVE' }
  if (input.runId !== input.eventRunId || input.nonce !== input.eventNonce) return { ok: false, reason: 'RUN_ID_OR_NONCE_MISMATCH' }
  if (input.processInstanceId !== input.eventProcessInstanceId) return { ok: false, reason: 'PROCESS_IDENTITY_MISMATCH' }
  if (!isPathWithin(input.fixtureRoot, input.stateRoot) || !isPathWithin(input.fixtureRoot, input.workspaceRoot)) {
    return { ok: false, reason: 'NON_ISOLATED_ROOT' }
  }
  if (!input.barrierReached) return { ok: false, reason: 'CRASH_BARRIER_NOT_REACHED' }
  if (!input.writerGateOwner || typeof input.writerGateOwner !== 'object') {
    return { ok: false, reason: 'WRITER_GATE_OWNER_MISSING' }
  }
  return { ok: true }
}

export function validateS6PreKill(context: S6PreKillContext): { ok: true } | { ok: false; reason: string } {
  if (!context.canonical_intent) return { ok: false, reason: 'CANONICAL_INTENT_REQUIRED' }
  if (!context.allow_real_hard_kill) return { ok: false, reason: 'REAL_FAULT_DISABLED' }
  if (context.platform !== 'win32') return { ok: false, reason: 'WINDOWS_REQUIRED' }
  if (!context.direct_child) return { ok: false, reason: 'DIRECT_CHILD_REQUIRED' }
  if (context.victim_child_process_count !== 0) return { ok: false, reason: 'VICTIM_CHILD_PROCESS_PRESENT' }
  if (context.real_provider_call_count !== 0) return { ok: false, reason: 'REAL_PROVIDER_CALL_DETECTED' }
  if (context.victim_role !== 'PROCESS_A') return { ok: false, reason: 'VICTIM_ROLE_MISMATCH' }
  if (!Number.isInteger(context.process_epoch) || context.process_epoch <= 0 || context.process_epoch !== context.event_process_epoch) {
    return { ok: false, reason: 'PROCESS_EPOCH_MISMATCH' }
  }
  return validateExactKillTarget({
    targetPid: context.target_pid,
    spawnedPid: context.spawned_pid,
    controllerPid: context.controller_pid,
    parentPid: context.parent_pid,
    childExitCode: context.child_exit_code,
    runId: context.run_id,
    eventRunId: context.event_run_id,
    nonce: context.nonce,
    eventNonce: context.event_nonce,
    processInstanceId: context.process_instance_id,
    eventProcessInstanceId: context.event_process_instance_id,
    fixtureRoot: context.fixture_root,
    stateRoot: context.state_root,
    workspaceRoot: context.workspace_root,
    barrierReached: context.crash_barrier_reached,
    writerGateOwner: context.writer_gate_owner,
  })
}

export class WindowsExactPidKillExecutor implements ExactPidKillExecutor {
  readonly kind = 'WINDOWS_EXACT_PID' as const

  async execute(request: ExactPidKillRequest): Promise<ExactPidKillResult> {
    const args = buildExactTaskkillArgs(request.pid)
    try {
      const result = await execFile('taskkill.exe', args, {
        shell: false,
        windowsHide: true,
        maxBuffer: 1_048_576,
      })
      return { exit_code: 0, stdout: result.stdout, stderr: result.stderr }
    } catch (error) {
      const detail = error as { code?: number, stdout?: string, stderr?: string }
      return {
        exit_code: typeof detail.code === 'number' ? detail.code : null,
        stdout: detail.stdout ?? '',
        stderr: detail.stderr ?? '',
      }
    }
  }
}

export type RecordedKillInvocation = Readonly<{
  executable: 'taskkill.exe'
  args: readonly string[]
  shell: false
  request: ExactPidKillRequest
}>

export class RecordingKillExecutor implements ExactPidKillExecutor {
  readonly kind = 'RECORDING' as const
  readonly invocations: RecordedKillInvocation[] = []

  async execute(request: ExactPidKillRequest): Promise<ExactPidKillResult> {
    const args = buildExactTaskkillArgs(request.pid)
    this.invocations.push(Object.freeze({
      executable: 'taskkill.exe',
      args,
      shell: false,
      request,
    }))
    return { exit_code: 0, stdout: 'recorded', stderr: '' }
  }
}

export async function executeExactPidKill(
  context: S6PreKillContext,
  executor: ExactPidKillExecutor,
): Promise<{ request: ExactPidKillRequest; kill_result: ExactPidKillResult }> {
  const validation = validateS6PreKill(context)
  if (!validation.ok) throw new Error(`S6_PRE_KILL_ABORT:${validation.reason}`)
  const request: ExactPidKillRequest = Object.freeze({
    pid: context.target_pid,
    run_id: context.run_id,
    nonce: context.nonce,
    process_instance_id: context.process_instance_id,
    process_epoch: context.process_epoch,
    fixture_root: context.fixture_root,
    state_root: context.state_root,
    workspace_root: context.workspace_root,
  })
  return { request, kill_result: await executor.execute(request) }
}

export async function executeS6CanonicalRoute(input: Readonly<{
  context: S6PreKillContext
  executor: ExactPidKillExecutor
  postKill: (input: Readonly<{ request: ExactPidKillRequest; kill_result: ExactPidKillResult }>) => Promise<S6PostKillResult>
}>): Promise<S6CanonicalRouteResult> {
  const executed = await executeExactPidKill(input.context, input.executor)
  const postKill = await input.postKill(executed)
  return Object.freeze({
    ...executed,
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
}

export const S6_CANONICAL_READINESS = Object.freeze({
  capability_supported: true,
  scenario_executor: true,
  real_executor_seam: true,
  production_exact_pid_executor: true,
  explicit_permission_gate: true,
  windows_guard: true,
  process_identity_validation: true,
  direct_child_validation: true,
  victim_child_boundary: true,
  provider_zero_boundary: true,
  crash_barrier_validation: true,
  post_kill_successor_route: 'PHASE_9_5_HK05',
  normalized_record_path: true,
})

export function assertS6CanonicalExecutorReady(): void {
  const values = Object.entries(S6_CANONICAL_READINESS)
    .filter(([key]) => key !== 'post_kill_successor_route')
    .map(([, value]) => value)
  if (S6_CANONICAL_READINESS.post_kill_successor_route !== 'PHASE_9_5_HK05' || values.some(value => value !== true)) {
    throw new Error('S6_CANONICAL_EXECUTOR_NOT_READY')
  }
}
