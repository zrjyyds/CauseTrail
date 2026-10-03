import { z } from 'zod'
import { sha256Canonical } from '../../integration/supervisor-contract-v1/semantics.js'
import {
  DurableIdentifierSchema as Id,
  ExecutionAttemptIdentitySchema,
  ExecutionAttemptIdSchema,
  LogicalSequenceSchema as Sequence,
  canTransitionAttempt,
  isTerminalAttempt,
} from '../execution-attempt.js'

export const DURABLE_STATE_SCHEMA_VERSION = 1 as const
export type DurableStateReason =
  | 'DURABLE_STATE_NOT_FOUND' | 'DURABLE_STATE_CORRUPT'
  | 'DURABLE_STATE_DIGEST_MISMATCH' | 'UNSUPPORTED_STATE_SCHEMA'
  | 'STALE_STATE_WRITE' | 'LEASE_ALREADY_HELD' | 'FENCED_WRITER'
  | 'RECOVERY_STATE_AMBIGUOUS' | 'DURABLE_STATE_IO_FAILED'
  | 'JOURNAL_LIMIT_REACHED' | 'COMMIT_OUTCOME_UNKNOWN'
  | 'WRITER_GATE_LIVE_OWNER' | 'WRITER_GATE_OWNER_AMBIGUOUS'
  | 'WRITER_GATE_OWNER_MISMATCH' | 'WRITER_GATE_CORRUPT'
  | 'WRITER_GATE_RECOVERY_NOT_AUTHORIZED' | 'WRITER_GATE_RECOVERY_FAILED'
  | 'WRITER_GATE_ALREADY_RECLAIMED' | 'WRITER_GATE_STALE_RECLAIMED'
  | 'WORKSPACE_EXECUTION_BINDING_INVALID' | 'RESUME_EVIDENCE_REQUIRED'
  | 'RESUME_EVIDENCE_INVALID'

/** Never includes caller payloads, raw filesystem errors, paths or credentials. */
export class DurableStateError extends Error {
  constructor(readonly code: DurableStateReason) {
    super(code)
    this.name = 'DurableStateError'
  }
}

export const WorkflowIdentitySchema = z.object({ task_id: Id, run_id: Id }).strict()
export type DurableWorkflowIdentity = z.infer<typeof WorkflowIdentitySchema>
export const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const DurableReferenceSchema = z.object({
  ref: Id,
  digest: DigestSchema.nullable(),
  generation: Sequence.optional(),
  // A durable reference does not prove durability/recoverability of its target.
  durability: z.enum(['REFERENCE_ONLY', 'DURABLE']),
}).strict()
export type DurableReference = z.infer<typeof DurableReferenceSchema>

export const DurableWorkflowStateSchema = z.object({
  schema_version: z.literal(DURABLE_STATE_SCHEMA_VERSION),
  workflow: WorkflowIdentitySchema,
  state_generation: Sequence,
  fencing_epoch: Sequence,
  lease_owner_id: z.string().uuid(),
  logical_sequence: Sequence,
  current_handoff_ref: z.object({
    handoff_id: Id, handoff_revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    contract_digest: DigestSchema,
  }).strict(),
  current_execution_domain_ref: z.object({ execution_domain_id: Id }).strict(),
  execution_attempts: z.array(ExecutionAttemptIdentitySchema).max(10000),
  active_attempt_id: ExecutionAttemptIdSchema.nullable(),
  checkpoint_refs: z.array(DurableReferenceSchema).max(10000),
  latest_stable_snapshot_ref: DurableReferenceSchema.nullable(),
  failure_refs: z.array(DurableReferenceSchema).max(10000),
  recovery_decision_refs: z.array(DurableReferenceSchema).max(10000),
  budget_state_ref: DurableReferenceSchema.nullable(),
  budget_recovery_ref: DurableReferenceSchema.nullable().optional(),
  workspace_state_ref: DurableReferenceSchema.nullable().optional(),
  side_effect_state_ref: DurableReferenceSchema.nullable().optional(),
  workspace_admission_ref: DurableReferenceSchema.nullable().optional(),
  workspace_execution_binding_ref: DurableReferenceSchema.nullable().optional(),
  resume_execution_evidence_ref: DurableReferenceSchema.nullable().optional(),
  trace_ref: z.object({
    run_id: Id, session_id: Id, last_logical_sequence: Sequence,
    execution_attempt_id: ExecutionAttemptIdSchema.nullable(),
    sink_ref: Id.nullable(),
    segment_id: Id.nullable().optional(),
    segment_digest: DigestSchema.nullable().optional(),
    segment_local_sequence: Sequence.optional(),
    previous_segment_ref: Id.nullable().optional(),
    recovery_from_attempt_id: ExecutionAttemptIdSchema.nullable().optional(),
    recovery_snapshot_ref: DurableReferenceSchema.nullable().optional(),
  }).strict().nullable(),
  artifact_lineage_head_ref: DurableReferenceSchema.nullable(),
  context_ref: z.object({
    context_id: Id,
    owner_id: Id,
    projection_ref: DurableReferenceSchema.nullable(),
    context_kind: z.string().min(1).max(64).optional(),
    version: Sequence.optional(),
    context_digest: DigestSchema.optional(),
  }).strict().nullable(),
  permission_scope_ref: DurableReferenceSchema,
  resource_scope_ref: DurableReferenceSchema,
}).strict()

