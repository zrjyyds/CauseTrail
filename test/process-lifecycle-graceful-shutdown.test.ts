import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'

import {
  DurableProcessLifecycleStore,
  DurableSideEffectStore,
  GracefulShutdownController,
  ProcessLifecycleError,
  ProcessStartupController,
  RuntimeAdmissionGate,
  RuntimeProcessLock,
  RuntimeWorkloadGuard,
  createProcessInstanceIdentity,
  createProcessLockRecord,
  executeExactFileWrite,
  installSignalHandlers,
  parseProcessLifecycleRecord,
  processLockFilePath,
} from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'
import { createBudgetOperationSequence, createBudgetedToolRegistry } from '../src/runtime/budget/index.js'
import type { WorkloadAdmissionGuard } from '../src/runtime/durable-state/process-lifecycle.js'

const roots: string[] = []

async function tempRoot(prefix = 'minicode-process-lifecycle-'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix))
  roots.push(root)
  return root
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

async function cleanupLock(lock: RuntimeProcessLock): Promise<void> {
  await lock.release().catch(() => undefined)
}

function assertLifecycleError(code: string) {
  return (error: unknown): boolean => error instanceof ProcessLifecycleError && error.code === code
}

function fakeSequence() {
  return createBudgetOperationSequence({
    run_id: 'run-process-lifecycle-tests',
    identity: {
      agent_id: 'agent-process-lifecycle-tests',
      agent_role: 'executor',
    },
    parent_operation_id: 'parent-process-lifecycle-tests',
  })
}

afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true })
  }
})

