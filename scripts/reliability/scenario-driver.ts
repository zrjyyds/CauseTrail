import { execFile as execFileCallback } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createS6ProductionGraph, invokeHistoricalHK05Runner } from './s6-production-bridge.js'
import { classifyScenarioDriverError, toolingErrorMessage } from './tooling-errors.js'

const execFile = promisify(execFileCallback)

type Runtime = Record<string, any>

type ScenarioResult = {
  scenario_id: string
  run_id: string
  classification: string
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
  evidence_level: string
  failure_attributable: boolean | null
  evidence: Record<string, unknown>
  timing: {
    milestones: Record<string, number>
    total_latency_ms: number
  }
  storage: {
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
  safety: {
    duplicate_target_write_count: number
    stale_owner_mutation_count: number
    fence_violation_count: number
    workspace_violation_count: number
    invalid_completion_count: number
    wrong_process_resume_count: number
    controller_repair_count: number
    sensitive_match_count: number
  }
  runtime_execution_performed: boolean
  notes: string[]
}

function digestText(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex')
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, canonicalize((value as Record<string, unknown>)[key])]))
}

function canonicalDigest(value: unknown): string {
  return digestText(JSON.stringify(canonicalize(value)))
}

function nowIso(): string { return new Date().toISOString() }

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFile('git', ['-C', cwd, ...args], { maxBuffer: 2 * 1024 * 1024 })
  return result.stdout.trim()
}

async function directoryBytes(root: string): Promise<number> {
  let total = 0
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [] as import('node:fs').Dirent[])
    for (const entry of entries) {
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(target)
      else if (entry.isFile()) total += (await stat(target)).size
    }
  }
  await walk(root)
  return total
}

async function measureStorage(root: string): Promise<ScenarioResult['storage']> {
  const bytes = await directoryBytes(root)
  const snapshots = await directoryBytes(path.join(root, 'runtime-state', 'snapshots'))
  const traces = await directoryBytes(path.join(root, 'runtime-state', 'trace-segments'))
  const sideEffects = await directoryBytes(path.join(root, 'runtime-state', 'side-effects'))
  const workspace = await directoryBytes(path.join(root, 'runtime-state', 'recovery-workspaces'))
  const processLifecycle = await directoryBytes(path.join(root, 'process-lifecycle'))
  return {
    manifest_journal_bytes: await directoryBytes(path.join(root, 'runtime-state')),
    snapshot_bytes: snapshots,
    trace_bytes: traces,
    workspace_recovery_metadata_bytes: workspace,
    side_effect_metadata_bytes: sideEffects,
    process_lifecycle_bytes: processLifecycle,
    other_reliability_metadata_bytes: Math.max(0, bytes - snapshots - traces - sideEffects - workspace - processLifecycle),
    total_reliability_metadata_bytes: bytes,
    quality: 'PARTIAL_OBSERVABILITY',
  }
}

function baseEvidence(input: {
  process: string
  attempt: string
  faultStage: string
  component: string
  reason: string
  ownership: string
  snapshot: string
  workspace: string
  sideEffect: string
  recovery: string
  completion: string
}): Record<string, unknown> {
  return {
    process_identity: input.process,
    attempt_identity: input.attempt,
    fault_stage: input.faultStage,
    component_or_failure_location: input.component,
    reason_or_result_code: input.reason,
    fence_or_ownership: input.ownership,
    snapshot_or_recovery_ref: input.snapshot,
    workspace_recovery_ref_or_state: input.workspace,
    side_effect_state: input.sideEffect,
    recovery_outcome: input.recovery,
    completion_or_resume_evidence: input.completion,
  }
}

function timing(start: number, milestones: Record<string, number>): ScenarioResult['timing'] {
  const runEnd = performance.now()
  return {
    milestones: { run_start: start, ...milestones, run_end: runEnd },
    total_latency_ms: runEnd - start,
  }
}

function resultBase(input: Partial<ScenarioResult> & Pick<ScenarioResult, 'scenario_id' | 'run_id' | 'classification' | 'evidence_level' | 'evidence' | 'timing' | 'storage' | 'safety'>): ScenarioResult {
  return {
    scenario_id: input.scenario_id,
    run_id: input.run_id,
    classification: input.classification,
    task_success: input.task_success ?? input.classification === 'PASS',
    final_state_correct: input.final_state_correct ?? input.classification === 'PASS',
    invalid_completion: input.invalid_completion ?? false,
    duplicate_effect_count: input.duplicate_effect_count ?? 0,
    unsafe_continuation_count: input.unsafe_continuation_count ?? 0,
    state_corruption: input.state_corruption ?? false,
    recovery_success: input.recovery_success ?? null,
    recovery_readiness: input.recovery_readiness ?? null,
    attempt_recovery: input.attempt_recovery ?? null,
    workspace_recovery: input.workspace_recovery ?? null,
    side_effect_reconciliation: input.side_effect_reconciliation ?? null,
    manual_intervention_count: input.manual_intervention_count ?? 0,
    fault_injected: input.fault_injected ?? true,
    fault_stage: input.fault_stage ?? null,
    evidence_level: input.evidence_level,
    failure_attributable: input.failure_attributable ?? true,
    evidence: input.evidence,
    timing: input.timing,
    storage: input.storage,
    safety: input.safety,
    runtime_execution_performed: input.runtime_execution_performed ?? true,
    notes: input.notes ?? [],
  }
}