export type DurableWorkflowState = z.infer<typeof DurableWorkflowStateSchema>
export type DurableWorkflowSeed = Pick<DurableWorkflowState,
  'current_handoff_ref' | 'current_execution_domain_ref' | 'permission_scope_ref' | 'resource_scope_ref'>
  & Partial<Pick<DurableWorkflowState,
    'checkpoint_refs' | 'latest_stable_snapshot_ref' | 'failure_refs' | 'recovery_decision_refs'
    | 'budget_state_ref' | 'budget_recovery_ref' | 'trace_ref' | 'artifact_lineage_head_ref' | 'context_ref'
    | 'workspace_state_ref' | 'side_effect_state_ref' | 'workspace_admission_ref'
    | 'workspace_execution_binding_ref' | 'resume_execution_evidence_ref'>>

const ManifestSchema = z.object({
  schema_version: z.literal(DURABLE_STATE_SCHEMA_VERSION),
  generation: Sequence,
  payload: DurableWorkflowStateSchema,
  payload_digest: DigestSchema,
}).strict()
export type DurableManifest = z.infer<typeof ManifestSchema>

export function workflowStorageId(workflow: DurableWorkflowIdentity): string {
  const parsed = WorkflowIdentitySchema.safeParse(workflow)
  if (!parsed.success) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
  return `workflow-${sha256Canonical(parsed.data)}`
}

export function parseJsonRecord(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value as Record<string, unknown>
  } catch { throw new DurableStateError('DURABLE_STATE_CORRUPT') }
}

