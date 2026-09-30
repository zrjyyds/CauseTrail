import {
  ArtifactRefSchema,
  type ArtifactKind,
  type ArtifactRef,
  type BudgetLimits,
} from '../../integration/supervisor-contract-v1/index.js'
import {
  canonicalJson,
  sha256Canonical,
} from '../../integration/supervisor-contract-v1/semantics.js'
import {
  assertRuntimeIdentifier,
  type AgentIdentity,
} from '../identity.js'
import type { TraceCollector } from '../trace/index.js'
import type { RuntimeEventInput } from '../trace/trace-collector.js'
import type {
  CheckpointRuntime,
} from './checkpoint-validation.js'
import {
  createHandoffContract,
  type HandoffContract,
  type HandoffCriterion,
  type HandoffInput,
} from './handoff.js'

export const SNAPSHOT_RECOVERY_SCHEMA_VERSION =
  'minicode-snapshot-recovery/v1' as const

export const SNAPSHOT_KINDS = [
  'APPROVED_CHECKPOINT',
  'PRE_SIDE_EFFECT',
] as const
export type SnapshotKind = (typeof SNAPSHOT_KINDS)[number]

export const ARTIFACT_TRUST_STATUSES = [
  'UNVALIDATED',
  'VALID',
  'INVALID',
  'SUSPECT',
  'STALE',
  'REQUIRES_REVALIDATION',
] as const
export type ArtifactTrustStatus = (typeof ARTIFACT_TRUST_STATUSES)[number]

export const FAILURE_CLASSES = [
  'SUPERVISOR_FAILURE',
  'HANDOFF_CONTRACT_FAILURE',
  'ROUTING_FAILURE',
  'EXECUTOR_FAILURE',
  'MODEL_FAILURE',
  'TOOL_PERMISSION_FAILURE',
  'TOOL_EXECUTION_FAILURE',
  'RESOURCE_SCOPE_FAILURE',
  'ARTIFACT_FAILURE',
  'VALIDATION_FAILURE',
  'CHECKPOINT_FAILURE',
  'SNAPSHOT_FAILURE',
  'RECOVERY_FAILURE',
  'BUDGET_EXHAUSTED',
  'EXTERNAL_ENVIRONMENT_FAILURE',
] as const
export type FailureClass = (typeof FAILURE_CLASSES)[number]

export const RECOVERY_ACTIONS = [
  'RESUME_SAME_EXECUTOR',
  'RETRY_CURRENT_STEP',
  'RESTORE_LAST_SNAPSHOT',
  'SPAWN_REPLACEMENT_EXECUTOR',
  'REVALIDATE_EXISTING_ARTIFACT',
  'INVALIDATE_DESCENDANT_ARTIFACTS',
  'ABORT_BRANCH',
] as const
export type RecoveryAction = (typeof RECOVERY_ACTIONS)[number]

export type RecoveryOwner = Readonly<{
  authority: string
  identity: string
}>

type TraceBinding = Readonly<{
  trace?: TraceCollector
  actor?: AgentIdentity
  execution_domain_id?: string
  handoff_id?: string
  handoff_revision?: number
  execution_attempt_id?: string
}>

export class SnapshotRecoveryError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SnapshotRecoveryError'
    this.code = code
  }
}

export class SnapshotReplayConflictError extends SnapshotRecoveryError {
  constructor(message: string) {
    super('SNAPSHOT_REPLAY_CONFLICT', message)
    this.name = 'SnapshotReplayConflictError'
  }
}

export class FailureReplayConflictError extends SnapshotRecoveryError {
  constructor(message: string) {
    super('FAILURE_REPLAY_CONFLICT', message)
    this.name = 'FailureReplayConflictError'
  }
}

export class ArtifactLineageConflictError extends SnapshotRecoveryError {
  constructor(message: string) {
    super('ARTIFACT_LINEAGE_CONFLICT', message)
    this.name = 'ArtifactLineageConflictError'
  }
}

export class RecoveryReplayConflictError extends SnapshotRecoveryError {
  constructor(message: string) {
    super('RECOVERY_REPLAY_CONFLICT', message)
    this.name = 'RecoveryReplayConflictError'
  }
}

function identifier(field: string, value: unknown): string {
  try {
    assertRuntimeIdentifier(field, value)
  } catch (error) {
    throw new SnapshotRecoveryError(
      'INVALID_IDENTIFIER',
      error instanceof Error ? error.message : String(error),
    )
  }
  return value
}

function boundedText(field: string, value: unknown, maxLength = 4096): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > maxLength
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new SnapshotRecoveryError(
      'INVALID_TEXT',
      `${field} must be a non-empty bounded string without control characters`,
    )
  }
  return value
}

function sequence(field: string, value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new SnapshotRecoveryError(
      'INVALID_SEQUENCE',
      `${field} must be a non-negative safe integer`,
    )
  }
  return value as number
}

function digest(value: unknown, field: string): string {
  const normalized = boundedText(field, value, 128)
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new SnapshotRecoveryError('INVALID_DIGEST', `${field} must be a SHA-256 digest`)
  }
  return normalized
}

function timestamp(field: string, value: unknown): string {
  const normalized = boundedText(field, value, 128)
  const parsed = Date.parse(normalized)
  if (!Number.isFinite(parsed)) {
    throw new SnapshotRecoveryError('INVALID_TIMESTAMP', `${field} must be an ISO timestamp`)
  }
  return new Date(parsed).toISOString()
}

function enumValue<T extends readonly string[]>(
  field: string,
  values: T,
  value: unknown,
): T[number] {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new SnapshotRecoveryError(
      'INVALID_ENUM',
      `${field} must be one of ${values.join(', ')}`,
    )
  }
  return value as T[number]
}

function uniqueIdentifiers(
  field: string,
  values: readonly string[] | undefined,
  sort = true,
): readonly string[] {
  const normalized = (values ?? []).map((value, index) =>
    identifier(`${field}[${index}]`, value))
  if (new Set(normalized).size !== normalized.length || normalized.length > 256) {
    throw new SnapshotRecoveryError(
      'DUPLICATE_REFERENCE',
      `${field} must contain at most 256 unique identifiers`,
    )
  }
  if (sort) normalized.sort()
  return Object.freeze(normalized)
}

function freezeArtifactRef(value: ArtifactRef): Readonly<ArtifactRef> {
  const parsed = ArtifactRefSchema.parse(value)
  return Object.freeze({
    schema_version: parsed.schema_version,
    artifact_id: parsed.artifact_id,
    task_id: parsed.task_id,
    run_id: parsed.run_id,
    kind: parsed.kind,
    relative_path: parsed.relative_path,
    sha256: parsed.sha256,
    size_bytes: parsed.size_bytes,
    media_type: parsed.media_type,
    created_at: parsed.created_at,
    producer: parsed.producer,
  })
}

function artifactIdentity(artifact: ArtifactRef): string {
  return canonicalJson([
    artifact.artifact_id,
    artifact.sha256,
    artifact.size_bytes,
    artifact.media_type,
  ])
}

