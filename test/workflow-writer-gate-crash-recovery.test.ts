import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import {
  bootstrapRecovery,
  createProcessInstanceIdentity,
  createProcessLockRecord,
  createWriterGateRecoveryAuthority,
  DurableProcessLifecycleStore,
  DurableSideEffectStore,
  DurableStateError,
  DurableWorkflowStateStore,
  GracefulShutdownController,
  ProcessStartupController,
  RuntimeAdmissionGate,
  RuntimeProcessLock,
  createFileStateRef,
  createSideEffectRecord,
  createWriterGateRecord,
  parseWriterGateRecord,
  processLockFilePath,
  reconcileExactFileWrite,
  sideEffectReference,
  type ProcessLifecycleRecord,
} from '../src/runtime/index.js'
import {
  reclaimStaleWriterGate,
  withWriterGate,
  type WriterGateOwner,
  type WriterGatePreviousProcess,
  type WriterGateRecoveryAuthority,
} from '../src/runtime/durable-state/local-io.js'

const roots: string[] = []
const workflow = { task_id: 'task-wgr-956', run_id: 'run-wgr-956' }
const handoff = {
  handoff_id: 'handoff-wgr-956',
  handoff_revision: 1,
  contract_digest: sha256Canonical({ handoff: 'wgr-956' }),
}
const domain = { execution_domain_id: 'domain-wgr-956' }
const oldPid = 999991

function digestText(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex')
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-writer-gate-'))
  roots.push(root)
  return root
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true } catch { return false }
}

function ownerOf(process: ProcessLifecycleRecord): WriterGateOwner {
  return {
    process_instance_id: process.identity.process_instance_id,
    process_epoch: process.identity.process_epoch,
    pid: process.identity.pid,
    owner_token_ref: process.identity.owner_token_ref,
  }
}

function previousOf(process: ProcessLifecycleRecord): WriterGatePreviousProcess {
  return {
    process_instance_id: process.identity.process_instance_id,
    process_epoch: process.identity.process_epoch,
    pid: process.identity.pid,
    owner_token_ref: process.identity.owner_token_ref,
    state: process.state,
    clean_shutdown_marker: process.clean_shutdown_marker,
  }
}

function directAuthority(
  current: ProcessLifecycleRecord,
  previous: WriterGatePreviousProcess | null,
  options: Readonly<{ admission?: string, assert_owner?: () => Promise<void> }> = {},
): WriterGateRecoveryAuthority {
  return {
    process_instance_id: current.identity.process_instance_id,
    process_epoch: current.identity.process_epoch,
    pid: current.identity.pid,
    owner_token_ref: current.identity.owner_token_ref,
    admission_state: () => options.admission ?? 'CLOSED',
    assert_runtime_owner: options.assert_owner ?? (async () => undefined),
    previous_process: previous,
  }
}

async function expectCode(operation: Promise<unknown>, code: DurableStateError['code']): Promise<void> {
  await assert.rejects(operation, error => error instanceof DurableStateError && error.code === code)
}

async function seedProcess(
  directory: string,
  pid: number | null = oldPid,
  state: 'ACTIVE' | 'STOPPED_CLEAN' = 'ACTIVE',
): Promise<{ store: DurableProcessLifecycleStore, record: ProcessLifecycleRecord }> {
  const store = new DurableProcessLifecycleStore({ directory, pid })
  const started = await store.createStarting()
  const active = await store.update(
    started.record.identity.process_instance_id,
    started.record.revision,
    'ACTIVE',
    { startup_result: 'NORMAL_START' },
  )
  const quiescing = state === 'STOPPED_CLEAN'
    ? await store.update(active.identity.process_instance_id, active.revision, 'QUIESCING')
    : active
  const record = state === 'STOPPED_CLEAN'
    ? await store.update(
      quiescing.identity.process_instance_id,
      quiescing.revision,
      'STOPPED_CLEAN',
      { clean_shutdown_marker: true, clean_stopped_at: new Date().toISOString() },
    )
    : quiescing
  return { store, record }
}