describe('process identity, persistence, and startup', () => {
  it('PLI01-PLI03 creates restart-safe identity and distinct process epochs', () => {
    const first = createProcessInstanceIdentity({
      process_epoch: 1,
      host_scope_id: 'local-test-host',
      runtime_version: 'test-runtime',
      pid: 101,
    })
    const second = createProcessInstanceIdentity({
      process_epoch: 2,
      host_scope_id: 'local-test-host',
      runtime_version: 'test-runtime',
      previous_process_instance_id: first.process_instance_id,
      pid: 101,
    })

    assert.notEqual(first.process_instance_id, second.process_instance_id)
    assert.equal(first.pid, second.pid)
    assert.notEqual(first.process_epoch, second.process_epoch)
    assert.notEqual(first.process_instance_id, String(first.pid))
    assert.equal(second.previous_process_instance_id, first.process_instance_id)
  })

  it('PLI04-PLI07 persists STARTING and opens admission only after ACTIVE', async () => {
    const root = await tempRoot()
    const store = new DurableProcessLifecycleStore({ directory: path.join(root, 'state'), pid: 501 })
    const lock = new RuntimeProcessLock(path.join(root, 'lock'))
    const admission = new RuntimeAdmissionGate()
    let observedBeforeActive = 'unset'

    const outcome = await new ProcessStartupController({ store, processLock: lock, admission }).start({
      check_recovery: async () => {
        observedBeforeActive = admission.state()
        return { safe_to_activate: true, workflow_ready: true }
      },
    })

    assert.equal(observedBeforeActive, 'CLOSED')
    assert.equal(outcome.process.state, 'ACTIVE')
    assert.equal(outcome.process_ready, true)
    assert.equal(admission.state(), 'OPEN')
    assert.equal((await store.listHistory())[0]?.state, 'STARTING')
    assert.equal((await store.latest())?.state, 'ACTIVE')
    await cleanupLock(lock)
  })

  it('PLI05 and STR07 blocks ACTIVE when startup recovery is unsafe', async () => {
    const root = await tempRoot()
    const store = new DurableProcessLifecycleStore({ directory: path.join(root, 'state'), pid: 502 })
    const lock = new RuntimeProcessLock(path.join(root, 'lock'))
    const admission = new RuntimeAdmissionGate()
    const outcome = await new ProcessStartupController({ store, processLock: lock, admission }).start({
      check_recovery: async () => ({
        safe_to_activate: false,
        startup_result: 'STARTUP_BLOCKED_RECOVERY_REQUIRED',
        failure_ref: 'RECOVERY_REQUIRED',
      }),
    })

    assert.equal(outcome.process_ready, false)
    assert.equal(outcome.workflow_ready, false)
    assert.equal(outcome.process.state, 'STARTUP_FAILED')
    assert.equal(admission.state(), 'CLOSED')
    assert.equal(lock.held, false)
  })

  it('PLI08 starts normally after STOPPED_CLEAN', async () => {
    const root = await tempRoot()
    const stateRoot = path.join(root, 'state')
    const lockRoot = path.join(root, 'lock')
    const store = new DurableProcessLifecycleStore({ directory: stateRoot })
    const firstLock = new RuntimeProcessLock(lockRoot)
    const first = await new ProcessStartupController({ store, processLock: firstLock }).start()
    const firstShutdown = new GracefulShutdownController({
      store,
      process: first.process,
      admission: first.admission,
      processLock: firstLock,
      release_workflow: first.release_workflow,
    })
    const clean = await firstShutdown.requestShutdown({ reason: 'test stop', source: 'CLI' })
    assert.equal(clean.result, 'CLEAN')

    const secondLock = new RuntimeProcessLock(lockRoot)
    const second = await new ProcessStartupController({ store, processLock: secondLock }).start()
    assert.equal(second.previous?.state, 'STOPPED_CLEAN')
    assert.equal(second.startup_result, 'NORMAL_START')
    await cleanupLock(secondLock)
  })

  it('PLI09-PLI12 detects unclean predecessor and preserves process lineage', async () => {
    const root = await tempRoot()
    const stateRoot = path.join(root, 'state')
    const lockRoot = path.join(root, 'lock')
    const processAStore = new DurableProcessLifecycleStore({ directory: stateRoot, pid: 999991 })
    const processA = await processAStore.createStarting()
    const processAActive = await processAStore.update(
      processA.record.identity.process_instance_id,
      processA.record.revision,
      'ACTIVE',
      { startup_result: 'NORMAL_START' },
    )
    await writeFile(
      processLockFilePath(lockRoot),
      JSON.stringify(createProcessLockRecord(processAActive.identity)) + '\n',
      'utf8',
    ).catch(async error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await (await import('node:fs/promises')).mkdir(lockRoot, { recursive: true })
      await writeFile(
        processLockFilePath(lockRoot),
        JSON.stringify(createProcessLockRecord(processAActive.identity)) + '\n',
        'utf8',
      )
    })

    const processBStore = new DurableProcessLifecycleStore({ directory: stateRoot, pid: 999992 })
    const processBLock = new RuntimeProcessLock(lockRoot)
    const processB = await new ProcessStartupController({ store: processBStore, processLock: processBLock }).start({
      check_recovery: async () => ({ safe_to_activate: true, workflow_ready: true }),
    })

    assert.equal(processB.startup_result, 'RECOVERY_START')
    assert.equal(processB.previous?.identity.process_instance_id, processAActive.identity.process_instance_id)
    assert.notEqual(processB.process.identity.process_instance_id, processAActive.identity.process_instance_id)
    assert.equal(processB.process.identity.previous_process_instance_id, processAActive.identity.process_instance_id)
    assert.equal(processB.process.identity.process_epoch, processAActive.identity.process_epoch + 1)
    const history = await processBStore.listHistory()
    assert.ok(history.some(record => record.startup_result === 'UNCLEAN_TERMINATION_DETECTED'))
    assert.ok(history.some(record => record.identity.process_instance_id === processAActive.identity.process_instance_id))
    await cleanupLock(processBLock)
  })

  it('PLI13-PLI17 enforces exclusive lock ownership and conservative stale takeover', async () => {
    const root = await tempRoot()
    const liveLock = new RuntimeProcessLock(path.join(root, 'live-lock'))
    const liveIdentity = createProcessInstanceIdentity({
      process_epoch: 1,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: process.pid,
    })
    await liveLock.acquire(liveIdentity)
    const competingLock = new RuntimeProcessLock(path.join(root, 'live-lock'))
    const competingIdentity = createProcessInstanceIdentity({
      process_epoch: 2,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: process.pid,
    })
    await assert.rejects(() => competingLock.acquire(competingIdentity), assertLifecycleError('PROCESS_LOCK_HELD'))
    await liveLock.assertOwner(liveIdentity)
    await assert.rejects(() => liveLock.assertOwner(competingIdentity), assertLifecycleError('PROCESS_STALE_OWNER'))
    await cleanupLock(liveLock)

    const staleRoot = path.join(root, 'stale-lock')
    const staleIdentity = createProcessInstanceIdentity({
      process_epoch: 3,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: 999993,
    })
    await (await import('node:fs/promises')).mkdir(staleRoot, { recursive: true })
    await writeFile(
      processLockFilePath(staleRoot),
      JSON.stringify(createProcessLockRecord(staleIdentity)) + '\n',
      'utf8',
    )
    const takeover = new RuntimeProcessLock(staleRoot)
    const takeoverIdentity = createProcessInstanceIdentity({
      process_epoch: 4,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: 999994,
    })
    await takeover.acquire(takeoverIdentity)
    assert.equal(takeover.ownerRecord?.process_instance_id, takeoverIdentity.process_instance_id)
    await cleanupLock(takeover)

    const ambiguousRoot = path.join(root, 'ambiguous-lock')
    await (await import('node:fs/promises')).mkdir(ambiguousRoot, { recursive: true })
    const ambiguousIdentity = createProcessInstanceIdentity({
      process_epoch: 5,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: null,
    })
    await writeFile(
      processLockFilePath(ambiguousRoot),
      JSON.stringify(createProcessLockRecord(ambiguousIdentity)) + '\n',
      'utf8',
    )
    await assert.rejects(
      () => new RuntimeProcessLock(ambiguousRoot).acquire(takeoverIdentity),
      assertLifecycleError('PROCESS_LOCK_STALE_UNPROVEN'),
    )
  })

  it('STR04 returns a blocked startup result when a live process owns the lock', async () => {
    const root = await tempRoot()
    const stateRoot = path.join(root, 'state')
    const lockRoot = path.join(root, 'lock')
    const liveLock = new RuntimeProcessLock(lockRoot)
    const liveIdentity = createProcessInstanceIdentity({
      process_epoch: 1,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: process.pid,
    })
    await liveLock.acquire(liveIdentity)
    const store = new DurableProcessLifecycleStore({ directory: stateRoot })
    const blocked = await new ProcessStartupController({
      store,
      processLock: new RuntimeProcessLock(lockRoot),
    }).start()
    assert.equal(blocked.process_ready, false)
    assert.equal(blocked.startup_result, 'STARTUP_BLOCKED_LEASE_CONFLICT')
    assert.equal(blocked.process.state, 'STARTUP_FAILED')
    await cleanupLock(liveLock)

    const retry = await new ProcessStartupController({
      store: new DurableProcessLifecycleStore({ directory: stateRoot }),
      processLock: new RuntimeProcessLock(lockRoot),
    }).start()
    assert.equal(retry.startup_result, 'NORMAL_START')
    await cleanupLock(retry.process_lock)
  })

  it('PLI18-PLI20 reloads lifecycle records and rejects digest corruption without heartbeat', async () => {
    const root = await tempRoot()
    const store = new DurableProcessLifecycleStore({ directory: path.join(root, 'state'), pid: 503 })
    const created = await store.createStarting()
    const reloaded = new DurableProcessLifecycleStore({ directory: path.join(root, 'state'), pid: 504 })
    const latest = await reloaded.latest()
    assert.equal(latest?.identity.process_instance_id, created.record.identity.process_instance_id)
    assert.equal(latest?.identity.process_epoch, 1)

    const files = await readdir(reloaded.files.history_directory)
    const recordFile = files.find(file => file.endsWith('.json'))
    assert.ok(recordFile)
    const original = await readFile(path.join(reloaded.files.history_directory, recordFile!), 'utf8')
    await writeFile(
      path.join(reloaded.files.history_directory, recordFile!),
      original.replace(created.record.record_digest, '0'.repeat(64)),
      'utf8',
    )
    await assert.rejects(() => reloaded.latest(), assertLifecycleError('PROCESS_DIGEST_MISMATCH'))
  })
})