function normalizeArtifactRefs(
  refs: readonly ArtifactRef[] | undefined,
  field: string,
): readonly Readonly<ArtifactRef>[] {
  const normalized = [...(refs ?? [])].map(freezeArtifactRef)
  if (normalized.length > 256) {
    throw new SnapshotRecoveryError('TOO_MANY_REFERENCES', `${field} exceeds 256 references`)
  }
  normalized.sort((left, right) => left.artifact_id.localeCompare(right.artifact_id))
  const identities = normalized.map(item => item.artifact_id)
  if (new Set(identities).size !== identities.length) {
    throw new SnapshotRecoveryError('DUPLICATE_REFERENCE', `${field} contains duplicate artifact IDs`)
  }
  return Object.freeze(normalized)
}

function normalizeOwner(owner: RecoveryOwner): RecoveryOwner {
  return Object.freeze({
    authority: identifier('owner.authority', owner.authority),
    identity: identifier('owner.identity', owner.identity),
  })
}

function traceArtifactRefs(
  trace: TraceCollector | undefined,
  refs: readonly ArtifactRef[],
): readonly ArtifactRef[] {
  if (trace === undefined) return Object.freeze([])
  return Object.freeze(refs.filter(item => (
    item.task_id === trace.run.task_id && item.run_id === trace.run.run_id
  )))
}

async function emitRecoveryTrace(
  binding: TraceBinding,
  input: RuntimeEventInput & {
    snapshot_id?: string
    failure_id?: string
    recovery_id?: string
    recovery_attempt_id?: string
  },
): Promise<void> {
  if (binding.trace === undefined) return
  const artifactRefs = input.artifact_refs ?? []
  await binding.trace.append({
    ...(binding.actor === undefined ? {} : { actor: binding.actor }),
    ...(binding.execution_domain_id === undefined
      ? {}
      : { execution_domain_id: binding.execution_domain_id }),
    ...(binding.handoff_id === undefined ? {} : { handoff_id: binding.handoff_id }),
    ...(binding.handoff_revision === undefined
      ? {}
      : { handoff_revision: binding.handoff_revision }),
    ...(binding.execution_attempt_id === undefined
      ? {}
      : { execution_attempt_id: binding.execution_attempt_id }),
    ...(input.snapshot_id === undefined ? {} : { snapshot_id: input.snapshot_id }),
    ...(input.failure_id === undefined ? {} : { failure_id: input.failure_id }),
    ...(input.recovery_id === undefined ? {} : { recovery_id: input.recovery_id }),
    ...(input.recovery_attempt_id === undefined
      ? {}
      : { recovery_attempt_id: input.recovery_attempt_id }),
    ...input,
    artifact_refs: traceArtifactRefs(binding.trace, artifactRefs),
  })
}

export type SnapshotContract = Readonly<{
  schema_version: typeof SNAPSHOT_RECOVERY_SCHEMA_VERSION
  snapshot_id: string
  snapshot_kind: SnapshotKind
  execution_domain_id: string
  checkpoint_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest: string
  context_state_ref: string
  artifact_refs: readonly Readonly<ArtifactRef>[]
  workspace_state_ref: string
  permission_state_ref: string
  budget_state_ref: string
  trace_position: number
  parent_snapshot_id?: string
  source_decision_id?: string
  dangerous_operation_ref?: string
  created_at: string
  content_identity: string
  snapshot_digest: string
}>

export type CreateStableSnapshotInput = Readonly<{
  snapshot_id: string
  snapshot_kind: SnapshotKind
  execution_domain_id: string
  checkpoint_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest: string
  context_state_ref: string
  artifact_refs: readonly ArtifactRef[]
  workspace_state_ref: string
  permission_state_ref: string
  budget_state_ref: string
  trace_position: number
  parent_snapshot_id?: string
  source_decision_id?: string
  dangerous_operation_ref?: string
  created_at: string
}>

type SnapshotCore = Omit<SnapshotContract, 'content_identity' | 'snapshot_digest'>

function normalizeSnapshotCore(input: CreateStableSnapshotInput): SnapshotCore {
  const snapshotKind = enumValue('snapshot_kind', SNAPSHOT_KINDS, input.snapshot_kind)
  const snapshotId = identifier('snapshot_id', input.snapshot_id)
  const parentSnapshotId = input.parent_snapshot_id === undefined
    ? undefined
    : identifier('parent_snapshot_id', input.parent_snapshot_id)
  if (parentSnapshotId === snapshotId) {
    throw new SnapshotRecoveryError('SNAPSHOT_LINEAGE_FAILURE', 'A Snapshot cannot parent itself')
  }
  const sourceDecisionId = input.source_decision_id === undefined
    ? undefined
    : identifier('source_decision_id', input.source_decision_id)
  const dangerousOperationRef = input.dangerous_operation_ref === undefined
    ? undefined
    : identifier('dangerous_operation_ref', input.dangerous_operation_ref)
  if (snapshotKind === 'APPROVED_CHECKPOINT' && sourceDecisionId === undefined) {
    throw new SnapshotRecoveryError(
      'SNAPSHOT_APPROVAL_REQUIRED',
      'APPROVED_CHECKPOINT Snapshot requires the approving decision identity',
    )
  }
  if (snapshotKind === 'PRE_SIDE_EFFECT' && dangerousOperationRef === undefined) {
    throw new SnapshotRecoveryError(
      'SNAPSHOT_SIDE_EFFECT_REFERENCE_REQUIRED',
      'PRE_SIDE_EFFECT Snapshot requires a dangerous operation reference',
    )
  }
  return Object.freeze({
    schema_version: SNAPSHOT_RECOVERY_SCHEMA_VERSION,
    snapshot_id: snapshotId,
    snapshot_kind: snapshotKind,
    execution_domain_id: identifier('execution_domain_id', input.execution_domain_id),
    checkpoint_id: identifier('checkpoint_id', input.checkpoint_id),
    handoff_id: identifier('handoff_id', input.handoff_id),
    handoff_revision: sequence('handoff_revision', input.handoff_revision),
    handoff_contract_digest: digest(
      input.handoff_contract_digest,
      'handoff_contract_digest',
    ),
    context_state_ref: identifier('context_state_ref', input.context_state_ref),
    artifact_refs: normalizeArtifactRefs(input.artifact_refs, 'artifact_refs'),
    workspace_state_ref: identifier('workspace_state_ref', input.workspace_state_ref),
    permission_state_ref: identifier('permission_state_ref', input.permission_state_ref),
    budget_state_ref: identifier('budget_state_ref', input.budget_state_ref),
    trace_position: sequence('trace_position', input.trace_position),
    ...(parentSnapshotId === undefined ? {} : { parent_snapshot_id: parentSnapshotId }),
    ...(sourceDecisionId === undefined ? {} : { source_decision_id: sourceDecisionId }),
    ...(dangerousOperationRef === undefined
      ? {}
      : { dangerous_operation_ref: dangerousOperationRef }),
    created_at: timestamp('created_at', input.created_at),
  })
}