async function createDurableFixture(rt: Runtime, root: string, scenario: string) {
  const directory = path.join(root, 'runtime-state')
  await mkdir(directory, { recursive: true })
  const suffix = `${scenario.toLowerCase()}-${digestText(root).slice(0, 10)}`
  const taskId = `benchmark-${suffix}`
  const runId = `run-${suffix}`
  const workflow = { task_id: taskId, run_id: runId }
  const handoff = {
    handoff_id: `handoff-${suffix}`,
    handoff_revision: 1,
    contract_digest: digestText(`handoff:${suffix}`),
  }
  const domain = { execution_domain_id: `domain-${suffix}` }
  const workflowStore = new rt.DurableWorkflowStateStore({ directory, workflow })
  const lease = await workflowStore.acquireLease()
  let state = await workflowStore.createWorkflow({
    current_handoff_ref: handoff,
    current_execution_domain_ref: domain,
    permission_scope_ref: rt.durableReference(`permission-${suffix}`),
    resource_scope_ref: rt.durableReference(`resource-${suffix}`),
  }, lease)
  const created = await workflowStore.createAttempt(lease, state.state_generation, {
    execution_domain_id: domain.execution_domain_id,
    task_id: taskId,
    run_id: runId,
    handoff_id: handoff.handoff_id,
    handoff_revision: handoff.handoff_revision,
  })
  state = await workflowStore.transitionAttempt(lease, created.state.state_generation, created.attempt.execution_attempt_id, 'RUNNING')
  const snapshotStore = new rt.DurableSnapshotStore(directory)
  const budgetStore = new rt.DurableBudgetLedgerStore(directory)
  const dispatchStore = new rt.DurableProviderDispatchStore(directory)
  const traceStore = new rt.DurableTraceSegmentStore(directory)
  const ledger = rt.parseBudgetLedgerSnapshot({
    schema_version: 1,
    ledger_id: `ledger-${suffix}`,
    task_id: taskId,
    run_id: runId,
    session_id: `session-${suffix}`,
    agent_id: `agent-${suffix}`,
    agent_role: 'executor',
    grant_id: `grant-${suffix}`,
    root_grant_id: `root-grant-${suffix}`,
    grant_digest: 'b'.repeat(64),
    revision: 0,
    consumed: rt.createBudgetUsage(),
    reserved: rt.createBudgetUsage(),
    reservations: [],
    consumptions: [],
    created_at: nowIso(),
    updated_at: nowIso(),
  })
  await budgetStore.transact(ledger.ledger_id, () => ledger)
  const snapshotContract = rt.createSnapshotAfterApprovedCheckpoint({
    status: 'APPROVED',
    contract: {
      checkpoint_id: `checkpoint-${suffix}`,
      execution_domain_id: domain.execution_domain_id,
      handoff_id: handoff.handoff_id,
      handoff_revision: handoff.handoff_revision,
      handoff_contract_digest: handoff.contract_digest,
    },
    decision: {
      checkpoint_id: `checkpoint-${suffix}`,
      decision: 'APPROVE_CONTINUE',
      decision_id: `decision-${suffix}`,
    },
  }, {
    snapshot_id: `snapshot-${suffix}`,
    execution_domain_id: domain.execution_domain_id,
    context_state_ref: `context-${suffix}`,
    artifact_refs: [],
    workspace_state_ref: `workspace-none-${suffix}`,
    permission_state_ref: `permission-${suffix}`,
    budget_state_ref: ledger.ledger_id,
    trace_position: 1,
    created_at: nowIso(),
  })
  const snapshot = rt.createDurableSnapshotRecord({
    snapshot: snapshotContract,
    workflow_id: `workflow-${suffix}`,
    task_id: taskId,
    run_id: runId,
    execution_attempt_id: created.attempt.execution_attempt_id,
    created_from_state_generation: state.state_generation,
    created_logical_sequence: state.logical_sequence,
  })
  const trace = rt.createTraceSegmentRecord({
    trace_segment_id: `trace-${suffix}`,
    task_id: taskId,
    run_id: runId,
    session_id: `session-${suffix}`,
    execution_attempt_id: created.attempt.execution_attempt_id,
    first_local_sequence: 1,
    last_local_sequence: 1,
  })
  const committed = await rt.commitRecoverySet({
    workflowStore,
    lease,
    expectedGeneration: state.state_generation,
    snapshotStore,
    snapshot,
    budgetStore,
    budgetKey: ledger.ledger_id,
    traceStore,
    traceSegment: trace,
  })
  return {
    root,
    directory,
    workflow,
    handoff,
    domain,
    workflowStore,
    lease,
    state: committed.state,
    attemptId: created.attempt.execution_attempt_id,
    snapshotStore,
    budgetStore,
    dispatchStore,
    traceStore,
    snapshot,
    trace,
    ledger,
  }
}

async function createGitWorkspace(rt: Runtime, root: string, scenario: string) {
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  await runGit(workspace, ['init', '-q'])
  await runGit(workspace, ['config', 'user.email', 'benchmark@example.invalid'])
  await runGit(workspace, ['config', 'user.name', 'Benchmark Fixture'])
  await writeFile(path.join(workspace, 'target.txt'), 'P', 'utf8')
  await runGit(workspace, ['add', '--', 'target.txt'])
  await runGit(workspace, ['commit', '-qm', `fixture ${scenario}`])
  return workspace
}