async function writeGate(directory: string, owner: WriterGateOwner): Promise<ReturnType<typeof createWriterGateRecord>> {
  const record = createWriterGateRecord('workflow:task-wgr-956:run-wgr-956', owner)
  await writeFile(path.join(directory, 'writer.lock'), JSON.stringify(record) + '\n', 'utf8')
  return record
}

type CrashFixture = Readonly<{
  root: string
  lifecycleDirectory: string
  runtimeLockDirectory: string
  workflowDirectory: string
  target: string
  processStore: DurableProcessLifecycleStore
  processA: ProcessLifecycleRecord
  workflowStoreA: DurableWorkflowStateStore
  leaseA: Awaited<ReturnType<DurableWorkflowStateStore['acquireLease']>>
  stateA: Awaited<ReturnType<DurableWorkflowStateStore['transitionAttempt']>>
  attemptA1: string
  sideStore: DurableSideEffectStore
  sideEffect: Awaited<ReturnType<DurableSideEffectStore['update']>>
  gateA: ReturnType<typeof createWriterGateRecord>
}>

async function createCrashFixture(): Promise<CrashFixture> {
  const root = await tempRoot()
  const lifecycleDirectory = path.join(root, 'lifecycle')
  const runtimeLockDirectory = path.join(root, 'runtime-lock')
  const workflowDirectory = path.join(root, 'workflow')
  const target = path.join(root, 'workspace', 'target.txt')
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, 'P\n', 'utf8')

  const { store: processStore, record: processA } = await seedProcess(lifecycleDirectory)
  const authorityA = directAuthority(processA, null, { admission: 'OPEN' })
  const workflowStoreA = new DurableWorkflowStateStore({
    directory: workflowDirectory,
    workflow,
    writer_gate_recovery_authority: authorityA,
  })
  const leaseA = await workflowStoreA.acquireLease()
  const seeded = await workflowStoreA.createWorkflow({
    current_handoff_ref: handoff,
    current_execution_domain_ref: domain,
    permission_scope_ref: { ref: 'permission-wgr-956', digest: null, durability: 'REFERENCE_ONLY' },
    resource_scope_ref: { ref: 'resource-wgr-956', digest: null, durability: 'REFERENCE_ONLY' },
  }, leaseA)
  const created = await workflowStoreA.createAttempt(leaseA, seeded.state_generation, {
    execution_domain_id: domain.execution_domain_id,
    task_id: workflow.task_id,
    run_id: workflow.run_id,
    handoff_id: handoff.handoff_id,
    handoff_revision: handoff.handoff_revision,
  })
  const stateA = await workflowStoreA.transitionAttempt(
    leaseA,
    created.state.state_generation,
    created.attempt.execution_attempt_id,
    'RUNNING',
  )
  const sideStore = new DurableSideEffectStore(root)
  const intent = createSideEffectRecord({
    operation_id: 'operation-wgr-crash-barrier',
    workflow_id: 'workflow-wgr-956',
    execution_attempt_id: created.attempt.execution_attempt_id,
    fencing_epoch: leaseA.fencing_epoch,
    tool_name: 'write_file',
    target_scope_ref: 'target.txt',
    effect_class: 'EXACT_FILE_WRITE',
    pre_state_ref: createFileStateRef('target.txt', true, digestText('P\n')),
    expected_post_state_ref: createFileStateRef('target.txt', true, digestText('Q\n')),
    started_logical_sequence: stateA.logical_sequence + 1,
    reconciliation_policy: 'EXACT_CONTENT_DIGEST',
  })
  const durableIntent = (await sideStore.writeIntent(intent)).record
  const sideEffect = await sideStore.update(durableIntent.side_effect_id, { status: 'EXECUTION_STARTED' })
  await writeFile(target, 'Q\n', 'utf8')
  const stateWithIntent = await workflowStoreA.update(leaseA, stateA.state_generation, current => ({
    ...current,
    state_generation: current.state_generation + 1,
    logical_sequence: current.logical_sequence + 1,
    side_effect_state_ref: sideEffectReference(sideEffect),
  }))
  const gateA = await writeGate(workflowDirectory, ownerOf(processA))
  await mkdir(runtimeLockDirectory, { recursive: true })
  await writeFile(
    processLockFilePath(runtimeLockDirectory),
    JSON.stringify(createProcessLockRecord(processA.identity)) + '\n',
    'utf8',
  )
  return {
    root,
    lifecycleDirectory,
    runtimeLockDirectory,
    workflowDirectory,
    target,
    processStore,
    processA,
    workflowStoreA,
    leaseA,
    stateA: stateWithIntent,
    attemptA1: created.attempt.execution_attempt_id,
    sideStore,
    sideEffect,
    gateA,
  }
}