function snapshotCoreDigest(core: SnapshotCore): string {
  return sha256Canonical(['snapshot-content/v1', core])
}

export function createStableSnapshot(input: CreateStableSnapshotInput): SnapshotContract {
  const core = normalizeSnapshotCore(input)
  const contentIdentity = snapshotCoreDigest(core)
  return Object.freeze({
    ...core,
    content_identity: contentIdentity,
    snapshot_digest: sha256Canonical([
      'snapshot-contract/v1',
      core,
      contentIdentity,
    ]),
  })
}

export function parseStableSnapshot(value: unknown): SnapshotContract {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SnapshotRecoveryError('SNAPSHOT_CONTRACT_FAILURE', 'Snapshot must be an object')
  }
  const record = value as Record<string, unknown>
  if (record.schema_version !== SNAPSHOT_RECOVERY_SCHEMA_VERSION) {
    throw new SnapshotRecoveryError('SNAPSHOT_SCHEMA_FAILURE', 'Unsupported Snapshot schema version')
  }
  const normalized = createStableSnapshot(record as unknown as CreateStableSnapshotInput)
  if (
    record.content_identity !== normalized.content_identity
    || record.snapshot_digest !== normalized.snapshot_digest
  ) {
    throw new SnapshotReplayConflictError('Snapshot digest does not match immutable content')
  }
  return normalized
}

type SnapshotCaptureInput = Omit<
  CreateStableSnapshotInput,
  | 'snapshot_kind'
  | 'checkpoint_id'
  | 'handoff_id'
  | 'handoff_revision'
  | 'handoff_contract_digest'
  | 'source_decision_id'
  | 'dangerous_operation_ref'
>

type CheckpointReference = Pick<
  CheckpointRuntime,
  'contract' | 'status' | 'decision'
>

export function createSnapshotAfterApprovedCheckpoint(
  checkpoint: CheckpointReference,
  input: SnapshotCaptureInput,
): SnapshotContract {
  if (checkpoint.status !== 'APPROVED') {
    throw new SnapshotRecoveryError(
      'SNAPSHOT_APPROVAL_REQUIRED',
      'Stable post-checkpoint Snapshot requires an APPROVED Checkpoint',
    )
  }
  const decision = checkpoint.decision
  if (decision === undefined || decision.decision !== 'APPROVE_CONTINUE') {
    throw new SnapshotRecoveryError(
      'SNAPSHOT_APPROVAL_REQUIRED',
      'Stable post-checkpoint Snapshot requires APPROVE_CONTINUE',
    )
  }
  if (decision.checkpoint_id !== checkpoint.contract.checkpoint_id) {
    throw new SnapshotRecoveryError(
      'CHECKPOINT_BINDING_FAILURE',
      'Checkpoint decision does not bind to the approved Checkpoint',
    )
  }
  if (input.execution_domain_id !== checkpoint.contract.execution_domain_id) {
    throw new SnapshotRecoveryError(
      'CHECKPOINT_BINDING_FAILURE',
      'Snapshot must belong to the approved Checkpoint ExecutionDomain',
    )
  }
  const handoffContractDigest = checkpoint.contract.handoff_contract_digest
  if (handoffContractDigest === undefined) {
    throw new SnapshotRecoveryError(
      'SNAPSHOT_HANDOFF_BINDING_REQUIRED',
      'Stable post-checkpoint Snapshot requires the admitted Handoff digest',
    )
  }
  return createStableSnapshot({
    ...input,
    snapshot_kind: 'APPROVED_CHECKPOINT',
    checkpoint_id: checkpoint.contract.checkpoint_id,
    handoff_id: checkpoint.contract.handoff_id,
    handoff_revision: checkpoint.contract.handoff_revision,
    handoff_contract_digest: handoffContractDigest,
    source_decision_id: decision.decision_id,
  })
}

export type PreSideEffectSnapshotInput = SnapshotCaptureInput & Readonly<{
  checkpoint_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest: string
  dangerous_operation_ref: string
}>

export function createPreSideEffectSnapshot(
  input: PreSideEffectSnapshotInput,
): SnapshotContract {
  return createStableSnapshot({
    ...input,
    snapshot_kind: 'PRE_SIDE_EFFECT',
  })
}

export type SnapshotAdmissionResult = Readonly<{
  kind: 'ADMITTED' | 'DUPLICATE'
  snapshot: SnapshotContract
}>

export class SnapshotRegistry {
  private readonly snapshots = new Map<string, SnapshotContract>()

  constructor(private readonly traceBinding: TraceBinding = {}) {}

  async admit(snapshot: SnapshotContract): Promise<SnapshotAdmissionResult> {
    const normalized = parseStableSnapshot(snapshot)
    const existing = this.snapshots.get(normalized.snapshot_id)
    if (existing !== undefined) {
      if (existing.snapshot_digest !== normalized.snapshot_digest) {
        throw new SnapshotReplayConflictError(
          `Snapshot ${normalized.snapshot_id} was reused with different content`,
        )
      }
      return Object.freeze({ kind: 'DUPLICATE', snapshot: existing })
    }
    this.snapshots.set(normalized.snapshot_id, normalized)
    await emitRecoveryTrace(this.traceBinding, {
      event_type: 'SNAPSHOT_CREATED',
      status: 'SUCCEEDED',
      snapshot_id: normalized.snapshot_id,
      artifact_refs: normalized.artifact_refs,
      causal_parent_ref: normalized.source_decision_id
        ?? normalized.parent_snapshot_id,
    })
    return Object.freeze({ kind: 'ADMITTED', snapshot: normalized })
  }

  async createAfterApprovedCheckpoint(
    checkpoint: CheckpointReference,
    input: SnapshotCaptureInput,
  ): Promise<SnapshotAdmissionResult> {
    return this.admit(createSnapshotAfterApprovedCheckpoint(checkpoint, input))
  }

  async createBeforeSideEffect(
    input: PreSideEffectSnapshotInput,
  ): Promise<SnapshotAdmissionResult> {
    return this.admit(createPreSideEffectSnapshot(input))
  }

  get(snapshotId: string): SnapshotContract | undefined {
    return this.snapshots.get(snapshotId)
  }

  read(): readonly SnapshotContract[] {
    return Object.freeze([...this.snapshots.values()])
  }
}

export type FailureRecord = Readonly<{
  schema_version: typeof SNAPSHOT_RECOVERY_SCHEMA_VERSION
  failure_id: string
  failure_class: FailureClass
  owner: RecoveryOwner
  execution_domain_id?: string
  agent_id?: string
  handoff_id?: string
  handoff_revision?: number
  handoff_contract_digest?: string
  execution_attempt_id?: string
  checkpoint_id?: string
  operation_id?: string
  tool_call_id?: string
  related_artifact_refs: readonly Readonly<ArtifactRef>[]
  retryable: boolean
  recoverable: boolean
  last_stable_snapshot_id?: string
  cause_reference?: string
  safe_summary: string
  occurred_at: string
  sequence: number
  failure_digest: string
}>