export function validateDurableState(value: unknown, workflow: DurableWorkflowIdentity): DurableWorkflowState {
  const parsed = DurableWorkflowStateSchema.safeParse(value)
  if (!parsed.success) throw new DurableStateError('DURABLE_STATE_CORRUPT')
  const state = parsed.data
  const deny = (): never => { throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS') }
  if (sha256Canonical(state.workflow) !== sha256Canonical(workflow)) deny()
  if (state.state_generation < 1 || state.fencing_epoch < 1) deny()
  const seen = new Map<string, typeof state.execution_attempts[number]>()
  let active: string | null = null
  for (const [index, attempt] of state.execution_attempts.entries()) {
    if (seen.has(attempt.execution_attempt_id) || attempt.attempt_index !== index + 1
      || attempt.task_id !== workflow.task_id || attempt.run_id !== workflow.run_id
      || attempt.started_logical_sequence > state.logical_sequence) deny()
    for (const ref of [attempt.parent_attempt_id, attempt.recovery_from_attempt_id]) {
      if (ref !== null && !seen.has(ref)) deny()
    }
    if (attempt.recovery_from_attempt_id) {
      const previous = seen.get(attempt.recovery_from_attempt_id)!
      if (!['INTERRUPTED', 'FAILED', 'ABORTED'].includes(previous.status)
        || previous.handoff_id !== attempt.handoff_id
        || previous.handoff_revision !== attempt.handoff_revision
        || previous.execution_domain_id !== attempt.execution_domain_id) deny()
    }
    if (isTerminalAttempt(attempt.status)) {
      if (attempt.ended_logical_sequence === null
        || attempt.ended_logical_sequence <= attempt.started_logical_sequence
        || attempt.ended_logical_sequence > state.logical_sequence) deny()
    } else {
      if (attempt.ended_logical_sequence !== null || active !== null) deny()
      active = attempt.execution_attempt_id
      if (attempt.execution_domain_id !== state.current_execution_domain_ref.execution_domain_id
        || attempt.handoff_id !== state.current_handoff_ref.handoff_id
        || attempt.handoff_revision !== state.current_handoff_ref.handoff_revision) deny()
    }
    seen.set(attempt.execution_attempt_id, attempt)
  }
  if (active !== state.active_attempt_id) deny()
  if (state.trace_ref && (state.trace_ref.run_id !== workflow.run_id
    || (state.trace_ref.execution_attempt_id !== null && !seen.has(state.trace_ref.execution_attempt_id)))) deny()
  return state
}

export function createManifest(state: DurableWorkflowState): DurableManifest {
  const payload = validateDurableState(state, state.workflow)
  return { schema_version: 1, generation: payload.state_generation, payload, payload_digest: sha256Canonical(payload) }
}

export function parseManifest(text: string, workflow: DurableWorkflowIdentity): DurableManifest {
  const value = parseJsonRecord(text)
  if (value.schema_version !== 1) throw new DurableStateError('UNSUPPORTED_STATE_SCHEMA')
  if (value.payload && typeof value.payload === 'object'
    && (value.payload as Record<string, unknown>).schema_version !== 1) {
    throw new DurableStateError('UNSUPPORTED_STATE_SCHEMA')
  }
  const parsed = ManifestSchema.safeParse(value)
  if (!parsed.success) throw new DurableStateError('DURABLE_STATE_CORRUPT')
  const manifest = parsed.data
  if (sha256Canonical(manifest.payload) !== manifest.payload_digest) {
    throw new DurableStateError('DURABLE_STATE_DIGEST_MISMATCH')
  }
  if (manifest.generation !== manifest.payload.state_generation) {
    throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
  }
  validateDurableState(manifest.payload, workflow)
  return manifest
}

/** CAS cannot be used to erase attempts or revive a terminal identity. */
export function assertStateProgression(before: DurableWorkflowState, after: DurableWorkflowState): void {
  const deny = (): never => { throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS') }
  if (after.logical_sequence !== before.logical_sequence + 1
    || after.execution_attempts.length < before.execution_attempts.length
    || after.execution_attempts.length > before.execution_attempts.length + 1) deny()
  for (const [index, old] of before.execution_attempts.entries()) {
    const next = after.execution_attempts[index]!
    if (sha256Canonical(old) === sha256Canonical(next)) continue
    const { status: _s, ended_logical_sequence: _e, failure_ref: _f, ...oldIdentity } = old
    const { status: _ns, ended_logical_sequence: _ne, failure_ref: _nf, ...nextIdentity } = next
    if (sha256Canonical(oldIdentity) !== sha256Canonical(nextIdentity)
      || !canTransitionAttempt(old.status, next.status)
      || (isTerminalAttempt(next.status) && next.ended_logical_sequence !== after.logical_sequence)) deny()
  }
  if (after.execution_attempts.length > before.execution_attempts.length) {
    const added = after.execution_attempts.at(-1)!
    if (before.active_attempt_id !== null || added.status !== 'CREATED'
      || added.started_logical_sequence !== after.logical_sequence) deny()
  }
  if (before.active_attempt_id !== null && (
    sha256Canonical(before.current_handoff_ref) !== sha256Canonical(after.current_handoff_ref)
    || sha256Canonical(before.current_execution_domain_ref) !== sha256Canonical(after.current_execution_domain_ref)
  )) deny()
}