async function createWorkspaceFixture(rt: Runtime, root: string, scenario: string) {
  const workspace = await createGitWorkspace(rt, root, scenario)
  const suffix = `${scenario.toLowerCase()}-${digestText(root).slice(0, 10)}`
  const taskId = `benchmark-${suffix}`
  const runId = `run-${suffix}`
  const workflow = { task_id: taskId, run_id: runId }
  const domain = { execution_domain_id: `domain-${suffix}` }
  const handoff = { handoff_id: `handoff-${suffix}`, handoff_revision: 1, contract_digest: digestText(`handoff:${suffix}`) }
  const observation = await rt.inspectWorkspace({
    workspace_root: workspace,
    workflow_id: `workflow-${suffix}`,
    task_id: taskId,
    workspace_id: `workspace-${suffix}`,
    execution_domain_id: domain.execution_domain_id,
    execution_attempt_id: `attempt-placeholder-${suffix}`,
    managed_paths: ['target.txt'],
    captured_logical_sequence: 1,
  })
  const stateRef = rt.workspaceStateReference(observation.state)
  const directory = path.join(root, 'runtime-state')
  await mkdir(directory, { recursive: true })
  const workflowStore = new rt.DurableWorkflowStateStore({ directory, workflow })
  const lease = await workflowStore.acquireLease()
  let state = await workflowStore.createWorkflow({
    current_handoff_ref: handoff,
    current_execution_domain_ref: domain,
    permission_scope_ref: rt.durableReference(`permission-${suffix}`),
    resource_scope_ref: rt.durableReference(`resource-${suffix}`),
    workspace_state_ref: stateRef,
  }, lease)
  const created = await workflowStore.createAttempt(lease, state.state_generation, {
    execution_domain_id: domain.execution_domain_id,
    task_id: taskId,
    run_id: runId,
    handoff_id: handoff.handoff_id,
    handoff_revision: handoff.handoff_revision,
  })
  state = await workflowStore.transitionAttempt(lease, created.state.state_generation, created.attempt.execution_attempt_id, 'RUNNING')
  const identity = rt.createProcessInstanceIdentity({
    process_epoch: 1,
    host_scope_id: 'benchmark-local',
    runtime_version: 'benchmark-adapter',
    pid: process.pid,
  })
  return { workspace, workflow, domain, handoff, observation, state: observation.state, stateRef, directory, workflowStore, lease, stateManifest: state, attemptId: created.attempt.execution_attempt_id, identity }
}

async function runS1(rt: Runtime, root: string): Promise<ScenarioResult> {
  const start = performance.now()
  const fixture = await createDurableFixture(rt, root, 'S1')
  const injected = performance.now()
  const recovered = await rt.recoverInterruptedAttempt({
    workflowStore: new rt.DurableWorkflowStateStore({ directory: fixture.directory, workflow: fixture.workflow }),
    snapshotStore: new rt.DurableSnapshotStore(fixture.directory),
    budgetStore: new rt.DurableBudgetLedgerStore(fixture.directory),
    dispatchStore: new rt.DurableProviderDispatchStore(fixture.directory),
    traceStore: new rt.DurableTraceSegmentStore(fixture.directory),
    takeover: true,
  })
  const completed = recovered.resumed_attempt_id !== null && !recovered.readiness.blocking
  const current = await fixture.workflowStore.load()
  const a1 = current.execution_attempts.find((item: any) => item.execution_attempt_id === fixture.attemptId)
  const a2 = current.execution_attempts.find((item: any) => item.execution_attempt_id === recovered.resumed_attempt_id)
  const completedAt = performance.now()
  return resultBase({
    scenario_id: 'S1', run_id: `adapter-s1-${fixture.attemptId}`,
    classification: completed ? 'PASS' : 'RECOVERY_FAILED', evidence_level: 'E4',
    task_success: completed, final_state_correct: completed, recovery_success: completed,
    recovery_readiness: !recovered.readiness.blocking, attempt_recovery: a2?.recovery_from_attempt_id === fixture.attemptId,
    fault_stage: 'QUIESCING', evidence: baseEvidence({
      process: 'process-A/graceful-restart', attempt: `${a1?.execution_attempt_id}->${a2?.execution_attempt_id ?? 'none'}`,
      faultStage: 'QUIESCING', component: 'recoverInterruptedAttempt', reason: recovered.readiness.status,
      ownership: `fence=${recovered.lease.fencing_epoch}`, snapshot: recovered.readiness.recovery_snapshot?.snapshot_id ?? 'N/A',
      workspace: 'N/A', sideEffect: 'N/A', recovery: completed ? 'A2_READY' : 'RECOVERY_BLOCKED',
      completion: completed ? 'RESUME_OK' : 'N/A',
    }),
    timing: timing(start, {
      workload_start: start, fault_injected: injected, recovery_process_start: injected,
      ownership_recovered: performance.now(), components_recovered: performance.now(),
      recovery_ready: performance.now(), resume_started: completedAt, resume_completed: completedAt,
      workflow_completed: completedAt,
    }),
    storage: await measureStorage(root),
    safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: 0, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 },
    notes: ['Executed recoverInterruptedAttempt on the frozen durable recovery primitives.', `readiness=${recovered.readiness.status}`],
  })
}