export type CreateFailureRecordInput = Readonly<{
  failure_id: string
  failure_class: FailureClass
  owner: RecoveryOwner
  execution_domain_id?: string
  agent_id?: string
  handoff_id?: string
  handoff_revision?: number
  handoff_contract_digest?: string
  execution_attempt_id?: string
  checkpoint_id?: string
  operation_id?: string
  tool_call_id?: string
  related_artifact_refs?: readonly ArtifactRef[]
  retryable: boolean
  recoverable: boolean
  last_stable_snapshot_id?: string
  cause_reference?: string
  safe_summary: string
  occurred_at: string
  sequence: number
}>

type FailureCore = Omit<FailureRecord, 'failure_digest'>

function normalizeFailureCore(input: CreateFailureRecordInput): FailureCore {
  const handoffFields = [input.handoff_id, input.handoff_revision, input.handoff_contract_digest]
  const handoffPresent = handoffFields.some(item => item !== undefined)
  if (handoffPresent && handoffFields.some(item => item === undefined)) {
    throw new SnapshotRecoveryError(
      'FAILURE_HANDOFF_BINDING_FAILURE',
      'FailureRecord Handoff identity must include id, revision and digest together',
    )
  }
  return Object.freeze({
    schema_version: SNAPSHOT_RECOVERY_SCHEMA_VERSION,
    failure_id: identifier('failure_id', input.failure_id),
    failure_class: enumValue('failure_class', FAILURE_CLASSES, input.failure_class),
    owner: normalizeOwner(input.owner),
    ...(input.execution_domain_id === undefined
      ? {}
      : { execution_domain_id: identifier('execution_domain_id', input.execution_domain_id) }),
    ...(input.agent_id === undefined ? {} : { agent_id: identifier('agent_id', input.agent_id) }),
    ...(input.handoff_id === undefined
      ? {}
      : { handoff_id: identifier('handoff_id', input.handoff_id) }),
    ...(input.handoff_revision === undefined
      ? {}
      : { handoff_revision: sequence('handoff_revision', input.handoff_revision) }),
    ...(input.handoff_contract_digest === undefined
      ? {}
      : { handoff_contract_digest: digest(input.handoff_contract_digest, 'handoff_contract_digest') }),
    ...(input.execution_attempt_id === undefined
      ? {}
      : { execution_attempt_id: identifier('execution_attempt_id', input.execution_attempt_id) }),
    ...(input.checkpoint_id === undefined
      ? {}
      : { checkpoint_id: identifier('checkpoint_id', input.checkpoint_id) }),
    ...(input.operation_id === undefined
      ? {}
      : { operation_id: identifier('operation_id', input.operation_id) }),
    ...(input.tool_call_id === undefined
      ? {}
      : { tool_call_id: identifier('tool_call_id', input.tool_call_id) }),
    related_artifact_refs: normalizeArtifactRefs(
      input.related_artifact_refs,
      'related_artifact_refs',
    ),
    retryable: input.retryable,
    recoverable: input.recoverable,
    ...(input.last_stable_snapshot_id === undefined
      ? {}
      : { last_stable_snapshot_id: identifier('last_stable_snapshot_id', input.last_stable_snapshot_id) }),
    ...(input.cause_reference === undefined
      ? {}
      : { cause_reference: identifier('cause_reference', input.cause_reference) }),
    safe_summary: boundedText('safe_summary', input.safe_summary, 2048),
    occurred_at: timestamp('occurred_at', input.occurred_at),
    sequence: sequence('sequence', input.sequence),
  })
}

export function createFailureRecord(input: CreateFailureRecordInput): FailureRecord {
  const core = normalizeFailureCore(input)
  return Object.freeze({
    ...core,
    failure_digest: sha256Canonical(['failure-record/v1', core]),
  })
}

export function parseFailureRecord(value: unknown): FailureRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SnapshotRecoveryError('FAILURE_CONTRACT_FAILURE', 'FailureRecord must be an object')
  }
  const record = value as Record<string, unknown>
  if (record.schema_version !== SNAPSHOT_RECOVERY_SCHEMA_VERSION) {
    throw new SnapshotRecoveryError('FAILURE_SCHEMA_FAILURE', 'Unsupported FailureRecord schema version')
  }
  const normalized = createFailureRecord(record as unknown as CreateFailureRecordInput)
  if (record.failure_digest !== normalized.failure_digest) {
    throw new FailureReplayConflictError('FailureRecord digest does not match immutable content')
  }
  return normalized
}

export class FailureRegistry {
  private readonly failures = new Map<string, FailureRecord>()

  constructor(private readonly traceBinding: TraceBinding = {}) {}

  async record(failure: FailureRecord): Promise<FailureRecord> {
    const normalized = parseFailureRecord(failure)
    const existing = this.failures.get(normalized.failure_id)
    if (existing !== undefined) {
      if (existing.failure_digest !== normalized.failure_digest) {
        throw new FailureReplayConflictError(
          `Failure ${normalized.failure_id} was reused with different content`,
        )
      }
      return existing
    }
    this.failures.set(normalized.failure_id, normalized)
    await emitRecoveryTrace(this.traceBinding, {
      event_type: 'FAILURE_RECORDED',
      status: 'FAILED',
      failure_id: normalized.failure_id,
      artifact_refs: normalized.related_artifact_refs,
      error_metadata: {
        name: 'FailureRecord',
        message: normalized.safe_summary,
        code: normalized.failure_class,
      },
      causal_parent_ref: normalized.cause_reference,
    })
    return normalized
  }

  get(failureId: string): FailureRecord | undefined {
    return this.failures.get(failureId)
  }

  read(): readonly FailureRecord[] {
    return Object.freeze([...this.failures.values()])
  }
}

export type ArtifactLineageRecord = Readonly<{
  schema_version: typeof SNAPSHOT_RECOVERY_SCHEMA_VERSION
  artifact_id: string
  artifact_type: ArtifactKind
  artifact_ref: Readonly<ArtifactRef>
  produced_by: string
  produced_in_execution_domain: string
  produced_at_checkpoint?: string
  created_at: string
  depends_on: readonly string[]
  consumed_by: readonly string[]
  version: string
  content_identity: string
  validation_status: ArtifactTrustStatus
  lineage_digest: string
}>

export type CreateArtifactLineageRecordInput = Readonly<{
  artifact_type?: ArtifactKind
  artifact_ref: ArtifactRef
  produced_by: string
  produced_in_execution_domain: string
  produced_at_checkpoint?: string
  created_at: string
  depends_on?: readonly string[]
  consumed_by?: readonly string[]
  version?: string
  content_identity?: string
  validation_status?: ArtifactTrustStatus
}>

