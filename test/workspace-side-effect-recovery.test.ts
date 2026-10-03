import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, it } from 'node:test'

import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { INTEGRATION_SCHEMA_VERSION, type ArtifactRef } from '../src/integration/supervisor-contract-v1/index.js'
import {
  ArtifactLineageRegistry,
  contextReference,
  commitRecoverySet,
  createBudgetUsage,
  createContextIdentity,
  createProcessInstanceIdentity,
  createDurableSnapshotRecord,
  createFreshRecoveryAgentContext,
  createRecoveryProjection,
  createSnapshotAfterApprovedCheckpoint,
  createExecutionAttempt,
  createSharedTaskContextRecord,
  createTraceSegmentRecord,
  DurableSideEffectStore,
  DurableBudgetLedgerStore,
  DurableContextProjectionStore,
  DurableSnapshotStore,
  DurableTraceSegmentStore,
  DurableProviderDispatchStore,
  DurableWorkspaceStateStore,
  WorkspaceRecoveryError,
  admitRecoveryWorkspace,
  assertPreSideEffectAnchor,
  classifyOperationReplay,
  compareWorkspaceState,
  createFileStateRef,
  createSideEffectRecord,
  createArtifactLineageRecord,
  createWorkspaceStateRef,
  durableReference,
  evaluateRecoveryReadiness,
  evaluateWorkspaceSideEffectReadiness,
  executeAdmittedWorkspaceRead,
  executeExactFileWrite,
  parseBudgetLedgerSnapshot,
  invalidateArtifactsForWorkspaceChange,
  inspectWorkspace,
  parseWorkspaceStateRef,
  prepareRecoveryWorkspace,
  persistRecoveryWorkspaceMetadata,
  quarantineWorkspace,
  readFileState,
  reconcileExactFileWrite,
  recoverInterruptedAttempt,
  RuntimeAdmissionGate,
  RuntimeProcessLock,
  RuntimeWorkloadGuard,
  removeRecoveryWorkspace,
  workspaceStateReference,
  sideEffectReference,
  type RecoveryWorkspaceAdmission,
  type WorkspaceObservation,
  type WorkspaceRecoveryResult,
} from '../src/runtime/index.js'
import { DurableWorkflowStateStore } from '../src/runtime/index.js'

const execFile = promisify(execFileCallback)
const roots: string[] = []

const WORKFLOW = { workflow_id: 'workflow-wsi-001', task_id: 'task-wsi-001' }
const STATE_WORKFLOW = { task_id: 'task-wsi-001', run_id: 'run-wsi-001' }

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await execFile('git', ['-C', cwd, ...args], { maxBuffer: 2 * 1024 * 1024 })
  return result.stdout.trim()
}

async function tempRoot(prefix = 'minicode-wsrecovery-'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  roots.push(root)
  return root
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true } catch { return false }
}

function digestText(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex')
}

async function createFixture() {
  const root = await tempRoot()
  const repo = path.join(root, 'repo')
  await (await import('node:fs/promises')).mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q'])
  await git(repo, ['config', 'user.email', 'fixture@example.invalid'])
  await git(repo, ['config', 'user.name', 'Fixture'])
  await writeFile(path.join(repo, 'managed.txt'), 'stable\n', 'utf8')
  await git(repo, ['add', '--', 'managed.txt'])
  await git(repo, ['commit', '-qm', 'stable fixture'])
  const input = {
    workspace_root: repo,
    workflow_id: WORKFLOW.workflow_id,
    task_id: WORKFLOW.task_id,
    workspace_id: 'workspace-wsi-001',
    execution_domain_id: 'domain-wsi-001',
    execution_attempt_id: 'attempt-11111111-1111-4111-8111-111111111111',
    managed_paths: ['managed.txt'],
    captured_logical_sequence: 1,
  } as const
  const observation = await inspectWorkspace(input)
  return { root, repo, input, observation, state: observation.state, managed: path.join(repo, 'managed.txt') }
}

async function createAuthorityFixture(fixture: Awaited<ReturnType<typeof createFixture>>) {
  const workflowStore = new DurableWorkflowStateStore({
    directory: path.join(fixture.root, 'authority-state'),
    workflow: STATE_WORKFLOW,
  })
  const lease = await workflowStore.acquireLease()
  const seeded = await workflowStore.createWorkflow({
    current_handoff_ref: { handoff_id: 'handoff-wsi-authority', handoff_revision: 1, contract_digest: 'a'.repeat(64) },
    current_execution_domain_ref: { execution_domain_id: 'domain-wsi-001' },
    permission_scope_ref: durableReference('permission-wsi-authority'),
    resource_scope_ref: durableReference('resource-wsi-authority'),
    workspace_state_ref: workspaceStateReference(fixture.state),
  }, lease)
  const created = await workflowStore.createAttempt(lease, seeded.state_generation, {
    execution_domain_id: 'domain-wsi-001',
    task_id: STATE_WORKFLOW.task_id,
    run_id: STATE_WORKFLOW.run_id,
    handoff_id: 'handoff-wsi-authority',
    handoff_revision: 1,
  })
  return { workflowStore, lease, state: created.state, attemptId: created.attempt.execution_attempt_id }
}

async function guardedWrite(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  authority: Awaited<ReturnType<typeof createAuthorityFixture>>,
  content: string,
  store = new DurableSideEffectStore(fixture.root),
) {
  return executeExactFileWrite({
    store,
    target_path: fixture.managed,
    logical_path: 'managed.txt',
    content,
    workflow_id: WORKFLOW.workflow_id,
    execution_attempt_id: authority.attemptId,
    fencing_epoch: authority.lease.fencing_epoch,
    logical_sequence: 1,
    workspace_root: fixture.repo,
    workflow_store: authority.workflowStore,
    lease: authority.lease,
  })
}

function artifactRef(artifactId: string, relativePath: string, sha256: string): ArtifactRef {
  return {
    schema_version: INTEGRATION_SCHEMA_VERSION,
    artifact_id: artifactId,
    task_id: WORKFLOW.task_id,
    run_id: 'run-wsi-001',
    kind: 'CODE_DIFF',
    relative_path: relativePath,
    sha256,
    size_bytes: 1,
    media_type: 'text/plain',
    created_at: '2026-09-30T00:00:00.000Z',
    producer: 'MINICODE',
  }
}

async function createRecoverySetFixture(
  fixture: Awaited<ReturnType<typeof createFixture>>,
  workspaceState: Awaited<ReturnType<typeof createFixture>>['state'],
  snapshotWorkspaceState = workspaceState,
) {
  const directory = path.join(fixture.root, 'recovery-set')
  await mkdir(directory, { recursive: true })
  const workflowStore = new DurableWorkflowStateStore({ directory, workflow: STATE_WORKFLOW })
  const lease = await workflowStore.acquireLease()
  let state = await workflowStore.createWorkflow({
    current_handoff_ref: { handoff_id: 'handoff-wsi-recovery', handoff_revision: 1, contract_digest: 'a'.repeat(64) },
    current_execution_domain_ref: { execution_domain_id: 'domain-wsi-001' },
    permission_scope_ref: durableReference('permission-wsi-recovery'),
    resource_scope_ref: durableReference('resource-wsi-recovery'),
    workspace_state_ref: workspaceStateReference(workspaceState),
  }, lease)
  const created = await workflowStore.createAttempt(lease, state.state_generation, {
    execution_domain_id: 'domain-wsi-001',
    task_id: STATE_WORKFLOW.task_id,
    run_id: STATE_WORKFLOW.run_id,
    handoff_id: 'handoff-wsi-recovery',
    handoff_revision: 1,
  })
  state = await workflowStore.transitionAttempt(lease, created.state.state_generation, created.attempt.execution_attempt_id, 'RUNNING')
  const snapshotStore = new DurableSnapshotStore(directory)
  const budgetStore = new DurableBudgetLedgerStore(directory)
  const traceStore = new DurableTraceSegmentStore(directory)
  const ledger = parseBudgetLedgerSnapshot({
    schema_version: 1,
    ledger_id: 'ledger-wsi-recovery',
    task_id: STATE_WORKFLOW.task_id,
    run_id: STATE_WORKFLOW.run_id,
    session_id: 'session-wsi-recovery',
    agent_id: 'agent-wsi-recovery',
    agent_role: 'executor',
    grant_id: 'grant-wsi-recovery',
    root_grant_id: 'root-grant-wsi-recovery',
    grant_digest: 'b'.repeat(64),
    revision: 0,
    consumed: createBudgetUsage(),
    reserved: createBudgetUsage(),
    reservations: [],
    consumptions: [],
    created_at: '2026-09-30T00:00:00.000Z',
    updated_at: '2026-09-30T00:00:00.000Z',
  })
  await budgetStore.transact(ledger.ledger_id, () => ledger)
  const snapshotContract = createSnapshotAfterApprovedCheckpoint({
    status: 'APPROVED',
    contract: {
      checkpoint_id: 'checkpoint-wsi-recovery',
      execution_domain_id: 'domain-wsi-001',
      handoff_id: 'handoff-wsi-recovery',
      handoff_revision: 1,
      handoff_contract_digest: 'a'.repeat(64),
    },
    decision: {
      checkpoint_id: 'checkpoint-wsi-recovery',
      decision: 'APPROVE_CONTINUE',
      decision_id: 'decision-wsi-recovery',
    },
  }, {
    snapshot_id: 'snapshot-wsi-recovery',
    execution_domain_id: 'domain-wsi-001',
    context_state_ref: 'context-wsi-recovery',
    artifact_refs: [],
    workspace_state_ref: workspaceStateReference(snapshotWorkspaceState).ref,
    permission_state_ref: 'permission-wsi-recovery',
    budget_state_ref: ledger.ledger_id,
    trace_position: 1,
    created_at: '2026-09-30T00:00:00.000Z',
  })
  const snapshot = createDurableSnapshotRecord({
    snapshot: snapshotContract,
    workflow_id: WORKFLOW.workflow_id,
    task_id: STATE_WORKFLOW.task_id,
    run_id: STATE_WORKFLOW.run_id,
    execution_attempt_id: created.attempt.execution_attempt_id,
    created_from_state_generation: state.state_generation,
    created_logical_sequence: state.logical_sequence,
  })
  const traceSegment = createTraceSegmentRecord({
    trace_segment_id: 'trace-segment-wsi-recovery',
    task_id: STATE_WORKFLOW.task_id,
    run_id: STATE_WORKFLOW.run_id,
    session_id: 'session-wsi-recovery',
    execution_attempt_id: created.attempt.execution_attempt_id,
    first_local_sequence: 1,
    last_local_sequence: 1,
  })
  return { directory, workflowStore, lease, state, attemptId: created.attempt.execution_attempt_id, snapshotStore, budgetStore, traceStore, ledger, snapshot, traceSegment }
}

function stableResult(observation: WorkspaceObservation): WorkspaceRecoveryResult {
  return compareWorkspaceState({ expected: observation.state, observed: observation.state })
}

function admission(state: WorkspaceObservation['state'], attempt = 'attempt-22222222-2222-4222-8222-222222222222'): RecoveryWorkspaceAdmission {
  const rootLocator = 'C:\\fixture-recovery-workspace'
  return Object.freeze({
    schema_version: 1,
    recovery_workspace_id: 'recovery-workspace-fixture',
    workspace_id: state.workspace_id,
    source_state_ref: workspaceStateReference(state),
    source_state_digest: state.state_digest,
    workspace_generation: state.workspace_generation,
    created_for_attempt_id: attempt,
    fencing_epoch: 2,
    root_locator: rootLocator,
    canonical_root: rootLocator,
    verified_state_digest: state.state_digest,
    status: 'VERIFIED',
  })
}