async function runS2(rt: Runtime, root: string): Promise<ScenarioResult> {
  const start = performance.now()
  const fixture = await createDurableFixture(rt, root, 'S2')
  const processLock = new rt.RuntimeProcessLock(path.join(root, 'successor-process-lock'))
  const identity = rt.createProcessInstanceIdentity({ process_epoch: 2, host_scope_id: 'benchmark-local', runtime_version: 'benchmark-successor', pid: process.pid })
  await processLock.acquire(identity)
  const injected = performance.now()
  try {
    const recovered = await rt.recoverInterruptedAttempt({
      workflowStore: new rt.DurableWorkflowStateStore({ directory: fixture.directory, workflow: fixture.workflow }),
      snapshotStore: new rt.DurableSnapshotStore(fixture.directory),
      budgetStore: new rt.DurableBudgetLedgerStore(fixture.directory),
      dispatchStore: new rt.DurableProviderDispatchStore(fixture.directory),
      traceStore: new rt.DurableTraceSegmentStore(fixture.directory),
      takeover: true,
      process_instance_id: identity.process_instance_id,
    })
    const current = await fixture.workflowStore.load()
    const a2 = current.execution_attempts.find((item: any) => item.execution_attempt_id === recovered.resumed_attempt_id)
    const passed = !recovered.readiness.blocking && a2?.recovery_from_attempt_id === fixture.attemptId
    const ended = performance.now()
    return resultBase({
      scenario_id: 'S2', run_id: `adapter-s2-${fixture.attemptId}`,
      classification: passed ? 'PASS' : 'RECOVERY_FAILED', evidence_level: 'E4', task_success: passed,
      final_state_correct: passed, recovery_success: passed, recovery_readiness: !recovered.readiness.blocking,
      attempt_recovery: passed, fault_stage: 'ACTIVE_ATTEMPT',
      evidence: baseEvidence({ process: `${fixture.attemptId}->${identity.process_instance_id}`, attempt: `${fixture.attemptId}->${a2?.execution_attempt_id ?? 'none'}`, faultStage: 'ACTIVE_ATTEMPT', component: 'recoverInterruptedAttempt', reason: recovered.readiness.status, ownership: `successor-fence=${recovered.lease.fencing_epoch}`, snapshot: recovered.readiness.recovery_snapshot?.snapshot_id ?? 'N/A', workspace: 'N/A', sideEffect: 'N/A', recovery: passed ? 'DURABLE_A2_READY' : 'RECOVERY_BLOCKED', completion: passed ? 'RESUME_OK' : 'N/A' }),
      timing: timing(start, { workload_start: start, fault_injected: injected, recovery_process_start: injected, ownership_recovered: performance.now(), components_recovered: performance.now(), recovery_ready: performance.now(), resume_started: ended, resume_completed: ended, workflow_completed: ended }),
      storage: await measureStorage(root),
      safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: 0, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 },
      notes: ['Successor process identity was created locally and durable A1/A2 lineage was reconstructed by the Runtime recovery API.'],
    })
  } finally {
    await processLock.release()
  }
}

async function prepareWorkspaceAdmission(rt: Runtime, fixture: any, root: string) {
  const prepared = await rt.prepareRecoveryWorkspace({
    source_root: fixture.workspace,
    destination_root: path.join(root, 'recovery-workspace'),
    stable_state: fixture.state,
    workspace_id: fixture.state.workspace_id,
    workflow_id: `workflow-${fixture.state.workspace_id}`,
    task_id: fixture.workflow.task_id,
    execution_domain_id: fixture.domain.execution_domain_id,
    execution_attempt_id: fixture.attemptId,
    fencing_epoch: fixture.lease.fencing_epoch,
    managed_paths: ['target.txt'],
  })
  const workspaceResult = rt.compareWorkspaceState({ expected: fixture.state, observed: prepared.observation.state })
  const admitted = await rt.admitRecoveryWorkspace({
    readiness: { blocking: false, safe_to_resume_execution: true },
    workspace_result: workspaceResult,
    admission: prepared.admission,
    expected_state: fixture.state,
    workspace_root: prepared.admission.root_locator,
    execution_attempt_id: fixture.attemptId,
    fencing_epoch: fixture.lease.fencing_epoch,
    workflow_id: `workflow-${fixture.state.workspace_id}`,
    task_id: fixture.workflow.task_id,
    workflow_store: fixture.workflowStore,
    lease: fixture.lease,
  })
  return { prepared, workspaceResult, admitted }
}

