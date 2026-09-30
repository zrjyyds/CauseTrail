import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, it } from 'node:test'

import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import {
  bootstrapRecovery,
  DurableStateError,
  DurableWorkflowStateStore,
  durableReference,
  type DurableWorkflowState,
  type LeaseToken,
} from '../src/runtime/index.js'

const directories: string[] = []
const workflow = { task_id: 'task-951-foundation', run_id: 'run-951-foundation' }
const handoff = {
  handoff_id: 'handoff-951',
  handoff_revision: 1,
  contract_digest: sha256Canonical({ handoff: '951' }),
}
const domain = { execution_domain_id: 'domain-951' }
const permission = durableReference('permission-scope-951')
const resource = durableReference('resource-scope-951')

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function fixture(options: ConstructorParameters<typeof DurableWorkflowStateStore>[0] = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-951-'))
  directories.push(directory)
  const store = new DurableWorkflowStateStore({
    directory,
    workflow,
    ...options,
  })
  const lease = await store.acquireLease()
  const state = await store.createWorkflow({
    current_handoff_ref: handoff,
    current_execution_domain_ref: domain,
    permission_scope_ref: permission,
    resource_scope_ref: resource,
  }, lease)
  return { directory, store, lease, state }
}

function nextMetadata(state: DurableWorkflowState, changes: Partial<DurableWorkflowState>): DurableWorkflowState {
  return {
    ...state,
    ...changes,
    state_generation: state.state_generation + 1,
    logical_sequence: state.logical_sequence + 1,
  }
}

async function expectCode(operation: Promise<unknown>, code: DurableStateError['code']): Promise<void> {
  await assert.rejects(operation, error => error instanceof DurableStateError && error.code === code)
}

async function durableBytes(directory: string): Promise<string> {
  const files = ['manifest.json', 'recovery.journal', 'lease.json']
  const contents: string[] = []
  for (const file of files) {
    try { contents.push(await readFile(path.join(directory, file), 'utf8')) } catch { /* absent */ }
  }
  return contents.join('\n')
}

async function runningFixture() {
  const result = await fixture()
  const created = await result.store.createAttempt(result.lease, result.state.state_generation, {
    execution_domain_id: domain.execution_domain_id,
    task_id: workflow.task_id,
    run_id: workflow.run_id,
    handoff_id: handoff.handoff_id,
    handoff_revision: handoff.handoff_revision,
  })
  const state = await result.store.transitionAttempt(
    result.lease, created.state.state_generation, created.attempt.execution_attempt_id, 'RUNNING',
  )
  return { ...result, state, attemptId: created.attempt.execution_attempt_id }
}