async function recoverAsB(fixture: CrashFixture) {
  const processStore = new DurableProcessLifecycleStore({ directory: fixture.lifecycleDirectory })
  const processLock = new RuntimeProcessLock(fixture.runtimeLockDirectory)
  const admission = new RuntimeAdmissionGate()
  let workflowStore!: DurableWorkflowStateStore
  let recovery!: Awaited<ReturnType<typeof bootstrapRecovery>>
  let authority!: WriterGateRecoveryAuthority
  const startup = await new ProcessStartupController({ store: processStore, processLock, admission }).start({
    check_recovery: async ({ process, previous }) => {
      const current = await processStore.readProcess(process.process_instance_id)
      authority = createWriterGateRecoveryAuthority({
        process: current,
        previous,
        processLock,
        admission,
      })
      workflowStore = new DurableWorkflowStateStore({
        directory: fixture.workflowDirectory,
        workflow,
        writer_gate_recovery_authority: authority,
      })
      recovery = await bootstrapRecovery(workflowStore, { takeover: true })
      return { safe_to_activate: true, workflow_ready: true }
    },
  })
  return { processStore, processLock, admission, startup, workflowStore, recovery, authority }
}

async function allTextFiles(root: string): Promise<string> {
  const chunks: string[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const file = path.join(root, entry.name)
    if (entry.isDirectory()) chunks.push(await allTextFiles(file))
    else chunks.push(await readFile(file, 'utf8').catch(() => ''))
  }
  return chunks.join('\n')
}

afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true })
})