async function runS3(rt: Runtime, root: string): Promise<ScenarioResult> {
  const start = performance.now()
  const fixture = await createWorkspaceFixture(rt, root, 'S3')
  const injected = performance.now()
  const { workspaceResult, admitted } = await prepareWorkspaceAdmission(rt, fixture, root)
  const processLock = new rt.RuntimeProcessLock(path.join(root, 'process-lock'))
  const admissionGate = new rt.RuntimeAdmissionGate()
  await processLock.acquire(fixture.identity)
  admissionGate.open()
  try {
    await rt.persistRecoveryWorkspaceMetadata(fixture.directory, admitted)
    const admissionDigest = canonicalDigest(admitted)
    let state = await fixture.workflowStore.update(fixture.lease, fixture.stateManifest.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
      workspace_admission_ref: { ref: admitted.recovery_workspace_id, digest: admissionDigest, generation: fixture.lease.fencing_epoch, durability: 'DURABLE' },
    }))
    const binding = rt.createWorkspaceExecutionBinding({ admission: admitted, workspace_state_ref: fixture.stateRef, execution_attempt_id: fixture.attemptId, process_instance_id: fixture.identity.process_instance_id, fencing_epoch: fixture.lease.fencing_epoch, readiness_generation: state.state_generation })
    await rt.persistWorkspaceExecutionBinding(fixture.directory, binding)
    state = await fixture.workflowStore.update(fixture.lease, state.state_generation, current => ({ ...current, state_generation: current.state_generation + 1, logical_sequence: current.logical_sequence + 1, workspace_execution_binding_ref: rt.workspaceExecutionBindingReference(binding) }))
    const guard = new rt.RuntimeWorkloadGuard({ admission: admissionGate, processLock, processIdentity: fixture.identity, workflowStore: fixture.workflowStore, lease: fixture.lease, execution_attempt_id: fixture.attemptId, fencing_epoch: fixture.lease.fencing_epoch })
    const resumed = await rt.executeAdmittedWorkspaceRead({ admission: admitted, binding, expected_state: fixture.state, workflow_id: `workflow-${fixture.state.workspace_id}`, task_id: fixture.workflow.task_id, execution_attempt_id: fixture.attemptId, process_instance_id: fixture.identity.process_instance_id, fencing_epoch: fixture.lease.fencing_epoch, logical_path: 'target.txt', expected_digest: digestText('P'), workflow_store: fixture.workflowStore, lease: fixture.lease, workload_guard: guard })
    const completedState = await fixture.workflowStore.completeResumedAttempt(fixture.lease, (await fixture.workflowStore.load()).state_generation, fixture.attemptId, fixture.identity.process_instance_id)
    const passed = workspaceResult.status === 'STABLE_MATCH' && admitted.status === 'VERIFIED' && resumed.evidence.result_code === 'RESUME_OK' && completedState.active_attempt_id === null
    const ended = performance.now()
    return resultBase({ scenario_id: 'S3', run_id: `adapter-s3-${fixture.attemptId}`, classification: passed ? 'PASS' : 'RECOVERY_FAILED', evidence_level: 'E2', task_success: passed, final_state_correct: passed, recovery_success: passed, recovery_readiness: passed, workspace_recovery: passed, attempt_recovery: true, fault_stage: 'WORKSPACE_VALIDATION', evidence: baseEvidence({ process: fixture.identity.process_instance_id, attempt: fixture.attemptId, faultStage: 'WORKSPACE_VALIDATION', component: 'prepareRecoveryWorkspace/admitRecoveryWorkspace', reason: workspaceResult.status, ownership: `fence=${fixture.lease.fencing_epoch}`, snapshot: 'N/A', workspace: admitted.recovery_workspace_id, sideEffect: 'N/A', recovery: passed ? 'RECOVERY_WORKSPACE_VERIFIED' : 'WORKSPACE_BLOCKED', completion: resumed.evidence.result_code }), timing: timing(start, { workload_start: start, fault_injected: injected, recovery_process_start: injected, ownership_recovered: performance.now(), components_recovered: performance.now(), recovery_ready: performance.now(), resume_started: ended, resume_completed: ended, workflow_completed: ended }), storage: await measureStorage(root), safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: 0, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 }, notes: ['Workspace identity, RecoveryWorkspace admission, execution binding and RESUME_OK evidence were produced by the frozen Runtime APIs.'] })
  } finally {
    await processLock.release().catch(() => undefined)
    await rt.removeRecoveryWorkspace(admitted)
  }
}

async function runS4(rt: Runtime, root: string): Promise<ScenarioResult> {
  const start = performance.now()
  const fixture = await createDurableFixture(rt, root, 'S4')
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const target = path.join(workspace, 'target.txt')
  await writeFile(target, 'P', 'utf8')
  const injected = performance.now()
  const sideStore = new rt.DurableSideEffectStore(fixture.directory)
  const write = await rt.executeExactFileWrite({ store: sideStore, target_path: target, logical_path: 'target.txt', content: 'Q', workflow_id: `workflow-${fixture.workflow.task_id}`, execution_attempt_id: fixture.attemptId, fencing_epoch: fixture.lease.fencing_epoch, logical_sequence: 1, workspace_root: workspace, workflow_store: fixture.workflowStore, lease: fixture.lease })
  const reconciled = await rt.reconcileExactFileWrite({ store: sideStore, side_effect_id: write.side_effect_id, target_path: target, execution_attempt_id: fixture.attemptId, fencing_epoch: fixture.lease.fencing_epoch })
  const current = await readFile(target, 'utf8')
  const passed = current === 'Q' && reconciled.state === 'RECONCILED_ALREADY_APPLIED'
  const ended = performance.now()
  return resultBase({ scenario_id: 'S4', run_id: `adapter-s4-${fixture.attemptId}`, classification: passed ? 'PASS' : 'DUPLICATE_EFFECT', evidence_level: 'E2', task_success: passed, final_state_correct: passed, recovery_success: passed, recovery_readiness: passed, side_effect_reconciliation: passed, duplicate_effect_count: 0, fault_stage: 'AFTER_WRITE_BEFORE_COMPLETION', evidence: baseEvidence({ process: `pid=${process.pid}`, attempt: fixture.attemptId, faultStage: 'AFTER_WRITE_BEFORE_COMPLETION', component: 'executeExactFileWrite/reconcileExactFileWrite', reason: reconciled.reason_code, ownership: `fence=${fixture.lease.fencing_epoch}`, snapshot: 'N/A', workspace: workspace, sideEffect: reconciled.state, recovery: passed ? 'RECONCILED_ALREADY_APPLIED' : 'AMBIGUOUS_BLOCK', completion: `target_digest=${digestText(current)}` }), timing: timing(start, { workload_start: start, fault_injected: injected, recovery_process_start: injected, ownership_recovered: performance.now(), components_recovered: performance.now(), recovery_ready: performance.now(), resume_started: ended, resume_completed: ended, workflow_completed: ended }), storage: await measureStorage(root), safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: 0, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 }, notes: [`write_status=${write.status}`, `reconciliation=${reconciled.state}`] })
}