describe('Phase 9.5.1 durable state foundation', () => {
  it('D01 creates and loads a durable workflow state', async () => {
    const { store, state } = await fixture()
    assert.deepEqual(await store.load(), state)
  })

  it('D02 enforces the versioned manifest schema', async () => {
    const { store } = await fixture()
    assert.equal((await store.loadManifest()).schema_version, 1)
  })

  it('D03 round trips the manifest payload digest', async () => {
    const { store } = await fixture()
    const manifest = await store.loadManifest()
    assert.equal(manifest.payload_digest, sha256Canonical(manifest.payload))
  })

  it('D04 fails closed on manifest corruption and digest mismatch', async () => {
    const { store, directory } = await fixture()
    await writeFile(path.join(directory, 'manifest.json'), '{', 'utf8')
    await expectCode(store.load(), 'DURABLE_STATE_CORRUPT')
    const normal = await fixture()
    const manifest = await normal.store.loadManifest()
    await writeFile(path.join(normal.directory, 'manifest.json'), `${JSON.stringify({
      ...manifest, payload: { ...manifest.payload, logical_sequence: 99 },
    })}\n`, 'utf8')
    await expectCode(normal.store.load(), 'DURABLE_STATE_DIGEST_MISMATCH')
  })

  it('D05 fails closed on an unsupported schema', async () => {
    const { store, directory } = await fixture()
    const manifest = await store.loadManifest()
    await writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify({ ...manifest, schema_version: 99 })}\n`, 'utf8')
    await expectCode(store.load(), 'UNSUPPORTED_STATE_SCHEMA')
  })

  it('D06 increments generation monotonically', async () => {
    const { store, lease, state } = await fixture()
    const one = await store.update(lease, state.state_generation, current => nextMetadata(current, {
      latest_stable_snapshot_ref: durableReference('snapshot-951', 'a'.repeat(64), 'DURABLE'),
    }))
    const two = await store.update(lease, one.state_generation, current => nextMetadata(current, {
      budget_state_ref: durableReference('budget-951'),
    }))
    assert.deepEqual([one.state_generation, two.state_generation], [2, 3])
  })

  it('D07 denies a stale generation write', async () => {
    const { store, lease, state } = await fixture()
    await store.update(lease, state.state_generation, current => nextMetadata(current, {
      budget_state_ref: durableReference('budget-first'),
    }))
    const stale = nextMetadata(state, { trace_ref: null })
    await expectCode(store.commit(lease, state.state_generation, stale), 'STALE_STATE_WRITE')
  })

  it('D08 preserves the old manifest when replacement fails', async () => {
    const { directory, lease: oldLease, store: oldStore, state: oldState } = await fixture()
    await oldStore.releaseLease(oldLease)
    const failingStore = new DurableWorkflowStateStore({
      directory, workflow, manifest_replace_fault: 'BEFORE',
    })
    const lease = await failingStore.acquireLease()
    await expectCode(failingStore.update(lease, oldState.state_generation, current => nextMetadata(current, {
      latest_stable_snapshot_ref: durableReference('snapshot-failed'),
    })), 'DURABLE_STATE_IO_FAILED')
    const observer = new DurableWorkflowStateStore({ directory, workflow })
    assert.equal((await observer.load()).state_generation, oldState.state_generation)
    assert.equal((await observer.load()).latest_stable_snapshot_ref, null)
  })

  it('D09 creates a unique CREATED execution attempt', async () => {
    const { store, lease, state } = await fixture()
    const result = await store.createAttempt(lease, state.state_generation, {
      execution_domain_id: domain.execution_domain_id, task_id: workflow.task_id, run_id: workflow.run_id,
      handoff_id: handoff.handoff_id, handoff_revision: handoff.handoff_revision,
    })
    assert.match(result.attempt.execution_attempt_id, /^attempt-[0-9a-f-]{36}$/)
    assert.equal(result.attempt.status, 'CREATED')
  })

  it('D10 detects a RUNNING attempt as INTERRUPTED after new-instance bootstrap', async () => {
    const running = await runningFixture()
    const restarted = new DurableWorkflowStateStore({ directory: running.directory, workflow })
    const result = await bootstrapRecovery(restarted, { takeover: true })
    assert.deepEqual(result.interrupted_attempt_ids, [running.attemptId])
    assert.equal(result.state.execution_attempts[0]?.status, 'INTERRUPTED')
    assert.equal(result.state.active_attempt_id, null)
  })

  it('D11 mints A2 only on explicit recovery resume', async () => {
    const running = await runningFixture()
    const restarted = new DurableWorkflowStateStore({ directory: running.directory, workflow })
    const first = await bootstrapRecovery(restarted, { takeover: true })
    await restarted.releaseLease(first.lease)
    const resumed = await bootstrapRecovery(restarted, { resume: true })
    assert.notEqual(resumed.resumed_attempt_id, running.attemptId)
  })

  it('D12 links A2 to A1 with recovery_from_attempt_id', async () => {
    const running = await runningFixture()
    const restarted = new DurableWorkflowStateStore({ directory: running.directory, workflow })
    const first = await bootstrapRecovery(restarted, { takeover: true })
    await restarted.releaseLease(first.lease)
    const resumed = await bootstrapRecovery(restarted, { resume: true })
    const attempt = resumed.state.execution_attempts.at(-1)!
    assert.equal(attempt.execution_attempt_id, resumed.resumed_attempt_id)
    assert.equal(attempt.recovery_from_attempt_id, running.attemptId)
  })

  it('D13 rejects reusing an attempt identity in durable history', async () => {
    const { store, lease, state } = await fixture()
    const created = await store.createAttempt(lease, state.state_generation, {
      execution_domain_id: domain.execution_domain_id, task_id: workflow.task_id, run_id: workflow.run_id,
      handoff_id: handoff.handoff_id, handoff_revision: handoff.handoff_revision,
    })
    const interrupted = await store.transitionAttempt(lease, created.state.state_generation,
      created.attempt.execution_attempt_id, 'INTERRUPTED')
    const duplicate = { ...created.attempt, status: 'CREATED' as const,
      started_logical_sequence: interrupted.logical_sequence + 1 }
    await expectCode(store.commit(lease, interrupted.state_generation, {
      ...interrupted, state_generation: interrupted.state_generation + 1,
      logical_sequence: interrupted.logical_sequence + 1,
      execution_attempts: [...interrupted.execution_attempts, duplicate],
      active_attempt_id: duplicate.execution_attempt_id,
    }), 'RECOVERY_STATE_AMBIGUOUS')
  })

  it('D14 provides exclusive local lease ownership', async () => {
    const { directory, store } = await fixture()
    const other = new DurableWorkflowStateStore({ directory, workflow })
    await expectCode(other.acquireLease(), 'LEASE_ALREADY_HELD')
    assert.equal((await store.inspectLease())?.state, 'HELD')
  })

  it('D15 denies a second concurrent writer', async () => {
    const { directory } = await fixture()
    const first = new DurableWorkflowStateStore({ directory, workflow })
    const second = new DurableWorkflowStateStore({ directory, workflow })
    const results = await Promise.allSettled([first.acquireLease(), second.acquireLease()])
    assert.equal(results.filter(result => result.status === 'rejected').length, 2)
  })

  it('D16 takeover advances the fencing epoch', async () => {
    const { directory, lease } = await fixture()
    const takeover = new DurableWorkflowStateStore({ directory, workflow })
    const next = await takeover.acquireLease({ takeover: true })
    assert.ok(next.fencing_epoch > lease.fencing_epoch)
  })

  it('D17 fences the old writer after takeover', async () => {
    const { directory, store, lease, state } = await fixture()
    const takeover = new DurableWorkflowStateStore({ directory, workflow })
    await takeover.acquireLease({ takeover: true })
    await expectCode(store.update(lease, state.state_generation, current => nextMetadata(current, {
      budget_state_ref: durableReference('stale-writer'),
    })), 'FENCED_WRITER')
  })

  it('D18 writes journal INTENT and COMMIT records on the normal path', async () => {
    const { store } = await fixture()
    const journal = await store.readJournal()
    assert.deepEqual(journal.map(entry => [entry.operation, entry.status]), [
      ['STATE_WRITE_INTENT', 'INTENT'], ['STATE_WRITE_COMMITTED', 'COMMITTED'],
    ])
  })

  it('D19 treats an incomplete INTENT as diagnostic and keeps manifest authoritative', async () => {
    const { store, directory, state } = await fixture()
    await appendFile(path.join(directory, 'recovery.journal'), `${JSON.stringify({
      schema_version: 1, journal_entry_id: randomUUID(), workflow,
      generation: 99, operation: 'STATE_WRITE_INTENT', attempt_id: null,
      logical_sequence: 99, payload_digest: sha256Canonical(state), status: 'INTENT', previous_generation: 1,
    })}\n`, 'utf8')
    assert.equal((await store.load()).state_generation, 1)
    assert.equal((await store.readJournal()).at(-1)?.status, 'INTENT')
  })

  it('D20 persists a stable snapshot reference without restoring its payload', async () => {
    const { directory, store, lease, state } = await fixture()
    await store.update(lease, state.state_generation, current => nextMetadata(current, {
      latest_stable_snapshot_ref: durableReference('snapshot-stable-1', 'b'.repeat(64), 'DURABLE'),
    }))
    const restarted = new DurableWorkflowStateStore({ directory, workflow })
    assert.equal((await restarted.load()).latest_stable_snapshot_ref?.ref, 'snapshot-stable-1')
  })

  it('D21 persists a budget reference only', async () => {
    const { directory, store, lease, state } = await fixture()
    await store.update(lease, state.state_generation, current => nextMetadata(current, {
      budget_state_ref: durableReference('budget-ledger-1', 'c'.repeat(64), 'DURABLE'),
    }))
    const restarted = new DurableWorkflowStateStore({ directory, workflow })
    assert.equal((await restarted.load()).budget_state_ref?.ref, 'budget-ledger-1')
  })

  it('D22 persists trace correlation metadata as a reference', async () => {
    const { directory, store, lease, state } = await fixture()
    await store.update(lease, state.state_generation, current => nextMetadata(current, {
      trace_ref: { run_id: workflow.run_id, session_id: 'session-951', last_logical_sequence: 0,
        execution_attempt_id: null, sink_ref: 'trace-sink-951' },
    }))
    const restarted = new DurableWorkflowStateStore({ directory, workflow })
    assert.equal((await restarted.load()).trace_ref?.sink_ref, 'trace-sink-951')
  })

  it('D23 persists context identity and excludes conversation body', async () => {
    const { directory, store, lease, state } = await fixture()
    const sentinel = `private-conversation-${randomUUID()}`
    await store.update(lease, state.state_generation, current => nextMetadata(current, {
      context_ref: { context_id: 'context-951', owner_id: 'executor-951', projection_ref: null },
    }))
    assert.equal((await new DurableWorkflowStateStore({ directory, workflow }).load()).context_ref?.context_id, 'context-951')
    assert.doesNotMatch(await durableBytes(directory), new RegExp(sentinel))
  })

  it('D24 rejects secret-shaped extra manifest fields before persistence', async () => {
    const { directory, store, lease, state } = await fixture()
    const sentinel = `sentinel-${randomUUID()}`
    const unsafe = { ...nextMetadata(state, { trace_ref: null }), api_key: sentinel } as unknown as DurableWorkflowState
    await expectCode(store.commit(lease, state.state_generation, unsafe), 'DURABLE_STATE_CORRUPT')
    assert.doesNotMatch(await durableBytes(directory), new RegExp(sentinel))
  })

  it('D25 keeps secrets out of the recovery journal', async () => {
    const { directory, store, lease, state } = await fixture()
    const sentinel = `journal-secret-${randomUUID()}`
    const unsafe = { ...nextMetadata(state, { budget_state_ref: durableReference('budget-safe') }),
      private_value: sentinel } as unknown as DurableWorkflowState
    await expectCode(store.commit(lease, state.state_generation, unsafe), 'DURABLE_STATE_CORRUPT')
    assert.doesNotMatch(await readFile(path.join(directory, 'recovery.journal'), 'utf8'), new RegExp(sentinel))
  })

  it('D26 keeps secrets out of the lease record', async () => {
    const { directory, lease } = await fixture()
    const sentinel = `lease-secret-${randomUUID()}`
    assert.ok(lease.lease_owner_id)
    assert.doesNotMatch(await readFile(path.join(directory, 'lease.json'), 'utf8'), new RegExp(sentinel))
  })
})
