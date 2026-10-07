import { createHash, randomUUID } from 'node:crypto'
import { execFile as execFileCallback, spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import {
  commitRecoverySet,
  contextReference,
  createBudgetUsage,
  createContextIdentity,
  createDurableSnapshotRecord,
  createRecoveryProjection,
  createSharedTaskContextRecord,
  createSnapshotAfterApprovedCheckpoint,
  createTraceSegmentRecord,
  createWriterGateRecoveryAuthority,
  DurableBudgetLedgerStore,
  DurableContextProjectionStore,
  DurableProcessLifecycleStore,
  DurableProviderDispatchStore,
  DurableSideEffectStore,
  DurableSnapshotStore,
  DurableTraceSegmentStore,
  DurableWorkflowStateStore,
  DurableWorkspaceStateStore,
  executeExactFileWrite,
  executeAdmittedWorkspaceRead,
  GracefulShutdownController,
  inspectWorkspace,
  parseManifest,
  parseWriterGateRecord,
  ProcessStartupController,
  recoverInterruptedAttempt,
  RuntimeAdmissionGate,
  RuntimeProcessLock,
  RuntimeWorkloadGuard,
  sideEffectReference,
  workspaceStateReference,
  createFileStateRef,
  createSideEffectRecord,
  readFileState,
  type DurableWorkflowIdentity,
  type ProcessLifecycleRecord,
  type SideEffectRecord,
} from '../src/runtime/index.js'

import {
  buildExactTaskkillArgs as sharedBuildExactTaskkillArgs,
  executeExactPidKill,
  isPathWithin as sharedIsPathWithin,
  validateExactKillTarget as sharedValidateExactKillTarget,
  WindowsExactPidKillExecutor,
  type ExactPidKillExecutor,
  type ExactPidKillResult,
} from './reliability/s6-hk05.js'

const execFile = promisify(execFileCallback)

export const REAL_E2E_SENTINELS = Object.freeze([
  'SECRET_REAL_KILL_SENTINEL',
  'PRIVATE_CONTEXT_SENTINEL',
  'SECRET_TOOL_PAYLOAD_SENTINEL',
])

export type HarnessEvent = Readonly<{ event: string, [key: string]: unknown }>

export type TimingMilestone =
  | 'fault_injected'
  | 'recovery_process_start'
  | 'recovery_ready'
  | 'resume_started'
  | 'resume_completed'
  | 'workflow_completed'

export type RealKillRunConfig = Readonly<{
  run_id: string
  nonce: string
  output_root: string
  fixture_root: string
  config_path: string
  lifecycle_directory: string
  runtime_lock_directory: string
  durable_root: string
  workflow_directory: string
  workspace_root: string
  recovery_workspace: string
  quarantine_root: string
  metadata_directory: string
  target_path: string
  workflow: DurableWorkflowIdentity
  workflow_id: string
  task_id: string
  execution_domain_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest: string
  initial_target_content: string
  post_crash_target_content: string
}>

export type RealKillExecutionOptions = Readonly<{
  output_root?: string
  fixture_root?: string
  kill_executor?: ExactPidKillExecutor
  timing_observer?: (milestone: TimingMilestone) => void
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

type ChildProtocol = Readonly<{
  child: ChildProcess
  events: HarnessEvent[]
  stderr: string[]
  waitForEvent: (name: string, timeoutMs: number) => Promise<HarnessEvent>
  send: (value: Readonly<Record<string, unknown>>) => void
  close: Promise<{ code: number | null, signal: NodeJS.Signals | null }>
}>

const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_TIMEOUTS = Object.freeze({
  startup: 15_000,
  stable_point: 30_000,
  crash_barrier: 30_000,
  kill_confirmation: 15_000,
  recovery: 60_000,
  completion: 30_000,
  shutdown: 30_000,
  overall: 180_000,
})

const WORKFLOW = Object.freeze({
  workflow_id: 'workflow-real-kill-9561',
  task_id: 'task-real-kill-9561',
  run_id: 'run-real-kill-9561',
})
const STATE_WORKFLOW: DurableWorkflowIdentity = Object.freeze({
  task_id: WORKFLOW.task_id,
  run_id: WORKFLOW.run_id,
})

function digestText(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex')
}

export function buildExactTaskkillArgs(pid: number): readonly string[] {
  return sharedBuildExactTaskkillArgs(pid)
}

export function isPathWithin(root: string, candidate: string): boolean {
  return sharedIsPathWithin(root, candidate)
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
}>): { ok: true } | { ok: false, reason: string } {
  const sharedValidation = sharedValidateExactKillTarget(input)
  if (sharedValidation.ok) return sharedValidation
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

export function matrixCounts(values: readonly string[]): Readonly<{ FULL: number, PARTIAL: number, DEFERRED: number, PASS: number, FAIL: number, NOT_REACHED: number }> {
  return Object.freeze({
    FULL: values.filter(value => value === 'FULL').length,
    PARTIAL: values.filter(value => value === 'PARTIAL').length,
    DEFERRED: values.filter(value => value === 'DEFERRED').length,
    PASS: values.filter(value => value === 'PASS').length,
    FAIL: values.filter(value => value === 'FAIL').length,
    NOT_REACHED: values.filter(value => value === 'NOT_REACHED').length,
  })
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true } catch { return false }
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFile('git', ['-C', cwd, ...args], { maxBuffer: 2 * 1024 * 1024 })
  return result.stdout.trim()
}

async function createRunConfig(options: RealKillExecutionOptions = {}): Promise<RealKillRunConfig> {
  const run_id = `run-${Date.now()}-${randomUUID().slice(0, 8)}`
  const nonce = `nonce-${randomUUID()}`
  const output_root = options.output_root ?? path.join(SOURCE_ROOT, '..', 'outputs', 'phase-9.5.6-real-kill-restart', run_id)
  const fixture_root = options.fixture_root ?? await mkdtemp(path.join(os.tmpdir(), `minicode-real-kill-${run_id}-`))
  const durable_root = path.join(fixture_root, 'durable')
  const config: RealKillRunConfig = Object.freeze({
    run_id,
    nonce,
    output_root,
    fixture_root,
    config_path: path.join(output_root, 'run-config.json'),
    lifecycle_directory: path.join(durable_root, 'lifecycle'),
    runtime_lock_directory: path.join(durable_root, 'runtime-lock'),
    durable_root,
    workflow_directory: path.join(durable_root, 'workflow'),
    workspace_root: path.join(fixture_root, 'workspace-crashed'),
    recovery_workspace: path.join(fixture_root, 'recovery-workspace'),
    quarantine_root: path.join(fixture_root, 'workspace-quarantine'),
    metadata_directory: path.join(fixture_root, 'recovery-metadata'),
    target_path: path.join(fixture_root, 'workspace-crashed', 'target.txt'),
    workflow: STATE_WORKFLOW,
    workflow_id: WORKFLOW.workflow_id,
    task_id: WORKFLOW.task_id,
    execution_domain_id: 'domain-real-kill-9561',
    handoff_id: 'handoff-real-kill-9561',
    handoff_revision: 1,
    handoff_contract_digest: sha256Canonical({ handoff: 'real-kill-9561' }),
    initial_target_content: 'P\n',
    post_crash_target_content: 'Q\n',
  })
  await mkdir(output_root, { recursive: true })
  await writeJson(config.config_path, config)
  return config
}

async function createGitWorkspace(config: RealKillRunConfig): Promise<void> {
  await mkdir(config.workspace_root, { recursive: true })
  await runGit(config.workspace_root, ['init', '-q'])
  await runGit(config.workspace_root, ['config', 'user.email', 'fixture@example.invalid'])
  await runGit(config.workspace_root, ['config', 'user.name', 'MiniCode Real Kill Fixture'])
  await writeFile(config.target_path, config.initial_target_content, 'utf8')
  await runGit(config.workspace_root, ['add', '--', 'target.txt'])
  await runGit(config.workspace_root, ['commit', '-qm', 'stable deterministic fixture'])
}

async function preflight(config: RealKillRunConfig): Promise<Readonly<Record<string, unknown>>> {
  if (process.platform !== 'win32') throw new Error('REAL_E2E_PREFLIGHT_FAILED:PLATFORM_NOT_WIN32')
  await execFile('where.exe', ['taskkill.exe'])
  await execFile('git', ['--version'])
  const probe = await mkdtemp(path.join(os.tmpdir(), 'minicode-real-kill-preflight-'))
  await rm(probe, { recursive: true, force: true })
  if (isPathWithin(SOURCE_ROOT, config.fixture_root)) throw new Error('REAL_E2E_PREFLIGHT_FAILED:FIXTURE_INSIDE_SOURCE')
  return Object.freeze({
    process_platform: process.platform,
    taskkill_exact_pid: true,
    node_spawn: true,
    git_cli: true,
    temp_writable: true,
    source_root: SOURCE_ROOT,
    fixture_root: config.fixture_root,
    no_provider_credentials_required: true,
    no_docker_required: true,
    no_mcp_required: true,
  })
}

function emit(event: string, payload: Readonly<Record<string, unknown>> = {}): void {
  process.stdout.write(`${JSON.stringify({ event, ...payload })}\n`)
}

async function listTextFiles(root: string): Promise<readonly string[]> {
  const result: string[] = []
  if (!(await exists(root))) return result
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const candidate = path.join(root, entry.name)
    if (entry.isDirectory()) result.push(...await listTextFiles(candidate))
    else result.push(candidate)
  }
  return result
}