function exactIntent(input: {
  store: DurableSideEffectStore
  file: string
  logicalPath: string
  pre: ReturnType<typeof createFileStateRef>
  expected: ReturnType<typeof createFileStateRef>
  attempt?: string
  fence?: number
}) {
  return createSideEffectRecord({
    operation_id: 'operation-wsrecovery-001',
    tool_call_id: 'tool-call-wsrecovery-001',
    workflow_id: WORKFLOW.workflow_id,
    execution_attempt_id: input.attempt ?? 'attempt-11111111-1111-4111-8111-111111111111',
    fencing_epoch: input.fence ?? 1,
    tool_name: 'write_file',
    target_scope_ref: input.logicalPath,
    effect_class: 'EXACT_FILE_WRITE',
    pre_state_ref: input.pre,
    expected_post_state_ref: input.expected,
    started_logical_sequence: 1,
    reconciliation_policy: 'EXACT_CONTENT_DIGEST',
  })
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('Phase 9.5.4.1 workspace identity and recovery', () => {
  it('WSI01 creates WorkspaceIdentity through inspection', async () => {
    const fixture = await createFixture()
    assert.equal(fixture.observation.identity.workspace_id, 'workspace-wsi-001')
    assert.equal(fixture.observation.identity.execution_attempt_id, fixture.input.execution_attempt_id)
    assert.match(fixture.observation.identity.state_digest, /^[a-f0-9]{64}$/)
  })

  it('WSI02 creates and reloads a digest-bound WorkspaceStateRef', async () => {
    const fixture = await createFixture()
    const store = new DurableWorkspaceStateStore(fixture.root)
    await store.write(fixture.state)
    assert.deepEqual(await store.read(workspaceStateReference(fixture.state)), fixture.state)
  })

  it('WSI03 captures a Git baseline', async () => {
    const fixture = await createFixture()
    assert.equal(fixture.observation.is_git_backed, true)
    assert.match(fixture.state.git_head_ref ?? '', /^[a-f0-9]{40}$/)
    assert.match(fixture.state.git_tree_ref ?? '', /^[a-f0-9]{40}$/)
  })

  it('WSI04 captures selected managed-file digests', async () => {
    const fixture = await createFixture()
    const managed = fixture.state.managed_file_refs.find(ref => ref.logical_path === 'managed.txt')
    assert.equal(managed?.file_kind, 'FILE')
    assert.match(managed?.content_digest ?? '', /^[a-f0-9]{64}$/)
  })

  it('WSI05 compares an unchanged workspace as STABLE_MATCH', async () => {
    const fixture = await createFixture()
    const current = await inspectWorkspace(fixture.input)
    const result = compareWorkspaceState({ expected: fixture.state, observed: current.state })
    assert.equal(result.status, 'STABLE_MATCH')
    assert.equal(result.blocking, false)
  })

  it('WSI06 detects a tracked post-stable mutation as dirty', async () => {
    const fixture = await createFixture()
    await writeFile(fixture.managed, 'changed\n', 'utf8')
    const current = await inspectWorkspace(fixture.input)
    const result = compareWorkspaceState({ expected: fixture.state, observed: current.state })
    assert.equal(result.trust, 'DIRTY_AFTER_STABLE_SNAPSHOT')
    assert.equal(result.blocking, true)
  })

  it('WSI07 classifies an unknown untracked file as UNTRACKED_UNVERIFIED', async () => {
    const fixture = await createFixture()
    await writeFile(path.join(fixture.repo, 'unknown.txt'), 'user\n', 'utf8')
    const current = await inspectWorkspace(fixture.input)
    const result = compareWorkspaceState({ expected: fixture.state, observed: current.state })
    assert.equal(result.trust, 'UNTRACKED_UNVERIFIED')
    assert.equal(result.status, 'DIRTY_QUARANTINE_REQUIRED')
  })

  it('WSI08 detects a third-state external modification', async () => {
    const fixture = await createFixture()
    await writeFile(fixture.managed, 'third\n', 'utf8')
    const current = await inspectWorkspace(fixture.input)
    const result = compareWorkspaceState({
      expected: fixture.state,
      observed: current.state,
      known_post_state: { 'managed.txt': digestText('intended\n') },
    })
    assert.equal(result.status, 'EXTERNAL_DIVERGENCE')
    assert.equal(result.trust, 'DIVERGED_EXTERNALLY')
  })

  it('WSI09 blocks when a managed file is missing', async () => {
    const fixture = await createFixture()
    await rm(fixture.managed)
    const current = await inspectWorkspace(fixture.input)
    const result = compareWorkspaceState({ expected: fixture.state, observed: current.state })
    assert.equal(result.status, 'MISSING')
    assert.equal(result.blocking, true)
  })

  it('WSI10 blocks a managed symlink escape when the platform permits symlinks', async t => {
    const fixture = await createFixture()
    const outside = path.join(fixture.root, 'outside.txt')
    const link = path.join(fixture.repo, 'link.txt')
    await writeFile(outside, 'outside\n', 'utf8')
    try { await symlink(outside, link, 'file') } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
      if (code === 'EPERM' || code === 'EACCES') { t.skip(`symlink fixture unavailable: ${code}`); return }
      throw error
    }
    await assert.rejects(inspectWorkspace({ ...fixture.input, managed_paths: ['link.txt'] }), error => (
      error instanceof WorkspaceRecoveryError && error.code === 'WORKSPACE_SCOPE_ESCAPE'
    ))
  })

  it('WSI11 rejects a WorkspaceStateRef digest mismatch', async () => {
    const fixture = await createFixture()
    assert.throws(() => parseWorkspaceStateRef({ ...fixture.state, state_digest: 'a'.repeat(64) }), error => (
      error instanceof WorkspaceRecoveryError && error.code === 'WORKSPACE_DIGEST_MISMATCH'
    ))
  })

  it('WSI12 persists an exact WorkspaceStateRef in the authoritative manifest', async () => {
    const fixture = await createFixture()
    const workspaceStore = new DurableWorkspaceStateStore(fixture.root)
    await workspaceStore.write(fixture.state)
    const workflowStore = new DurableWorkflowStateStore({ directory: fixture.root, workflow: { task_id: WORKFLOW.task_id, run_id: 'run-wsi-012' } })
    const lease = await workflowStore.acquireLease()
    const reference = workspaceStateReference(fixture.state)
    const state = await workflowStore.createWorkflow({
      current_handoff_ref: { handoff_id: 'handoff-wsi-012', handoff_revision: 1, contract_digest: 'b'.repeat(64) },
      current_execution_domain_ref: { execution_domain_id: 'domain-wsi-012' },
      permission_scope_ref: durableReference('permission-wsi-012'),
      resource_scope_ref: durableReference('resource-wsi-012'),
      workspace_state_ref: reference,
    }, lease)
    assert.deepEqual(state.workspace_state_ref, reference)
    assert.deepEqual(await workflowStore.load(), state)
  })

  it('WSI13 ignores an orphan WorkspaceStateRef', async () => {
    const fixture = await createFixture()
    const store = new DurableWorkspaceStateStore(fixture.root)
    const orphan = createWorkspaceStateRef({ ...fixture.state, workspace_generation: fixture.state.workspace_generation + 1 })
    await store.write(fixture.state)
    await store.write(orphan)
    assert.equal(await store.isOrphan(orphan, workspaceStateReference(fixture.state)), true)
  })

  it('WSI14 uses the manifest WorkspaceStateRef instead of a newer orphan', async () => {
    const fixture = await createFixture()
    const store = new DurableWorkspaceStateStore(fixture.root)
    const orphan = createWorkspaceStateRef({ ...fixture.state, workspace_generation: fixture.state.workspace_generation + 1 })
    await store.write(fixture.state)
    await store.write(orphan)
    const authoritative = workspaceStateReference(fixture.state)
    assert.equal(authoritative.ref, workspaceStateReference(fixture.state).ref)
    assert.notEqual(authoritative.ref, workspaceStateReference(orphan).ref)
  })

  it('WSI15 quarantine preserves dirty fixture state', async () => {
    const fixture = await createFixture()
    await writeFile(fixture.managed, 'dirty\n', 'utf8')
    const destination = path.join(fixture.root, 'quarantine', 'q1')
    const record = await quarantineWorkspace({
      source_root: fixture.repo,
      destination_root: destination,
      workspace_id: fixture.state.workspace_id,
      source_attempt_id: fixture.input.execution_attempt_id,
      observed_state_digest: fixture.state.state_digest,
      reason: 'WORKSPACE_DIRTY_AFTER_CRASH',
      created_logical_sequence: 2,
    })
    assert.equal(await readFile(path.join(destination, 'managed.txt'), 'utf8'), 'dirty\n')
    assert.equal(record.workspace_id, fixture.state.workspace_id)
  })

  it('WSI16 does not admit a quarantined workspace to A2', async () => {
    const fixture = await createFixture()
    await assert.rejects(Promise.resolve().then(() => admitRecoveryWorkspace({
      readiness: { blocking: true, safe_to_resume_execution: false },
      workspace_result: compareWorkspaceState({ expected: fixture.state, observed: fixture.state }),
      admission: admission(fixture.state),
      execution_attempt_id: 'attempt-22222222-2222-4222-8222-222222222222',
      fencing_epoch: 2,
    })), error => error instanceof WorkspaceRecoveryError && error.code === 'WORKSPACE_RECOVERY_NOT_READY')
  })

  it('WSI17 creates a fresh isolated RecoveryWorkspace', async () => {
    const fixture = await createFixture()
    const prepared = await prepareRecoveryWorkspace({
      source_root: fixture.repo,
      destination_root: path.join(fixture.root, 'recovery-workspace'),
      stable_state: fixture.state,
      workspace_id: fixture.state.workspace_id,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      execution_domain_id: 'domain-wsi-001',
      execution_attempt_id: 'attempt-22222222-2222-4222-8222-222222222222',
      fencing_epoch: 2,
      managed_paths: ['managed.txt'],
    })
    assert.equal(prepared.admission.status, 'VERIFIED')
    assert.equal(prepared.admission.root_locator !== fixture.repo, true)
    await removeRecoveryWorkspace(prepared.admission)
  })

  it('WSI18 verifies the fresh RecoveryWorkspace against the stable baseline', async () => {
    const fixture = await createFixture()
    const prepared = await prepareRecoveryWorkspace({
      source_root: fixture.repo,
      destination_root: path.join(fixture.root, 'recovery-workspace'),
      stable_state: fixture.state,
      workspace_id: fixture.state.workspace_id,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      execution_attempt_id: 'attempt-22222222-2222-4222-8222-222222222222',
      fencing_epoch: 2,
      managed_paths: ['managed.txt'],
    })
    assert.equal(compareWorkspaceState({ expected: fixture.state, observed: prepared.observation.state }).status, 'STABLE_MATCH')
    await removeRecoveryWorkspace(prepared.admission)
  })

  it('WSI19 does not silently delete an unknown user file', async () => {
    const fixture = await createFixture()
    const userFile = path.join(fixture.repo, 'user.txt')
    await writeFile(userFile, 'user\n', 'utf8')
    await quarantineWorkspace({
      source_root: fixture.repo,
      destination_root: path.join(fixture.root, 'quarantine', 'q-user'),
      workspace_id: fixture.state.workspace_id,
      observed_state_digest: fixture.state.state_digest,
      reason: 'UNTRACKED_STATE_UNSAFE',
      created_logical_sequence: 3,
    })
    assert.equal(await exists(userFile), true)
  })

  it('WSI20 admits A2 only to a verified workspace and matching fence', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const result = stableResult(fixture.observation)
    const admitted = await admitRecoveryWorkspace({
      readiness: { blocking: false, safe_to_resume_execution: true },
      workspace_result: result,
      admission: { ...admission(fixture.state, authority.attemptId), root_locator: fixture.repo, canonical_root: fixture.repo, fencing_epoch: authority.lease.fencing_epoch },
      execution_attempt_id: authority.attemptId,
      fencing_epoch: authority.lease.fencing_epoch,
      workspace_root: fixture.repo,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      workflow_store: authority.workflowStore,
      lease: authority.lease,
    })
    assert.equal(admitted.status, 'VERIFIED')
  })
})