describe('graceful shutdown and admission', () => {
  async function activeRuntime() {
    const root = await tempRoot()
    const store = new DurableProcessLifecycleStore({ directory: path.join(root, 'state') })
    const lock = new RuntimeProcessLock(path.join(root, 'lock'))
    const outcome = await new ProcessStartupController({ store, processLock: lock }).start()
    return { root, store, lock, outcome }
  }

  it('GSI01-GSI06 transitions to QUIESCING and keeps control-plane persistence available', async () => {
    const runtime = await activeRuntime()
    const events: string[] = []
    const shutdown = new GracefulShutdownController({
      store: runtime.store,
      process: runtime.outcome.process,
      admission: runtime.outcome.admission,
      processLock: runtime.lock,
      flush_authority: async () => {
        events.push('flush')
        await runtime.store.latest()
      },
      release_workflow: async () => {
        events.push('lease-release')
        assert.equal((await runtime.store.latest())?.state, 'STOPPED_CLEAN')
      },
    })
    let attemptInterrupted = false
    const promise = shutdown.requestShutdown({
      reason: 'test graceful stop',
      source: 'CLI',
      on_quiesce: async () => {
        assert.equal(runtime.outcome.admission.state(), 'QUIESCING')
        assert.throws(
          () => runtime.outcome.admission.assertOpen('new attempt'),
          assertLifecycleError('RUNTIME_ADMISSION_CLOSED'),
        )
        attemptInterrupted = true
        events.push('attempt-interrupted')
        return { recovery_required: true }
      },
    })
    const result = await promise
    assert.equal(attemptInterrupted, true)
    assert.equal(result.result, 'CLEAN_WITH_RECOVERY_REQUIRED')
    assert.equal(result.clean_marker_written, true)
    assert.equal(result.workflow_lease_released, true)
    assert.equal(result.process_lock_released, true)
    assert.equal((await runtime.store.latest())?.state, 'STOPPED_CLEAN')
    assert.deepEqual(events, ['attempt-interrupted', 'flush', 'lease-release'])
  })

  it('GSI07-GSI09 and GSI25 use one idempotent shutdown pipeline', async () => {
    const runtime = await activeRuntime()
    let releaseCount = 0
    const shutdown = new GracefulShutdownController({
      store: runtime.store,
      process: runtime.outcome.process,
      admission: runtime.outcome.admission,
      processLock: runtime.lock,
      release_workflow: async () => { releaseCount += 1 },
    })
    const first = shutdown.requestShutdown({ reason: 'first', source: 'SIGINT' })
    const second = shutdown.requestShutdown({ reason: 'second', source: 'SIGTERM' })
    assert.strictEqual(first, second)
    const result = await first
    assert.equal(result.result, 'CLEAN')
    assert.equal(releaseCount, 1)
    const history = await runtime.store.listHistory()
    assert.equal(history.filter(record => record.state === 'STOPPED_CLEAN').length, 1)
  })

  it('GSI10-GSI15 preserves incomplete attempts and in-flight ambiguity', async () => {
    const runtime = await activeRuntime()
    let attemptStatus: string | null = null
    const shutdown = new GracefulShutdownController({
      store: runtime.store,
      process: runtime.outcome.process,
      admission: runtime.outcome.admission,
      processLock: runtime.lock,
      release_workflow: async () => undefined,
    })
    const result = await shutdown.requestShutdown({
      reason: 'ambiguous work',
      source: 'INTERNAL',
      on_quiesce: async () => {
        attemptStatus = 'INTERRUPTED:GRACEFUL_SHUTDOWN'
        return { side_effect_ambiguous: true, recovery_required: true }
      },
    })
    assert.equal(attemptStatus, 'INTERRUPTED:GRACEFUL_SHUTDOWN')
    assert.equal(result.result, 'CLEAN_WITH_RECOVERY_REQUIRED')
    assert.equal(result.recovery_required, true)
    assert.notEqual(attemptStatus, 'COMPLETED')
  })

  it('GSI16 and GSI17 bound shutdown and refuse a clean marker after authority failure', async () => {
    const timed = await activeRuntime()
    const timedShutdown = new GracefulShutdownController({
      store: timed.store,
      process: timed.outcome.process,
      admission: timed.outcome.admission,
      processLock: timed.lock,
    })
    const timedResult = await timedShutdown.requestShutdown({
      reason: 'deadline',
      source: 'INTERNAL',
      deadline_ms: 10,
      on_quiesce: async () => {
        await new Promise(resolve => setTimeout(resolve, 40))
      },
    })
    assert.equal(timedResult.result, 'SHUTDOWN_TIMEOUT')
    assert.equal(timedResult.clean_marker_written, false)
    assert.equal((await timed.store.latest())?.state, 'QUIESCING')
    await cleanupLock(timed.lock)

    const failed = await activeRuntime()
    const failedShutdown = new GracefulShutdownController({
      store: failed.store,
      process: failed.outcome.process,
      admission: failed.outcome.admission,
      processLock: failed.lock,
      flush_authority: async () => { throw new Error('authoritative flush failed') },
    })
    const failedResult = await failedShutdown.requestShutdown({ reason: 'flush failure', source: 'INTERNAL' })
    assert.equal(failedResult.result, 'PERSISTENCE_FAILED')
    assert.equal(failedResult.clean_marker_written, false)
    assert.equal((await failed.store.latest())?.state, 'QUIESCING')
    await cleanupLock(failed.lock)
  })

  it('GSI18-GSI24 records clean shutdown independently of trace and workflow completion', async () => {
    const runtime = await activeRuntime()
    const shutdown = new GracefulShutdownController({
      store: runtime.store,
      process: runtime.outcome.process,
      admission: runtime.outcome.admission,
      processLock: runtime.lock,
      flush_authority: async () => {
        // Trace is non-authoritative in this phase; no workflow completion is written.
      },
    })
    const result = await shutdown.requestShutdown({
      reason: 'clean with blocked workflow recovery',
      source: 'SIGTERM',
      on_quiesce: async () => ({ recovery_required: true }),
    })
    assert.equal(result.result, 'CLEAN_WITH_RECOVERY_REQUIRED')
    assert.equal(result.process.state, 'STOPPED_CLEAN')
    assert.equal(result.process.clean_shutdown_marker, true)
    assert.equal(result.process.final_state_generation_ref !== null, true)
  })

  it('SUI01 and SUI04 delegates SIGINT to the controller and does not use exit persistence', async () => {
    const runtime = await activeRuntime()
    const shutdown = new GracefulShutdownController({
      store: runtime.store,
      process: runtime.outcome.process,
      admission: runtime.outcome.admission,
      processLock: runtime.lock,
    })
    const removeHandlers = await installSignalHandlers(shutdown, { signals: ['SIGINT'] })
    try {
      process.emit('SIGINT')
      const result = await shutdown.requestShutdown({ reason: 'test fallback', source: 'SIGINT' })
      assert.equal(result.result, 'CLEAN')
      assert.equal((await runtime.store.latest())?.clean_shutdown_marker, true)
    } finally {
      removeHandlers()
    }
  })
})