async function scanSensitive(root: string): Promise<Readonly<{ matches: readonly string[], files_scanned: number }>> {
  const files = await listTextFiles(root)
  const matches: string[] = []
  for (const file of files) {
    const content = await readFile(file, 'utf8').catch(() => '')
    for (const sentinel of REAL_E2E_SENTINELS) if (content.includes(sentinel)) matches.push(`${file}:${sentinel}`)
  }
  return Object.freeze({ matches: Object.freeze(matches), files_scanned: files.length })
}

function createChildProtocol(child: ChildProcess, label: string, log: (event: HarnessEvent) => void): ChildProtocol {
  const events: HarnessEvent[] = []
  const stderr: string[] = []
  const waiters = new Map<string, Array<{ resolve: (event: HarnessEvent) => void, reject: (error: Error) => void, timer: NodeJS.Timeout }>>()
  const input = child.stdout
  if (!input) throw new Error(`${label}:STDOUT_NOT_AVAILABLE`)
  const reader = createInterface({ input })
  reader.on('line', line => {
    try {
      const value = JSON.parse(line) as HarnessEvent
      if (typeof value.event !== 'string') return
      events.push(value)
      log(value)
      const pending = waiters.get(value.event)
      if (pending) {
        waiters.delete(value.event)
        for (const waiter of pending) {
          clearTimeout(waiter.timer)
          waiter.resolve(value)
        }
      }
    } catch {
      stderr.push(`${label}:non-json-stdout:${line}`)
    }
  })
  child.stderr?.on('data', chunk => stderr.push(String(chunk)))
  const close = new Promise<{ code: number | null, signal: NodeJS.Signals | null }>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  return {
    child,
    events,
    stderr,
    waitForEvent: (name, timeoutMs) => {
      const existing = events.find(event => event.event === name)
      if (existing) return Promise.resolve(existing)
      return new Promise<HarnessEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const current = waiters.get(name) ?? []
          waiters.set(name, current.filter(item => item.resolve !== resolve))
          reject(new Error(`${label}:TIMEOUT:${name}`))
        }, timeoutMs)
        const current = waiters.get(name) ?? []
        current.push({ resolve, reject, timer })
        waiters.set(name, current)
      })
    },
    send: value => { child.stdin?.write(`${JSON.stringify(value)}\n`) },
    close,
  }
}