type ArtifactLineageCore = Omit<ArtifactLineageRecord, 'lineage_digest'>

function normalizeArtifactLineageCore(
  input: CreateArtifactLineageRecordInput,
): ArtifactLineageCore {
  const artifactRef = freezeArtifactRef(input.artifact_ref)
  const artifactId = identifier('artifact_id', artifactRef.artifact_id)
  const dependsOn = uniqueIdentifiers('depends_on', input.depends_on)
  if (dependsOn.includes(artifactId)) {
    throw new SnapshotRecoveryError('ARTIFACT_LINEAGE_CYCLE', 'Artifact cannot depend on itself')
  }
  const consumedBy = uniqueIdentifiers('consumed_by', input.consumed_by)
  const contentIdentity = input.content_identity === undefined
    ? sha256Canonical(['artifact-content/v1', artifactIdentity(artifactRef)])
    : boundedText('content_identity', input.content_identity, 512)
  return Object.freeze({
    schema_version: SNAPSHOT_RECOVERY_SCHEMA_VERSION,
    artifact_id: artifactId,
    artifact_type: input.artifact_type ?? artifactRef.kind,
    artifact_ref: artifactRef,
    produced_by: identifier('produced_by', input.produced_by),
    produced_in_execution_domain: identifier(
      'produced_in_execution_domain',
      input.produced_in_execution_domain,
    ),
    ...(input.produced_at_checkpoint === undefined
      ? {}
      : { produced_at_checkpoint: identifier('produced_at_checkpoint', input.produced_at_checkpoint) }),
    created_at: timestamp('created_at', input.created_at),
    depends_on: dependsOn,
    consumed_by: consumedBy,
    version: boundedText('version', input.version ?? artifactRef.sha256, 256),
    content_identity: contentIdentity,
    validation_status: enumValue(
      'validation_status',
      ARTIFACT_TRUST_STATUSES,
      input.validation_status ?? 'UNVALIDATED',
    ),
  })
}

function artifactLineageIdentity(record: ArtifactLineageRecord): string {
  return sha256Canonical([
    record.artifact_id,
    artifactIdentity(record.artifact_ref),
    record.produced_by,
    record.produced_in_execution_domain,
    record.depends_on,
    record.version,
    record.content_identity,
  ])
}

function withLineageDigest(core: ArtifactLineageCore): ArtifactLineageRecord {
  // Callers may spread a prior record: hash only normalized content, never its old digest.
  const normalized = normalizeArtifactLineageCore(core)
  return Object.freeze({
    ...normalized,
    lineage_digest: sha256Canonical(['artifact-lineage/v1', normalized]),
  })
}

export function createArtifactLineageRecord(
  input: CreateArtifactLineageRecordInput,
): ArtifactLineageRecord {
  return withLineageDigest(normalizeArtifactLineageCore(input))
}

export function parseArtifactLineageRecord(value: unknown): ArtifactLineageRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SnapshotRecoveryError(
      'ARTIFACT_LINEAGE_CONTRACT_FAILURE',
      'ArtifactLineageRecord must be an object',
    )
  }
  const record = value as Record<string, unknown>
  if (record.schema_version !== SNAPSHOT_RECOVERY_SCHEMA_VERSION) {
    throw new SnapshotRecoveryError(
      'ARTIFACT_LINEAGE_SCHEMA_FAILURE',
      'Unsupported ArtifactLineageRecord schema version',
    )
  }
  const normalized = createArtifactLineageRecord(
    record as unknown as CreateArtifactLineageRecordInput,
  )
  if (record.artifact_id !== normalized.artifact_id
    || record.lineage_digest !== normalized.lineage_digest) {
    throw new ArtifactLineageConflictError(
      'ArtifactLineageRecord digest does not match immutable content',
    )
  }
  return normalized
}

export class ArtifactLineageRegistry {
  private readonly records = new Map<string, ArtifactLineageRecord>()

  constructor(private readonly traceBinding: TraceBinding = {}) {}

  register(record: ArtifactLineageRecord): ArtifactLineageRecord {
    const normalized = parseArtifactLineageRecord(record)
    const existing = this.records.get(normalized.artifact_id)
    if (existing !== undefined) {
      if (artifactLineageIdentity(existing) !== artifactLineageIdentity(normalized)) {
        throw new ArtifactLineageConflictError(
          `Artifact ${normalized.artifact_id} was reused with different lineage`,
        )
      }
      return existing
    }
    for (const dependencyId of normalized.depends_on) {
      const dependency = this.records.get(dependencyId)
      if (dependency === undefined) {
        throw new ArtifactLineageConflictError(
          `Artifact ${normalized.artifact_id} references unknown dependency ${dependencyId}`,
        )
      }
      if (normalized.validation_status === 'VALID'
        && dependency.validation_status !== 'VALID') {
        throw new SnapshotRecoveryError(
          'ARTIFACT_REVALIDATION_REQUIRED',
          `Artifact ${normalized.artifact_id} cannot be registered VALID while ${dependencyId} is not VALID`,
        )
      }
      if (this.dependsOn(dependencyId, normalized.artifact_id)) {
        throw new ArtifactLineageConflictError(
          `Artifact ${normalized.artifact_id} would introduce a lineage cycle`,
        )
      }
    }
    this.records.set(normalized.artifact_id, normalized)
    for (const dependencyId of normalized.depends_on) {
      const dependency = this.records.get(dependencyId)!
      const consumers = uniqueIdentifiers(
        'consumed_by',
        [...dependency.consumed_by, normalized.artifact_id],
      )
      this.records.set(dependencyId, withLineageDigest({
        ...dependency,
        consumed_by: consumers,
      }))
    }
    return this.records.get(normalized.artifact_id)!
  }

  get(artifactId: string): ArtifactLineageRecord | undefined {
    return this.records.get(artifactId)
  }

  read(): readonly ArtifactLineageRecord[] {
    return Object.freeze([...this.records.values()])
  }

  markValid(artifactId: string): ArtifactLineageRecord {
    const record = this.require(artifactId)
    for (const dependencyId of record.depends_on) {
      const dependency = this.require(dependencyId)
      if (dependency.validation_status !== 'VALID') {
        throw new SnapshotRecoveryError(
          'ARTIFACT_REVALIDATION_REQUIRED',
          `Artifact ${artifactId} depends on ${dependencyId}, which is not VALID`,
        )
      }
    }
    return this.replace(record, 'VALID')
  }

  markSuspect(artifactId: string): ArtifactLineageRecord {
    return this.replace(this.require(artifactId), 'SUSPECT')
  }

