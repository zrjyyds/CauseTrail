import {
  createExecutionAttempt,
  type ExecutionAttemptIdentity,
} from '../execution-attempt.js'
import {
  DurableStateError,
  type DurableWorkflowState,
} from './state.js'
import {
  DurableWorkflowStateStore,
  type AcquireLeaseOptions,
  type LeaseToken,
} from './workflow-state-store.js'

export type RecoveryBootstrapOptions = AcquireLeaseOptions & Readonly<{
  resume?: boolean
}>

export type RecoveryBootstrapResult = Readonly<{
  lease: LeaseToken
  state: DurableWorkflowState
  interrupted_attempt_ids: readonly string[]
  resumed_attempt_id: string | null
  authoritative_state: 'DURABLE_WORKFLOW_STATE_STORE'
  tools_replayed: false
  workspace_restored: false
}>

/**
 * Foundation bootstrap only: it reconstructs metadata and marks abandoned
 * attempts. It never restores a workspace or replays a model/tool operation.
 */
export async function bootstrapRecovery(
  store: DurableWorkflowStateStore,
  options: RecoveryBootstrapOptions = {},
): Promise<RecoveryBootstrapResult> {
  const lease = await store.acquireLease(options)
  let state = await store.load()
  const interrupted: string[] = []
  if (state.active_attempt_id !== null) {
    const active = state.execution_attempts.find(attempt => attempt.execution_attempt_id === state.active_attempt_id)
    if (!active) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
    if (active.status === 'RUNNING' || active.status === 'CREATED') {
      state = await store.transitionAttempt(lease, state.state_generation, active.execution_attempt_id, 'INTERRUPTED')
      interrupted.push(active.execution_attempt_id)
    }
  }

  let resumedAttempt: ExecutionAttemptIdentity | null = null
  if (options.resume === true) {
    let latestInterrupted: string | undefined
    for (const attempt of state.execution_attempts) {
      if (attempt.status === 'INTERRUPTED') latestInterrupted = attempt.execution_attempt_id
    }
    const recoveryFrom = interrupted.at(-1) ?? latestInterrupted
    if (!recoveryFrom) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
    const source = state.execution_attempts.find(attempt => attempt.execution_attempt_id === recoveryFrom)
    if (!source || source.status !== 'INTERRUPTED' || state.active_attempt_id !== null) {
      throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
    }
    resumedAttempt = createExecutionAttempt({
      execution_domain_id: source.execution_domain_id,
      task_id: source.task_id,
      run_id: source.run_id,
      handoff_id: source.handoff_id,
      handoff_revision: source.handoff_revision,
      parent_attempt_id: source.execution_attempt_id,
      recovery_from_attempt_id: source.execution_attempt_id,
      attempt_index: state.execution_attempts.length + 1,
      started_logical_sequence: state.logical_sequence + 1,
    })
    state = await store.commit(lease, state.state_generation, {
      ...state,
      state_generation: state.state_generation + 1,
      fencing_epoch: lease.fencing_epoch,
      lease_owner_id: lease.lease_owner_id,
      logical_sequence: state.logical_sequence + 1,
      execution_attempts: [...state.execution_attempts, resumedAttempt],
      active_attempt_id: resumedAttempt.execution_attempt_id,
    })
  }
  return {
    lease, state, interrupted_attempt_ids: interrupted,
    resumed_attempt_id: resumedAttempt?.execution_attempt_id ?? null,
    authoritative_state: 'DURABLE_WORKFLOW_STATE_STORE',
    tools_replayed: false, workspace_restored: false,
  }
}