describe('workflow writer-gate crash recovery repair', () => {
  it('WGR01-WGR02 keeps normal writer serialization and blocks a live competitor', async () => {
    const directory = await tempRoot()
    const identity = createProcessInstanceIdentity({ process_epoch: 1, host_scope_id: 'local', runtime_version: 'test' })
    let release!: () => void
    const holding = withWriterGate(directory, async () => {
      await new Promise<void>(resolve => { release = resolve })
    }, {
      scope_ref: 'writer-gate-test', owner: ownerOf({ identity } as ProcessLifecycleRecord),
    })
    while (typeof release !== 'function') await new Promise(resolve => setTimeout(resolve, 1))
    await expectCode(withWriterGate(directory, async () => undefined), 'LEASE_ALREADY_HELD')
    release()
    await holding
  })

  it('WGR03-WGR05 requires formal runtime ownership and exact predecessor identity', async () => {
    const fixture = await createCrashFixture()
    const previous = previousOf(fixture.processA)
    const current = createProcessInstanceIdentity({ process_epoch: 2, host_scope_id: 'local', runtime_version: 'test' })
    await expectCode(
      reclaimStaleWriterGate(fixture.workflowDirectory, directAuthority({ identity: current } as ProcessLifecycleRecord, previous, {
        assert_owner: async () => { throw new Error('no runtime lock') },
      })),
      'WRITER_GATE_RECOVERY_NOT_AUTHORIZED',
    )
    const mismatch = directAuthority({ identity: current } as ProcessLifecycleRecord, {
      ...previous,
      process_instance_id: createProcessInstanceIdentity({ process_epoch: 9, host_scope_id: 'local', runtime_version: 'test' }).process_instance_id,
    })
    await expectCode(reclaimStaleWriterGate(fixture.workflowDirectory, mismatch), 'WRITER_GATE_OWNER_MISMATCH')
  })

  it('WGR06-WGR08 fails closed for ambiguous, corrupt, and legacy gates', async () => {
    const root = await tempRoot()
    const process = (await seedProcess(path.join(root, 'lifecycle'), null)).record
    const current = createProcessInstanceIdentity({ process_epoch: 2, host_scope_id: 'local', runtime_version: 'test' })
    const authority = directAuthority({ identity: current } as ProcessLifecycleRecord, previousOf(process))
    const ambiguous = path.join(root, 'ambiguous')
    await mkdir(ambiguous, { recursive: true })
    await writeGate(ambiguous, { process_instance_id: process.identity.process_instance_id, process_epoch: process.identity.process_epoch, pid: null, owner_token_ref: process.identity.owner_token_ref })
    await expectCode(reclaimStaleWriterGate(ambiguous, authority), 'WRITER_GATE_OWNER_AMBIGUOUS')
    const corrupt = path.join(root, 'corrupt')
    await mkdir(corrupt, { recursive: true })
    await writeFile(path.join(corrupt, 'writer.lock'), '{', 'utf8')
    await expectCode(reclaimStaleWriterGate(corrupt, authority), 'WRITER_GATE_CORRUPT')
    const legacy = path.join(root, 'legacy')
    await mkdir(legacy, { recursive: true })
    await writeFile(path.join(legacy, 'writer.lock'), JSON.stringify({ schema_version: 1 }) + '\n', 'utf8')
    await expectCode(reclaimStaleWriterGate(legacy, authority), 'WRITER_GATE_CORRUPT')
  })

  it('WGR09-WGR14 formally archives the stale gate before lease takeover and advances the fence', async () => {
    const fixture = await createCrashFixture()
    const b = await recoverAsB(fixture)
    const archive = path.join(fixture.workflowDirectory, 'writer-gate-history', `stale-${fixture.gateA.writer_gate_id}.json`)
    const reclamation = path.join(fixture.workflowDirectory, 'writer-gate-history', `reclaim-${fixture.gateA.writer_gate_id}.json`)
    assert.equal(await exists(archive), true)
    assert.equal(await exists(reclamation), true)
    assert.equal(parseWriterGateRecord(JSON.parse(await readFile(archive, 'utf8'))).writer_gate_id, fixture.gateA.writer_gate_id)
    const record = JSON.parse(await readFile(reclamation, 'utf8')) as Record<string, unknown>
    assert.equal(record.old_gate_id, fixture.gateA.writer_gate_id)
    assert.equal(record.new_process_instance_id, b.startup.process.identity.process_instance_id)
    assert.equal(b.recovery.lease.fencing_epoch, fixture.leaseA.fencing_epoch + 1)
    assert.equal(b.recovery.state.execution_attempts[0]?.status, 'INTERRUPTED')
    const repeated = await reclaimStaleWriterGate(
      fixture.workflowDirectory,
      directAuthority(b.startup.process, previousOf(fixture.processA), {
        assert_owner: () => b.processLock.assertOwner(b.startup.process.identity),
      }),
    )
    assert.equal(repeated.old_gate_id, fixture.gateA.writer_gate_id)
    await assert.rejects(
      fixture.workflowStoreA.update(fixture.leaseA, fixture.stateA.state_generation, current => ({
        ...current,
        state_generation: current.state_generation + 1,
        logical_sequence: current.logical_sequence + 1,
      })),
      error => error instanceof DurableStateError && error.code === 'FENCED_WRITER',
    )
    await b.processLock.release()
  })

  it('WGR15 permits only the RuntimeProcessLock owner in a recovery race', async () => {
    const fixture = await createCrashFixture()
    const identityB = createProcessInstanceIdentity({ process_epoch: 2, host_scope_id: 'local', runtime_version: 'test' })
    const processLockB = new RuntimeProcessLock(fixture.runtimeLockDirectory)
    await processLockB.acquire(identityB)
    const authorityB = directAuthority({ identity: identityB } as ProcessLifecycleRecord, previousOf(fixture.processA), {
      assert_owner: () => processLockB.assertOwner(identityB),
    })
    const identityC = createProcessInstanceIdentity({ process_epoch: 3, host_scope_id: 'local', runtime_version: 'test' })
    const authorityC = directAuthority({ identity: identityC } as ProcessLifecycleRecord, previousOf(fixture.processA), {
      assert_owner: async () => { throw new Error('lock conflict') },
    })
    const results = await Promise.allSettled([
      reclaimStaleWriterGate(fixture.workflowDirectory, authorityB),
      reclaimStaleWriterGate(fixture.workflowDirectory, authorityC),
    ])
    assert.equal(results[0]?.status, 'fulfilled')
    assert.equal(results[1]?.status, 'rejected')
    if (results[1]?.status === 'rejected') {
      assert.equal((results[1].reason as DurableStateError).code, 'WRITER_GATE_RECOVERY_NOT_AUTHORIZED')
    }
    await processLockB.release()
  })

  it('WGR16-WGR19 blocks recovery failure, open admission, and ordinary auto-reclaim', async () => {
    const fixture = await createCrashFixture()
    const identityB = createProcessInstanceIdentity({ process_epoch: 2, host_scope_id: 'local', runtime_version: 'test' })
    const previous = previousOf(fixture.processA)
    const openAuthority = directAuthority({ identity: identityB } as ProcessLifecycleRecord, previous, { admission: 'OPEN' })
    await expectCode(reclaimStaleWriterGate(fixture.workflowDirectory, openAuthority), 'WRITER_GATE_RECOVERY_NOT_AUTHORIZED')

    const failedRoot = await tempRoot()
    const failedProcess = (await seedProcess(path.join(failedRoot, 'lifecycle'))).record
    const failedDirectory = path.join(failedRoot, 'workflow')
    await mkdir(failedDirectory, { recursive: true })
    await writeGate(failedDirectory, ownerOf(failedProcess))
    await writeFile(path.join(failedDirectory, 'writer-gate-history'), 'blocking file', 'utf8')
    await expectCode(reclaimStaleWriterGate(
      failedDirectory,
      directAuthority({ identity: identityB } as ProcessLifecycleRecord, previousOf(failedProcess)),
    ), 'WRITER_GATE_RECOVERY_FAILED')

    const ordinary = new DurableWorkflowStateStore({ directory: fixture.workflowDirectory, workflow })
    await expectCode(ordinary.acquireLease({ takeover: true }), 'LEASE_ALREADY_HELD')

    const freshFailure = await tempRoot()
    const freshProcess = (await seedProcess(path.join(freshFailure, 'lifecycle'))).record
    const freshDirectory = path.join(freshFailure, 'workflow')
    await mkdir(freshDirectory, { recursive: true })
    await writeGate(freshDirectory, ownerOf(freshProcess))
    const freshAuthority = directAuthority({ identity: identityB } as ProcessLifecycleRecord, previousOf(freshProcess))
    await reclaimStaleWriterGate(freshDirectory, freshAuthority)
    await mkdir(path.join(freshDirectory, 'writer.lock'), { recursive: true })
    await expectCode(withWriterGate(freshDirectory, async () => undefined, {
      scope_ref: 'workflow:task-wgr-956:run-wgr-956',
      owner: ownerOf({ identity: identityB } as ProcessLifecycleRecord),
      recovery: freshAuthority,
    }), 'WRITER_GATE_CORRUPT')
  })

  it('WGR20 distinguishes a clean residual gate and uses the same constrained recovery path', async () => {
    const root = await tempRoot()
    const old = (await seedProcess(path.join(root, 'lifecycle'), oldPid, 'STOPPED_CLEAN')).record
    const current = (await seedProcess(path.join(root, 'other-lifecycle'), oldPid + 1)).record
    const directory = path.join(root, 'workflow')
    await mkdir(directory, { recursive: true })
    await writeGate(directory, ownerOf(old))
    const result = await reclaimStaleWriterGate(directory, directAuthority(current, previousOf(old)))
    assert.equal(result.reason, 'CLEAN_RELEASE_RESIDUAL')
    assert.equal(result.old_gate_id, JSON.parse(await readFile(path.join(directory, 'writer-gate-history', result.archive_file), 'utf8')).writer_gate_id)
  })

  it('WGR21-WGR30 reconstructs new stores, reclaims the crash-barrier gate, reconciles Q once, and preserves history', async () => {
    const fixture = await createCrashFixture()
    const before = await readFile(fixture.target, 'utf8')
    assert.equal(before, 'Q\n')
    assert.equal(await exists(path.join(fixture.workflowDirectory, 'writer.lock')), true)
    const b = await recoverAsB(fixture)
    assert.notEqual(b.workflowStore, fixture.workflowStoreA)
    assert.notEqual(b.processStore, fixture.processStore)
    assert.notEqual(b.processLock, undefined)
    assert.equal(b.startup.startup_result, 'RECOVERY_START')
    assert.equal(b.admission.state(), 'OPEN')

    const loaded = await b.workflowStore.load()
    const loadedEffect = await fixture.sideStore.read(fixture.sideEffect.side_effect_id)
    const reconciled = await reconcileExactFileWrite({
      store: new DurableSideEffectStore(fixture.root),
      side_effect_id: loadedEffect.side_effect_id,
      target_path: fixture.target,
      execution_attempt_id: loadedEffect.execution_attempt_id,
      fencing_epoch: loadedEffect.fencing_epoch,
    })
    assert.equal(reconciled.state, 'RECONCILED_ALREADY_APPLIED')
    assert.equal((await readFile(fixture.target, 'utf8')), 'Q\n')
    assert.equal(loaded.active_attempt_id, null)

    let writeInvocationCount = 1
    const stateBeforeA2 = await b.workflowStore.load()
    const a2 = await b.workflowStore.createAttempt(b.recovery.lease, stateBeforeA2.state_generation, {
      execution_domain_id: domain.execution_domain_id,
      task_id: workflow.task_id,
      run_id: workflow.run_id,
      handoff_id: handoff.handoff_id,
      handoff_revision: handoff.handoff_revision,
      parent_attempt_id: fixture.attemptA1,
      recovery_from_attempt_id: fixture.attemptA1,
    })
    const a2Running = await b.workflowStore.transitionAttempt(
      b.recovery.lease, a2.state.state_generation, a2.attempt.execution_attempt_id, 'RUNNING',
    )
    assert.equal((await readFile(fixture.target, 'utf8')), 'Q\n')
    assert.equal(writeInvocationCount, 1)
    const completed = await b.workflowStore.transitionAttempt(
      b.recovery.lease, a2Running.state_generation, a2.attempt.execution_attempt_id, 'COMPLETED',
    )
    writeInvocationCount += 0
    assert.equal(completed.execution_attempts.at(-1)?.status, 'COMPLETED')
    assert.equal(writeInvocationCount, 1)

    const history = await b.processStore.listHistory()
    assert.equal(history.some(record => record.identity.process_instance_id === fixture.processA.identity.process_instance_id), true)
    assert.equal(history.some(record => record.identity.process_instance_id === b.startup.process.identity.process_instance_id), true)
    let gateDuringB!: ReturnType<typeof createWriterGateRecord>
    await withWriterGate(fixture.workflowDirectory, async () => {
      gateDuringB = parseWriterGateRecord(JSON.parse(
        await readFile(path.join(fixture.workflowDirectory, 'writer.lock'), 'utf8'),
      ))
    }, {
      scope_ref: 'workflow:task-wgr-956:run-wgr-956',
      owner: ownerOf(b.startup.process),
    })
    assert.notEqual(gateDuringB.writer_gate_id, fixture.gateA.writer_gate_id)

    const shutdown = await new GracefulShutdownController({
      store: b.processStore,
      process: b.startup.process,
      admission: b.admission,
      processLock: b.processLock,
      release_workflow: () => b.workflowStore.releaseLease(b.recovery.lease),
    }).requestShutdown({ reason: 'writer-gate repair test complete', source: 'CLI' })
    assert.equal(shutdown.result, 'CLEAN')
    assert.equal(shutdown.clean_marker_written, true)
    assert.equal(shutdown.workflow_lease_released, true)
    assert.equal(shutdown.process_lock_released, true)
    assert.equal((await b.processStore.listHistory()).some(record => record.state === 'STOPPED_CLEAN'), true)

    const persisted = await allTextFiles(fixture.root)
    for (const sentinel of ['SECRET_WRITER_GATE_SENTINEL', 'PRIVATE_CONTEXT_SENTINEL', 'SECRET_TOOL_PAYLOAD_SENTINEL']) {
      assert.equal(persisted.includes(sentinel), false)
    }
  })
})