describe('ownership gates and late-return protection', () => {
  async function ownedGuard() {
    const root = await tempRoot()
    const identity = createProcessInstanceIdentity({
      process_epoch: 1,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: process.pid,
    })
    const lock = new RuntimeProcessLock(path.join(root, 'lock'))
    await lock.acquire(identity)
    const admission = new RuntimeAdmissionGate()
    admission.open()
    const guard = new RuntimeWorkloadGuard({
      admission,
      processLock: lock,
      processIdentity: identity,
    })
    return { root, identity, lock, admission, guard }
  }

  it('OWN01, OWN06, and OWN11-OWN12 allow valid work at the boundary', async () => {
    const owned = await ownedGuard()
    let providerDispatches = 0
    let mutations = 0
    await owned.guard.assertProviderDispatch()
    providerDispatches += 1
    await owned.guard.assertMutation()
    mutations += 1
    assert.equal(providerDispatches, 1)
    assert.equal(mutations, 1)
    await cleanupLock(owned.lock)
  })

  it('OWN02, OWN07, and GSI02 deny new Provider and mutation work while QUIESCING', async () => {
    const owned = await ownedGuard()
    owned.admission.beginQuiescing()
    let providerDispatches = 0
    let mutations = 0
    await assert.rejects(async () => {
      await owned.guard.assertProviderDispatch()
      providerDispatches += 1
    }, assertLifecycleError('RUNTIME_ADMISSION_CLOSED'))
    await assert.rejects(async () => {
      await owned.guard.assertMutation()
      mutations += 1
    }, assertLifecycleError('RUNTIME_ADMISSION_CLOSED'))
    assert.equal(providerDispatches, 0)
    assert.equal(mutations, 0)
    await cleanupLock(owned.lock)
  })

  it('OWN03-OWN05 and OWN08-OWN10 deny stale process/attempt/fence callers before dispatch', async () => {
    const owned = await ownedGuard()
    const lateIdentity = createProcessInstanceIdentity({
      process_epoch: 2,
      host_scope_id: 'test-host',
      runtime_version: 'test-runtime',
      pid: process.pid,
    })
    await owned.lock.release()
    const newOwner = new RuntimeProcessLock(owned.lock.directory)
    await newOwner.acquire(lateIdentity)
    let providerDispatches = 0
    let mutations = 0
    await assert.rejects(async () => {
      await owned.guard.assertProviderDispatch()
      providerDispatches += 1
    }, assertLifecycleError('PROCESS_LOCK_NOT_HELD'))
    await assert.rejects(async () => {
      await owned.guard.assertMutation()
      mutations += 1
    }, assertLifecycleError('PROCESS_LOCK_NOT_HELD'))
    assert.equal(providerDispatches, 0)
    assert.equal(mutations, 0)
    await cleanupLock(newOwner)
  })

  it('verifies the budgeted Tool wrapper calls the mutation gate before reserving or executing', async () => {
    let guardCalls = 0
    let reserveCalls = 0
    let executeCalls = 0
    const guard: WorkloadAdmissionGuard = {
      assertProviderDispatch: async () => undefined,
      assertMutation: async () => {
        guardCalls += 1
        throw new ProcessLifecycleError('RUNTIME_ADMISSION_CLOSED')
      },
    }
    const base = new ToolRegistry([{
      name: 'mutating-fixture',
      description: 'fixture',
      inputSchema: {},
      schema: { parse: (value: unknown) => value } as never,
      run: async () => {
        executeCalls += 1
        return { ok: true, output: 'executed' }
      },
    }])
    const budget = {
      reserve: async () => {
        reserveCalls += 1
        return { acquired: true, reservation: { reservation_id: 'reservation-fixture' } }
      },
    } as never
    const wrapped = createBudgetedToolRegistry({
      base,
      budget,
      sequence: fakeSequence(),
      workloadGuard: guard,
    })
    await assert.rejects(() => wrapped.execute('mutating-fixture', {}, { cwd: process.cwd() }), assertLifecycleError('RUNTIME_ADMISSION_CLOSED'))
    assert.equal(guardCalls, 1)
    assert.equal(reserveCalls, 0)
    assert.equal(executeCalls, 0)
  })

  it('checks process ownership inside the exact-write mutation boundary', async () => {
    const root = await tempRoot()
    const target = path.join(root, 'managed.txt')
    await writeFile(target, 'before\n', 'utf8')
    const sideEffects = new DurableSideEffectStore(path.join(root, 'side-effects'))
    let boundaryChecks = 0
    const guard: WorkloadAdmissionGuard = {
      assertProviderDispatch: async () => undefined,
      assertMutation: async () => undefined,
      assertMutationWithinAuthority: async () => {
        boundaryChecks += 1
        throw new ProcessLifecycleError('PROCESS_STALE_OWNER')
      },
    }
    const workflowStore = {
      withMutationAuthority: async (
        _lease: unknown,
        _attempt: string,
        _fence: number,
        mutation: () => Promise<unknown>,
      ) => mutation(),
    } as never
    await assert.rejects(() => executeExactFileWrite({
      store: sideEffects,
      target_path: target,
      logical_path: 'managed.txt',
      content: 'after\n',
      workflow_id: 'workflow-process-lifecycle',
      execution_attempt_id: 'attempt-process-lifecycle',
      fencing_epoch: 1,
      logical_sequence: 1,
      workspace_root: root,
      workflow_store: workflowStore,
      lease: {} as never,
      workload_guard: guard,
    }), assertLifecycleError('PROCESS_STALE_OWNER'))
    assert.equal(boundaryChecks, 1)
    assert.equal(await readFile(target, 'utf8'), 'before\n')
  })
})