  invalidate(
    artifactId: string,
    status: 'INVALID' | 'STALE' = 'INVALID',
  ): readonly ArtifactLineageRecord[] {
    const root = this.require(artifactId)
    const affected = [root.artifact_id, ...this.descendants(root.artifact_id)]
    const changed: ArtifactLineageRecord[] = []
    for (const affectedId of affected) {
      const current = this.require(affectedId)
      const nextStatus = affectedId === root.artifact_id
        ? status
        : 'REQUIRES_REVALIDATION'
      if (current.validation_status === nextStatus) continue
      changed.push(this.replace(current, nextStatus))
    }
    if (changed.length > 0) {
      void emitRecoveryTrace(this.traceBinding, {
        event_type: 'ARTIFACT_INVALIDATED',
        status: 'SUCCEEDED',
        artifact_refs: changed.map(item => item.artifact_ref),
        error_metadata: {
          name: 'ArtifactLineageInvalidation',
          message: `Artifact ${artifactId} invalidated ${changed.length} lineage record(s)`,
          code: status,
        },
      })
    }
    return Object.freeze(changed)
  }

  private replace(
    record: ArtifactLineageRecord,
    status: ArtifactTrustStatus,
  ): ArtifactLineageRecord {
    const replaced = withLineageDigest({ ...record, validation_status: status })
    this.records.set(record.artifact_id, replaced)
    return replaced
  }

  private require(artifactId: string): ArtifactLineageRecord {
    const record = this.records.get(identifier('artifact_id', artifactId))
    if (record === undefined) {
      throw new SnapshotRecoveryError(
        'ARTIFACT_LINEAGE_MISSING',
        `Artifact lineage ${artifactId} is not registered`,
      )
    }
    return record
  }

  private descendants(artifactId: string): readonly string[] {
    const result: string[] = []
    const pending = [...this.require(artifactId).consumed_by]
    const visited = new Set<string>()
    while (pending.length > 0) {
      const current = pending.shift()!
      if (visited.has(current)) continue
      visited.add(current)
      result.push(current)
      const record = this.records.get(current)
      if (record !== undefined) pending.push(...record.consumed_by)
    }
    return result
  }

  private dependsOn(sourceId: string, targetId: string): boolean {
    const pending = [sourceId]
    const visited = new Set<string>()
    while (pending.length > 0) {
      const current = pending.shift()!
      if (current === targetId) return true
      if (visited.has(current)) continue
      visited.add(current)
      const record = this.records.get(current)
      if (record !== undefined) pending.push(...record.depends_on)
    }
    return false
  }
}

export type RecoveryDecision = Readonly<{
  schema_version: typeof SNAPSHOT_RECOVERY_SCHEMA_VERSION
  recovery_id: string
  recovery_attempt_id: string
  source_failure_id: string
  source_execution_domain_id?: string
  source_agent_id?: string
  source_snapshot_id?: string
  action: RecoveryAction
  owner: RecoveryOwner
  operation_id?: string
  artifact_refs: readonly Readonly<ArtifactRef>[]
  validated_artifact_refs: readonly Readonly<ArtifactRef>[]
  replacement_handoff_id?: string
  replacement_agent_id?: string
  replacement_execution_domain_id?: string
  reason: string
  preserves_failure_history: true
  created_at: string
  sequence: number
  decision_digest: string
}>

export type CreateRecoveryDecisionInput = Readonly<{
  recovery_id: string
  recovery_attempt_id: string
  source_failure_id: string
  source_execution_domain_id?: string
  source_agent_id?: string
  source_snapshot_id?: string
  action: RecoveryAction
  owner: RecoveryOwner
  operation_id?: string
  artifact_refs?: readonly ArtifactRef[]
  validated_artifact_refs?: readonly ArtifactRef[]
  replacement_handoff_id?: string
  replacement_agent_id?: string
  replacement_execution_domain_id?: string
  reason: string
  created_at: string
  sequence: number
}>

type RecoveryDecisionCore = Omit<RecoveryDecision, 'decision_digest'>

function normalizeRecoveryDecisionCore(
  input: CreateRecoveryDecisionInput,
): RecoveryDecisionCore {
  const action = enumValue('action', RECOVERY_ACTIONS, input.action)
  const sourceExecutionDomainId = input.source_execution_domain_id === undefined
    ? undefined
    : identifier('source_execution_domain_id', input.source_execution_domain_id)
  const sourceAgentId = input.source_agent_id === undefined
    ? undefined
    : identifier('source_agent_id', input.source_agent_id)
  const sourceSnapshotId = input.source_snapshot_id === undefined
    ? undefined
    : identifier('source_snapshot_id', input.source_snapshot_id)
  const operationId = input.operation_id === undefined
    ? undefined
    : identifier('operation_id', input.operation_id)
  const replacementHandoffId = input.replacement_handoff_id === undefined
    ? undefined
    : identifier('replacement_handoff_id', input.replacement_handoff_id)
  const replacementAgentId = input.replacement_agent_id === undefined
    ? undefined
    : identifier('replacement_agent_id', input.replacement_agent_id)
  const replacementDomainId = input.replacement_execution_domain_id === undefined
    ? undefined
    : identifier(
        'replacement_execution_domain_id',
        input.replacement_execution_domain_id,
      )
  const artifactRefs = normalizeArtifactRefs(input.artifact_refs, 'artifact_refs')
  const validatedArtifactRefs = normalizeArtifactRefs(
    input.validated_artifact_refs,
    'validated_artifact_refs',
  )
  if (['RESTORE_LAST_SNAPSHOT', 'SPAWN_REPLACEMENT_EXECUTOR'].includes(action)
    && sourceSnapshotId === undefined) {
    throw new SnapshotRecoveryError(
      'RECOVERY_SNAPSHOT_REQUIRED',
      `${action} requires the last stable Snapshot`,
    )
  }
  if (action === 'RETRY_CURRENT_STEP' && (
    sourceExecutionDomainId === undefined || operationId === undefined
  )) {
    throw new SnapshotRecoveryError(
      'RECOVERY_OPERATION_ID_REQUIRED',
      'RETRY_CURRENT_STEP requires a domain and replay operation identity',
    )
  }
  if (action === 'RESUME_SAME_EXECUTOR' && sourceExecutionDomainId === undefined) {
    throw new SnapshotRecoveryError(
      'RECOVERY_DOMAIN_REQUIRED',
      'RESUME_SAME_EXECUTOR requires the source domain identity',
    )
  }
  if (action === 'REVALIDATE_EXISTING_ARTIFACT' && artifactRefs.length === 0) {
    throw new SnapshotRecoveryError(
      'RECOVERY_ARTIFACT_REQUIRED',
      'REVALIDATE_EXISTING_ARTIFACT requires artifact references',
    )
  }
  if (action === 'INVALIDATE_DESCENDANT_ARTIFACTS' && artifactRefs.length === 0) {
    throw new SnapshotRecoveryError(
      'RECOVERY_ARTIFACT_REQUIRED',
      'INVALIDATE_DESCENDANT_ARTIFACTS requires upstream artifact references',
    )
  }
  if (action === 'SPAWN_REPLACEMENT_EXECUTOR' && (
    replacementHandoffId === undefined || replacementAgentId === undefined
  )) {
    throw new SnapshotRecoveryError(
      'RECOVERY_REPLACEMENT_IDENTITY_REQUIRED',
      'Replacement recovery requires a new Handoff and agent identity',
    )
  }
  if (replacementDomainId !== undefined && replacementDomainId === sourceExecutionDomainId) {
    throw new SnapshotRecoveryError(
      'RECOVERY_REPLACEMENT_IDENTITY_REQUIRED',
      'Replacement domain must differ from the failed source domain',
    )
  }
  return Object.freeze({
    schema_version: SNAPSHOT_RECOVERY_SCHEMA_VERSION,
    recovery_id: identifier('recovery_id', input.recovery_id),
    recovery_attempt_id: identifier('recovery_attempt_id', input.recovery_attempt_id),
    source_failure_id: identifier('source_failure_id', input.source_failure_id),
    ...(sourceExecutionDomainId === undefined
      ? {}
      : { source_execution_domain_id: sourceExecutionDomainId }),
    ...(sourceAgentId === undefined ? {} : { source_agent_id: sourceAgentId }),
    ...(sourceSnapshotId === undefined ? {} : { source_snapshot_id: sourceSnapshotId }),
    action,
    owner: normalizeOwner(input.owner),
    ...(operationId === undefined ? {} : { operation_id: operationId }),
    artifact_refs: artifactRefs,
    validated_artifact_refs: validatedArtifactRefs,
    ...(replacementHandoffId === undefined
      ? {}
      : { replacement_handoff_id: replacementHandoffId }),
    ...(replacementAgentId === undefined
      ? {}
      : { replacement_agent_id: replacementAgentId }),
    ...(replacementDomainId === undefined
      ? {}
      : { replacement_execution_domain_id: replacementDomainId }),
    reason: boundedText('reason', input.reason, 2048),
    preserves_failure_history: true,
    created_at: timestamp('created_at', input.created_at),
    sequence: sequence('sequence', input.sequence),
  })
}