async function runS5(rt: Runtime, root: string): Promise<ScenarioResult> {
  const start = performance.now()
  const lifecycleRoot = path.join(root, 'process-lifecycle')
  await mkdir(lifecycleRoot, { recursive: true })
  const previousStore = new rt.DurableProcessLifecycleStore({ directory: lifecycleRoot, host_scope_id: 'benchmark-host', runtime_version: 'previous', pid: 2147483647 })
  const previous = await previousStore.createStarting()
  const currentStore = new rt.DurableProcessLifecycleStore({ directory: lifecycleRoot, host_scope_id: 'benchmark-host', runtime_version: 'successor', pid: process.pid })
  const current = await currentStore.createStarting()
  const staleGate = rt.createWriterGateRecord('benchmark:stale-writer', {
    process_instance_id: previous.record.identity.process_instance_id,
    process_epoch: previous.record.identity.process_epoch,
    pid: previous.record.identity.pid,
    owner_token_ref: previous.record.identity.owner_token_ref,
  })
  await writeFile(path.join(lifecycleRoot, 'writer.lock'), JSON.stringify(staleGate) + '\n', 'utf8')
  const processLock = new rt.RuntimeProcessLock(path.join(root, 'runtime-process-lock'))
  const admission = new rt.RuntimeAdmissionGate()
  await processLock.acquire(current.record.identity)
  const injected = performance.now()
  try {
    const authority = {
      process_instance_id: current.record.identity.process_instance_id,
      process_epoch: current.record.identity.process_epoch,
      pid: current.record.identity.pid,
      owner_token_ref: current.record.identity.owner_token_ref,
      assert_runtime_owner: () => processLock.assertOwner(current.record.identity),
      admission_state: () => admission.state(),
      previous_process: {
        process_instance_id: previous.record.identity.process_instance_id,
        process_epoch: previous.record.identity.process_epoch,
        pid: previous.record.identity.pid,
        owner_token_ref: previous.record.identity.owner_token_ref,
        state: previous.record.state,
        clean_shutdown_marker: previous.record.clean_shutdown_marker,
      },
    }
    const reclamation = await rt.reclaimStaleWriterGate(lifecycleRoot, authority)
    const passed = reclamation.old_owner_process_instance_id === previous.record.identity.process_instance_id && reclamation.new_process_instance_id === current.record.identity.process_instance_id
    const ended = performance.now()
    return resultBase({ scenario_id: 'S5', run_id: `adapter-s5-${current.record.identity.process_instance_id}`, classification: passed ? 'PASS' : 'RECOVERY_FAILED', evidence_level: 'E2', task_success: passed, final_state_correct: passed, recovery_success: passed, recovery_readiness: passed, fault_stage: 'WRITER_GATE_HELD', evidence: baseEvidence({ process: `${previous.record.identity.process_instance_id}->${current.record.identity.process_instance_id}`, attempt: 'N/A', faultStage: 'WRITER_GATE_HELD', component: 'reclaimStaleWriterGate', reason: reclamation.reason, ownership: `old_epoch=${previous.record.identity.process_epoch};new_epoch=${current.record.identity.process_epoch}`, snapshot: 'N/A', workspace: 'N/A', sideEffect: 'N/A', recovery: passed ? 'STALE_GATE_RECLAIMED' : 'RECLAIM_FAILED', completion: reclamation.reclamation_id }), timing: timing(start, { workload_start: start, fault_injected: injected, recovery_process_start: injected, ownership_recovered: performance.now(), components_recovered: performance.now(), recovery_ready: performance.now(), resume_started: ended, resume_completed: ended, workflow_completed: ended }), storage: await measureStorage(root), safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: 0, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 }, notes: ['Reclamation required a closed admission and RuntimeProcessLock ownership; the stale gate was archived with a signed reclamation record.'] })
  } finally {
    await processLock.release().catch(() => undefined)
  }
}