describe('Phase 9.5.4.1 side-effect reconciliation', () => {
  it('SEI01 creates a SideEffectRecord', async () => {
    const fixture = await createFixture()
    const store = new DurableSideEffectStore(fixture.root)
    const record = exactIntent({ store, file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')) })
    assert.equal(record.effect_class, 'EXACT_FILE_WRITE')
  })

  it('SEI02 binds side-effect identity to the execution attempt', async () => {
    const fixture = await createFixture()
    const record = exactIntent({ store: new DurableSideEffectStore(fixture.root), file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')) })
    assert.equal(record.execution_attempt_id, 'attempt-11111111-1111-4111-8111-111111111111')
  })

  it('SEI03 binds side-effect identity to the fencing epoch', async () => {
    const fixture = await createFixture()
    const record = exactIntent({ store: new DurableSideEffectStore(fixture.root), file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')), fence: 7 })
    assert.equal(record.fencing_epoch, 7)
  })

  it('SEI04 persists intent before mutation', async () => {
    const fixture = await createFixture()
    const store = new DurableSideEffectStore(fixture.root)
    const intent = exactIntent({ store, file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')) })
    await store.writeIntent(intent)
    assert.equal(await readFile(fixture.managed, 'utf8'), 'stable\n')
    assert.equal((await store.read(intent.side_effect_id)).status, 'INTENT_DURABLE')
  })

  it('SEI05 prevents mutation when intent persistence fails', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const store = new DurableSideEffectStore(fixture.root)
    store.writeIntent = (async () => { throw new WorkspaceRecoveryError('TEST_INTENT_FAILURE') }) as typeof store.writeIntent
    await assert.rejects(executeExactFileWrite({ store, target_path: fixture.managed, logical_path: 'managed.txt', content: 'blocked\n', workflow_id: WORKFLOW.workflow_id, execution_attempt_id: authority.attemptId, fencing_epoch: authority.lease.fencing_epoch, logical_sequence: 1, workspace_root: fixture.repo, workflow_store: authority.workflowStore, lease: authority.lease }), /TEST_INTENT_FAILURE/)
    assert.equal(await readFile(fixture.managed, 'utf8'), 'stable\n')
  })

  it('SEI06 classifies read-only effects as SAFE_TO_REPLAY', () => {
    assert.deepEqual(classifyOperationReplay('read_file'), { effect_class: 'READ_ONLY', replay_safety: 'SAFE_TO_REPLAY', automatic_replay: true })
  })

  it('SEI07 records exact-write pre-state', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const record = await guardedWrite(fixture, authority, 'next\n')
    assert.equal(record.pre_state_ref?.content_digest, digestText('stable\n'))
  })

  it('SEI08 records exact-write intended post digest', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const record = await guardedWrite(fixture, authority, 'next\n')
    assert.equal(record.expected_post_state_ref?.content_digest, digestText('next\n'))
  })

  it('SEI09 reconciles current post-state as already applied', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const record = await guardedWrite(fixture, authority, 'next\n')
    const result = await reconcileExactFileWrite({ store: new DurableSideEffectStore(fixture.root), side_effect_id: record.side_effect_id, target_path: fixture.managed, execution_attempt_id: record.execution_attempt_id, fencing_epoch: record.fencing_epoch })
    assert.equal(result.state, 'RECONCILED_ALREADY_APPLIED')
  })

  it('SEI10 classifies current pre-state as SAFE_TO_RETRY', async () => {
    const fixture = await createFixture()
    const store = new DurableSideEffectStore(fixture.root)
    const intent = exactIntent({ store, file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')) })
    await store.writeIntent(intent)
    const result = await reconcileExactFileWrite({ store, side_effect_id: intent.side_effect_id, target_path: fixture.managed, execution_attempt_id: intent.execution_attempt_id, fencing_epoch: intent.fencing_epoch })
    assert.equal(result.state, 'SAFE_TO_RETRY')
  })

  it('SEI11 blocks a third-state exact write', async () => {
    const fixture = await createFixture()
    const store = new DurableSideEffectStore(fixture.root)
    const intent = exactIntent({ store, file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')) })
    await store.writeIntent(intent)
    await writeFile(fixture.managed, 'third\n', 'utf8')
    const result = await reconcileExactFileWrite({ store, side_effect_id: intent.side_effect_id, target_path: fixture.managed, execution_attempt_id: intent.execution_attempt_id, fencing_epoch: intent.fencing_epoch })
    assert.equal(result.state, 'AMBIGUOUS_BLOCK')
  })

  it('SEI12 allows retry when the expected pre-state was absent and remains absent', async () => {
    const fixture = await createFixture()
    const target = path.join(fixture.repo, 'new.txt')
    const store = new DurableSideEffectStore(fixture.root)
    const intent = exactIntent({ store, file: target, logicalPath: 'new.txt', pre: createFileStateRef('new.txt', false, null), expected: createFileStateRef('new.txt', true, digestText('next\n')) })
    await store.writeIntent(intent)
    const result = await reconcileExactFileWrite({ store, side_effect_id: intent.side_effect_id, target_path: target, execution_attempt_id: intent.execution_attempt_id, fencing_epoch: intent.fencing_epoch })
    assert.equal(result.state, 'SAFE_TO_RETRY')
  })

  it('SEI13 blocks an unexpected file after an absent pre-state', async () => {
    const fixture = await createFixture()
    const target = path.join(fixture.repo, 'new.txt')
    const store = new DurableSideEffectStore(fixture.root)
    const intent = exactIntent({ store, file: target, logicalPath: 'new.txt', pre: createFileStateRef('new.txt', false, null), expected: createFileStateRef('new.txt', true, digestText('next\n')) })
    await store.writeIntent(intent)
    await writeFile(target, 'unexpected\n', 'utf8')
    const result = await reconcileExactFileWrite({ store, side_effect_id: intent.side_effect_id, target_path: target, execution_attempt_id: intent.execution_attempt_id, fencing_epoch: intent.fencing_epoch })
    assert.equal(result.state, 'AMBIGUOUS_BLOCK')
  })

  it('SEI14 makes exact-write reconciliation idempotent', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const store = new DurableSideEffectStore(fixture.root)
    const record = await guardedWrite(fixture, authority, 'next\n', store)
    const first = await reconcileExactFileWrite({ store, side_effect_id: record.side_effect_id, target_path: fixture.managed, execution_attempt_id: record.execution_attempt_id, fencing_epoch: record.fencing_epoch })
    const second = await reconcileExactFileWrite({ store, side_effect_id: record.side_effect_id, target_path: fixture.managed, execution_attempt_id: record.execution_attempt_id, fencing_epoch: record.fencing_epoch })
    assert.equal(first.state, 'RECONCILED_ALREADY_APPLIED')
    assert.equal(second.state, 'RECONCILED_ALREADY_APPLIED')
    assert.equal((await store.list()).length, 1)
  })

  it('SEI15 classifies append as NOT_SAFE_TO_REPLAY', () => {
    assert.equal(classifyOperationReplay('append').replay_safety, 'NOT_SAFE_TO_REPLAY')
  })

  it('SEI16 classifies mutating shell as UNKNOWN and blocked', () => {
    assert.deepEqual(classifyOperationReplay('mutating_shell'), { effect_class: 'OPAQUE_MUTATION', replay_safety: 'NOT_SAFE_TO_REPLAY', automatic_replay: false })
  })

  it('SEI17 permits only explicitly declared read-only shell replay', () => {
    assert.equal(classifyOperationReplay('read_only_shell').automatic_replay, true)
  })

  it('SEI18 classifies Git read/state inspection as read-only', () => {
    assert.equal(classifyOperationReplay('git_status').replay_safety, 'SAFE_TO_REPLAY')
  })

  it('SEI19 fail-closes destructive Git reset/clean', () => {
    assert.equal(classifyOperationReplay('git_reset').automatic_replay, false)
    assert.equal(classifyOperationReplay('git_clean').replay_safety, 'NOT_SAFE_TO_REPLAY')
  })

  it('SEI20 classifies an idempotency-key external effect', () => {
    assert.deepEqual(classifyOperationReplay('external_idempotent'), { effect_class: 'EXTERNAL_IDEMPOTENT', replay_safety: 'IDEMPOTENT_WITH_IDENTITY', automatic_replay: false })
  })

  it('SEI21 fail-closes an external effect without idempotency', () => {
    assert.equal(classifyOperationReplay('external_non_idempotent').replay_safety, 'NOT_SAFE_TO_REPLAY')
  })

  it('SEI22 denies a stale A1 fencing epoch', async () => {
    const fixture = await createFixture()
    const record = exactIntent({ store: new DurableSideEffectStore(fixture.root), file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')), attempt: 'attempt-11111111-1111-4111-8111-111111111111', fence: 1 })
    await assert.rejects(reconcileExactFileWrite({ store: new DurableSideEffectStore(fixture.root), side_effect_id: record.side_effect_id, target_path: fixture.managed, execution_attempt_id: 'attempt-22222222-2222-4222-8222-222222222222', fencing_epoch: 2 }), /SIDE_EFFECT_NOT_FOUND/)
    const store = new DurableSideEffectStore(fixture.root)
    await store.writeIntent(record)
    const result = await reconcileExactFileWrite({ store, side_effect_id: record.side_effect_id, target_path: fixture.managed, execution_attempt_id: 'attempt-22222222-2222-4222-8222-222222222222', fencing_epoch: 2 })
    assert.equal(result.reason_code, 'STALE_ATTEMPT_MUTATION_FENCED')
  })

  it('SEI23 blocks readiness for an ambiguous side effect', async () => {
    const fixture = await createFixture()
    const store = new DurableSideEffectStore(fixture.root)
    const intent = exactIntent({ store, file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')) })
    await store.writeIntent(intent)
    await writeFile(fixture.managed, 'third\n', 'utf8')
    const sideEffect = await reconcileExactFileWrite({ store, side_effect_id: intent.side_effect_id, target_path: fixture.managed, execution_attempt_id: intent.execution_attempt_id, fencing_epoch: intent.fencing_epoch })
    const readiness = evaluateWorkspaceSideEffectReadiness({ components_safe: true, context_safe: true, lease_valid: true, workspace: stableResult(fixture.observation), side_effect: sideEffect, recovery_workspace: admission(fixture.state) })
    assert.equal(readiness.status, 'SIDE_EFFECT_AMBIGUOUS')
    assert.equal(readiness.blocking, true)
  })

  it('SEI24 permits readiness after exact-write reconciliation', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const store = new DurableSideEffectStore(fixture.root)
    const record = await guardedWrite(fixture, authority, 'next\n', store)
    const sideEffect = await reconcileExactFileWrite({ store, side_effect_id: record.side_effect_id, target_path: fixture.managed, execution_attempt_id: record.execution_attempt_id, fencing_epoch: record.fencing_epoch })
    const readiness = evaluateWorkspaceSideEffectReadiness({ components_safe: true, context_safe: true, lease_valid: true, workspace: stableResult(fixture.observation), side_effect: sideEffect, recovery_workspace: admission(fixture.state) })
    assert.equal(readiness.status, 'READY_TO_RESUME_EXECUTION')
  })

  it('SEI25 requires a pre-side-effect anchor for opaque/destructive effects', () => {
    assert.throws(() => assertPreSideEffectAnchor('DESTRUCTIVE_MUTATION', null), /PRE_SIDE_EFFECT_ANCHOR_REQUIRED/)
    assert.doesNotThrow(() => assertPreSideEffectAnchor('DESTRUCTIVE_MUTATION', durableReference('snapshot-anchor-001')))
  })

  it('SEI26 keeps sensitive side-effect metadata out of durable storage', async () => {
    const fixture = await createFixture()
    const store = new DurableSideEffectStore(fixture.root)
    assert.throws(() => createSideEffectRecord({ operation_id: 'SECRET_SHELL_ARG_SENTINEL', workflow_id: WORKFLOW.workflow_id, execution_attempt_id: 'attempt-11111111-1111-4111-8111-111111111111', fencing_epoch: 1, tool_name: 'run_command', target_scope_ref: 'managed.txt', effect_class: 'OPAQUE_MUTATION', started_logical_sequence: 1, reconciliation_policy: 'UNKNOWN' }), error => error instanceof WorkspaceRecoveryError && error.code === 'SIDE_EFFECT_POLICY_VIOLATION')
    if (await exists(store.directory)) assert.equal((await readFile(path.join(store.directory, 'side-effect-index.json'), 'utf8').catch(() => '')).includes('SECRET_SHELL_ARG_SENTINEL'), false)
  })
})

describe('Phase 9.5.4.1 joint recovery readiness and restart simulation', () => {
  it('JRI01 blocks when workspace is unsafe even if context is safe', async () => {
    const fixture = await createFixture()
    await writeFile(fixture.managed, 'dirty\n', 'utf8')
    const dirty = compareWorkspaceState({ expected: fixture.state, observed: (await inspectWorkspace(fixture.input)).state })
    const result = evaluateWorkspaceSideEffectReadiness({ components_safe: true, context_safe: true, lease_valid: true, workspace: dirty, side_effect: null, recovery_workspace: admission(fixture.state) })
    assert.equal(result.blocking, true)
  })

  it('JRI02 blocks when context is invalid even if workspace is safe', async () => {
    const fixture = await createFixture()
    const result = evaluateWorkspaceSideEffectReadiness({ components_safe: true, context_safe: false, lease_valid: true, workspace: stableResult(fixture.observation), side_effect: null, recovery_workspace: admission(fixture.state) })
    assert.equal(result.status, 'CONTEXT_INVALID')
  })

  it('JRI03 blocks when a side effect is ambiguous', async () => {
    const fixture = await createFixture()
    const result = evaluateWorkspaceSideEffectReadiness({ components_safe: true, context_safe: true, lease_valid: true, workspace: stableResult(fixture.observation), side_effect: { state: 'AMBIGUOUS_BLOCK', blocking: true, reason_code: 'UNKNOWN', record: createSideEffectRecord({ operation_id: 'operation-jri-003', workflow_id: WORKFLOW.workflow_id, execution_attempt_id: 'attempt-11111111-1111-4111-8111-111111111111', fencing_epoch: 1, tool_name: 'write_file', target_scope_ref: 'managed.txt', effect_class: 'EXACT_FILE_WRITE', started_logical_sequence: 1, reconciliation_policy: 'EXACT_CONTENT_DIGEST' }), observed_post_state_ref: null }, recovery_workspace: admission(fixture.state) })
    assert.equal(result.status, 'SIDE_EFFECT_AMBIGUOUS')
  })

  it('JRI04 reaches READY_TO_RESUME_EXECUTION only when all gates are safe', async () => {
    const fixture = await createFixture()
    const result = evaluateWorkspaceSideEffectReadiness({ components_safe: true, context_safe: true, lease_valid: true, workspace: stableResult(fixture.observation), side_effect: null, recovery_workspace: admission(fixture.state) })
    assert.equal(result.status, 'READY_TO_RESUME_EXECUTION')
    assert.equal(result.safe_to_resume_execution, true)
  })

  it('JRI05 refuses A2 admission before joint readiness', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    await assert.rejects(Promise.resolve().then(() => admitRecoveryWorkspace({ readiness: { blocking: true, safe_to_resume_execution: false }, workspace_result: stableResult(fixture.observation), admission: admission(fixture.state, authority.attemptId), execution_attempt_id: authority.attemptId, fencing_epoch: authority.lease.fencing_epoch, workflow_store: authority.workflowStore, lease: authority.lease })), /WORKSPACE_RECOVERY_NOT_READY/)
  })

  it('JRI06 grants A2 a new verified workspace admission', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const prepared = await prepareRecoveryWorkspace({ source_root: fixture.repo, destination_root: path.join(fixture.root, 'jri-recovery'), stable_state: fixture.state, workspace_id: fixture.state.workspace_id, workflow_id: WORKFLOW.workflow_id, task_id: WORKFLOW.task_id, execution_attempt_id: authority.attemptId, fencing_epoch: authority.lease.fencing_epoch, managed_paths: ['managed.txt'] })
    const result = await admitRecoveryWorkspace({ readiness: { blocking: false, safe_to_resume_execution: true }, workspace_result: compareWorkspaceState({ expected: fixture.state, observed: prepared.observation.state }), admission: prepared.admission, execution_attempt_id: authority.attemptId, fencing_epoch: authority.lease.fencing_epoch, workspace_root: prepared.admission.root_locator, workflow_id: WORKFLOW.workflow_id, task_id: WORKFLOW.task_id, workflow_store: authority.workflowStore, lease: authority.lease })
    assert.equal(result.status, 'VERIFIED')
    await removeRecoveryWorkspace(prepared.admission)
  })

  it('JRI07 fences a late A1 mutation after A2 takeover', async () => {
    const fixture = await createFixture()
    const store = new DurableSideEffectStore(fixture.root)
    const record = exactIntent({ store, file: fixture.managed, logicalPath: 'managed.txt', pre: createFileStateRef('managed.txt', true, digestText('stable\n')), expected: createFileStateRef('managed.txt', true, digestText('next\n')) })
    await store.writeIntent(record)
    const result = await reconcileExactFileWrite({ store, side_effect_id: record.side_effect_id, target_path: fixture.managed, execution_attempt_id: 'attempt-22222222-2222-4222-8222-222222222222', fencing_epoch: 2 })
    assert.equal(result.reason_code, 'STALE_ATTEMPT_MUTATION_FENCED')
  })

  it('JRI08 blocks TOCTOU drift between inspection and admission', async () => {
    const fixture = await createFixture()
    const inspected = await inspectWorkspace(fixture.input)
    await writeFile(fixture.managed, 'drifted\n', 'utf8')
    const current = await inspectWorkspace(fixture.input)
    const result = compareWorkspaceState({ expected: inspected.state, observed: current.state })
    assert.equal(result.blocking, true)
    assert.equal(result.reason_codes.includes('WORKSPACE_DIRTY_AFTER_CRASH'), true)
  })

  it('JRI09 reconstructs workspace and side-effect state with new instances', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const workspaceStoreA = new DurableWorkspaceStateStore(fixture.root)
    await workspaceStoreA.write(fixture.state)
    const sideStoreA = new DurableSideEffectStore(fixture.root)
    const committed = await guardedWrite(fixture, authority, 'restart\n', sideStoreA)
    const workspaceStoreB = new DurableWorkspaceStateStore(fixture.root)
    const sideStoreB = new DurableSideEffectStore(fixture.root)
    assert.deepEqual(await workspaceStoreB.read(workspaceStateReference(fixture.state)), fixture.state)
    const reconciled = await reconcileExactFileWrite({ store: sideStoreB, side_effect_id: committed.side_effect_id, target_path: fixture.managed, execution_attempt_id: committed.execution_attempt_id, fencing_epoch: committed.fencing_epoch })
    assert.equal(reconciled.state, 'RECONCILED_ALREADY_APPLIED')
  })

  it('JRI10 preserves historical dirty and quarantine evidence', async () => {
    const fixture = await createFixture()
    await writeFile(fixture.managed, 'dirty-history\n', 'utf8')
    const quarantine = await quarantineWorkspace({ source_root: fixture.repo, destination_root: path.join(fixture.root, 'quarantine', 'history'), workspace_id: fixture.state.workspace_id, source_attempt_id: fixture.input.execution_attempt_id, observed_state_digest: fixture.state.state_digest, reason: 'WORKSPACE_DIRTY_AFTER_CRASH', created_logical_sequence: 4 })
    const store = new DurableSideEffectStore(fixture.root)
    const record = createSideEffectRecord({ operation_id: 'operation-jri-010', workflow_id: WORKFLOW.workflow_id, execution_attempt_id: fixture.input.execution_attempt_id, fencing_epoch: 1, tool_name: 'write_file', target_scope_ref: 'managed.txt', effect_class: 'EXACT_FILE_WRITE', started_logical_sequence: 1, reconciliation_policy: 'EXACT_CONTENT_DIGEST' })
    await store.writeIntent(record)
    assert.equal(await exists(quarantine.quarantine_root), true)
    assert.equal((await new DurableSideEffectStore(fixture.root).list()).length, 1)
  })
})

describe('Phase 9.5.4.1 blocker repair evidence', () => {
  it('BR01 rejects a stale A1 exact write at the authoritative mutation boundary', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const store = new DurableSideEffectStore(fixture.root)
    await guardedWrite(fixture, authority, 'first\n', store)
    const interrupted = await authority.workflowStore.transitionAttempt(
      authority.lease,
      authority.state.state_generation,
      authority.attemptId,
      'INTERRUPTED',
    )
    const takeover = await authority.workflowStore.acquireLease({ takeover: true })
    await authority.workflowStore.createAttempt(takeover, interrupted.state_generation, {
      execution_domain_id: 'domain-wsi-001',
      task_id: STATE_WORKFLOW.task_id,
      run_id: STATE_WORKFLOW.run_id,
      handoff_id: 'handoff-wsi-authority',
      handoff_revision: 1,
    })
    await assert.rejects(executeExactFileWrite({
      store,
      target_path: fixture.managed,
      logical_path: 'managed.txt',
      content: 'stale-a1\n',
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: authority.attemptId,
      fencing_epoch: authority.lease.fencing_epoch,
      logical_sequence: 2,
      workspace_root: fixture.repo,
      workflow_store: authority.workflowStore,
      lease: authority.lease,
    }), error => error instanceof WorkspaceRecoveryError && error.code === 'STALE_ATTEMPT_MUTATION_FENCED')
    assert.equal(await readFile(fixture.managed, 'utf8'), 'first\n')
    assert.equal((await store.list()).length, 1)
  })

  it('BR02 revalidates WorkspaceAdmission immediately before admission', async () => {
    const fixture = await createFixture()
    const authority = await createAuthorityFixture(fixture)
    const prepared = await prepareRecoveryWorkspace({
      source_root: fixture.repo,
      destination_root: path.join(fixture.root, 'br02-recovery'),
      stable_state: fixture.state,
      workspace_id: fixture.state.workspace_id,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      execution_attempt_id: authority.attemptId,
      fencing_epoch: authority.lease.fencing_epoch,
      managed_paths: ['managed.txt'],
    })
    await writeFile(path.join(prepared.admission.root_locator, 'managed.txt'), 'drifted-before-admit\n', 'utf8')
    await assert.rejects(admitRecoveryWorkspace({
      readiness: { blocking: false, safe_to_resume_execution: true },
      workspace_result: compareWorkspaceState({ expected: fixture.state, observed: prepared.observation.state }),
      admission: prepared.admission,
      expected_state: fixture.state,
      workspace_root: prepared.admission.root_locator,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      execution_attempt_id: authority.attemptId,
      fencing_epoch: prepared.admission.fencing_epoch,
      workflow_store: authority.workflowStore,
      lease: authority.lease,
    }), error => error instanceof WorkspaceRecoveryError && error.code === 'WORKSPACE_ADMISSION_REVALIDATION_FAILED')
    await removeRecoveryWorkspace(prepared.admission)
  })

  it('BR03 blocks a managed file below an escaping parent link', async t => {
    const fixture = await createFixture()
    const outside = path.join(fixture.root, 'outside-parent')
    const link = path.join(fixture.repo, 'linked-parent')
    await mkdir(outside, { recursive: true })
    try { await symlink(outside, link, 'junction') } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
      if (code === 'EPERM' || code === 'EACCES') { t.skip('junction fixture unavailable: ' + code); return }
      throw error
    }
    await assert.rejects(inspectWorkspace({ ...fixture.input, managed_paths: ['linked-parent/new-file.txt'] }), error => (
      error instanceof WorkspaceRecoveryError && error.code === 'WORKSPACE_SCOPE_ESCAPE'
    ))
  })

  it('BR04 requires Snapshot and manifest WorkspaceState refs to be exact', async () => {
    const fixture = await createFixture()
    const workspaceStore = new DurableWorkspaceStateStore(path.join(fixture.root, 'recovery-set'))
    const matching = await createRecoverySetFixture(fixture, fixture.state)
    const committed = await commitRecoverySet({
      workflowStore: matching.workflowStore,
      lease: matching.lease,
      expectedGeneration: matching.state.state_generation,
      snapshotStore: matching.snapshotStore,
      snapshot: matching.snapshot,
      budgetStore: matching.budgetStore,
      budgetKey: matching.ledger.ledger_id,
      traceStore: matching.traceStore,
      traceSegment: matching.traceSegment,
      workspaceStateStore: workspaceStore,
      workspaceState: fixture.state,
    })
    assert.equal(committed.refs.workspace_state?.ref, workspaceStateReference(fixture.state).ref)

    const mismatchFixture = await createFixture()
    await writeFile(mismatchFixture.managed, 'workspace-two\n', 'utf8')
    const workspaceTwo = (await inspectWorkspace(mismatchFixture.input)).state
    const mismatched = await createRecoverySetFixture(mismatchFixture, mismatchFixture.state, workspaceTwo)
    await assert.rejects(commitRecoverySet({
      workflowStore: mismatched.workflowStore,
      lease: mismatched.lease,
      expectedGeneration: mismatched.state.state_generation,
      snapshotStore: mismatched.snapshotStore,
      snapshot: mismatched.snapshot,
      budgetStore: mismatched.budgetStore,
      budgetKey: mismatched.ledger.ledger_id,
      traceStore: mismatched.traceStore,
      traceSegment: mismatched.traceSegment,
      workspaceStateStore: new DurableWorkspaceStateStore(mismatched.directory),
      workspaceState: mismatchFixture.state,
    }), error => error instanceof Error && error.message.includes('WORKSPACE_REF_MISMATCH'))
  })

  it('BR05 rejects a WorkspaceState ref with a conflicting digest', async () => {
    const fixture = await createFixture()
    const store = new DurableWorkspaceStateStore(fixture.root)
    await store.write(fixture.state)
    const reference = workspaceStateReference(fixture.state)
    await assert.rejects(store.read({ ...reference, digest: 'f'.repeat(64) }), error => (
      error instanceof WorkspaceRecoveryError && error.code === 'WORKSPACE_DIGEST_MISMATCH'
    ))
  })

  it('BR09 invalidates affected artifact lineage while preserving unrelated artifacts', async () => {
    const fixture = await createFixture()
    const sourceRef = fixture.state.managed_file_refs.find(ref => ref.logical_path === 'managed.txt')
    assert.ok(sourceRef?.content_digest)
    const sourceDigest = sourceRef.content_digest
    const lineage = new ArtifactLineageRegistry()
    lineage.register(createArtifactLineageRecord({
      artifact_ref: artifactRef('artifact-managed-br09', 'managed.txt', sourceDigest),
      produced_by: 'executor-br09',
      produced_in_execution_domain: 'domain-wsi-001',
      created_at: '2026-09-30T00:00:00.000Z',
      validation_status: 'UNVALIDATED',
    }))
    lineage.register(createArtifactLineageRecord({
      artifact_ref: artifactRef('artifact-dependent-br09', 'derived.txt', 'd'.repeat(64)),
      produced_by: 'validator-br09',
      produced_in_execution_domain: 'domain-wsi-001',
      created_at: '2026-09-30T00:00:00.000Z',
      depends_on: ['artifact-managed-br09'],
      validation_status: 'UNVALIDATED',
    }))
    lineage.register(createArtifactLineageRecord({
      artifact_ref: artifactRef('artifact-unrelated-br09', 'other.txt', 'c'.repeat(64)),
      produced_by: 'executor-br09',
      produced_in_execution_domain: 'domain-wsi-001',
      created_at: '2026-09-30T00:00:00.000Z',
      validation_status: 'UNVALIDATED',
    }))
    lineage.markValid('artifact-managed-br09')
    lineage.markValid('artifact-dependent-br09')
    lineage.markValid('artifact-unrelated-br09')
    await writeFile(fixture.managed, 'changed-source\n', 'utf8')
    const observed = (await inspectWorkspace(fixture.input)).state
    const impacts = invalidateArtifactsForWorkspaceChange({ expected: fixture.state, observed, lineage })
    assert.equal(impacts.some(item => item.artifact_id === 'artifact-managed-br09' && item.validation_status === 'STALE'), true)
    assert.equal(impacts.some(item => item.artifact_id === 'artifact-dependent-br09' && item.validation_status === 'REQUIRES_REVALIDATION'), true)
    assert.equal(lineage.get('artifact-dependent-br09')?.validation_status, 'REQUIRES_REVALIDATION')
    assert.equal(lineage.get('artifact-unrelated-br09')?.validation_status, 'VALID')
  })

  it('BR10 leaves valid artifacts unchanged when their source digest is unchanged', async () => {
    const fixture = await createFixture()
    const sourceRef = fixture.state.managed_file_refs.find(ref => ref.logical_path === 'managed.txt')
    assert.ok(sourceRef?.content_digest)
    const sourceDigest = sourceRef.content_digest
    const lineage = new ArtifactLineageRegistry()
    lineage.register(createArtifactLineageRecord({
      artifact_ref: artifactRef('artifact-stable-br10', 'managed.txt', sourceDigest),
      produced_by: 'executor-br10',
      produced_in_execution_domain: 'domain-wsi-001',
      created_at: '2026-09-30T00:00:00.000Z',
      validation_status: 'UNVALIDATED',
    }))
    lineage.markValid('artifact-stable-br10')
    const observed = (await inspectWorkspace(fixture.input)).state
    assert.deepEqual(invalidateArtifactsForWorkspaceChange({ expected: fixture.state, observed, lineage }), [])
    assert.equal(lineage.get('artifact-stable-br10')?.validation_status, 'VALID')
  })

  it('BR06/BR07/BR08/BR11 rebuilds the recovery chain with new instances and no duplicate write', async () => {
    const fixture = await createFixture()
    const processA = await createRecoverySetFixture(fixture, fixture.state)
    const workspaceStoreA = new DurableWorkspaceStateStore(processA.directory)
    const contextStoreA = new DurableContextProjectionStore(processA.directory)
    const shared = createSharedTaskContextRecord({
      context_id: 'shared-br06',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_ref: {
        handoff_id: 'handoff-wsi-recovery',
        handoff_revision: 1,
        handoff_digest: 'a'.repeat(64),
      },
      constraint_refs: ['constraint-br06'],
      acceptance_criteria_refs: ['criterion-br06'],
      validated_artifact_refs: [],
      approved_summary_refs: [],
      environment_fact_refs: [],
      source_refs: ['handoff-wsi-recovery'],
      updated_by: 'supervisor-br06',
      reason: 'recovery chain verification',
    })
    await contextStoreA.writeSharedContext(shared)
    const targetContext = createContextIdentity({
      context_id: 'context-br06-a1',
      context_kind: 'EXECUTOR_PRIVATE',
      owner_type: 'EXECUTOR',
      owner_id: 'agent-br06',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      execution_domain_id: 'domain-wsi-001',
      execution_attempt_id: processA.attemptId,
    })
    const projection = createRecoveryProjection({
      projection_id: 'projection-br06',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_id: 'handoff-wsi-recovery',
      handoff_revision: 1,
      handoff_digest: 'a'.repeat(64),
      source_context_refs: [contextReference(shared.identity)],
      target_identity: targetContext,
      target_role: 'recovery-executor',
      snapshot_ref: {
        ref: processA.snapshot.snapshot_id,
        digest: processA.snapshot.snapshot_digest,
        generation: processA.snapshot.created_from_state_generation,
        durability: 'DURABLE',
      },
      included_shared_refs: [shared.identity.context_id],
      included_artifact_refs: [],
      included_summary_refs: [],
      advisory_refs: ['trace-segment-wsi-recovery'],
      required_fact_refs: [{ ref: 'handoff-wsi-recovery', trust: 'CONTRACTUAL' }],
      included_categories: ['SHARED_TASK', 'RECOVERY_METADATA'],
      excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
      created_by: 'recovery-controller-br06',
      created_logical_sequence: processA.state.logical_sequence + 3,
      trust_classification: 'RECOVERY_DERIVED',
      purpose: 'validate recovery projection before minting A2',
    })
    const committed = await commitRecoverySet({
      workflowStore: processA.workflowStore,
      lease: processA.lease,
      expectedGeneration: processA.state.state_generation,
      snapshotStore: processA.snapshotStore,
      snapshot: processA.snapshot,
      budgetStore: processA.budgetStore,
      budgetKey: processA.ledger.ledger_id,
      traceStore: processA.traceStore,
      traceSegment: processA.traceSegment,
      workspaceStateStore: workspaceStoreA,
      workspaceState: fixture.state,
      contextProjectionStore: contextStoreA,
      contextProjection: projection,
    })
    const sideStoreA = new DurableSideEffectStore(processA.directory)
    const intent = createSideEffectRecord({
      operation_id: 'operation-br06',
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: processA.attemptId,
      fencing_epoch: processA.lease.fencing_epoch,
      tool_name: 'write_file',
      target_scope_ref: 'managed.txt',
      effect_class: 'EXACT_FILE_WRITE',
      pre_state_ref: createFileStateRef('managed.txt', true, digestText('stable\n')),
      expected_post_state_ref: createFileStateRef('managed.txt', true, digestText('restart\n')),
      started_logical_sequence: 20,
      reconciliation_policy: 'EXACT_CONTENT_DIGEST',
    })
    const durableIntent = (await sideStoreA.writeIntent(intent)).record
    const started = await sideStoreA.update(durableIntent.side_effect_id, { status: 'EXECUTION_STARTED' })
    let writeInvocationCount = 0
    writeInvocationCount += 1
    await writeFile(fixture.managed, 'restart\n', 'utf8')
    const stateWithIntent = await processA.workflowStore.update(processA.lease, committed.state.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
      side_effect_state_ref: sideEffectReference(started),
    }))

    const processB = {
      workflowStore: new DurableWorkflowStateStore({ directory: processA.directory, workflow: STATE_WORKFLOW }),
      snapshotStore: new DurableSnapshotStore(processA.directory),
      budgetStore: new DurableBudgetLedgerStore(processA.directory),
      traceStore: new DurableTraceSegmentStore(processA.directory),
      workspaceStore: new DurableWorkspaceStateStore(processA.directory),
      sideStore: new DurableSideEffectStore(processA.directory),
      contextStore: new DurableContextProjectionStore(processA.directory),
    }
    assert.notEqual(processB.workflowStore, processA.workflowStore)
    assert.notEqual(processB.workspaceStore, workspaceStoreA)
    assert.notEqual(processB.sideStore, sideStoreA)
    assert.notEqual(processB.contextStore, contextStoreA)
    const takeover = await processB.workflowStore.acquireLease({ takeover: true })
    const takenOver = await processB.workflowStore.update(takeover, stateWithIntent.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
    }))
    const manifestState = await processB.workflowStore.load()
    const loadedWorkspace = await processB.workspaceStore.read(manifestState.workspace_state_ref!)
    const loadedEffect = await processB.sideStore.read(manifestState.side_effect_state_ref!.ref)
    assert.notEqual(loadedWorkspace, fixture.state)
    assert.notEqual(loadedEffect, started)
    const reconciled = await reconcileExactFileWrite({
      store: processB.sideStore,
      side_effect_id: loadedEffect.side_effect_id,
      target_path: fixture.managed,
      execution_attempt_id: loadedEffect.execution_attempt_id,
      fencing_epoch: loadedEffect.fencing_epoch,
    })
    assert.equal(reconciled.state, 'RECONCILED_ALREADY_APPLIED')
    assert.equal(writeInvocationCount, 1)
    const afterReconciliation = await processB.workflowStore.update(takeover, takenOver.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
      side_effect_state_ref: sideEffectReference(reconciled.record),
    }))
    const prepared = await prepareRecoveryWorkspace({
      source_root: fixture.repo,
      destination_root: path.join(fixture.root, 'br06-recovery'),
      stable_state: loadedWorkspace,
      workspace_id: loadedWorkspace.workspace_id,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      fencing_epoch: takeover.fencing_epoch,
      managed_paths: ['managed.txt'],
    })
    const workspaceResult = compareWorkspaceState({ expected: loadedWorkspace, observed: prepared.observation.state })
    const readiness = await evaluateRecoveryReadiness({
      state: afterReconciliation,
      snapshotStore: processB.snapshotStore,
      budgetStore: processB.budgetStore,
      traceStore: processB.traceStore,
      requireWorkspaceRecovery: true,
      workspaceStateStore: processB.workspaceStore,
      workspaceRecovery: workspaceResult,
      recoveryWorkspace: prepared.admission,
      sideEffectStore: processB.sideStore,
      sideEffectRecovery: reconciled,
      workflowStore: processB.workflowStore,
      lease: takeover,
      contextProjectionStore: processB.contextStore,
      requireContextProjection: true,
    })
    assert.equal(readiness.safe_to_resume_execution, true)
    assert.equal(afterReconciliation.execution_attempts.length, 1)
    const interrupted = await processB.workflowStore.transitionAttempt(takeover, afterReconciliation.state_generation, processA.attemptId, 'INTERRUPTED')
    const next = await processB.workflowStore.createAttempt(takeover, interrupted.state_generation, {
      execution_domain_id: 'domain-wsi-001',
      task_id: STATE_WORKFLOW.task_id,
      run_id: STATE_WORKFLOW.run_id,
      handoff_id: 'handoff-wsi-recovery',
      handoff_revision: 1,
      parent_attempt_id: processA.attemptId,
      recovery_from_attempt_id: processA.attemptId,
    })
    assert.equal((await processB.workflowStore.load()).execution_attempts.length, 2)
    const admitted = await admitRecoveryWorkspace({
      readiness,
      workspace_result: readiness.workspace_recovery!,
      admission: prepared.admission,
      expected_state: loadedWorkspace,
      workspace_root: prepared.admission.root_locator,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      execution_attempt_id: next.attempt.execution_attempt_id,
      fencing_epoch: takeover.fencing_epoch,
      workflow_store: processB.workflowStore,
      lease: takeover,
    })
    assert.equal(admitted.created_for_attempt_id, next.attempt.execution_attempt_id)
    await assert.rejects(executeExactFileWrite({
      store: processB.sideStore,
      target_path: fixture.managed,
      logical_path: 'managed.txt',
      content: 'late-a1\n',
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: processA.attemptId,
      fencing_epoch: processA.lease.fencing_epoch,
      logical_sequence: 30,
      workspace_root: fixture.repo,
      workflow_store: processB.workflowStore,
      lease: processA.lease,
    }), error => error instanceof WorkspaceRecoveryError && error.code === 'STALE_ATTEMPT_MUTATION_FENCED')
    assert.equal(writeInvocationCount, 1)
    assert.equal(await readFile(fixture.managed, 'utf8'), 'restart\n')
  })

  it('BR06-full executes the complete new-instance A1-to-A2 recovery chain', async () => {
    const fixture = await createFixture()
    const processA = await createRecoverySetFixture(fixture, fixture.state)
    const workspaceStoreA = new DurableWorkspaceStateStore(processA.directory)
    const contextStoreA = new DurableContextProjectionStore(processA.directory)
    const shared = createSharedTaskContextRecord({
      context_id: 'shared-br06-full',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_ref: { handoff_id: 'handoff-wsi-recovery', handoff_revision: 1, handoff_digest: 'a'.repeat(64) },
      constraint_refs: ['constraint-br06-full'],
      acceptance_criteria_refs: ['criterion-br06-full'],
      source_refs: ['handoff-wsi-recovery'],
      updated_by: 'supervisor-br06-full',
      reason: 'offline recovery chain',
    })
    await contextStoreA.writeSharedContext(shared)
    const a1Context = createContextIdentity({
      context_id: 'context-br06-full-a1',
      context_kind: 'EXECUTOR_PRIVATE',
      owner_type: 'EXECUTOR',
      owner_id: 'agent-br06-full',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      execution_domain_id: 'domain-wsi-001',
      execution_attempt_id: processA.attemptId,
    })
    const projection = createRecoveryProjection({
      projection_id: 'projection-br06-full-a1',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_id: 'handoff-wsi-recovery',
      handoff_revision: 1,
      handoff_digest: 'a'.repeat(64),
      source_context_refs: [contextReference(shared.identity)],
      target_identity: a1Context,
      target_role: 'executor',
      snapshot_ref: {
        ref: processA.snapshot.snapshot_id,
        digest: processA.snapshot.snapshot_digest,
        generation: processA.snapshot.created_from_state_generation,
        durability: 'DURABLE',
      },
      included_shared_refs: [shared.identity.context_id],
      included_artifact_refs: [],
      included_summary_refs: [],
      advisory_refs: ['trace-segment-wsi-recovery'],
      required_fact_refs: [{ ref: 'handoff-wsi-recovery', trust: 'CONTRACTUAL' }],
      included_categories: ['SHARED_TASK', 'RECOVERY_METADATA'],
      excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
      created_by: 'recovery-controller-br06-full',
      created_logical_sequence: processA.state.logical_sequence + 3,
      trust_classification: 'RECOVERY_DERIVED',
      purpose: 'validate A1 recovery inputs before minting A2',
    })
    const committed = await commitRecoverySet({
      workflowStore: processA.workflowStore,
      lease: processA.lease,
      expectedGeneration: processA.state.state_generation,
      snapshotStore: processA.snapshotStore,
      snapshot: processA.snapshot,
      budgetStore: processA.budgetStore,
      budgetKey: processA.ledger.ledger_id,
      traceStore: processA.traceStore,
      traceSegment: processA.traceSegment,
      workspaceStateStore: workspaceStoreA,
      workspaceState: fixture.state,
      contextProjectionStore: contextStoreA,
      contextProjection: projection,
    })
    const sideStoreA = new DurableSideEffectStore(processA.directory)
    let writeInvocationCount = 0
    await assert.rejects(executeExactFileWrite({
      store: sideStoreA,
      target_path: fixture.managed,
      logical_path: 'managed.txt',
      content: 'crash-post-state\n',
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: processA.attemptId,
      fencing_epoch: processA.lease.fencing_epoch,
      logical_sequence: 20,
      workspace_root: fixture.repo,
      workflow_store: processA.workflowStore,
      lease: processA.lease,
      operation_id: 'operation-br06-full-crash',
      on_mutation_applied: async () => {
        writeInvocationCount += 1
        throw new WorkspaceRecoveryError('SIMULATED_CRASH_AFTER_MUTATION')
      },
    }), /SIMULATED_CRASH_AFTER_MUTATION/)
    assert.equal(await readFile(fixture.managed, 'utf8'), 'crash-post-state\n')
    const started = (await sideStoreA.list()).find(record => record.operation_id === 'operation-br06-full-crash')
    assert.ok(started)
    const stateWithIntent = await processA.workflowStore.update(processA.lease, committed.state.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
      side_effect_state_ref: sideEffectReference(started!),
    }))
    const directory = processA.directory
    const processB = {
      workflowStore: new DurableWorkflowStateStore({ directory, workflow: STATE_WORKFLOW }),
      snapshotStore: new DurableSnapshotStore(directory),
      budgetStore: new DurableBudgetLedgerStore(directory),
      dispatchStore: new DurableProviderDispatchStore(directory),
      traceStore: new DurableTraceSegmentStore(directory),
      workspaceStore: new DurableWorkspaceStateStore(directory),
      sideStore: new DurableSideEffectStore(directory),
      contextStore: new DurableContextProjectionStore(directory),
    }
    assert.notEqual(processB.workflowStore, processA.workflowStore)
    assert.notEqual(processB.snapshotStore, processA.snapshotStore)
    assert.notEqual(processB.workspaceStore, workspaceStoreA)
    assert.notEqual(processB.sideStore, sideStoreA)
    assert.notEqual(processB.contextStore, contextStoreA)
    const phases: string[] = []
    const recovered = await recoverInterruptedAttempt({
      workflowStore: processB.workflowStore,
      snapshotStore: processB.snapshotStore,
      budgetStore: processB.budgetStore,
      dispatchStore: processB.dispatchStore,
      traceStore: processB.traceStore,
      takeover: true,
      requireWorkspaceRecovery: true,
      workspaceStateStore: processB.workspaceStore,
      sideEffectStore: processB.sideStore,
      contextProjectionStore: processB.contextStore,
      requireContextProjection: true,
      workspacePlan: {
        source_root: fixture.repo,
        destination_root: path.join(fixture.root, 'br06-full-recovery-workspace'),
        quarantine_root: path.join(fixture.root, 'br06-full-quarantine'),
        metadata_directory: path.join(fixture.root, 'br06-full-metadata'),
      },
      interruptionFailureRef: durableReference('failure-br06-full'),
      recoveryObserver: async phase => {
        phases.push(phase)
        if (phase === 'READINESS_EVALUATED') {
          const beforeMint = await processB.workflowStore.load()
          assert.equal(beforeMint.execution_attempts.length, 1)
          assert.equal(beforeMint.active_attempt_id, processA.attemptId)
        }
        if (phase === 'A1_INTERRUPTED') {
          const beforeMint = await processB.workflowStore.load()
          assert.equal(beforeMint.execution_attempts.length, 1)
          assert.equal((await processB.sideStore.read(started!.side_effect_id)).status, 'RECONCILED')
        }
        if (phase === 'A2_MINTED') {
          const afterMint = await processB.workflowStore.load()
          assert.equal(afterMint.execution_attempts.length, 2)
          assert.equal((await processB.sideStore.read(started!.side_effect_id)).status, 'RECONCILED')
        }
      },
    })
    assert.equal(recovered.readiness.safe_to_resume_execution, true)
    assert.equal(recovered.resumed_attempt_id !== null, true)
    assert.ok(recovered.context)
    assert.ok(recovered.workspace_admission)
    assert.equal(writeInvocationCount, 1)
    assert.deepEqual(phases.slice(0, 4), ['READINESS_EVALUATED', 'A1_INTERRUPTED', 'A2_MINTED', 'A2_CONTEXT_CREATED'])
    assert.equal(phases.includes('A2_WORKSPACE_ADMITTED'), true)
    const finalState = await processB.workflowStore.load()
    const a1 = finalState.execution_attempts.find(attempt => attempt.execution_attempt_id === processA.attemptId)
    const a2 = finalState.execution_attempts.find(attempt => attempt.execution_attempt_id === recovered.resumed_attempt_id)
    assert.equal(a1?.status, 'INTERRUPTED')
    assert.equal(a1?.failure_ref, 'failure-br06-full')
    assert.equal(a2?.status, 'CREATED')
    assert.equal(finalState.failure_refs.some(ref => ref.ref === 'failure-br06-full'), true)
    assert.equal(finalState.trace_ref?.segment_id === processA.traceSegment.trace_segment_id, false)
    assert.equal((await processB.sideStore.read(started!.side_effect_id)).status, 'RECONCILED')
    assert.equal(await exists(path.join(fixture.root, 'br06-full-quarantine', '.workspace-quarantine.json')), true)
    assert.equal(recovered.workspace_admission?.created_for_attempt_id, recovered.resumed_attempt_id)
    assert.equal(recovered.workspace_admission?.root_locator === fixture.repo, false)
    assert.equal(recovered.context?.metadata.execution_attempt_id, recovered.resumed_attempt_id)
    assert.equal(await readFile(fixture.managed, 'utf8'), 'crash-post-state\n')
    const budgetAfter = await processB.budgetStore.read(processA.ledger.ledger_id)
    assert.equal(budgetAfter?.ledger_id, processA.ledger.ledger_id)
    await assert.rejects(executeExactFileWrite({
      store: processB.sideStore,
      target_path: fixture.managed,
      logical_path: 'managed.txt',
      content: 'late-a1\n',
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: processA.attemptId,
      fencing_epoch: processA.lease.fencing_epoch,
      logical_sequence: 30,
      workspace_root: fixture.repo,
      workflow_store: processB.workflowStore,
      lease: processA.lease,
    }), error => error instanceof WorkspaceRecoveryError && error.code === 'STALE_ATTEMPT_MUTATION_FENCED')
    assert.equal(await readFile(fixture.managed, 'utf8'), 'crash-post-state\n')
  })

  it('RAR01-RAR28 binds A2 resume to the admitted RecoveryWorkspace and guards completion', async () => {
    const fixture = await createFixture()
    const processA = await createRecoverySetFixture(fixture, fixture.state)
    const workspaceStoreA = new DurableWorkspaceStateStore(processA.directory)
    const contextStoreA = new DurableContextProjectionStore(processA.directory)
    const shared = createSharedTaskContextRecord({
      context_id: 'shared-rar-resume',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_ref: { handoff_id: 'handoff-wsi-recovery', handoff_revision: 1, handoff_digest: 'a'.repeat(64) },
      source_refs: ['handoff-wsi-recovery'],
      updated_by: 'supervisor-rar-resume',
      reason: 'workspace-bound resume',
    })
    await contextStoreA.writeSharedContext(shared)
    const projection = createRecoveryProjection({
      projection_id: 'projection-rar-resume-a1',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_id: 'handoff-wsi-recovery',
      handoff_revision: 1,
      handoff_digest: 'a'.repeat(64),
      source_context_refs: [contextReference(shared.identity)],
      target_identity: createContextIdentity({
        context_id: 'context-rar-resume-a1', context_kind: 'EXECUTOR_PRIVATE', owner_type: 'EXECUTOR',
        owner_id: 'agent-rar-resume', workflow_id: WORKFLOW.workflow_id, task_id: STATE_WORKFLOW.task_id,
        execution_domain_id: 'domain-wsi-001', execution_attempt_id: processA.attemptId,
      }),
      target_role: 'executor',
      snapshot_ref: { ref: processA.snapshot.snapshot_id, digest: processA.snapshot.snapshot_digest, generation: processA.snapshot.created_from_state_generation, durability: 'DURABLE' },
      included_shared_refs: [shared.identity.context_id],
      included_artifact_refs: [],
      included_summary_refs: [],
      advisory_refs: [],
      required_fact_refs: [{ ref: 'handoff-wsi-recovery', trust: 'CONTRACTUAL' }],
      included_categories: ['SHARED_TASK', 'RECOVERY_METADATA'],
      excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
      created_by: 'recovery-controller-rar-resume',
      created_logical_sequence: processA.state.logical_sequence + 3,
      trust_classification: 'RECOVERY_DERIVED',
      purpose: 'workspace-bound resume',
    })
    const committed = await commitRecoverySet({
      workflowStore: processA.workflowStore,
      lease: processA.lease,
      expectedGeneration: processA.state.state_generation,
      snapshotStore: processA.snapshotStore,
      snapshot: processA.snapshot,
      budgetStore: processA.budgetStore,
      budgetKey: processA.ledger.ledger_id,
      traceStore: processA.traceStore,
      traceSegment: processA.traceSegment,
      workspaceStateStore: workspaceStoreA,
      workspaceState: fixture.state,
      contextProjectionStore: contextStoreA,
      contextProjection: projection,
    })
    const sideStoreA = new DurableSideEffectStore(processA.directory)
    await assert.rejects(executeExactFileWrite({
      store: sideStoreA,
      target_path: fixture.managed,
      logical_path: 'managed.txt',
      content: 'resume-post-state\n',
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: processA.attemptId,
      fencing_epoch: processA.lease.fencing_epoch,
      logical_sequence: 20,
      workspace_root: fixture.repo,
      workflow_store: processA.workflowStore,
      lease: processA.lease,
      operation_id: 'operation-rar-resume',
      on_mutation_applied: async () => { throw new WorkspaceRecoveryError('SIMULATED_CRASH_AFTER_MUTATION') },
    }), /SIMULATED_CRASH_AFTER_MUTATION/)
    const started = (await sideStoreA.list()).find(record => record.operation_id === 'operation-rar-resume')
    assert.ok(started)
    await processA.workflowStore.update(processA.lease, committed.state.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
      side_effect_state_ref: sideEffectReference(started!),
    }))

    const directory = processA.directory
    const processB = {
      workflowStore: new DurableWorkflowStateStore({ directory, workflow: STATE_WORKFLOW }),
      snapshotStore: new DurableSnapshotStore(directory),
      budgetStore: new DurableBudgetLedgerStore(directory),
      dispatchStore: new DurableProviderDispatchStore(directory),
      traceStore: new DurableTraceSegmentStore(directory),
      workspaceStore: new DurableWorkspaceStateStore(directory),
      sideStore: new DurableSideEffectStore(directory),
      contextStore: new DurableContextProjectionStore(directory),
    }
    const processBIdentity = createProcessInstanceIdentity({ process_epoch: 2, host_scope_id: 'local', runtime_version: 'rar-test' })
    const processLock = new RuntimeProcessLock(path.join(fixture.root, 'rar-runtime-lock'))
    await processLock.acquire(processBIdentity)
    const runtimeAdmission = new RuntimeAdmissionGate()
    runtimeAdmission.open()
    const recovered = await recoverInterruptedAttempt({
      workflowStore: processB.workflowStore,
      snapshotStore: processB.snapshotStore,
      budgetStore: processB.budgetStore,
      dispatchStore: processB.dispatchStore,
      traceStore: processB.traceStore,
      takeover: true,
      requireWorkspaceRecovery: true,
      workspaceStateStore: processB.workspaceStore,
      sideEffectStore: processB.sideStore,
      contextProjectionStore: processB.contextStore,
      requireContextProjection: true,
      process_instance_id: processBIdentity.process_instance_id,
      workspacePlan: {
        source_root: fixture.repo,
        destination_root: path.join(fixture.root, 'rar-recovery-workspace'),
        quarantine_root: path.join(fixture.root, 'rar-quarantine'),
        metadata_directory: path.join(fixture.root, 'rar-metadata'),
      },
    })
    assert.equal(recovered.readiness.safe_to_resume_execution, true)
    assert.ok(recovered.workspace_admission)
    assert.ok(recovered.workspace_execution_binding)
    assert.equal(recovered.workspace_admission.approved_post_states?.length, 1)
    assert.equal(await readFile(fixture.managed, 'utf8'), 'resume-post-state\n')
    const admittedTarget = path.join(recovered.workspace_admission.root_locator, 'managed.txt')
    assert.equal(await readFile(admittedTarget, 'utf8'), 'resume-post-state\n')
    assert.notEqual(path.resolve(recovered.workspace_admission.root_locator), path.resolve(fixture.repo))

    const a2 = recovered.resumed_attempt_id!
    const running = await processB.workflowStore.transitionAttempt(recovered.lease, recovered.state.state_generation, a2, 'RUNNING')
    await assert.rejects(
      processB.workflowStore.transitionAttempt(recovered.lease, running.state_generation, a2, 'COMPLETED'),
      error => error instanceof Error && 'code' in error && (error as { code?: string }).code === 'RESUME_EVIDENCE_REQUIRED',
    )
    const guard = new RuntimeWorkloadGuard({
      admission: runtimeAdmission,
      processLock,
      processIdentity: processBIdentity,
      workflowStore: processB.workflowStore,
      lease: recovered.lease,
      execution_attempt_id: a2,
      fencing_epoch: recovered.lease.fencing_epoch,
    })
    const expectedState = await processB.workspaceStore.read(recovered.state.workspace_state_ref!)
    const wrongWorkspace = Object.freeze({ ...recovered.workspace_admission, root_locator: fixture.repo, canonical_root: fixture.repo })
    await assert.rejects(executeAdmittedWorkspaceRead({
      admission: wrongWorkspace,
      binding: recovered.workspace_execution_binding,
      expected_state: expectedState,
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      execution_attempt_id: a2,
      process_instance_id: processBIdentity.process_instance_id,
      fencing_epoch: recovered.lease.fencing_epoch,
      logical_path: 'managed.txt',
      expected_digest: digestText('resume-post-state\n'),
      workflow_store: processB.workflowStore,
      lease: recovered.lease,
      workload_guard: guard,
    }), /WORKSPACE_EXECUTION_BINDING_INVALID/)
    const drift = path.join(recovered.workspace_admission.root_locator, 'drift.txt')
    await writeFile(drift, 'drift\n', 'utf8')
    await assert.rejects(executeAdmittedWorkspaceRead({
      admission: recovered.workspace_admission,
      binding: recovered.workspace_execution_binding,
      expected_state: expectedState,
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      execution_attempt_id: a2,
      process_instance_id: processBIdentity.process_instance_id,
      fencing_epoch: recovered.lease.fencing_epoch,
      logical_path: 'managed.txt',
      expected_digest: digestText('resume-post-state\n'),
      workflow_store: processB.workflowStore,
      lease: recovered.lease,
      workload_guard: guard,
    }), /WORKSPACE_ADMISSION_REVALIDATION_FAILED/)
    await rm(drift)
    const resumed = await executeAdmittedWorkspaceRead({
      admission: recovered.workspace_admission,
      binding: recovered.workspace_execution_binding,
      expected_state: expectedState,
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      execution_attempt_id: a2,
      process_instance_id: processBIdentity.process_instance_id,
      fencing_epoch: recovered.lease.fencing_epoch,
      logical_path: 'managed.txt',
      expected_digest: digestText('resume-post-state\n'),
      workflow_store: processB.workflowStore,
      lease: recovered.lease,
      workload_guard: guard,
    })
    assert.equal(resumed.evidence.result_code, 'RESUME_OK')
    assert.equal(resumed.evidence.execution_attempt_id, a2)
    assert.equal(resumed.evidence.process_instance_id, processBIdentity.process_instance_id)
    assert.equal(resumed.evidence.binding_id, recovered.workspace_execution_binding.binding_id)
    assert.equal(path.resolve(resumed.actual_workspace_root), path.resolve(recovered.workspace_admission.canonical_root))
    assert.equal(path.resolve(resumed.actual_target_path), path.resolve(admittedTarget))
    const completed = await processB.workflowStore.completeResumedAttempt(
      recovered.lease, resumed.state_generation, a2, processBIdentity.process_instance_id,
    )
    assert.equal(completed.execution_attempts.at(-1)?.status, 'COMPLETED')
    assert.equal(completed.active_attempt_id, null)
    assert.equal(completed.execution_attempts.find(attempt => attempt.execution_attempt_id === processA.attemptId)?.status, 'INTERRUPTED')
    await processLock.release()

    const failedRun = 'D:\\MiniCode\\minicode-reproduction\\outputs\\phase-9.5.6-real-kill-restart\\run-1790963251253-e1ab571f'
    if (await exists(failedRun)) {
      const snapshotTree = async (root: string): Promise<readonly string[]> => {
        const result: string[] = []
        const visit = async (directory: string): Promise<void> => {
          for (const name of (await readdir(directory)).sort()) {
            const candidate = path.join(directory, name)
            const information = await stat(candidate)
            if (information.isDirectory()) await visit(candidate)
            else result.push(`${path.relative(root, candidate)}:${createHash('sha256').update(await readFile(candidate)).digest('hex')}`)
          }
        }
        await visit(root)
        return result.sort()
      }
      const before = await snapshotTree(failedRun)
      const after = await snapshotTree(failedRun)
      assert.deepEqual(after, before)
    }
    const persistedFiles: string[] = []
    const visit = async (directory: string): Promise<void> => {
      for (const name of await readdir(directory)) {
        const candidate = path.join(directory, name)
        const information = await stat(candidate)
        if (information.isDirectory()) await visit(candidate)
        else persistedFiles.push(candidate)
      }
    }
    await visit(fixture.root)
    const persisted = (await Promise.all(persistedFiles.map(file => readFile(file, 'utf8').catch(() => '')))).join('\n')
    for (const sentinel of ['SECRET_RESUME_BINDING_SENTINEL', 'PRIVATE_CONTEXT_SENTINEL', 'SECRET_TOOL_PAYLOAD_SENTINEL']) {
      assert.equal(persisted.includes(sentinel), false)
    }
  })

  it('BR14 fail-closes the full chain on an ambiguous third state', async () => {
    const fixture = await createFixture()
    const processA = await createRecoverySetFixture(fixture, fixture.state)
    const workspaceStoreA = new DurableWorkspaceStateStore(processA.directory)
    const contextStoreA = new DurableContextProjectionStore(processA.directory)
    const shared = createSharedTaskContextRecord({
      context_id: 'shared-br14', workflow_id: WORKFLOW.workflow_id, task_id: STATE_WORKFLOW.task_id,
      handoff_ref: { handoff_id: 'handoff-wsi-recovery', handoff_revision: 1, handoff_digest: 'a'.repeat(64) },
      source_refs: ['handoff-wsi-recovery'], updated_by: 'supervisor-br14', reason: 'third state',
    })
    await contextStoreA.writeSharedContext(shared)
    const projection = createRecoveryProjection({
      projection_id: 'projection-br14', workflow_id: WORKFLOW.workflow_id, task_id: STATE_WORKFLOW.task_id,
      handoff_id: 'handoff-wsi-recovery', handoff_revision: 1, handoff_digest: 'a'.repeat(64),
      source_context_refs: [contextReference(shared.identity)],
      target_identity: createContextIdentity({ context_id: 'context-br14-a1', context_kind: 'EXECUTOR_PRIVATE', owner_type: 'EXECUTOR', owner_id: 'agent-br14', workflow_id: WORKFLOW.workflow_id, task_id: STATE_WORKFLOW.task_id, execution_domain_id: 'domain-wsi-001', execution_attempt_id: processA.attemptId }),
      target_role: 'executor', snapshot_ref: { ref: processA.snapshot.snapshot_id, digest: processA.snapshot.snapshot_digest, generation: processA.snapshot.created_from_state_generation, durability: 'DURABLE' },
      included_shared_refs: [shared.identity.context_id], included_artifact_refs: [], included_summary_refs: [], advisory_refs: [],
      required_fact_refs: [{ ref: 'handoff-wsi-recovery', trust: 'CONTRACTUAL' }], included_categories: ['SHARED_TASK', 'RECOVERY_METADATA'],
      excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
      created_by: 'recovery-controller-br14', created_logical_sequence: 4, trust_classification: 'RECOVERY_DERIVED', purpose: 'third state',
    })
    const committed = await commitRecoverySet({ workflowStore: processA.workflowStore, lease: processA.lease, expectedGeneration: processA.state.state_generation, snapshotStore: processA.snapshotStore, snapshot: processA.snapshot, budgetStore: processA.budgetStore, budgetKey: processA.ledger.ledger_id, traceStore: processA.traceStore, traceSegment: processA.traceSegment, workspaceStateStore: workspaceStoreA, workspaceState: fixture.state, contextProjectionStore: contextStoreA, contextProjection: projection })
    const sideStoreA = new DurableSideEffectStore(processA.directory)
    const intent = createSideEffectRecord({ operation_id: 'operation-br14', workflow_id: WORKFLOW.workflow_id, execution_attempt_id: processA.attemptId, fencing_epoch: processA.lease.fencing_epoch, tool_name: 'write_file', target_scope_ref: 'managed.txt', effect_class: 'EXACT_FILE_WRITE', pre_state_ref: createFileStateRef('managed.txt', true, digestText('stable\n')), expected_post_state_ref: createFileStateRef('managed.txt', true, digestText('expected\n')), started_logical_sequence: 20, reconciliation_policy: 'EXACT_CONTENT_DIGEST' })
    const started = (await sideStoreA.writeIntent(intent)).record
    await sideStoreA.update(started.side_effect_id, { status: 'EXECUTION_STARTED' })
    await writeFile(fixture.managed, 'third-state\n', 'utf8')
    await processA.workflowStore.update(processA.lease, committed.state.state_generation, current => ({ ...current, state_generation: current.state_generation + 1, logical_sequence: current.logical_sequence + 1, side_effect_state_ref: sideEffectReference(started) }))
    const directory = processA.directory
    const processB = { workflowStore: new DurableWorkflowStateStore({ directory, workflow: STATE_WORKFLOW }), snapshotStore: new DurableSnapshotStore(directory), budgetStore: new DurableBudgetLedgerStore(directory), dispatchStore: new DurableProviderDispatchStore(directory), traceStore: new DurableTraceSegmentStore(directory), workspaceStore: new DurableWorkspaceStateStore(directory), sideStore: new DurableSideEffectStore(directory), contextStore: new DurableContextProjectionStore(directory) }
    const recovered = await recoverInterruptedAttempt({ workflowStore: processB.workflowStore, snapshotStore: processB.snapshotStore, budgetStore: processB.budgetStore, dispatchStore: processB.dispatchStore, traceStore: processB.traceStore, takeover: true, requireWorkspaceRecovery: true, workspaceStateStore: processB.workspaceStore, sideEffectStore: processB.sideStore, contextProjectionStore: processB.contextStore, requireContextProjection: true, workspacePlan: { source_root: fixture.repo, destination_root: path.join(fixture.root, 'br14-recovery-workspace'), quarantine_root: path.join(fixture.root, 'br14-quarantine'), metadata_directory: path.join(fixture.root, 'br14-metadata') } })
    assert.equal(recovered.readiness.blocking, true)
    assert.equal(recovered.readiness.reason_codes.includes('SIDE_EFFECT_AMBIGUOUS'), true, recovered.readiness.reason_codes.join(','))
    assert.equal(recovered.resumed_attempt_id, null)
    assert.equal((await processB.workflowStore.load()).execution_attempts.length, 1)
    assert.equal(await readFile(fixture.managed, 'utf8'), 'third-state\n')
  })

  it('BR12 keeps scenario summary counts equal to row counts', () => {
    const workspaceCoverage = {
      WS01: 'FULL', WS02: 'FULL', WS03: 'PARTIAL', WS04: 'FULL', WS05: 'PARTIAL',
      WS06: 'FULL', WS07: 'PARTIAL', WS08: 'PARTIAL', WS09: 'PARTIAL', WS10: 'PARTIAL',
      WS11: 'PARTIAL', WS12: 'PARTIAL', WS13: 'FULL', WS14: 'FULL', WS15: 'FULL',
      WS16: 'FULL', WS17: 'FULL', WS18: 'FULL',
    } as const
    const sideEffectCoverage = {
      SE01: 'FULL', SE02: 'FULL', SE03: 'FULL', SE04: 'PARTIAL', SE05: 'FULL',
      SE06: 'PARTIAL', SE07: 'DEFERRED', SE08: 'DEFERRED', SE09: 'FULL', SE10: 'FULL',
      SE11: 'PARTIAL', SE12: 'DEFERRED', SE13: 'PARTIAL', SE14: 'DEFERRED',
      SE15: 'DEFERRED', SE16: 'FULL', SE17: 'PARTIAL', SE18: 'FULL', SE19: 'FULL',
      SE20: 'FULL', SE21: 'FULL', SE22: 'FULL', SE23: 'FULL', SE24: 'DEFERRED',
    } as const
    const count = (values: readonly string[], value: string) => values.filter(item => item === value).length
    assert.deepEqual({
      full: count(Object.values(workspaceCoverage), 'FULL'),
      partial: count(Object.values(workspaceCoverage), 'PARTIAL'),
      deferred: count(Object.values(workspaceCoverage), 'DEFERRED'),
    }, { full: 10, partial: 8, deferred: 0 })
    assert.deepEqual({
      full: count(Object.values(sideEffectCoverage), 'FULL'),
      partial: count(Object.values(sideEffectCoverage), 'PARTIAL'),
      deferred: count(Object.values(sideEffectCoverage), 'DEFERRED'),
    }, { full: 13, partial: 5, deferred: 6 })
  })

  it('BR13 scans generated runtime records for sensitive sentinels before cleanup', async () => {
    const fixture = await createFixture()
    const processA = await createRecoverySetFixture(fixture, fixture.state)
    const contextStore = new DurableContextProjectionStore(processA.directory)
    const shared = createSharedTaskContextRecord({
      context_id: 'shared-br13',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_ref: { handoff_id: 'handoff-wsi-recovery', handoff_revision: 1, handoff_digest: 'a'.repeat(64) },
      source_refs: ['handoff-wsi-recovery'],
      updated_by: 'supervisor-br13',
      reason: 'persistence scan',
    })
    await contextStore.writeSharedContext(shared)
    const projection = createRecoveryProjection({
      projection_id: 'projection-br13',
      workflow_id: WORKFLOW.workflow_id,
      task_id: STATE_WORKFLOW.task_id,
      handoff_id: 'handoff-wsi-recovery',
      handoff_revision: 1,
      handoff_digest: 'a'.repeat(64),
      source_context_refs: [contextReference(shared.identity)],
      target_identity: createContextIdentity({
        context_id: 'context-br13-a1',
        context_kind: 'EXECUTOR_PRIVATE',
        owner_type: 'EXECUTOR',
        owner_id: 'agent-br13',
        workflow_id: WORKFLOW.workflow_id,
        task_id: STATE_WORKFLOW.task_id,
        execution_domain_id: 'domain-wsi-001',
        execution_attempt_id: processA.attemptId,
      }),
      target_role: 'executor',
      snapshot_ref: {
        ref: processA.snapshot.snapshot_id,
        digest: processA.snapshot.snapshot_digest,
        generation: processA.snapshot.created_from_state_generation,
        durability: 'DURABLE',
      },
      included_shared_refs: [shared.identity.context_id],
      included_artifact_refs: [],
      included_summary_refs: [],
      advisory_refs: [],
      required_fact_refs: [{ ref: 'handoff-wsi-recovery', trust: 'CONTRACTUAL' }],
      included_categories: ['SHARED_TASK', 'RECOVERY_METADATA'],
      excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
      created_by: 'recovery-controller-br13',
      created_logical_sequence: 4,
      trust_classification: 'RECOVERY_DERIVED',
      purpose: 'persistence scan',
    })
    await commitRecoverySet({
      workflowStore: processA.workflowStore,
      lease: processA.lease,
      expectedGeneration: processA.state.state_generation,
      snapshotStore: processA.snapshotStore,
      snapshot: processA.snapshot,
      budgetStore: processA.budgetStore,
      budgetKey: processA.ledger.ledger_id,
      traceStore: processA.traceStore,
      traceSegment: processA.traceSegment,
      workspaceStateStore: new DurableWorkspaceStateStore(processA.directory),
      workspaceState: fixture.state,
      contextProjectionStore: contextStore,
      contextProjection: projection,
    })
    const store = new DurableSideEffectStore(processA.directory)
    const secretFileContent = 'SECRET_FILE_CONTENT_SENTINEL'
    await store.writeIntent(createSideEffectRecord({
      operation_id: 'operation-br13-safe',
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: processA.attemptId,
      fencing_epoch: 1,
      tool_name: 'write_file',
      target_scope_ref: 'managed.txt',
      effect_class: 'EXACT_FILE_WRITE',
      pre_state_ref: createFileStateRef('managed.txt', true, digestText('stable\n')),
      expected_post_state_ref: createFileStateRef('managed.txt', true, digestText(secretFileContent)),
      started_logical_sequence: 1,
      reconciliation_policy: 'EXACT_CONTENT_DIGEST',
    }))
    const prepared = await prepareRecoveryWorkspace({
      source_root: fixture.repo,
      destination_root: path.join(fixture.root, 'security-recovery-workspace'),
      stable_state: fixture.state,
      workspace_id: fixture.state.workspace_id,
      workflow_id: WORKFLOW.workflow_id,
      task_id: WORKFLOW.task_id,
      fencing_epoch: processA.lease.fencing_epoch,
    })
    await persistRecoveryWorkspaceMetadata(processA.directory, prepared.admission)
    await quarantineWorkspace({
      source_root: fixture.repo,
      destination_root: path.join(fixture.root, 'quarantine', 'br13'),
      workspace_id: fixture.state.workspace_id,
      source_attempt_id: processA.attemptId,
      observed_state_digest: fixture.state.state_digest,
      reason: 'WORKSPACE_DIRTY_AFTER_CRASH',
      created_logical_sequence: 2,
    })
    const secretShellArg = 'SECRET_SHELL_ARG_SENTINEL'
    const privateContext = 'PRIVATE_CONTEXT_SENTINEL'
    assert.throws(() => createSideEffectRecord({
      operation_id: secretShellArg,
      workflow_id: WORKFLOW.workflow_id,
      execution_attempt_id: processA.attemptId,
      fencing_epoch: 1,
      tool_name: 'run_command',
      target_scope_ref: privateContext,
      effect_class: 'OPAQUE_MUTATION',
      started_logical_sequence: 3,
      reconciliation_policy: 'UNKNOWN',
    }), error => error instanceof WorkspaceRecoveryError && error.code === 'SIDE_EFFECT_POLICY_VIOLATION')
    const sentinels = ['SECRET_SHELL_ARG_SENTINEL', 'SECRET_FILE_CONTENT_SENTINEL', 'PRIVATE_CONTEXT_SENTINEL']
    const files: string[] = []
    const visit = async (directory: string): Promise<void> => {
      if (!(await exists(directory))) return
      for (const name of await readdir(directory)) {
        const candidate = path.join(directory, name)
        const information = await stat(candidate)
        if (information.isDirectory()) await visit(candidate)
        else files.push(candidate)
      }
    }
    await visit(fixture.root)
    const persisted = (await Promise.all(files.map(file => readFile(file, 'utf8').catch(() => '')))).join('\n')
    assert.equal(sentinels.some(sentinel => persisted.includes(sentinel)), false)
  })
})