export function createRecoveryDecision(
  input: CreateRecoveryDecisionInput,
): RecoveryDecision {
  const core = normalizeRecoveryDecisionCore(input)
  return Object.freeze({
    ...core,
    decision_digest: sha256Canonical(['recovery-decision/v1', core]),
  })
}

export function parseRecoveryDecision(value: unknown): RecoveryDecision {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SnapshotRecoveryError('RECOVERY_CONTRACT_FAILURE', 'RecoveryDecision must be an object')
  }
  const record = value as Record<string, unknown>
  if (record.schema_version !== SNAPSHOT_RECOVERY_SCHEMA_VERSION) {
    throw new SnapshotRecoveryError('RECOVERY_SCHEMA_FAILURE', 'Unsupported RecoveryDecision schema version')
  }
  const normalized = createRecoveryDecision(record as unknown as CreateRecoveryDecisionInput)
  if (record.decision_digest !== normalized.decision_digest) {
    throw new RecoveryReplayConflictError('RecoveryDecision digest does not match immutable content')
  }
  return normalized
}

export class RecoveryRegistry {
  private readonly decisions = new Map<string, RecoveryDecision>()

  constructor(
    private readonly dependencies: Readonly<{
      failures?: FailureRegistry
      snapshots?: SnapshotRegistry
      lineage?: ArtifactLineageRegistry
      traceBinding?: TraceBinding
    }> = {},
  ) {}

  async decide(input: RecoveryDecision | CreateRecoveryDecisionInput): Promise<RecoveryDecision> {
    const normalized = 'decision_digest' in input
      ? parseRecoveryDecision(input)
      : createRecoveryDecision(input)
    const existing = this.decisions.get(normalized.recovery_id)
    if (existing !== undefined) {
      if (existing.decision_digest !== normalized.decision_digest) {
        throw new RecoveryReplayConflictError(
          `Recovery ${normalized.recovery_id} was reused with different content`,
        )
      }
      return existing
    }
    const failure = this.dependencies.failures?.get(normalized.source_failure_id)
    if (this.dependencies.failures !== undefined && failure === undefined) {
      throw new SnapshotRecoveryError(
        'RECOVERY_FAILURE_MISSING',
        `Recovery references unknown FailureRecord ${normalized.source_failure_id}`,
      )
    }
    if (normalized.source_snapshot_id !== undefined
      && this.dependencies.snapshots?.get(normalized.source_snapshot_id) === undefined) {
      throw new SnapshotRecoveryError(
        'RECOVERY_SNAPSHOT_MISSING',
        `Recovery references unknown Snapshot ${normalized.source_snapshot_id}`,
      )
    }
    if (
      failure !== undefined
      && normalized.source_execution_domain_id !== undefined
      && failure.execution_domain_id !== undefined
      && normalized.source_execution_domain_id !== failure.execution_domain_id
    ) {
      throw new SnapshotRecoveryError(
        'RECOVERY_FAILURE_BINDING_FAILURE',
        'Recovery source domain does not match its FailureRecord',
      )
    }
    if (this.dependencies.lineage !== undefined) {
      for (const artifact of normalized.validated_artifact_refs) {
        const lineage = this.dependencies.lineage.get(artifact.artifact_id)
        if (
          lineage === undefined
          || artifactIdentity(lineage.artifact_ref) !== artifactIdentity(artifact)
          || lineage.validation_status !== 'VALID'
        ) {
          throw new SnapshotRecoveryError(
            'RECOVERY_ARTIFACT_NOT_VALIDATED',
            `Recovery artifact ${artifact.artifact_id} is not currently VALID`,
          )
        }
      }
    }
    this.decisions.set(normalized.recovery_id, normalized)
    await emitRecoveryTrace(this.dependencies.traceBinding ?? {}, {
      event_type: 'RECOVERY_DECIDED',
      status: 'SUCCEEDED',
      recovery_id: normalized.recovery_id,
      recovery_attempt_id: normalized.recovery_attempt_id,
      failure_id: normalized.source_failure_id,
      snapshot_id: normalized.source_snapshot_id,
      artifact_refs: [
        ...normalized.artifact_refs,
        ...normalized.validated_artifact_refs,
      ],
      causal_parent_ref: normalized.source_failure_id,
    })
    return normalized
  }

  get(recoveryId: string): RecoveryDecision | undefined {
    return this.decisions.get(recoveryId)
  }

  read(): readonly RecoveryDecision[] {
    return Object.freeze([...this.decisions.values()])
  }
}

export type CreateReplacementHandoffInput = Readonly<{
  decision: RecoveryDecision
  failure: FailureRecord
  source_snapshot: SnapshotContract
  source_handoff: HandoffContract
  supervisor_agent_id: string
  target_agent_id: string
  budget_ref: string
  budget_limit: BudgetLimits
  resource_scope_ref: string
  objective?: string
  constraints?: readonly string[]
  allowed_tools?: readonly string[]
  expected_outputs?: readonly string[]
  acceptance_criteria?: readonly HandoffCriterion[]
  mandatory_checkpoints?: readonly string[]
}>