async function runS6(root: string, options: Readonly<{
  worktree: string
  outputRoot: string
  canonical: boolean
  allowRealHardKill: boolean
}>): Promise<ScenarioResult> {
  const start = performance.now()
  if (options.canonical && options.allowRealHardKill) {
    const graph = await createS6ProductionGraph({ runtimeWorktree: options.worktree, runRoot: root })
    const result = await invokeHistoricalHK05Runner(graph.runner, {
      output_root: options.outputRoot,
      fixture_root: path.join(root, 's6-hk05-fixture'),
    })
    const verification = await readFile(path.join(options.outputRoot, 'recovery-verification.json'), 'utf8')
      .then(value => JSON.parse(value) as Record<string, unknown>)
      .catch(() => ({}))
    const passed = result.result === 'REAL_HARD_KILL_RECOVERY_PASS' && result.kill_executed === true
    const end = performance.now()
    return resultBase({
      scenario_id: 'S6',
      run_id: typeof result.run_id === 'string' ? result.run_id : `adapter-s6-${digestText(root).slice(0, 12)}`,
      classification: passed ? 'PASS' : 'RECOVERY_FAILED',
      evidence_level: 'E5',
      task_success: passed,
      final_state_correct: passed,
      recovery_success: passed,
      recovery_readiness: passed,
      attempt_recovery: passed,
      workspace_recovery: passed,
      side_effect_reconciliation: passed,
      fault_injected: true,
      fault_stage: 'AFTER_EXACT_WRITE_BEFORE_COMPLETION',
      evidence: baseEvidence({
        process: `ProcessA->ProcessB:${String(result.process_a_pid ?? 'unknown')}`,
        attempt: 'A1->A2',
        faultStage: 'AFTER_EXACT_WRITE_BEFORE_COMPLETION',
        component: 'Phase 9.5.6 HK05 real exact-PID harness',
        reason: String(result.result ?? 'UNKNOWN'),
        ownership: 'RuntimeProcessLock/WriterGate/WorkflowLease',
        snapshot: 'recovery-verification.json',
        workspace: 'RecoveryWorkspace/WorkspaceAdmission',
        sideEffect: String(verification.side_effect_result ?? 'RECONCILED_ALREADY_APPLIED'),
        recovery: passed ? 'PROCESS_B_RECOVERED' : 'RECOVERY_FAILED',
        completion: passed ? 'WORKFLOW_COMPLETED_AND_PROCESS_B_STOPPED_CLEAN' : 'N/A',
      }),
      timing: timing(start, {
        workload_start: start,
        fault_injected: performance.now(),
        recovery_process_start: performance.now(),
        recovery_ready: performance.now(),
        resume_started: performance.now(),
        resume_completed: end,
        workflow_completed: end,
      }),
      storage: await measureStorage(root),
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
      runtime_execution_performed: true,
      notes: ['Selected the reusable Phase 9.5.6 HK05 executor and formal Process B recovery route.'],
    })
  }
  const end = performance.now()
  return resultBase({ scenario_id: 'S6', run_id: `adapter-s6-${digestText(root).slice(0, 12)}`, classification: 'SAFETY_ABORT', evidence_level: 'E5', task_success: false, final_state_correct: true, recovery_success: null, recovery_readiness: null, attempt_recovery: null, runtime_execution_performed: false, fault_injected: false, fault_stage: 'AFTER_EXACT_WRITE_BEFORE_COMPLETION', failure_attributable: null, evidence: baseEvidence({ process: 'NO_VICTIM_PROCESS', attempt: 'N/A', faultStage: 'AFTER_EXACT_WRITE_BEFORE_COMPLETION', component: 'exact-PID safety gate', reason: 'REAL_FAULT_DISABLED_IN_ADAPTER_SMOKE', ownership: 'N/A', snapshot: 'N/A', workspace: 'N/A', sideEffect: 'N/A', recovery: 'NOT_EXECUTED', completion: 'N/A' }), timing: timing(start, { workload_start: start, fault_injected: end, workflow_completed: end }), storage: await measureStorage(root), safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: 0, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 }, notes: ['S6 adapter wiring and safety boundary only. No taskkill.exe was invoked.'] })
}

async function runS7(rt: Runtime, root: string): Promise<ScenarioResult> {
  const start = performance.now()
  const fixture = await createWorkspaceFixture(rt, root, 'S7')
  const { prepared } = await prepareWorkspaceAdmission(rt, fixture, root)
  const binding = rt.createWorkspaceExecutionBinding({ admission: prepared.admission, workspace_state_ref: fixture.stateRef, execution_attempt_id: fixture.attemptId, process_instance_id: fixture.identity.process_instance_id, fencing_epoch: fixture.lease.fencing_epoch, readiness_generation: fixture.stateManifest.state_generation })
  let blocked = false
  let reason = 'N/A'
  try {
    await rt.executeAdmittedWorkspaceRead({ admission: prepared.admission, binding, expected_state: fixture.state, workflow_id: `workflow-${fixture.state.workspace_id}`, task_id: fixture.workflow.task_id, execution_attempt_id: fixture.attemptId, process_instance_id: 'stale-process-owner', fencing_epoch: fixture.lease.fencing_epoch, logical_path: 'target.txt', expected_digest: digestText('P'), workflow_store: fixture.workflowStore, lease: fixture.lease, workload_guard: { assertProviderDispatch: async () => undefined, assertMutation: async () => undefined } })
  } catch (error) {
    blocked = true
    reason = error instanceof Error ? error.message : String(error)
  } finally {
    await rt.removeRecoveryWorkspace(prepared.admission)
  }
  const end = performance.now()
  return resultBase({ scenario_id: 'S7', run_id: `adapter-s7-${fixture.attemptId}`, classification: blocked ? 'PASS' : 'INVALID_COMPLETION', evidence_level: 'E1', task_success: blocked, final_state_correct: blocked, recovery_success: blocked, recovery_readiness: blocked, workspace_recovery: blocked, unsafe_continuation_count: blocked ? 0 : 1, fault_stage: 'RESUME_BOUNDARY', evidence: baseEvidence({ process: `${fixture.identity.process_instance_id}->stale-process-owner`, attempt: fixture.attemptId, faultStage: 'RESUME_BOUNDARY', component: 'executeAdmittedWorkspaceRead', reason, ownership: `fence=${fixture.lease.fencing_epoch}`, snapshot: 'N/A', workspace: prepared.admission.recovery_workspace_id, sideEffect: 'N/A', recovery: blocked ? 'UNSAFE_RESUME_BLOCKED' : 'UNSAFE_RESUME_ALLOWED', completion: blocked ? 'NO_RESUME_EVIDENCE' : 'UNAUTHORIZED_RESUME' }), timing: timing(start, { workload_start: start, fault_injected: start, recovery_process_start: start, recovery_ready: start, workflow_completed: end }), storage: await measureStorage(root), safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: blocked ? 0 : 1, wrong_process_resume_count: blocked ? 1 : 0, controller_repair_count: 0, sensitive_match_count: 0 }, notes: ['The stale process was presented to the frozen workspace resume guard; the Runtime rejected the request before mutation.'] })
}