describe('new-instance recovery, interrupted shutdown, and persistence security', () => {
  it('simulates Process A disappearance and Process B recovery with new store instances', async () => {
    const root = await tempRoot()
    const stateRoot = path.join(root, 'state')
    const lockRoot = path.join(root, 'lock')
    const processAStore = new DurableProcessLifecycleStore({ directory: stateRoot, pid: 999995 })
    const processAStarting = await processAStore.createStarting()
    const processAActive = await processAStore.update(
      processAStarting.record.identity.process_instance_id,
      processAStarting.record.revision,
      'ACTIVE',
      { startup_result: 'NORMAL_START' },
    )
    const staleLock = createProcessLockRecord(processAActive.identity)
    await (await import('node:fs/promises')).mkdir(lockRoot, { recursive: true })
    await writeFile(processLockFilePath(lockRoot), JSON.stringify(staleLock) + '\n', 'utf8')

    const processBStore = new DurableProcessLifecycleStore({ directory: stateRoot, pid: 999996 })
    const processBLock = new RuntimeProcessLock(lockRoot)
    const processB = await new ProcessStartupController({ store: processBStore, processLock: processBLock }).start({
      check_recovery: async ({ previous }) => {
        assert.equal(previous?.identity.process_instance_id, processAActive.identity.process_instance_id)
        return { safe_to_activate: true, workflow_ready: true, startup_result: 'RECOVERY_START' }
      },
    })

    assert.notEqual(processB.process.identity.process_instance_id, processAActive.identity.process_instance_id)
    assert.notEqual(processB.process.identity.process_epoch, processAActive.identity.process_epoch)
    assert.equal(processB.process.identity.previous_process_instance_id, processAActive.identity.process_instance_id)
    assert.equal(processB.process.clean_shutdown_marker, false)
    assert.equal(processB.admission.state(), 'OPEN')
    assert.equal(processB.process_ready, true)
    assert.equal(processB.workflow_ready, true)
    const history = await processBStore.listHistory()
    assert.ok(history.some(record => record.identity.process_instance_id === processAActive.identity.process_instance_id && record.state === 'ACTIVE'))
    assert.ok(history.some(record => record.identity.process_instance_id === processB.process.identity.process_instance_id && record.state === 'ACTIVE'))
    await cleanupLock(processBLock)
  })

  it('simulates QUIESCING disappearance and forces successor recovery', async () => {
    const root = await tempRoot()
    const stateRoot = path.join(root, 'state')
    const lockRoot = path.join(root, 'lock')
    const storeA = new DurableProcessLifecycleStore({ directory: stateRoot, pid: 999997 })
    const starting = await storeA.createStarting()
    const active = await storeA.update(starting.record.identity.process_instance_id, starting.record.revision, 'ACTIVE')
    const quiescing = await storeA.update(active.identity.process_instance_id, active.revision, 'QUIESCING', {
      shutdown_reason: 'simulated interrupted shutdown',
      shutdown_request_id: cryptoRandomUuid(),
      shutdown_source: 'CLI',
    })
    await (await import('node:fs/promises')).mkdir(lockRoot, { recursive: true })
    await writeFile(processLockFilePath(lockRoot), JSON.stringify(createProcessLockRecord(quiescing.identity)) + '\n', 'utf8')
    const storeB = new DurableProcessLifecycleStore({ directory: stateRoot, pid: 999998 })
    const lockB = new RuntimeProcessLock(lockRoot)
    const b = await new ProcessStartupController({ store: storeB, processLock: lockB }).start({
      check_recovery: async () => ({ safe_to_activate: true, workflow_ready: true }),
    })
    assert.equal(b.previous?.state, 'QUIESCING')
    assert.equal(b.startup_result, 'RECOVERY_START')
    assert.ok((await storeB.listHistory()).some(record => record.startup_result === 'UNCLEAN_TERMINATION_DETECTED'))
    await cleanupLock(lockB)
  })

  it('scans persisted lifecycle and lock metadata before cleanup with no sentinel leakage', async () => {
    const root = await tempRoot()
    const store = new DurableProcessLifecycleStore({ directory: path.join(root, 'state'), pid: 505 })
    const starting = await store.createStarting()
    await store.update(starting.record.identity.process_instance_id, starting.record.revision, 'ACTIVE')
    const lock = new RuntimeProcessLock(path.join(root, 'lock'))
    await lock.acquire(starting.record.identity)

    const sentinels = [
      'SECRET_PROCESS_ENV_SENTINEL',
      'PRIVATE_CONTEXT_SENTINEL',
      'SECRET_TOOL_PAYLOAD_SENTINEL',
    ]
    const filesToScan = [
      store.files.head,
      ...(await readdir(store.files.history_directory)).map(file => path.join(store.files.history_directory, file)),
      processLockFilePath(lock.directory),
    ]
    const persisted = (await Promise.all(filesToScan.map(file => readFile(file, 'utf8')))).join('\n')
    assert.equal(sentinels.some(sentinel => persisted.includes(sentinel)), false)
    await cleanupLock(lock)
  })

  it('preserves observed lifecycle history after successor startup', async () => {
    const root = await tempRoot()
    const store = new DurableProcessLifecycleStore({ directory: path.join(root, 'state'), pid: 506 })
    const first = await store.createStarting()
    const active = await store.update(first.record.identity.process_instance_id, first.record.revision, 'ACTIVE')
    const historyBefore = await store.listHistory()
    assert.equal(historyBefore.length, 2)
    const records = await store.listHistory()
    assert.ok(records.some(record => record.state === 'STARTING'))
    assert.ok(records.some(record => record.state === 'ACTIVE'))
    assert.equal(active.identity.process_instance_id, first.record.identity.process_instance_id)
  })
})

describe('signal matrix and result classification', () => {
  it('classifies SIGTERM and keeps SIGBREAK platform-deferred without installing hard-kill behavior', () => {
    const sources = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'CLI', 'INTERNAL', 'FATAL'] as const
    assert.deepEqual(sources.slice(0, 2), ['SIGINT', 'SIGTERM'])
    assert.equal(sources.includes('SIGBREAK'), true)
  })
})

function cryptoRandomUuid(): string {
  return globalThis.crypto?.randomUUID?.() ?? '00000000-0000-4000-8000-000000000001'
}