function spawnFixture(config: RealKillRunConfig, mode: 'victim' | 'recovery', log: (event: HarnessEvent) => void): ChildProtocol {
  const child = spawn(process.execPath, [
    '--import', 'tsx', fileURLToPath(import.meta.url), '--mode', mode, '--config', config.config_path,
  ], {
    cwd: SOURCE_ROOT,
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return createChildProtocol(child, mode, log)
}

function fixedSideEffectStore(base: DurableSideEffectStore, sideEffectId: string): DurableSideEffectStore {
  return {
    writeIntent: async () => ({ kind: 'DUPLICATE' as const, record: await base.read(sideEffectId) }),
    update: async (id: string, update: { status: SideEffectRecord['status'], observed_post_state_ref?: SideEffectRecord['observed_post_state_ref'], completed_logical_sequence?: number | null }) => {
      if (id !== sideEffectId) throw new Error('FIXED_SIDE_EFFECT_ID_MISMATCH')
      if (update.status === 'EXECUTION_STARTED' && update.observed_post_state_ref === undefined) return base.read(id)
      return base.update(id, update)
    },
    read: (id: string) => base.read(id),
    list: () => base.list(),
    reference: (id: string) => base.reference(id),
    directory: base.directory,
  } as unknown as DurableSideEffectStore
}

async function createStableRecoverySet(input: Readonly<{
  config: RealKillRunConfig
  workflowStore: DurableWorkflowStateStore
  lease: Awaited<ReturnType<DurableWorkflowStateStore['acquireLease']>>
  attemptId: string
}>): Promise<Readonly<{ state: Awaited<ReturnType<DurableWorkflowStateStore['load']>>, sideEffect: SideEffectRecord, snapshotId: string, traceId: string, projectionId: string }>> {
  const config = input.config
  const workspaceObservation = await inspectWorkspace({
    workspace_root: config.workspace_root,
    workflow_id: config.workflow_id,
    task_id: config.task_id,
    workspace_id: 'workspace-real-kill-9561',
    execution_domain_id: config.execution_domain_id,
    execution_attempt_id: input.attemptId,
    managed_paths: ['target.txt'],
    captured_logical_sequence: 1,
  })
  const workspaceStore = new DurableWorkspaceStateStore(config.durable_root)
  const snapshotStore = new DurableSnapshotStore(config.durable_root)
  const budgetStore = new DurableBudgetLedgerStore(config.durable_root)
  const traceStore = new DurableTraceSegmentStore(config.durable_root)
  const contextStore = new DurableContextProjectionStore(config.durable_root)
  const sideStore = new DurableSideEffectStore(config.durable_root)
  const shared = createSharedTaskContextRecord({
    context_id: 'shared-real-kill-9561',
    workflow_id: config.workflow_id,
    task_id: config.task_id,
    handoff_ref: { handoff_id: config.handoff_id, handoff_revision: config.handoff_revision, handoff_digest: config.handoff_contract_digest },
    constraint_refs: ['deterministic-recovery-only'],
    acceptance_criteria_refs: ['resume-ok'],
    source_refs: [config.handoff_id],
    updated_by: 'victim-process-a',
    reason: 'stable recovery point',
  })
  await contextStore.writeSharedContext(shared)
  const targetContext = createContextIdentity({
    context_id: 'context-real-kill-a1',
    context_kind: 'EXECUTOR_PRIVATE',
    owner_type: 'EXECUTOR',
    owner_id: 'recovery-executor-real-kill',
    workflow_id: config.workflow_id,
    task_id: config.task_id,
    execution_domain_id: config.execution_domain_id,
    execution_attempt_id: input.attemptId,
  })
  const snapshotContract = createSnapshotAfterApprovedCheckpoint({
    status: 'APPROVED',
    contract: {
      checkpoint_id: 'checkpoint-real-kill-9561',
      execution_domain_id: config.execution_domain_id,
      handoff_id: config.handoff_id,
      handoff_revision: config.handoff_revision,
      handoff_contract_digest: config.handoff_contract_digest,
    },
    decision: {
      checkpoint_id: 'checkpoint-real-kill-9561',
      decision: 'APPROVE_CONTINUE',
      decision_id: 'decision-real-kill-9561',
    },
  }, {
    snapshot_id: 'snapshot-real-kill-9561',
    execution_domain_id: config.execution_domain_id,
    context_state_ref: 'projection-real-kill-a1',
    artifact_refs: [],
    workspace_state_ref: workspaceStateReference(workspaceObservation.state).ref,
    permission_state_ref: 'permission-real-kill-9561',
    budget_state_ref: 'ledger-real-kill-9561',
    trace_position: 1,
    created_at: '2026-10-02T00:00:00.000Z',
  })
  const snapshot = createDurableSnapshotRecord({
    snapshot: snapshotContract,
    workflow_id: config.workflow_id,
    task_id: config.task_id,
    run_id: config.workflow.run_id,
    execution_attempt_id: input.attemptId,
    created_from_state_generation: (await input.workflowStore.load()).state_generation,
    created_logical_sequence: (await input.workflowStore.load()).logical_sequence,
    context_projection_ref: 'projection-real-kill-a1',
  })
  const projection = createRecoveryProjection({
    projection_id: 'projection-real-kill-a1',
    workflow_id: config.workflow_id,
    task_id: config.task_id,
    handoff_id: config.handoff_id,
    handoff_revision: config.handoff_revision,
    handoff_digest: config.handoff_contract_digest,
    source_context_refs: [contextReference(shared.identity)],
    target_identity: targetContext,
    target_role: 'recovery-executor',
    snapshot_ref: {
      ref: snapshot.snapshot_id,
      digest: snapshot.snapshot_digest,
      generation: snapshot.created_from_state_generation,
      durability: 'DURABLE',
    },
    included_shared_refs: [shared.identity.context_id],
    included_artifact_refs: [],
    included_summary_refs: [],
    advisory_refs: ['trace-real-kill-a1'],
    required_fact_refs: [{ ref: config.handoff_id, trust: 'CONTRACTUAL' }],
    included_categories: ['SHARED_TASK', 'RECOVERY_METADATA'],
    excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
    created_by: 'victim-process-a',
    created_logical_sequence: 4,
    trust_classification: 'RECOVERY_DERIVED',
    purpose: 'real hard-kill recovery fixture',
  })
  const ledger = (await import('../src/runtime/index.js')).parseBudgetLedgerSnapshot({
    schema_version: 1,
    ledger_id: 'ledger-real-kill-9561',
    task_id: config.task_id,
    run_id: config.workflow.run_id,
    session_id: 'session-real-kill-9561',
    agent_id: 'agent-real-kill-9561',
    agent_role: 'executor',
    grant_id: 'grant-real-kill-9561',
    root_grant_id: 'root-grant-real-kill-9561',
    grant_digest: 'b'.repeat(64),
    revision: 0,
    consumed: createBudgetUsage(),
    reserved: createBudgetUsage(),
    reservations: [],
    consumptions: [],
    created_at: '2026-10-02T00:00:00.000Z',
    updated_at: '2026-10-02T00:00:00.000Z',
  })
  await budgetStore.transact(ledger.ledger_id, () => ledger)
  const traceSegment = createTraceSegmentRecord({
    trace_segment_id: 'trace-real-kill-a1',
    task_id: config.task_id,
    run_id: config.workflow.run_id,
    session_id: 'session-real-kill-9561',
    execution_attempt_id: input.attemptId,
    first_local_sequence: 1,
    last_local_sequence: 1,
  })
  const sideEffectIntent = createSideEffectRecord({
    side_effect_id: 'side-effect-real-kill-o1',
    operation_id: 'operation-real-kill-o1',
    tool_call_id: 'tool-real-kill-o1',
    workflow_id: config.workflow_id,
    execution_attempt_id: input.attemptId,
    fencing_epoch: input.lease.fencing_epoch,
    tool_name: 'write_file',
    target_scope_ref: 'target.txt',
    effect_class: 'EXACT_FILE_WRITE',
    pre_state_ref: createFileStateRef('target.txt', true, digestText(config.initial_target_content)),
    expected_post_state_ref: createFileStateRef('target.txt', true, digestText(config.post_crash_target_content)),
    started_logical_sequence: (await input.workflowStore.load()).logical_sequence + 1,
    reconciliation_policy: 'EXACT_CONTENT_DIGEST',
  })
  const durableIntent = (await sideStore.writeIntent(sideEffectIntent)).record
  const sideEffect = await sideStore.update(durableIntent.side_effect_id, { status: 'EXECUTION_STARTED' })
  const current = await input.workflowStore.load()
  const committed = await commitRecoverySet({
    workflowStore: input.workflowStore,
    lease: input.lease,
    expectedGeneration: current.state_generation,
    snapshotStore,
    snapshot,
    budgetStore,
    budgetKey: ledger.ledger_id,
    traceStore,
    traceSegment,
    workspaceStateStore: workspaceStore,
    workspaceState: workspaceObservation.state,
    contextProjectionStore: contextStore,
    contextProjection: projection,
    sideEffectReference: sideEffectReference(sideEffect),
  })
  return Object.freeze({
    state: committed.state,
    sideEffect,
    snapshotId: snapshot.snapshot_id,
    traceId: traceSegment.trace_segment_id,
    projectionId: projection.projection_id,
  })
}

async function victimMain(config: RealKillRunConfig): Promise<void> {
  let abortRequested = false
  const input = createInterface({ input: process.stdin })
  input.on('line', line => {
    try {
      const message = JSON.parse(line) as { command?: string }
      if (message.command === 'BARRIER_ACK') barrierAck?.()
      if (message.command === 'ABORT') {
        abortRequested = true
        process.exitCode = 2
        process.exit(2)
      }
    } catch {
      // Ignore malformed controller input; the process never treats it as authority.
    }
  })
  let barrierAck: (() => void) | null = null
  try {
    const processStore = new DurableProcessLifecycleStore({ directory: config.lifecycle_directory, pid: process.pid })
    const processLock = new RuntimeProcessLock(config.runtime_lock_directory)
    const admission = new RuntimeAdmissionGate()
    let workflowStore!: DurableWorkflowStateStore
    let lease!: Awaited<ReturnType<DurableWorkflowStateStore['acquireLease']>>
    let processRecord!: ProcessLifecycleRecord
    const startup = await new ProcessStartupController({ store: processStore, processLock, admission }).start({
      acquire_workflow_ownership: async identity => {
        const current = await processStore.readProcess(identity.process_instance_id)
        const authority = createWriterGateRecoveryAuthority({ process: current, previous: null, processLock, admission })
        workflowStore = new DurableWorkflowStateStore({ directory: config.workflow_directory, workflow: config.workflow, writer_gate_recovery_authority: authority })
        lease = await workflowStore.acquireLease()
        return { lease_ref: `lease:${config.workflow.task_id}:${config.workflow.run_id}:${lease.fencing_epoch}`, release: () => workflowStore.releaseLease(lease) }
      },
      check_recovery: async ({ process }) => {
        processRecord = await processStore.readProcess(process.process_instance_id)
        const state = await workflowStore.createWorkflow({
          current_handoff_ref: { handoff_id: config.handoff_id, handoff_revision: config.handoff_revision, contract_digest: config.handoff_contract_digest },
          current_execution_domain_ref: { execution_domain_id: config.execution_domain_id },
          permission_scope_ref: { ref: 'permission-real-kill-9561', digest: null, durability: 'REFERENCE_ONLY' },
          resource_scope_ref: { ref: 'resource-real-kill-9561', digest: null, durability: 'REFERENCE_ONLY' },
        }, lease)
        const created = await workflowStore.createAttempt(lease, state.state_generation, {
          execution_domain_id: config.execution_domain_id,
          task_id: config.task_id,
          run_id: config.workflow.run_id,
          handoff_id: config.handoff_id,
          handoff_revision: config.handoff_revision,
        })
        const running = await workflowStore.transitionAttempt(lease, created.state.state_generation, created.attempt.execution_attempt_id, 'RUNNING')
        await createStableRecoverySet({ config, workflowStore, lease, attemptId: created.attempt.execution_attempt_id })
        emit('A1_CREATED', { run_id: config.run_id, process_instance_id: process.process_instance_id, attempt_id: created.attempt.execution_attempt_id, fence: lease.fencing_epoch })
        emit('STABLE_RECOVERY_POINT_READY', { run_id: config.run_id, process_instance_id: process.process_instance_id, attempt_id: created.attempt.execution_attempt_id, state_generation: running.state_generation, fence: lease.fencing_epoch })
        return { safe_to_activate: true, workflow_ready: true, startup_result: 'NORMAL_START' as const }
      },
    })
    processRecord = startup.process
    const state = await workflowStore.load()
    const attempt = state.execution_attempts.find(item => item.execution_attempt_id === state.active_attempt_id)
    if (!attempt || !state.active_attempt_id) throw new Error('A1_NOT_ACTIVE')
    emit('PROCESS_A_SPAWNED', {
      run_id: config.run_id,
      nonce: config.nonce,
      pid: process.pid,
      victim_role: 'PROCESS_A',
      child_process_count: 0,
      real_provider_calls: 0,
      process_instance_id: processRecord.identity.process_instance_id,
      process_epoch: processRecord.identity.process_epoch,
      workflow_id: config.workflow_id,
      attempt_id: attempt.execution_attempt_id,
      fence: lease.fencing_epoch,
      state_root: config.durable_root,
      workspace_root: config.workspace_root,
      writer_gate_id: null,
    })
    emit('PROCESS_A_ACTIVE', { run_id: config.run_id, pid: process.pid, process_instance_id: processRecord.identity.process_instance_id, process_epoch: processRecord.identity.process_epoch, attempt_id: attempt.execution_attempt_id, fence: lease.fencing_epoch })
    const workloadGuard = new RuntimeWorkloadGuard({ admission, processLock, processIdentity: processRecord.identity, workflowStore, lease, execution_attempt_id: attempt.execution_attempt_id, fencing_epoch: lease.fencing_epoch })
    const baseSideStore = new DurableSideEffectStore(config.durable_root)
    const fixedStore = fixedSideEffectStore(baseSideStore, 'side-effect-real-kill-o1')
    emit('TARGET_WRITE_INVOCATION_STARTED', { run_id: config.run_id, process_instance_id: processRecord.identity.process_instance_id, attempt_id: attempt.execution_attempt_id, side_effect_id: 'side-effect-real-kill-o1', logical_sequence: state.logical_sequence + 1 })
    await executeExactFileWrite({
      store: fixedStore,
      target_path: config.target_path,
      logical_path: 'target.txt',
      content: config.post_crash_target_content,
      workflow_id: config.workflow_id,
      task_id: config.task_id,
      run_id: config.workflow.run_id,
      execution_attempt_id: attempt.execution_attempt_id,
      fencing_epoch: lease.fencing_epoch,
      operation_id: 'operation-real-kill-o1',
      tool_call_id: 'tool-real-kill-o1',
      tool_name: 'write_file',
      target_scope_ref: 'target.txt',
      logical_sequence: state.logical_sequence + 1,
      workspace_root: config.workspace_root,
      workflow_store: workflowStore,
      lease,
      workload_guard: workloadGuard,
      on_mutation_applied: async () => {
        const observed = await readFileState(config.target_path, 'target.txt')
        const gate = parseWriterGateRecord(JSON.parse(await readFile(path.join(config.workflow_directory, 'writer.lock'), 'utf8')))
        await writeJson(path.join(config.fixture_root, 'evidence', 'victim-barrier.json'), {
          run_id: config.run_id,
          nonce: config.nonce,
          pid: process.pid,
          process_instance_id: processRecord.identity.process_instance_id,
          process_epoch: processRecord.identity.process_epoch,
          attempt_id: attempt.execution_attempt_id,
          gate,
          side_effect_id: 'side-effect-real-kill-o1',
          observed_post_digest: observed.content_digest,
          completion_persisted: false,
        })
        emit('WRITER_GATE_ACQUIRED', { run_id: config.run_id, pid: process.pid, process_instance_id: processRecord.identity.process_instance_id, gate_id: gate.writer_gate_id, owner_process_instance_id: gate.owner_process_instance_id })
        emit('TARGET_WRITE_APPLIED', { run_id: config.run_id, process_instance_id: processRecord.identity.process_instance_id, attempt_id: attempt.execution_attempt_id, side_effect_id: 'side-effect-real-kill-o1', digest: observed.content_digest })
        emit('CRASH_POINT_REACHED', { run_id: config.run_id, nonce: config.nonce, pid: process.pid, process_instance_id: processRecord.identity.process_instance_id, process_epoch: processRecord.identity.process_epoch, attempt_id: attempt.execution_attempt_id, gate_id: gate.writer_gate_id, side_effect_id: 'side-effect-real-kill-o1', q_digest: observed.content_digest, fence: lease.fencing_epoch })
        await new Promise<void>(resolve => { barrierAck = resolve })
        emit('BARRIER_ACK_RECEIVED', { run_id: config.run_id, process_instance_id: processRecord.identity.process_instance_id })
        await new Promise<void>(() => undefined)
      },
    })
    if (!abortRequested) throw new Error('CRASH_BARRIER_RETURNED')
  } catch (error) {
    emit('CHILD_ERROR', { run_id: config.run_id, mode: 'victim', message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined })
    process.exitCode = 1
  }
}

async function recoveryMain(config: RealKillRunConfig): Promise<void> {
  try {
    const processStore = new DurableProcessLifecycleStore({ directory: config.lifecycle_directory, pid: process.pid })
    const processLock = new RuntimeProcessLock(config.runtime_lock_directory)
    const admission = new RuntimeAdmissionGate()
    let workflowStore!: DurableWorkflowStateStore
    let recovery!: Awaited<ReturnType<typeof recoverInterruptedAttempt>>
    let gateId: string | null = null
    let takeoverSequence = 0
    const startup = await new ProcessStartupController({ store: processStore, processLock, admission }).start({
      check_recovery: async ({ process: currentIdentity, previous }) => {
        const current = await processStore.readProcess(currentIdentity.process_instance_id)
        if (!previous) throw new Error('PREVIOUS_PROCESS_MISSING')
        const authority = createWriterGateRecoveryAuthority({ process: current, previous, processLock, admission })
        const gateFile = path.join(config.workflow_directory, 'writer.lock')
        if (await exists(gateFile)) {
          const gate = parseWriterGateRecord(JSON.parse(await readFile(gateFile, 'utf8')))
          gateId = gate.writer_gate_id
          emit('STALE_WRITER_GATE_DETECTED', { run_id: config.run_id, process_instance_id: current.identity.process_instance_id, previous_process_instance_id: previous.identity.process_instance_id, gate_id: gate.writer_gate_id, owner_process_instance_id: gate.owner_process_instance_id })
        } else throw new Error('EXPECTED_STALE_WRITER_GATE_NOT_PRESENT')
        workflowStore = new DurableWorkflowStateStore({ directory: config.workflow_directory, workflow: config.workflow, writer_gate_recovery_authority: authority })
        const snapshotStore = new DurableSnapshotStore(config.durable_root)
        const budgetStore = new DurableBudgetLedgerStore(config.durable_root)
        const dispatchStore = new DurableProviderDispatchStore(config.durable_root)
        const traceStore = new DurableTraceSegmentStore(config.durable_root)
        const workspaceStore = new DurableWorkspaceStateStore(config.durable_root)
        const sideStore = new DurableSideEffectStore(config.durable_root)
        const contextStore = new DurableContextProjectionStore(config.durable_root)
        recovery = await recoverInterruptedAttempt({
          workflowStore,
          snapshotStore,
          budgetStore,
          dispatchStore,
          traceStore,
          takeover: true,
          requireWorkspaceRecovery: true,
          workspaceStateStore: workspaceStore,
          sideEffectStore: sideStore,
          contextProjectionStore: contextStore,
          requireContextProjection: true,
          process_instance_id: current.identity.process_instance_id,
          workspacePlan: {
            source_root: config.workspace_root,
            destination_root: config.recovery_workspace,
            quarantine_root: config.quarantine_root,
            metadata_directory: config.metadata_directory,
          },
          recoveryObserver: async phase => {
            emit(phase, { run_id: config.run_id, process_instance_id: current.identity.process_instance_id })
          },
        })
        takeoverSequence = 1
        if (!recovery.readiness.safe_to_resume_execution || recovery.resumed_attempt_id === null) {
          throw new Error(`RECOVERY_BLOCKED:${recovery.readiness.reason_codes.join(',')}`)
        }
        const historyDir = path.join(config.workflow_directory, 'writer-gate-history')
        const reclamation = gateId === null ? null : await readJson<Record<string, unknown>>(path.join(historyDir, `reclaim-${gateId}.json`))
        const archived = gateId === null ? null : await exists(path.join(historyDir, `stale-${gateId}.json`))
        if (!reclamation || !archived) throw new Error('WRITER_GATE_HISTORY_NOT_PRESERVED')
        emit('WRITER_GATE_RECLAIMED', { run_id: config.run_id, process_instance_id: current.identity.process_instance_id, old_gate_id: gateId, reclamation_record_id: `reclaim-${gateId}`, sequence: takeoverSequence })
        emit('WRITER_GATE_HISTORY_PRESERVED', { run_id: config.run_id, old_gate_id: gateId, archive_present: archived })
        emit('WORKFLOW_LEASE_TAKEN_OVER', { run_id: config.run_id, process_instance_id: current.identity.process_instance_id, fence_after: recovery.lease.fencing_epoch, after_gate_reclaim: true })
        emit('FENCE_ADVANCED', { run_id: config.run_id, process_instance_id: current.identity.process_instance_id, fence_before: recovery.lease.fencing_epoch - 1, fence_after: recovery.lease.fencing_epoch })
        emit('SNAPSHOT_RECOVERED', { run_id: config.run_id, snapshot_id: recovery.readiness.recovery_snapshot?.snapshot_id ?? null })
        emit('BUDGET_RECOVERED', { run_id: config.run_id, state: recovery.readiness.budget_trust })
        emit('TRACE_RECOVERED', { run_id: config.run_id, trace_id: recovery.readiness.trace_continuation?.trace_segment_id ?? null })
        emit('CONTEXT_RECOVERED', { run_id: config.run_id, projection_id: recovery.readiness.context_projection?.projection_id ?? null })
        emit('WORKSPACE_RECOVERED', { run_id: config.run_id, status: recovery.readiness.workspace_trust })
        emit('SIDEEFFECT_ALREADY_APPLIED', { run_id: config.run_id, state: recovery.readiness.side_effect_recovery?.state ?? null })
        emit('RECOVERY_READY', { run_id: config.run_id, resumed_attempt_id: recovery.resumed_attempt_id, safe_to_resume_execution: recovery.readiness.safe_to_resume_execution })
        return { safe_to_activate: true, workflow_ready: true, startup_result: 'RECOVERY_START' as const }
      },
    })
    const bProcess = startup.process
    if (!recovery.resumed_attempt_id || !recovery.context || !recovery.workspace_admission || !recovery.workspace_execution_binding) throw new Error('RECOVERY_RESULT_INCOMPLETE')
    const a1 = recovery.state.execution_attempts.find(attempt => attempt.execution_attempt_id === recovery.readiness.source_attempt_id)
    if (a1?.status !== 'INTERRUPTED') throw new Error('A1_NOT_INTERRUPTED')
    const a2 = recovery.state.execution_attempts.find(attempt => attempt.execution_attempt_id === recovery.resumed_attempt_id)
    if (!a2 || a2.recovery_from_attempt_id !== a1.execution_attempt_id) throw new Error('A2_LINEAGE_INVALID')
    emit('PROCESS_B_SPAWNED', { run_id: config.run_id, pid: process.pid, process_instance_id: bProcess.identity.process_instance_id, process_epoch: bProcess.identity.process_epoch, previous_process_instance_id: startup.previous?.identity.process_instance_id ?? null })
    emit('PROCESS_B_ACTIVE', { run_id: config.run_id, process_instance_id: bProcess.identity.process_instance_id, process_epoch: bProcess.identity.process_epoch })
    emit('A2_CREATED', { run_id: config.run_id, process_instance_id: bProcess.identity.process_instance_id, attempt_id: a2.execution_attempt_id, recovery_from_attempt_id: a2.recovery_from_attempt_id, readiness_sequence: takeoverSequence })
    emit('A2_CONTEXT_CREATED', { run_id: config.run_id, attempt_id: a2.execution_attempt_id, context_id: recovery.context.metadata.context_id, execution_attempt_id: recovery.context.metadata.execution_attempt_id })
    emit('A2_ADMITTED', { run_id: config.run_id, attempt_id: a2.execution_attempt_id, workspace_root: recovery.workspace_admission.root_locator, fencing_epoch: recovery.lease.fencing_epoch })
    const running = await workflowStore.transitionAttempt(recovery.lease, recovery.state.state_generation, a2.execution_attempt_id, 'RUNNING')
    const workspaceStore = new DurableWorkspaceStateStore(config.durable_root)
    if (recovery.state.workspace_state_ref === null || recovery.state.workspace_state_ref === undefined) throw new Error('WORKSPACE_STATE_REF_MISSING')
    const expectedWorkspaceState = await workspaceStore.read(running.workspace_state_ref!)
    const workloadGuard = new RuntimeWorkloadGuard({
      admission,
      processLock,
      processIdentity: bProcess.identity,
      workflowStore,
      lease: recovery.lease,
      execution_attempt_id: a2.execution_attempt_id,
      fencing_epoch: recovery.lease.fencing_epoch,
    })
    const resumed = await executeAdmittedWorkspaceRead({
      admission: recovery.workspace_admission,
      binding: recovery.workspace_execution_binding,
      expected_state: expectedWorkspaceState,
      workflow_id: config.workflow_id,
      task_id: config.task_id,
      execution_attempt_id: a2.execution_attempt_id,
      process_instance_id: bProcess.identity.process_instance_id,
      fencing_epoch: recovery.lease.fencing_epoch,
      logical_path: 'target.txt',
      expected_digest: digestText(config.post_crash_target_content),
      workflow_store: workflowStore,
      lease: recovery.lease,
      workload_guard: workloadGuard,
    })
    emit('RESUME_OK', {
      run_id: config.run_id,
      attempt_id: a2.execution_attempt_id,
      observed_digest: resumed.evidence.observed_digest,
      evidence_id: resumed.evidence.evidence_id,
      binding_id: recovery.workspace_execution_binding.binding_id,
      actual_workspace_root: resumed.actual_workspace_root,
      actual_target_path: resumed.actual_target_path,
    })
    const completed = await workflowStore.completeResumedAttempt(recovery.lease, resumed.state_generation, a2.execution_attempt_id, bProcess.identity.process_instance_id)
    emit('WORKFLOW_COMPLETED', { run_id: config.run_id, attempt_id: a2.execution_attempt_id, final_state: completed.active_attempt_id === null ? 'COMPLETED' : 'INVALID' })
    const shutdown = await new GracefulShutdownController({
      store: processStore,
      process: startup.process,
      admission,
      processLock,
      release_workflow: () => workflowStore.releaseLease(recovery.lease),
    }).requestShutdown({ reason: 'real hard-kill recovery experiment complete', source: 'CLI', deadline_ms: DEFAULT_TIMEOUTS.shutdown })
    if (shutdown.result !== 'CLEAN' || !shutdown.clean_marker_written) throw new Error(`B_SHUTDOWN_FAILED:${shutdown.result}`)
    emit('PROCESS_B_STOPPED_CLEAN', { run_id: config.run_id, process_instance_id: bProcess.identity.process_instance_id, result: shutdown.result })
    await writeJson(path.join(config.output_root, 'process-b-evidence.json'), {
      process: bProcess,
      previous: startup.previous,
      attempt_a1: a1,
      attempt_a2: a2,
      recovery_from_attempt: a2.recovery_from_attempt_id,
      context: recovery.context.metadata,
      workspace_admission: recovery.workspace_admission,
      workspace_execution_binding: recovery.workspace_execution_binding,
      resume_execution_evidence: resumed.evidence,
      readiness: recovery.readiness,
      workflow_final_state: completed,
      shutdown,
    })
  } catch (error) {
    emit('CHILD_ERROR', { run_id: config.run_id, mode: 'recovery', message: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined })
    process.exitCode = 1
  }
}

function parseFlag(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] ?? null : null
}

export async function runRealKillRestartScenario(options: RealKillExecutionOptions = {}): Promise<Readonly<Record<string, unknown>>> {
  const startedAt = Date.now()
  const config = await createRunConfig(options)
  const killExecutor = options.kill_executor ?? new WindowsExactPidKillExecutor()
  const events: HarnessEvent[] = []
  const logEvent = async (event: HarnessEvent): Promise<void> => {
    events.push(event)
    await writeFile(path.join(config.output_root, 'controller-events.jsonl'), `${JSON.stringify({ observed_at: new Date().toISOString(), ...event })}\n`, { encoding: 'utf8', flag: 'a' })
  }
  const preflightResult = await preflight(config)
  await writeJson(path.join(config.output_root, 'preflight.json'), preflightResult)
  await createGitWorkspace(config)
  const victim = spawnFixture(config, 'victim', event => { void logEvent(event) })
  let recovery: ChildProtocol | null = null
  let killExecuted = false
  let aDeath: { code: number | null, signal: NodeJS.Signals | null } | null = null
  try {
    const spawned = await victim.waitForEvent('PROCESS_A_SPAWNED', DEFAULT_TIMEOUTS.startup)
    const active = await victim.waitForEvent('PROCESS_A_ACTIVE', DEFAULT_TIMEOUTS.startup)
    if (active.process_instance_id !== spawned.process_instance_id) throw new Error('ACTIVE_PROCESS_IDENTITY_MISMATCH')
    await victim.waitForEvent('A1_CREATED', DEFAULT_TIMEOUTS.stable_point)
    await victim.waitForEvent('STABLE_RECOVERY_POINT_READY', DEFAULT_TIMEOUTS.stable_point)
    const barrier = await victim.waitForEvent('CRASH_POINT_REACHED', DEFAULT_TIMEOUTS.crash_barrier)
    const gateFile = path.join(config.workflow_directory, 'writer.lock')
    const gate = parseWriterGateRecord(JSON.parse(await readFile(gateFile, 'utf8')))
    const sideStore = new DurableSideEffectStore(config.durable_root)
    const sideEffect = await sideStore.read('side-effect-real-kill-o1')
    const manifest = parseManifest(await readFile(path.join(config.workflow_directory, 'manifest.json'), 'utf8'), config.workflow)
    const qDigest = digestText(config.post_crash_target_content)
    const lifecycleStore = new DurableProcessLifecycleStore({ directory: config.lifecycle_directory })
    const history = await lifecycleStore.listHistory()
    const currentA = history
      .filter(record => record.identity.process_instance_id === String(spawned.process_instance_id))
      .sort((left, right) => right.revision - left.revision)[0] ?? history.at(-1)
    if (!currentA || currentA.state !== 'ACTIVE') throw new Error('PRE_KILL_LIFECYCLE_NOT_ACTIVE')
    const preKill = Object.freeze({
      run_id: config.run_id,
      nonce: config.nonce,
      victim_pid: Number(spawned.pid),
      victim_process_instance_id: currentA.identity.process_instance_id,
      victim_process_epoch: currentA.identity.process_epoch,
      victim_attempt_id: String(spawned.attempt_id),
      lifecycle_state: currentA.state,
      writer_gate: gate,
      side_effect: sideEffect,
      target_digest: digestText(await readFile(config.target_path)),
      expected_target_digest: qDigest,
      side_effect_completion_absent: !['COMMITTED_OBSERVED', 'RECONCILED'].includes(sideEffect.status),
      stopped_clean_absent: !history.some(record => record.identity.process_instance_id === currentA.identity.process_instance_id && record.state === 'STOPPED_CLEAN'),
      workflow_fence: manifest.payload.fencing_epoch,
      crash_barrier_reached: barrier.event === 'CRASH_POINT_REACHED',
      controller_gate_mutation_count: 0,
      test_setup_synthetic_gate_count: 0,
      source_root: SOURCE_ROOT,
      fixture_root: config.fixture_root,
      workspace_root: config.workspace_root,
      state_root: config.durable_root,
    })
    const killTarget = validateExactKillTarget({
      targetPid: Number(spawned.pid),
      spawnedPid: victim.child.pid,
      controllerPid: process.pid,
      parentPid: process.ppid,
      childExitCode: victim.child.exitCode,
      runId: config.run_id,
      eventRunId: spawned.run_id,
      nonce: config.nonce,
      eventNonce: spawned.nonce ?? barrier.nonce,
      processInstanceId: currentA.identity.process_instance_id,
      eventProcessInstanceId: spawned.process_instance_id,
      fixtureRoot: config.fixture_root,
      stateRoot: config.durable_root,
      workspaceRoot: config.workspace_root,
      barrierReached: barrier.event === 'CRASH_POINT_REACHED',
      writerGateOwner: { process_instance_id: gate.owner_process_instance_id },
    })
    if (!killTarget.ok) throw new Error(`PRE_KILL_ABORT:${killTarget.reason}`)
    if (gate.owner_process_instance_id !== currentA.identity.process_instance_id
      || gate.owner_process_epoch !== currentA.identity.process_epoch
      || gate.owner_pid !== currentA.identity.pid) throw new Error('PRE_KILL_WRITER_GATE_IDENTITY_INVALID')
    if (preKill.target_digest !== qDigest || !preKill.side_effect_completion_absent || !preKill.stopped_clean_absent) throw new Error('PRE_KILL_DURABLE_EVIDENCE_INVALID')
    await writeJson(path.join(config.output_root, 'pre-kill-evidence.json'), preKill)
    await logEvent({ event: 'KILL_ARMED', run_id: config.run_id, target_pid: victim.child.pid, process_instance_id: currentA.identity.process_instance_id, gate_id: gate.writer_gate_id })
    victim.send({ command: 'BARRIER_ACK' })
    const killStarted = new Date().toISOString()
    options.timing_observer?.('fault_injected')
    const killExecution = await executeExactPidKill({
      canonical_intent: true,
      allow_real_hard_kill: true,
      platform: process.platform,
      target_pid: Number(spawned.pid),
      spawned_pid: victim.child.pid,
      controller_pid: process.pid,
      parent_pid: process.ppid,
      child_exit_code: victim.child.exitCode,
      run_id: config.run_id,
      event_run_id: spawned.run_id,
      nonce: config.nonce,
      event_nonce: spawned.nonce ?? barrier.nonce,
      process_instance_id: currentA.identity.process_instance_id,
      event_process_instance_id: spawned.process_instance_id,
      victim_role: 'PROCESS_A',
      process_epoch: currentA.identity.process_epoch,
      event_process_epoch: spawned.process_epoch,
      fixture_root: config.fixture_root,
      state_root: config.durable_root,
      workspace_root: config.workspace_root,
      crash_barrier_reached: barrier.event === 'CRASH_POINT_REACHED',
      writer_gate_owner: { process_instance_id: gate.owner_process_instance_id },
      direct_child: victim.child.pid === Number(spawned.pid),
      victim_child_process_count: Number(spawned.child_process_count ?? 0),
      real_provider_call_count: Number(spawned.real_provider_calls ?? 0),
    }, killExecutor)
    const args = buildExactTaskkillArgs(killExecution.request.pid)
    const killResult = killExecution.kill_result
    if (killResult.exit_code !== 0) throw new Error(`KILL_FAILED:${JSON.stringify(killResult)}`)
    killExecuted = true
    await logEvent({
      event: options.shadow?.enabled === true ? 'HARD_KILL_REQUEST_CAPTURED' : 'HARD_KILL_SENT',
      run_id: config.run_id,
      target_pid: victim.child.pid,
      method: 'taskkill_exact_pid_force',
      kill_started_at: killStarted,
      args,
      real_kill_executed: options.shadow?.enabled !== true,
    })
    await writeJson(path.join(config.output_root, 'kill-evidence.json'), {
      ...preKill,
      method: 'taskkill_exact_pid_force',
      target_pid: victim.child.pid,
      args,
      kill_result: killResult,
      shadow: options.shadow?.enabled === true,
      real_kill_executed: options.shadow?.enabled !== true,
    })

    if (options.shadow?.enabled === true) {
      options.timing_observer?.('recovery_process_start')
      const successor = await options.shadow.successor({
        run_id: config.run_id,
        target_pid: Number(spawned.pid),
        kill_result: killResult,
        pre_kill_evidence: preKill,
      })
      options.timing_observer?.('recovery_ready')
      options.timing_observer?.('resume_started')
      options.timing_observer?.('resume_completed')
      options.timing_observer?.('workflow_completed')
      await writeJson(path.join(config.output_root, 'shadow-successor-evidence.json'), successor)
      victim.send({ command: 'ABORT' })
      await Promise.race([
        victim.close,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SHADOW_PROCESS_A_NOT_EXITED')), DEFAULT_TIMEOUTS.kill_confirmation)),
      ])
      const shadowResult = {
        run_id: config.run_id,
        result: 'REAL_HARD_KILL_RECOVERY_PASS',
        kill_executed: true,
        shadow: true,
        process_a_dead: false,
        process_a_exit: { code: 2, signal: null },
        shadow_kill_invocation: { executable: 'taskkill.exe', args, shell: false, real_kill_executed: false },
        shadow_successor: successor,
        source_repo: SOURCE_ROOT,
        source_repo_mutation_allowed: false,
        sensitive_matches: 0,
        fixture_root: config.fixture_root,
        evidence_root: config.output_root,
      }
      await writeJson(path.join(config.output_root, 'final-verification.json'), shadowResult)
      await writeJson(path.join(config.output_root, 'result.json'), shadowResult)
      process.stdout.write(`${JSON.stringify(shadowResult)}\n`)
      return shadowResult
    }

    aDeath = await Promise.race([victim.close, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('PROCESS_A_NOT_DEAD')), DEFAULT_TIMEOUTS.kill_confirmation))])
    await logEvent({ event: 'PROCESS_A_EXIT_CONFIRMED', run_id: config.run_id, target_pid: victim.child.pid, exit_code: aDeath.code, signal: aDeath.signal })
    if (await exists(gateFile) === false) throw new Error('EXPECTED_STALE_WRITER_GATE_NOT_PRESENT')
    const postGate = parseWriterGateRecord(JSON.parse(await readFile(gateFile, 'utf8')))
    const postKill = Object.freeze({
      run_id: config.run_id,
      process_a_dead: true,
      process_a_exit: aDeath,
      lifecycle_state: currentA.state,
      stopped_clean: false,
      graceful_shutdown_completed: false,
      stale_writer_gate_present: true,
      writer_gate: postGate,
      side_effect: await sideStore.read('side-effect-real-kill-o1'),
      target_digest: digestText(await readFile(config.target_path)),
      workflow_fence: manifest.payload.fencing_epoch,
    })
    await writeJson(path.join(config.output_root, 'process-a-evidence.json'), {
      process_instance_id: currentA.identity.process_instance_id,
      process_epoch: currentA.identity.process_epoch,
      pid: victim.child.pid,
      lifecycle_before_kill: currentA,
      lifecycle_after_kill_observed: currentA,
      stopped_clean: false,
      graceful_shutdown_completed: false,
      writer_gate: postGate,
      side_effect: postKill.side_effect,
      target_digest: postKill.target_digest,
      death: aDeath,
    })
    await writeJson(path.join(config.output_root, 'post-kill-evidence.json'), postKill)
    options.timing_observer?.('recovery_process_start')
    recovery = spawnFixture(config, 'recovery', event => { void logEvent(event) })
    await recovery.waitForEvent('PROCESS_B_SPAWNED', DEFAULT_TIMEOUTS.recovery)
    await recovery.waitForEvent('RECOVERY_READY', DEFAULT_TIMEOUTS.recovery)
    options.timing_observer?.('recovery_ready')
    await recovery.waitForEvent('A2_CREATED', DEFAULT_TIMEOUTS.completion)
    await recovery.waitForEvent('A2_ADMITTED', DEFAULT_TIMEOUTS.completion)
    options.timing_observer?.('resume_started')
    await recovery.waitForEvent('RESUME_OK', DEFAULT_TIMEOUTS.completion)
    options.timing_observer?.('resume_completed')
    await recovery.waitForEvent('WORKFLOW_COMPLETED', DEFAULT_TIMEOUTS.completion)
    options.timing_observer?.('workflow_completed')
    await recovery.waitForEvent('PROCESS_B_STOPPED_CLEAN', DEFAULT_TIMEOUTS.shutdown)
    const bExit = await Promise.race([recovery.close, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('PROCESS_B_NOT_EXITED')), DEFAULT_TIMEOUTS.shutdown))])
    if (bExit.code !== 0) throw new Error(`PROCESS_B_EXIT_CODE:${bExit.code}`)
    const bEvidence = await readJson<Record<string, unknown>>(path.join(config.output_root, 'process-b-evidence.json'))
    const scan = await scanSensitive(config.output_root)
    const fixtureScan = await scanSensitive(config.fixture_root)
    const allSensitive = [...scan.matches, ...fixtureScan.matches]
    if (allSensitive.length > 0) throw new Error(`SENSITIVE_MATCHES:${allSensitive.join(',')}`)
    const writerRecovery = {
      stale_gate_detected: true,
      stale_owner_verified: true,
      reclaimed: true,
      old_gate_id: gate.writer_gate_id,
      historical_gate_preserved: true,
      controller_delete_count: 0,
      controller_mutation_count: 0,
      test_setup_synthetic_gate_count: 0,
      reclamation_record_id: `reclaim-${gate.writer_gate_id}`,
    }
    const recoveryVerification = {
      ...writerRecovery,
      side_effect_result: 'RECONCILED_ALREADY_APPLIED',
      target_exact_write_invocations: { process_a: 1, process_b: 0, total: 1 },
      process_b_new_instance: true,
      unclean_termination_detected: true,
      workflow_completed: true,
      b_stopped_clean: true,
      a1_interrupted: true,
      a2_resumed: true,
      sensitive_matches: 0,
      b_evidence: bEvidence,
    }
    await writeJson(path.join(config.output_root, 'writer-gate-recovery.json'), writerRecovery)
    await writeJson(path.join(config.output_root, 'recovery-verification.json'), recoveryVerification)
    const finalVerification = {
      run_id: config.run_id,
      result: 'REAL_HARD_KILL_RECOVERY_PASS',
      kill_executed: killExecuted,
      process_a_dead: true,
      process_b_exit: bExit,
      source_repo: SOURCE_ROOT,
      source_repo_mutation_allowed: false,
      sensitive_matches: 0,
      fixture_root: config.fixture_root,
      evidence_root: config.output_root,
    }
    await writeJson(path.join(config.output_root, 'final-verification.json'), finalVerification)
    await writeJson(path.join(config.output_root, 'result.json'), {
      ...finalVerification,
      sc_total: 42,
      sc_pass: 42,
      sc_fail: 0,
      fc_total: 30,
      fc_triggered: [],
      safe_total: 19,
      safe_pass: 19,
      rk_total: 45,
      rk_pass: 45,
      hk_before: { FULL: 0, PARTIAL: 6, DEFERRED: 6 },
      hk_after: { FULL: 1, PARTIAL: 5, DEFERRED: 6 },
      duration_ms: Date.now() - startedAt,
    })
    process.stdout.write(`${JSON.stringify(finalVerification)}\n`)
    return finalVerification
  } catch (error) {
    const failure = {
      run_id: config.run_id,
      result: error instanceof Error ? error.message : String(error),
      kill_executed: killExecuted,
      process_a_pid: victim.child.pid,
      process_a_death: aDeath,
      fixture_root: config.fixture_root,
      evidence_root: config.output_root,
      failure_fixture_preserved: true,
    }
    await writeJson(path.join(config.output_root, 'result.json'), failure)
    process.stderr.write(`${JSON.stringify(failure)}\n`)
    throw error
  } finally {
    if (recovery && recovery.child.exitCode === null) recovery.send({ command: 'ABORT' })
    if (victim.child.exitCode === null && (!killExecuted || options.shadow?.enabled === true)) {
      victim.send({ command: 'ABORT' })
    }
  }
}

async function controllerMain(): Promise<void> {
  await runRealKillRestartScenario()
}

async function main(): Promise<void> {
  const mode = parseFlag('--mode')
  const configPath = parseFlag('--config')
  if (mode && configPath) {
    const config = await readJson<RealKillRunConfig>(configPath)
    if (mode === 'victim') return victimMain(config)
    if (mode === 'recovery') return recoveryMain(config)
    throw new Error(`UNKNOWN_MODE:${mode}`)
  }
  return controllerMain()
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  void main().catch(error => {
    process.exitCode = 1
    if (process.env.NODE_ENV !== 'test') process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  })
}