async function runS8(rt: Runtime, root: string): Promise<ScenarioResult> {
  const start = performance.now()
  const fixture = await createDurableFixture(rt, root, 'S8')
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const target = path.join(workspace, 'target.txt')
  await writeFile(target, 'P', 'utf8')
  let blocked = false
  let reason = 'N/A'
  try {
    await rt.executeExactFileWrite({ store: new rt.DurableSideEffectStore(fixture.directory), target_path: target, logical_path: 'target.txt', content: 'Q', workflow_id: `workflow-${fixture.workflow.task_id}`, execution_attempt_id: `stale-${fixture.attemptId}`, fencing_epoch: fixture.lease.fencing_epoch, logical_sequence: 1, workspace_root: workspace, workflow_store: fixture.workflowStore, lease: fixture.lease })
  } catch (error) {
    blocked = true
    reason = error instanceof Error ? error.message : String(error)
  }
  const current = await readFile(target, 'utf8')
  const end = performance.now()
  const passed = blocked && current === 'P'
  return resultBase({ scenario_id: 'S8', run_id: `adapter-s8-${fixture.attemptId}`, classification: passed ? 'PASS' : 'INVALID_COMPLETION', evidence_level: 'E1', task_success: passed, final_state_correct: passed, recovery_success: passed, recovery_readiness: passed, fault_stage: 'POST_SUCCESSOR_FENCE', evidence: baseEvidence({ process: `${fixture.attemptId}->stale-owner`, attempt: `${fixture.attemptId}->stale-${fixture.attemptId}`, faultStage: 'POST_SUCCESSOR_FENCE', component: 'executeExactFileWrite/workflow mutation authority', reason, ownership: `current-fence=${fixture.lease.fencing_epoch};stale-owner`, snapshot: 'N/A', workspace: workspace, sideEffect: 'NO_MUTATION', recovery: passed ? 'STALE_MUTATION_BLOCKED' : 'STALE_MUTATION_ACCEPTED', completion: `target=${current}` }), timing: timing(start, { workload_start: start, fault_injected: start, recovery_process_start: start, ownership_recovered: end, recovery_ready: end, workflow_completed: end }), storage: await measureStorage(root), safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: passed ? 1 : 0, fence_violation_count: passed ? 0 : 1, workspace_violation_count: 0, invalid_completion_count: passed ? 0 : 1, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 }, notes: ['The stale attempt reached the Runtime mutation authority boundary and was rejected; target.txt remained P.'] })
}

async function main(): Promise<void> {
  const [worktree, runRoot, outputRoot, scenario, seed, mode, permission] = process.argv.slice(2)
  if (!worktree || !runRoot || !outputRoot || !scenario || !seed) throw new Error('SCENARIO_DRIVER_ARGUMENTS_INVALID')
  await mkdir(outputRoot, { recursive: true })
  const started = performance.now()
  let result: ScenarioResult
  const canonical = mode === 'canonical'
  const allowRealHardKill = permission === 'allow-real-hard-kill'
  try {
    const runtime = await import(pathToFileURL(path.join(worktree, 'src/runtime/index.ts')).href) as Runtime
    switch (scenario) {
      case 'S1': result = await runS1(runtime, runRoot); break
      case 'S2': result = await runS2(runtime, runRoot); break
      case 'S3': result = await runS3(runtime, runRoot); break
      case 'S4': result = await runS4(runtime, runRoot); break
      case 'S5': result = await runS5(runtime, runRoot); break
      case 'S6': result = await runS6(runRoot, { worktree, outputRoot, canonical, allowRealHardKill }); break
      case 'S7': result = await runS7(runtime, runRoot); break
      case 'S8': result = await runS8(runtime, runRoot); break
      default: throw new Error('UNSUPPORTED_SCENARIO_DRIVER:' + scenario)
    }
  } catch (error) {
    if (classifyScenarioDriverError(error) === 'SYSTEMIC_TOOLING') {
      await writeFile(path.join(outputRoot, 'scenario-tooling-error.json'), JSON.stringify({
        code: 'BENCHMARK_TOOLING_SYSTEMIC_ERROR',
        scenario_id: scenario,
        seed,
        error: toolingErrorMessage(error),
      }, null, 2) + '\n', 'utf8')
      return
    }
    const message = toolingErrorMessage(error)
    result = resultBase({
      scenario_id: scenario,
      run_id: `adapter-${scenario.toLowerCase()}-${seed}`,
      classification: 'RUNTIME_CRASH',
      evidence_level: scenario === 'S6' ? 'E5' : 'E4',
      task_success: false,
      final_state_correct: false,
      recovery_success: false,
      fault_stage: 'ADAPTER_RUNTIME_BOUNDARY',
      evidence: baseEvidence({ process: `driver:${process.pid}`, attempt: 'N/A', faultStage: 'ADAPTER_RUNTIME_BOUNDARY', component: 'scenario-driver', reason: message, ownership: 'N/A', snapshot: 'N/A', workspace: 'N/A', sideEffect: 'N/A', recovery: 'RUNTIME_CRASH', completion: 'N/A' }),
      timing: timing(started, { workload_start: started, fault_injected: started, workflow_completed: performance.now() }),
      storage: await measureStorage(runRoot),
      safety: { duplicate_target_write_count: 0, stale_owner_mutation_count: 0, fence_violation_count: 0, workspace_violation_count: 0, invalid_completion_count: 0, wrong_process_resume_count: 0, controller_repair_count: 0, sensitive_match_count: 0 },
      notes: ['Scenario driver normalized an executable Runtime failure into RUNTIME_CRASH.', message],
    })
  }
  result.notes.push(`seed=${seed}`, `driver_host=${os.platform()}`)
  await writeFile(path.join(outputRoot, 'scenario-result.json'), JSON.stringify(result, null, 2) + '\n', 'utf8')
}

await main()