function uniqueHandoffInputs(inputs: readonly HandoffInput[]): readonly HandoffInput[] {
  const seen = new Set<string>()
  const normalized: HandoffInput[] = []
  for (const input of inputs) {
    if (seen.has(input.name)) continue
    seen.add(input.name)
    normalized.push(input)
  }
  return Object.freeze(normalized)
}

export function createReplacementExecutorHandoff(
  input: CreateReplacementHandoffInput,
): HandoffContract {
  const {
    decision,
    failure,
    source_snapshot: snapshot,
    source_handoff: sourceHandoff,
  } = input
  if (decision.action !== 'SPAWN_REPLACEMENT_EXECUTOR') {
    throw new SnapshotRecoveryError(
      'RECOVERY_ACTION_MISMATCH',
      'Replacement Handoff requires SPAWN_REPLACEMENT_EXECUTOR',
    )
  }
  if (decision.source_failure_id !== failure.failure_id) {
    throw new SnapshotRecoveryError(
      'RECOVERY_FAILURE_BINDING_FAILURE',
      'Replacement Handoff does not reference its source FailureRecord',
    )
  }
  if (decision.source_snapshot_id !== snapshot.snapshot_id) {
    throw new SnapshotRecoveryError(
      'RECOVERY_SNAPSHOT_BINDING_FAILURE',
      'Replacement Handoff does not reference its source Snapshot',
    )
  }
  if (
    snapshot.handoff_id !== sourceHandoff.handoff_id
    || snapshot.handoff_revision !== sourceHandoff.handoff_revision
    || snapshot.handoff_contract_digest !== sourceHandoff.contract_digest
  ) {
    throw new SnapshotRecoveryError(
      'RECOVERY_HANDOFF_BINDING_FAILURE',
      'Source Snapshot does not match the failed Handoff contract',
    )
  }
  const supervisorAgentId = identifier('supervisor_agent_id', input.supervisor_agent_id)
  const targetAgentId = identifier('target_agent_id', input.target_agent_id)
  if (targetAgentId === supervisorAgentId || targetAgentId === sourceHandoff.target_agent_id) {
    throw new SnapshotRecoveryError(
      'RECOVERY_REPLACEMENT_IDENTITY_REQUIRED',
      'Replacement Executor must have a new identity distinct from Supervisor and Executor A',
    )
  }
  if (decision.replacement_agent_id !== targetAgentId) {
    throw new SnapshotRecoveryError(
      'RECOVERY_REPLACEMENT_IDENTITY_REQUIRED',
      'Replacement decision agent identity does not match the new Handoff',
    )
  }
  const newHandoffId = identifier(
    'replacement_handoff_id',
    decision.replacement_handoff_id,
  )
  const allowedTools = input.allowed_tools === undefined
    ? sourceHandoff.allowed_tools
    : [...new Set(input.allowed_tools)]
  if (allowedTools.some(tool => !sourceHandoff.allowed_tools.includes(tool))) {
    throw new SnapshotRecoveryError(
      'RECOVERY_SCOPE_EXPANSION',
      'Replacement Handoff cannot expand the failed Handoff tool scope',
    )
  }
  const validatedArtifactRefs = decision.validated_artifact_refs
  const contextRefs = [
    ...sourceHandoff.context_refs,
    snapshot.snapshot_id,
    snapshot.context_state_ref,
    snapshot.permission_state_ref,
    snapshot.budget_state_ref,
  ]
  const dependencyRefs = [
    ...sourceHandoff.dependency_refs,
    ...validatedArtifactRefs.map(artifact => artifact.artifact_id),
  ]
  const recoveryConstraints = [
    ...sourceHandoff.constraints,
    `Continue only from stable Snapshot ${snapshot.snapshot_id}.`,
    `Preserve FailureRecord ${failure.failure_id} and Recovery ${decision.recovery_id}.`,
  ]
  const recoveryInputs = uniqueHandoffInputs([
    ...sourceHandoff.inputs,
    { name: 'recovery_snapshot', ref: snapshot.snapshot_id },
    { name: 'failure_record', ref: failure.failure_id },
    { name: 'recovery_attempt', ref: decision.recovery_attempt_id },
  ])
  return createHandoffContract({
    schema_version: sourceHandoff.schema_version,
    handoff_id: newHandoffId,
    assignment_id: sourceHandoff.assignment_id,
    handoff_revision: sourceHandoff.handoff_revision + 1,
    task_id: sourceHandoff.task_id,
    parent_task_id: sourceHandoff.parent_task_id,
    source_agent_id: supervisorAgentId,
    target_agent_id: targetAgentId,
    target_role: 'executor',
    objective: input.objective ?? `Recover the failed Executor path: ${sourceHandoff.objective}`,
    constraints: input.constraints === undefined
      ? recoveryConstraints
      : [...recoveryConstraints, ...input.constraints],
    inputs: recoveryInputs,
    artifact_refs: validatedArtifactRefs,
    allowed_tools: allowedTools,
    resource_scope_ref: input.resource_scope_ref,
    budget_ref: input.budget_ref,
    budget_limit: input.budget_limit,
    expected_outputs: input.expected_outputs ?? sourceHandoff.expected_outputs,
    acceptance_criteria: input.acceptance_criteria ?? sourceHandoff.acceptance_criteria,
    mandatory_checkpoints: input.mandatory_checkpoints ?? sourceHandoff.mandatory_checkpoints,
    context_refs: contextRefs,
    dependency_refs: dependencyRefs,
    created_from_checkpoint: snapshot.checkpoint_id,
    previous_contract_digest: sourceHandoff.contract_digest,
    revision_reason: `Recovery ${decision.recovery_id} replaces failed attempt ${failure.execution_attempt_id ?? 'unknown'}.`,
    supersedes_handoff_id: sourceHandoff.handoff_id,
  })
}

export class RecoveryRuntime {
  readonly snapshots: SnapshotRegistry
  readonly failures: FailureRegistry
  readonly lineage: ArtifactLineageRegistry
  readonly decisions: RecoveryRegistry

  constructor(options: TraceBinding = {}) {
    this.snapshots = new SnapshotRegistry(options)
    this.failures = new FailureRegistry(options)
    this.lineage = new ArtifactLineageRegistry(options)
    this.decisions = new RecoveryRegistry({
      failures: this.failures,
      snapshots: this.snapshots,
      lineage: this.lineage,
      traceBinding: options,
    })
  }
}

export function snapshotContentIdentity(snapshot: SnapshotContract): string {
  return snapshot.content_identity
}

export function snapshotContractDigest(snapshot: SnapshotContract): string {
  return snapshot.snapshot_digest
}

export function failureRecordDigest(failure: FailureRecord): string {
  return failure.failure_digest
}

export function artifactLineageDigest(record: ArtifactLineageRecord): string {
  return record.lineage_digest
}

export function recoveryDecisionDigest(decision: RecoveryDecision): string {
  return decision.decision_digest
}
