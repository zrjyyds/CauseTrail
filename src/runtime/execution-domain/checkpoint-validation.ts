import {
  ArtifactRefSchema,
  type ArtifactRef,
} from '../../integration/supervisor-contract-v1/index.js'
import {
  canonicalJson,
  sha256Canonical,
} from '../../integration/supervisor-contract-v1/semantics.js'
import {
  assertRuntimeIdentifier,
  type AgentIdentity,
} from '../identity.js'
import type { JsonValue } from '../agent-context.js'
import { createRuntimeErrorMetadata, type TraceCollector } from '../trace/index.js'
import type { HandoffContract } from './handoff.js'
import type { ExecutionDomain } from './execution-domain.js'

export const CHECKPOINT_VALIDATION_SCHEMA_VERSION =
  'minicode-checkpoint-validation/v1' as const

export const CHECKPOINT_TYPES = ['MANDATORY', 'DYNAMIC'] as const
export type CheckpointType = (typeof CHECKPOINT_TYPES)[number]

export const CHECKPOINT_STATUSES = [
  'PENDING',
  'WAITING_FOR_EVIDENCE',
  'READY_FOR_VALIDATION',
  'VALIDATING',
  'APPROVED',
  'REJECTED',
  'ESCALATED',
  'CANCELLED',
] as const
export type CheckpointStatus = (typeof CHECKPOINT_STATUSES)[number]

export const EVIDENCE_TYPES = [
  'ARTIFACT',
  'TEST_RESULT',
  'TRACE_EVENT_RANGE',
  'TOOL_RESULT',
  'STATE_ASSERTION',
  'EXTERNAL_RESULT_REFERENCE',
] as const
export type EvidenceType = (typeof EVIDENCE_TYPES)[number]

export const VALIDATION_STATUSES = ['PASS', 'FAIL', 'INCONCLUSIVE'] as const
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number]

export const CHECKPOINT_DECISIONS = [
  'APPROVE_CONTINUE',
  'REJECT_RETRY',
  'REJECT_RECOVER',
  'REQUEST_MORE_EVIDENCE',
  'ESCALATE',
  'ABORT',
] as const
export type CheckpointDecisionKind = (typeof CHECKPOINT_DECISIONS)[number]

export const CHECKPOINT_FAILURE_CODES = [
  'CHECKPOINT_EVIDENCE_MISSING',
  'CHECKPOINT_STALE_EVIDENCE',
  'HANDOFF_REVISION_MISMATCH',
  'CHECKPOINT_BARRIER_VIOLATION',
  'CHECKPOINT_REPLAY_CONFLICT',
  'CHECKPOINT_DECISION_REPLAY_CONFLICT',
  'VALIDATION_REPLAY_CONFLICT',
  'EVIDENCE_REPLAY_CONFLICT',
  'VALIDATOR_FAILURE',
  'VALIDATION_FAILED',
  'VALIDATION_INCONCLUSIVE',
  'CHECKPOINT_DECISION_FAILURE',
  'CHECKPOINT_STATE_FAILURE',
  'CHECKPOINT_DOMAIN_MISMATCH',
  'CHECKPOINT_HANDOFF_MISMATCH',
  'CHECKPOINT_CRITERIA_MISMATCH',
  'CHECKPOINT_DECISION_AUTHORITY',
  'VALIDATOR_IDENTITY_MISMATCH',
  'INVALID_CONTEXT_PROJECTION',
  'CHECKPOINT_CANCELLED',
] as const
export type CheckpointFailureCode = (typeof CHECKPOINT_FAILURE_CODES)[number]

export type CheckpointJsonObject = Readonly<Record<string, JsonValue>>

export type CheckpointTrigger = Readonly<{
  code: string
  owner?: string
  causal_event_ref?: string
  metadata?: CheckpointJsonObject
}>

export type CheckpointValidationPolicy = Readonly<{
  inconclusive_transition: 'WAITING_FOR_EVIDENCE' | 'ESCALATED'
}>

export type CheckpointEvidenceRequirement = Readonly<{
  criterion_id: string
  evidence_type: EvidenceType
  description?: string
}>

export type CheckpointAssertion = Readonly<{
  criterion_id: string
  description: string
  check?: 'REFERENCE_IDENTITY' | 'TEST_RESULT' | 'SCHEMA_VALID'
  evidence_type?: EvidenceType
  expected_evidence_id?: string
  expected_content_identity?: string
}>

export type CheckpointAcceptanceCriteriaRef = Readonly<{
  handoff_criteria_ids: readonly string[]
  checkpoint_criteria: readonly CheckpointAssertion[]
}>

export type CheckpointAcceptanceCriteriaInput =
  | readonly string[]
  | Readonly<{
      handoff_criteria_ids?: readonly string[]
      checkpoint_criteria?: readonly CheckpointAssertion[]
    }>

export type CheckpointContract = Readonly<{
  schema_version: typeof CHECKPOINT_VALIDATION_SCHEMA_VERSION
  checkpoint_id: string
  checkpoint_type: CheckpointType
  execution_domain_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest?: string
  trigger: CheckpointTrigger
  required_evidence: readonly CheckpointEvidenceRequirement[]
  acceptance_criteria_ref: CheckpointAcceptanceCriteriaRef
  validation_policy: CheckpointValidationPolicy
  created_by: string
  logical_sequence: number
  causal_parent_ref?: string
  deduplication_key?: string
  checkpoint_digest: string
}>

export type CreateCheckpointContractInput = Readonly<{
  checkpoint_id: string
  checkpoint_type: CheckpointType
  execution_domain_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest?: string
  trigger: CheckpointTrigger
  required_evidence?: readonly CheckpointEvidenceRequirement[]
  acceptance_criteria_ref: CheckpointAcceptanceCriteriaInput
  validation_policy?: Partial<CheckpointValidationPolicy>
  created_by: string
  logical_sequence: number
  causal_parent_ref?: string
  deduplication_key?: string
}>

export type EvidenceRef = Readonly<{
  schema_version: typeof CHECKPOINT_VALIDATION_SCHEMA_VERSION
  evidence_id: string
  evidence_type: EvidenceType
  produced_by: string
  execution_domain_id: string
  checkpoint_id: string
  handoff_id: string
  handoff_revision: number
  artifact_ref?: Readonly<ArtifactRef>
  content_identity: string
  assertion_supported: readonly string[]
  trace_ref?: string
  logical_sequence: number
  metadata?: CheckpointJsonObject
  evidence_digest: string
}>

export type CreateEvidenceRefInput = Readonly<{
  evidence_id: string
  evidence_type: EvidenceType
  produced_by: string
  execution_domain_id: string
  checkpoint_id: string
  handoff_id: string
  handoff_revision: number
  artifact_ref?: ArtifactRef
  content_identity: string
  assertion_supported: readonly string[]
  trace_ref?: string
  logical_sequence: number
  metadata?: CheckpointJsonObject
}>

export type ValidationContextProjection = CheckpointJsonObject

export type ValidationRequest = Readonly<{
  schema_version: typeof CHECKPOINT_VALIDATION_SCHEMA_VERSION
  validation_id: string
  checkpoint_id: string
  execution_domain_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest?: string
  validator_identity: string
  assertions: readonly CheckpointAssertion[]
  evidence_refs: readonly EvidenceRef[]
  artifact_refs: readonly Readonly<ArtifactRef>[]
  validation_policy: CheckpointValidationPolicy
  context_projection: ValidationContextProjection
  requested_by: string
  logical_sequence: number
  idempotency_key: string
  request_digest: string
}>

export type CreateValidationRequestInput = Readonly<{
  validation_id: string
  checkpoint_id: string
  execution_domain_id: string
  handoff_id: string
  handoff_revision: number
  handoff_contract_digest?: string
  validator_identity: string
  assertions: readonly CheckpointAssertion[]
  evidence_refs: readonly EvidenceRef[]
  artifact_refs?: readonly ArtifactRef[]
  validation_policy?: Partial<CheckpointValidationPolicy>
  context_projection: ValidationContextProjection
  requested_by: string
  logical_sequence: number
  idempotency_key?: string
}>

export type CriterionValidationResult = Readonly<{
  criterion_id: string
  status: ValidationStatus
  evidence_ref_ids: readonly string[]
  reason_code: string
  bounded_reason: string
}>

export type ValidationResult = Readonly<{
  schema_version: typeof CHECKPOINT_VALIDATION_SCHEMA_VERSION
  validation_id: string
  checkpoint_id: string
  execution_domain_id: string
  handoff_id: string
  handoff_revision: number
  validator_identity: string
  status: ValidationStatus
  assertion_results: readonly CriterionValidationResult[]
  evidence_refs: readonly EvidenceRef[]
  failure_classification?: CheckpointFailureCode
  reason_code: string
  trace_ref?: string
  logical_sequence: number
  result_digest: string
}>

export type CreateValidationResultInput = Readonly<{
  validation_id: string
  checkpoint_id: string
  execution_domain_id: string
  handoff_id: string
  handoff_revision: number
  validator_identity: string
  status: ValidationStatus
  assertion_results: readonly CriterionValidationResult[]
  evidence_refs: readonly EvidenceRef[]
  failure_classification?: CheckpointFailureCode
  reason_code: string
  trace_ref?: string
  logical_sequence: number
}>

export type CheckpointDecision = Readonly<{
  schema_version: typeof CHECKPOINT_VALIDATION_SCHEMA_VERSION
  decision_id: string
  idempotency_key: string
  checkpoint_id: string
  validation_id?: string
  decision: CheckpointDecisionKind
  decided_by: string
  reason_code: string
  logical_sequence: number
  causal_parent_ref?: string
  decision_digest: string
}>

export type CreateCheckpointDecisionInput = Readonly<{
  decision_id: string
  idempotency_key?: string
  checkpoint_id: string
  validation_id?: string
  decision: CheckpointDecisionKind
  decided_by: string
  reason_code: string
  logical_sequence: number
  causal_parent_ref?: string
}>

export class CheckpointValidationError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CheckpointValidationError'
    this.code = code
  }
}

export class CheckpointReplayConflictError extends CheckpointValidationError {
  constructor(message: string) {
    super('CHECKPOINT_REPLAY_CONFLICT', message)
    this.name = 'CheckpointReplayConflictError'
  }
}

export class ValidationReplayConflictError extends CheckpointValidationError {
  constructor(message: string) {
    super('VALIDATION_REPLAY_CONFLICT', message)
    this.name = 'ValidationReplayConflictError'
  }
}

export class CheckpointDecisionReplayConflictError extends CheckpointValidationError {
  constructor(message: string) {
    super('CHECKPOINT_DECISION_REPLAY_CONFLICT', message)
    this.name = 'CheckpointDecisionReplayConflictError'
  }
}

export class CheckpointBarrierViolationError extends CheckpointValidationError {
  constructor(operation: string) {
    super(
      'CHECKPOINT_BARRIER_VIOLATION',
      `protected operation is blocked while Checkpoint barrier is active: ${operation}`,
    )
    this.name = 'CheckpointBarrierViolationError'
  }
}

export type CheckpointBarrierState = 'INACTIVE' | 'ACTIVE' | 'RELEASED'

export type BarrierViolation = Readonly<{
  operation: string
  code: 'CHECKPOINT_BARRIER_VIOLATION'
}>

export class CheckpointBarrier {
  private stateValue: CheckpointBarrierState = 'INACTIVE'
  private readonly violationsValue: BarrierViolation[] = []

  constructor(
    private readonly onViolation?: (violation: BarrierViolation) => void,
  ) {}

  get state(): CheckpointBarrierState {
    return this.stateValue
  }

  get active(): boolean {
    return this.stateValue === 'ACTIVE'
  }

  get violations(): readonly BarrierViolation[] {
    return Object.freeze([...this.violationsValue])
  }

  activate(): void {
    if (this.stateValue === 'RELEASED') {
      throw new CheckpointValidationError(
        'CHECKPOINT_STATE_FAILURE',
        'a released Checkpoint barrier cannot be activated again',
      )
    }
    this.stateValue = 'ACTIVE'
  }

  release(): void {
    if (this.stateValue !== 'ACTIVE') {
      throw new CheckpointValidationError(
        'CHECKPOINT_STATE_FAILURE',
        `cannot release an ${this.stateValue} Checkpoint barrier`,
      )
    }
    this.stateValue = 'RELEASED'
  }

  assertProtectedContinuationAllowed(operation = 'protected continuation'): void {
    this.assertAllowed(operation)
  }

  assertArtifactMutationAllowed(operation = 'artifact mutation'): void {
    this.assertAllowed(operation)
  }

  assertSideEffectAllowed(operation = 'side effect'): void {
    this.assertAllowed(operation)
  }

  private assertAllowed(operation: string): void {
    if (!this.active) return
    const violation = Object.freeze({
      operation,
      code: 'CHECKPOINT_BARRIER_VIOLATION' as const,
    })
    this.violationsValue.push(violation)
    this.onViolation?.(violation)
    throw new CheckpointBarrierViolationError(operation)
  }
}

export type Validator = Readonly<{
  identity: string
  validate(request: ValidationRequest): ValidationResult | Promise<ValidationResult>
}>

export type DeterministicValidatorOptions = Readonly<{
  identity?: string
  /** Supplied by the read-only evidence authority, never by Executor metadata. */
  observe_evidence?: (evidence: EvidenceRef) => EvidenceObservation | undefined
}>

export type EvidenceObservation = Readonly<{
  content_identity: string
  test_result?: Readonly<{ exit_code: number; passed: number; failed: number }>
  schema_valid?: boolean
}>

export type EvidenceSubmissionResult = Readonly<{
  kind: 'NEW' | 'DUPLICATE'
  evidence: EvidenceRef
}>

export type CheckpointAdmissionResult = Readonly<{
  kind: 'ADMITTED' | 'DUPLICATE'
  checkpoint: CheckpointRuntime
}>

export type CurrentHandoffReference = Pick<
  HandoffContract,
  'handoff_id' | 'handoff_revision' | 'contract_digest'
>

export type CheckpointRuntimeOptions = Readonly<{
  contract: CheckpointContract
  handoff?: HandoffContract
  execution_domain?: ExecutionDomain
  trace?: TraceCollector
  control_authority_id?: string
  current_artifact_refs?: readonly ArtifactRef[]
  current_handoff?: () => CurrentHandoffReference
  /** Owner-installed synchronous product-version check at approval and completion. */
  assert_approval_current?: () => void
}>

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedText(field: string, value: unknown, maxLength = 4096): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > maxLength
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new TypeError(
      `${field} must be a non-empty string of at most ${maxLength} characters without control characters`,
    )
  }
  return value
}

function identifier(field: string, value: unknown): string {
  assertRuntimeIdentifier(field, value)
  return value
}

function sequence(field: string, value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`)
  }
  return value as number
}

function enumValue<T extends readonly string[]>(
  field: string,
  values: T,
  value: unknown,
): T[number] {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new TypeError(`${field} must be one of ${values.join(', ')}`)
  }
  return value as T[number]
}

function normalizeJsonValue(value: unknown, path: string, ancestors: ReadonlySet<object>): JsonValue {
  if (ancestors.size > 16) throw new TypeError(`${path} exceeds the JSON depth limit`)
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path} must contain finite numbers`)
    return value
  }
  if (typeof value !== 'object') throw new TypeError(`${path} must contain JSON values`)
  if (ancestors.has(value)) throw new TypeError(`${path} must not contain circular references`)
  const nextAncestors = new Set(ancestors)
  nextAncestors.add(value)
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item, index) => normalizeJsonValue(
      item,
      `${path}[${index}]`,
      nextAncestors,
    )))
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new TypeError(`${path} must contain plain JSON objects`)
  }
  const output: Record<string, JsonValue> = Object.create(null)
  for (const key of Object.keys(value).sort()) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new TypeError(`${path} contains an unsafe object key`)
    }
    output[key] = normalizeJsonValue(
      (value as UnknownRecord)[key],
      `${path}.${key}`,
      nextAncestors,
    )
  }
  return Object.freeze(output)
}

function normalizeJsonObject(value: unknown, path: string): CheckpointJsonObject {
  if (!isRecord(value)) throw new TypeError(`${path} must be a plain JSON object`)
  const normalized = normalizeJsonValue(value, path, new Set())
  if (JSON.stringify(normalized).length > 8192) {
    throw new TypeError(`${path} exceeds the bounded projection size`)
  }
  if (normalized === null || Array.isArray(normalized) || typeof normalized !== 'object') {
    throw new TypeError(`${path} must be a plain JSON object`)
  }
  return normalized as CheckpointJsonObject
}

const FORBIDDEN_CONTEXT_KEYS = new Set([
  'conversation_history',
  'chat_history',
  'messages',
  'private_context',
  'private_reasoning',
  'chain_of_thought',
])

function assertProjectedContext(value: ValidationContextProjection): void {
  const visit = (current: JsonValue, path: string): void => {
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${path}[${index}]`))
      return
    }
    if (current === null || typeof current !== 'object') return
    for (const [key, child] of Object.entries(current)) {
      if (FORBIDDEN_CONTEXT_KEYS.has(key.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase())) {
        throw new CheckpointValidationError(
          'INVALID_CONTEXT_PROJECTION',
          `${path}.${key} is not allowed in Validator context projection`,
        )
      }
      visit(child, `${path}.${key}`)
    }
  }
  visit(value, 'context_projection')
}

function freezeArtifactRef(artifact: ArtifactRef): Readonly<ArtifactRef> {
  const parsed = ArtifactRefSchema.parse(artifact)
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

function artifactKey(artifact: ArtifactRef): string {
  return canonicalJson([artifact.task_id, artifact.run_id, artifact.artifact_id, artifact.relative_path])
}

function assertUnique(values: readonly string[], field: string): void {
  if (values.length > 256 || new Set(values).size !== values.length) {
    throw new TypeError(`${field} must contain at most 256 unique identities`)
  }
}

function assertSchemaVersion(value: { schema_version: string }): void {
  if (value.schema_version !== CHECKPOINT_VALIDATION_SCHEMA_VERSION) {
    throw new TypeError('unsupported Checkpoint/Validation schema_version')
  }
}

function artifactIdentity(artifact: ArtifactRef): string {
  return `${artifact.sha256}:${artifact.size_bytes}:${artifact.media_type}`
}

function normalizeArtifactRefs(refs: readonly ArtifactRef[]): readonly Readonly<ArtifactRef>[] {
  const normalized = refs.map(freezeArtifactRef)
  assertUnique(normalized.map(artifactKey), 'artifact_refs')
  assertUnique(normalized.map(item => canonicalJson([item.task_id, item.run_id, item.relative_path])), 'artifact_paths')
  return Object.freeze(normalized)
}

function normalizeTrigger(input: CheckpointTrigger): CheckpointTrigger {
  const code = identifier('checkpoint.trigger.code', input.code)
  const owner = input.owner === undefined
    ? undefined
    : identifier('checkpoint.trigger.owner', input.owner)
  const causalEventRef = input.causal_event_ref === undefined
    ? undefined
    : identifier('checkpoint.trigger.causal_event_ref', input.causal_event_ref)
  const metadata = input.metadata === undefined
    ? undefined
    : normalizeJsonObject(input.metadata, 'checkpoint.trigger.metadata')
  return Object.freeze({
    code,
    ...(owner === undefined ? {} : { owner }),
    ...(causalEventRef === undefined ? {} : { causal_event_ref: causalEventRef }),
    ...(metadata === undefined ? {} : { metadata }),
  })
}

function normalizePolicy(
  input: Partial<CheckpointValidationPolicy> | undefined,
): CheckpointValidationPolicy {
  const transition = input?.inconclusive_transition ?? 'WAITING_FOR_EVIDENCE'
  if (transition !== 'WAITING_FOR_EVIDENCE' && transition !== 'ESCALATED') {
    throw new TypeError('validation_policy.inconclusive_transition is invalid')
  }
  return Object.freeze({ inconclusive_transition: transition })
}

function normalizeEvidenceRequirements(
  input: readonly CheckpointEvidenceRequirement[] | undefined,
): readonly CheckpointEvidenceRequirement[] {
  const requirements = (input ?? []).map((item, index) => {
    const criterionId = identifier(
      `checkpoint.required_evidence[${index}].criterion_id`,
      item.criterion_id,
    )
    const evidenceType = enumValue(
      `checkpoint.required_evidence[${index}].evidence_type`,
      EVIDENCE_TYPES,
      item.evidence_type,
    )
    const description = item.description === undefined
      ? undefined
      : boundedText(`checkpoint.required_evidence[${index}].description`, item.description)
    return Object.freeze({
      criterion_id: criterionId,
      evidence_type: evidenceType,
      ...(description === undefined ? {} : { description }),
    })
  })
  requirements.sort((left, right) => (
    `${left.criterion_id}:${left.evidence_type}`
      .localeCompare(`${right.criterion_id}:${right.evidence_type}`)
  ))
  return Object.freeze(requirements)
}

function normalizeAssertion(
  input: CheckpointAssertion,
  path: string,
): CheckpointAssertion {
  const criterionId = identifier(`${path}.criterion_id`, input.criterion_id)
  const description = boundedText(`${path}.description`, input.description)
  const check = input.check === undefined ? undefined : enumValue(
    `${path}.check`, ['REFERENCE_IDENTITY', 'TEST_RESULT', 'SCHEMA_VALID'] as const, input.check,
  )
  const evidenceType = input.evidence_type === undefined
    ? undefined
    : enumValue(`${path}.evidence_type`, EVIDENCE_TYPES, input.evidence_type)
  const expectedEvidenceId = input.expected_evidence_id === undefined
    ? undefined
    : identifier(`${path}.expected_evidence_id`, input.expected_evidence_id)
  const expectedContentIdentity = input.expected_content_identity === undefined
    ? undefined
    : boundedText(`${path}.expected_content_identity`, input.expected_content_identity, 512)
  return Object.freeze({
    criterion_id: criterionId,
    description,
    ...(check === undefined ? {} : { check }),
    ...(evidenceType === undefined ? {} : { evidence_type: evidenceType }),
    ...(expectedEvidenceId === undefined ? {} : { expected_evidence_id: expectedEvidenceId }),
    ...(expectedContentIdentity === undefined
      ? {}
      : { expected_content_identity: expectedContentIdentity }),
  })
}

function normalizeCriteriaRef(
  input: CheckpointAcceptanceCriteriaInput,
): CheckpointAcceptanceCriteriaRef {
  let raw: Readonly<{
    handoff_criteria_ids?: readonly string[]
    checkpoint_criteria?: readonly CheckpointAssertion[]
  }>
  if (isStringArray(input)) {
    raw = { handoff_criteria_ids: input, checkpoint_criteria: [] }
  } else {
    raw = input
  }
  const handoffCriteriaIds = Object.freeze([...(raw.handoff_criteria_ids ?? [])]
    .map((value, index) => identifier(`acceptance_criteria_ref.handoff_criteria_ids[${index}]`, value))
    .sort())
  const checkpointCriteria = Object.freeze([...(raw.checkpoint_criteria ?? [])]
    .map((value, index) => normalizeAssertion(
      value,
      `acceptance_criteria_ref.checkpoint_criteria[${index}]`,
    ))
    .sort((left, right) => left.criterion_id.localeCompare(right.criterion_id)))
  if (handoffCriteriaIds.length === 0 && checkpointCriteria.length === 0) {
    throw new TypeError('acceptance_criteria_ref must reference at least one criterion')
  }
  assertUnique([...handoffCriteriaIds, ...checkpointCriteria.map(item => item.criterion_id)], 'criteria')
  return Object.freeze({
    handoff_criteria_ids: handoffCriteriaIds,
    checkpoint_criteria: checkpointCriteria,
  })
}

function isStringArray(value: CheckpointAcceptanceCriteriaInput): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function checkpointCore(contract: Omit<CheckpointContract, 'checkpoint_digest'>): unknown {
  return contract
}

export function checkpointIdentity(contract: Pick<
  CheckpointContract,
  'execution_domain_id' | 'handoff_id' | 'handoff_revision' | 'checkpoint_id'
>): string {
  return sha256Canonical([
    'checkpoint-identity/v1',
    contract.execution_domain_id,
    contract.handoff_id,
    contract.handoff_revision,
    contract.checkpoint_id,
  ])
}

export function dynamicCheckpointDeduplicationKey(input: Pick<
  CheckpointContract,
  'execution_domain_id' | 'handoff_id' | 'handoff_revision' | 'trigger'
>): string {
  return sha256Canonical([
    'dynamic-checkpoint-trigger/v1',
    input.execution_domain_id,
    input.handoff_id,
    input.handoff_revision,
    input.trigger.code,
    input.trigger.owner ?? null,
    input.trigger.causal_event_ref ?? null,
  ])
}

export function createCheckpointContract(
  input: CreateCheckpointContractInput,
): CheckpointContract {
  const checkpointId = identifier('checkpoint_id', input.checkpoint_id)
  const checkpointType = enumValue('checkpoint_type', CHECKPOINT_TYPES, input.checkpoint_type)
  const executionDomainId = identifier('execution_domain_id', input.execution_domain_id)
  const handoffId = identifier('handoff_id', input.handoff_id)
  const handoffRevision = sequence('handoff_revision', input.handoff_revision)
  const trigger = normalizeTrigger(input.trigger)
  if (checkpointType === 'DYNAMIC' && (
    trigger.owner === undefined || trigger.causal_event_ref === undefined
  )) {
    throw new TypeError('DYNAMIC Checkpoint trigger requires owner and causal_event_ref')
  }
  const requiredEvidence = normalizeEvidenceRequirements(input.required_evidence)
  const acceptanceCriteriaRef = normalizeCriteriaRef(input.acceptance_criteria_ref)
  const criteriaIds = new Set([
    ...acceptanceCriteriaRef.handoff_criteria_ids,
    ...acceptanceCriteriaRef.checkpoint_criteria.map(item => item.criterion_id),
  ])
  assertUnique(requiredEvidence.map(item => `${item.criterion_id}:${item.evidence_type}`), 'required_evidence')
  if (requiredEvidence.some(item => !criteriaIds.has(item.criterion_id))) {
    throw new CheckpointValidationError('CHECKPOINT_CRITERIA_MISMATCH', 'Required evidence references undeclared criteria')
  }
  const validationPolicy = normalizePolicy(input.validation_policy)
  const createdBy = identifier('created_by', input.created_by)
  const logicalSequence = sequence('logical_sequence', input.logical_sequence)
  const causalParentRef = input.causal_parent_ref === undefined
    ? undefined
    : identifier('causal_parent_ref', input.causal_parent_ref)
  const handoffContractDigest = input.handoff_contract_digest === undefined
    ? undefined
    : boundedText('handoff_contract_digest', input.handoff_contract_digest, 128)
  const deduplicationKey = input.deduplication_key === undefined
    ? checkpointType === 'DYNAMIC'
      ? dynamicCheckpointDeduplicationKey({
          execution_domain_id: executionDomainId,
          handoff_id: handoffId,
          handoff_revision: handoffRevision,
          trigger,
        })
      : undefined
    : boundedText('deduplication_key', input.deduplication_key, 256)
  if (
    checkpointType === 'DYNAMIC'
    && deduplicationKey !== dynamicCheckpointDeduplicationKey({
      execution_domain_id: executionDomainId,
      handoff_id: handoffId,
      handoff_revision: handoffRevision,
      trigger,
    })
  ) {
    throw new CheckpointValidationError(
      'CHECKPOINT_REPLAY_CONFLICT',
      'DYNAMIC Checkpoint deduplication_key does not match its trigger identity',
    )
  }
  const core: Omit<CheckpointContract, 'checkpoint_digest'> = Object.freeze({
    schema_version: CHECKPOINT_VALIDATION_SCHEMA_VERSION,
    checkpoint_id: checkpointId,
    checkpoint_type: checkpointType,
    execution_domain_id: executionDomainId,
    handoff_id: handoffId,
    handoff_revision: handoffRevision,
    ...(handoffContractDigest === undefined
      ? {}
      : { handoff_contract_digest: handoffContractDigest }),
    trigger,
    required_evidence: requiredEvidence,
    acceptance_criteria_ref: acceptanceCriteriaRef,
    validation_policy: validationPolicy,
    created_by: createdBy,
    logical_sequence: logicalSequence,
    ...(causalParentRef === undefined ? {} : { causal_parent_ref: causalParentRef }),
    ...(deduplicationKey === undefined ? {} : { deduplication_key: deduplicationKey }),
  })
  return Object.freeze({
    ...core,
    checkpoint_digest: sha256Canonical(checkpointCore(core)),
  })
}

function normalizeCheckpointContract(value: CheckpointContract): CheckpointContract {
  assertSchemaVersion(value)
  const normalized = createCheckpointContract(value)
  if (normalized.checkpoint_digest !== value.checkpoint_digest) {
    throw new CheckpointReplayConflictError('Checkpoint digest does not match its immutable content')
  }
  return normalized
}

export function assertCheckpointHandoffBinding(
  contract: CheckpointContract,
  handoff: HandoffContract,
): void {
  if (contract.handoff_id !== handoff.handoff_id) {
    throw new CheckpointValidationError(
      'CHECKPOINT_HANDOFF_MISMATCH',
      `Checkpoint ${contract.checkpoint_id} is bound to Handoff ${contract.handoff_id}, received ${handoff.handoff_id}`,
    )
  }
  if (contract.handoff_revision !== handoff.handoff_revision) {
    throw new CheckpointValidationError(
      'HANDOFF_REVISION_MISMATCH',
      `Checkpoint ${contract.checkpoint_id} requires Handoff revision ${contract.handoff_revision}, received ${handoff.handoff_revision}`,
    )
  }
  if (
    contract.handoff_contract_digest !== undefined
    && contract.handoff_contract_digest !== handoff.contract_digest
  ) {
    throw new CheckpointValidationError(
      'HANDOFF_REVISION_MISMATCH',
      `Checkpoint ${contract.checkpoint_id} Handoff digest does not match the admitted contract`,
    )
  }
  const handoffCriteria = new Set(handoff.acceptance_criteria.map(item => item.id))
  for (const criterionId of contract.acceptance_criteria_ref.handoff_criteria_ids) {
    if (!handoffCriteria.has(criterionId)) {
      throw new CheckpointValidationError(
        'CHECKPOINT_CRITERIA_MISMATCH',
        `Checkpoint criterion ${criterionId} is not present in Handoff ${handoff.handoff_id}`,
      )
    }
  }
}

function evidenceCore(evidence: Omit<EvidenceRef, 'evidence_digest'>): unknown {
  return evidence
}

export function createEvidenceRef(input: CreateEvidenceRefInput): EvidenceRef {
  const evidenceId = identifier('evidence_id', input.evidence_id)
  const evidenceType = enumValue('evidence_type', EVIDENCE_TYPES, input.evidence_type)
  const producedBy = identifier('produced_by', input.produced_by)
  const executionDomainId = identifier('execution_domain_id', input.execution_domain_id)
  const checkpointId = identifier('checkpoint_id', input.checkpoint_id)
  const handoffId = identifier('handoff_id', input.handoff_id)
  const handoffRevision = sequence('handoff_revision', input.handoff_revision)
  const artifactRef = input.artifact_ref === undefined
    ? undefined
    : freezeArtifactRef(input.artifact_ref)
  const contentIdentity = boundedText('content_identity', input.content_identity, 512)
  if (evidenceType === 'ARTIFACT' && artifactRef === undefined) {
    throw new TypeError('ARTIFACT evidence requires an ArtifactRef')
  }
  if (artifactRef !== undefined && contentIdentity !== artifactIdentity(artifactRef)) {
    throw new CheckpointValidationError('CHECKPOINT_STALE_EVIDENCE', 'Evidence content identity does not match its ArtifactRef')
  }
  const assertionSupported = Object.freeze([...new Set(input.assertion_supported)]
    .map((value, index) => identifier(`assertion_supported[${index}]`, value))
    .sort())
  if (assertionSupported.length === 0) throw new TypeError('Evidence must support at least one assertion')
  assertUnique(assertionSupported, 'assertion_supported')
  const traceRef = input.trace_ref === undefined
    ? undefined
    : identifier('trace_ref', input.trace_ref)
  const logicalSequence = sequence('logical_sequence', input.logical_sequence)
  const metadata = input.metadata === undefined
    ? undefined
    : normalizeJsonObject(input.metadata, 'metadata')
  const core: Omit<EvidenceRef, 'evidence_digest'> = Object.freeze({
    schema_version: CHECKPOINT_VALIDATION_SCHEMA_VERSION,
    evidence_id: evidenceId,
    evidence_type: evidenceType,
    produced_by: producedBy,
    execution_domain_id: executionDomainId,
    checkpoint_id: checkpointId,
    handoff_id: handoffId,
    handoff_revision: handoffRevision,
    ...(artifactRef === undefined ? {} : { artifact_ref: artifactRef }),
    content_identity: contentIdentity,
    assertion_supported: assertionSupported,
    ...(traceRef === undefined ? {} : { trace_ref: traceRef }),
    logical_sequence: logicalSequence,
    ...(metadata === undefined ? {} : { metadata }),
  })
  return Object.freeze({
    ...core,
    evidence_digest: sha256Canonical(evidenceCore(core)),
  })
}

function normalizeEvidenceRef(value: EvidenceRef): EvidenceRef {
  assertSchemaVersion(value)
  const normalized = createEvidenceRef(value)
  if (value.evidence_digest !== normalized.evidence_digest) {
    throw new CheckpointValidationError(
      'EVIDENCE_REPLAY_CONFLICT',
      `Evidence ${value.evidence_id} digest does not match its immutable content`,
    )
  }
  return normalized
}

function validationRequestCore(request: Omit<ValidationRequest, 'request_digest'>): unknown {
  return request
}

export function createValidationRequest(
  input: CreateValidationRequestInput,
): ValidationRequest {
  const validationId = identifier('validation_id', input.validation_id)
  const checkpointId = identifier('checkpoint_id', input.checkpoint_id)
  const executionDomainId = identifier('execution_domain_id', input.execution_domain_id)
  const handoffId = identifier('handoff_id', input.handoff_id)
  const handoffRevision = sequence('handoff_revision', input.handoff_revision)
  const handoffContractDigest = input.handoff_contract_digest === undefined
    ? undefined
    : boundedText('handoff_contract_digest', input.handoff_contract_digest, 128)
  const validatorIdentity = identifier('validator_identity', input.validator_identity)
  const assertions = Object.freeze([...input.assertions]
    .map((value, index) => normalizeAssertion(value, `assertions[${index}]`))
    .sort((left, right) => left.criterion_id.localeCompare(right.criterion_id)))
  if (assertions.length === 0) throw new TypeError('assertions must not be empty')
  assertUnique(assertions.map(item => item.criterion_id), 'assertions')
  const evidenceRefs = Object.freeze(input.evidence_refs.map(normalizeEvidenceRef))
  assertUnique(evidenceRefs.map(item => item.evidence_id), 'evidence_refs')
  const artifactRefs = normalizeArtifactRefs(input.artifact_refs ?? [])
  const validationPolicy = normalizePolicy(input.validation_policy)
  const contextProjection = normalizeJsonObject(input.context_projection, 'context_projection')
  assertProjectedContext(contextProjection)
  const requestedBy = identifier('requested_by', input.requested_by)
  const logicalSequence = sequence('logical_sequence', input.logical_sequence)
  const idempotencyKey = input.idempotency_key === undefined
    ? `validation-${validationId}`
    : boundedText('idempotency_key', input.idempotency_key, 256)
  const core: Omit<ValidationRequest, 'request_digest'> = Object.freeze({
    schema_version: CHECKPOINT_VALIDATION_SCHEMA_VERSION,
    validation_id: validationId,
    checkpoint_id: checkpointId,
    execution_domain_id: executionDomainId,
    handoff_id: handoffId,
    handoff_revision: handoffRevision,
    ...(handoffContractDigest === undefined
      ? {}
      : { handoff_contract_digest: handoffContractDigest }),
    validator_identity: validatorIdentity,
    assertions,
    evidence_refs: evidenceRefs,
    artifact_refs: artifactRefs,
    validation_policy: validationPolicy,
    context_projection: contextProjection,
    requested_by: requestedBy,
    logical_sequence: logicalSequence,
    idempotency_key: idempotencyKey,
  })
  return Object.freeze({
    ...core,
    request_digest: sha256Canonical(validationRequestCore(core)),
  })
}

function normalizeCriterionResult(
  value: CriterionValidationResult,
  path: string,
): CriterionValidationResult {
  const criterionId = identifier(`${path}.criterion_id`, value.criterion_id)
  const status = enumValue(`${path}.status`, VALIDATION_STATUSES, value.status)
  const evidenceRefIds = Object.freeze([...new Set(value.evidence_ref_ids)]
    .map((item, index) => identifier(`${path}.evidence_ref_ids[${index}]`, item))
    .sort())
  const reasonCode = identifier(`${path}.reason_code`, value.reason_code)
  const boundedReason = boundedText(`${path}.bounded_reason`, value.bounded_reason, 1024)
  return Object.freeze({
    criterion_id: criterionId,
    status,
    evidence_ref_ids: evidenceRefIds,
    reason_code: reasonCode,
    bounded_reason: boundedReason,
  })
}

function normalizeValidationRequest(value: ValidationRequest): ValidationRequest {
  assertSchemaVersion(value)
  const normalized = createValidationRequest(value)
  if (normalized.request_digest !== value.request_digest) {
    throw new ValidationReplayConflictError('ValidationRequest digest does not match its immutable content')
  }
  return normalized
}

function validationResultCore(result: Omit<ValidationResult, 'result_digest'>): unknown {
  return result
}

export function createValidationResult(
  input: CreateValidationResultInput,
): ValidationResult {
  const validationId = identifier('validation_id', input.validation_id)
  const checkpointId = identifier('checkpoint_id', input.checkpoint_id)
  const executionDomainId = identifier('execution_domain_id', input.execution_domain_id)
  const handoffId = identifier('handoff_id', input.handoff_id)
  const handoffRevision = sequence('handoff_revision', input.handoff_revision)
  const validatorIdentity = identifier('validator_identity', input.validator_identity)
  const status = enumValue('status', VALIDATION_STATUSES, input.status)
  const assertionResults = Object.freeze([...input.assertion_results]
    .map((value, index) => normalizeCriterionResult(value, `assertion_results[${index}]`))
    .sort((left, right) => left.criterion_id.localeCompare(right.criterion_id)))
  const evidenceRefs = Object.freeze(input.evidence_refs.map(normalizeEvidenceRef))
  assertUnique(assertionResults.map(item => item.criterion_id), 'assertion_results')
  assertUnique(evidenceRefs.map(item => item.evidence_id), 'evidence_refs')
  const failureClassification = input.failure_classification === undefined
    ? undefined
    : enumValue(
        'failure_classification',
        CHECKPOINT_FAILURE_CODES,
        input.failure_classification,
      )
  const reasonCode = identifier('reason_code', input.reason_code)
  const aggregate = assertionResults.some(item => item.status === 'FAIL')
    ? 'FAIL'
    : assertionResults.length === 0 || assertionResults.some(item => item.status === 'INCONCLUSIVE')
      ? 'INCONCLUSIVE'
      : 'PASS'
  if (status !== aggregate || (failureClassification === 'VALIDATOR_FAILURE' && status !== 'INCONCLUSIVE')
    || (status === 'PASS' && failureClassification !== undefined)) {
    throw new CheckpointValidationError('CHECKPOINT_CRITERIA_MISMATCH', 'Validation status contradicts its assertion results')
  }
  const traceRef = input.trace_ref === undefined
    ? undefined
    : identifier('trace_ref', input.trace_ref)
  const logicalSequence = sequence('logical_sequence', input.logical_sequence)
  const core: Omit<ValidationResult, 'result_digest'> = Object.freeze({
    schema_version: CHECKPOINT_VALIDATION_SCHEMA_VERSION,
    validation_id: validationId,
    checkpoint_id: checkpointId,
    execution_domain_id: executionDomainId,
    handoff_id: handoffId,
    handoff_revision: handoffRevision,
    validator_identity: validatorIdentity,
    status,
    assertion_results: assertionResults,
    evidence_refs: evidenceRefs,
    ...(failureClassification === undefined
      ? {}
      : { failure_classification: failureClassification }),
    reason_code: reasonCode,
    ...(traceRef === undefined ? {} : { trace_ref: traceRef }),
    logical_sequence: logicalSequence,
  })
  return Object.freeze({
    ...core,
    result_digest: sha256Canonical(validationResultCore(core)),
  })
}

function normalizeValidationResult(value: ValidationResult): ValidationResult {
  assertSchemaVersion(value)
  const normalized = createValidationResult(value)
  if (value.result_digest !== normalized.result_digest) {
    throw new CheckpointValidationError(
      'VALIDATION_REPLAY_CONFLICT',
      `Validation ${value.validation_id} digest does not match its immutable content`,
    )
  }
  return normalized
}

function decisionCore(decision: Omit<CheckpointDecision, 'decision_digest'>): unknown {
  return decision
}

export function createCheckpointDecision(
  input: CreateCheckpointDecisionInput,
): CheckpointDecision {
  const decisionId = identifier('decision_id', input.decision_id)
  const idempotencyKey = boundedText('idempotency_key', input.idempotency_key ?? `decision-${decisionId}`, 256)
  const checkpointId = identifier('checkpoint_id', input.checkpoint_id)
  const validationId = input.validation_id === undefined
    ? undefined
    : identifier('validation_id', input.validation_id)
  const decision = enumValue('decision', CHECKPOINT_DECISIONS, input.decision)
  const decidedBy = identifier('decided_by', input.decided_by)
  const reasonCode = identifier('reason_code', input.reason_code)
  const logicalSequence = sequence('logical_sequence', input.logical_sequence)
  const causalParentRef = input.causal_parent_ref === undefined
    ? undefined
    : identifier('causal_parent_ref', input.causal_parent_ref)
  const core: Omit<CheckpointDecision, 'decision_digest'> = Object.freeze({
    schema_version: CHECKPOINT_VALIDATION_SCHEMA_VERSION,
    decision_id: decisionId,
    idempotency_key: idempotencyKey,
    checkpoint_id: checkpointId,
    ...(validationId === undefined ? {} : { validation_id: validationId }),
    decision,
    decided_by: decidedBy,
    reason_code: reasonCode,
    logical_sequence: logicalSequence,
    ...(causalParentRef === undefined ? {} : { causal_parent_ref: causalParentRef }),
  })
  return Object.freeze({
    ...core,
    decision_digest: sha256Canonical(decisionCore(core)),
  })
}

function normalizeDecision(value: CheckpointDecision): CheckpointDecision {
  assertSchemaVersion(value)
  const normalized = createCheckpointDecision(value)
  if (value.decision_digest !== normalized.decision_digest) {
    throw new CheckpointDecisionReplayConflictError(
      `Decision ${value.decision_id} digest does not match its immutable content`,
    )
  }
  return normalized
}

export function isCheckpointTransitionAllowed(
  from: CheckpointStatus,
  to: CheckpointStatus,
): boolean {
  const transitions: Record<CheckpointStatus, readonly CheckpointStatus[]> = {
    PENDING: ['WAITING_FOR_EVIDENCE', 'CANCELLED'],
    WAITING_FOR_EVIDENCE: ['READY_FOR_VALIDATION', 'ESCALATED', 'CANCELLED'],
    READY_FOR_VALIDATION: ['VALIDATING', 'CANCELLED'],
    VALIDATING: ['APPROVED', 'REJECTED', 'WAITING_FOR_EVIDENCE', 'ESCALATED', 'CANCELLED'],
    APPROVED: [],
    REJECTED: [],
    ESCALATED: [],
    CANCELLED: [],
  }
  return transitions[from].includes(to)
}

function validationTraceStatus(status: ValidationStatus): 'SUCCEEDED' | 'FAILED' | 'BLOCKED' {
  if (status === 'PASS') return 'SUCCEEDED'
  if (status === 'FAIL') return 'FAILED'
  return 'BLOCKED'
}

function artifactRefsMatch(
  evidence: EvidenceRef,
  current: readonly ArtifactRef[],
): boolean {
  if (evidence.artifact_ref === undefined) return true
  const evidenceArtifact = evidence.artifact_ref
  const currentArtifact = current.find(item => (
    artifactKey(item) === artifactKey(evidenceArtifact)
  ))
  return currentArtifact !== undefined && artifactIdentity(currentArtifact) === artifactIdentity(evidenceArtifact)
}

function assertNoStaleEvidence(
  evidenceRefs: readonly EvidenceRef[],
  currentArtifactRefs: readonly ArtifactRef[],
): void {
  for (const evidence of evidenceRefs) {
    if (!artifactRefsMatch(evidence, currentArtifactRefs)) {
      throw new CheckpointValidationError(
        'CHECKPOINT_STALE_EVIDENCE',
        `Evidence ${evidence.evidence_id} is bound to an artifact version that is no longer current`,
      )
    }
  }
}

export class DeterministicEvidenceValidator implements Validator {
  readonly identity: string
  private readonly observeEvidence?: DeterministicValidatorOptions['observe_evidence']

  constructor(options: DeterministicValidatorOptions = {}) {
    this.identity = identifier(
      'deterministic_validator.identity',
      options.identity ?? 'validator-deterministic-v1',
    )
    this.observeEvidence = options.observe_evidence
    Object.freeze(this)
  }

  validate(input: ValidationRequest): ValidationResult {
    const request = normalizeValidationRequest(input)
    if (request.validator_identity !== this.identity) {
      throw new CheckpointValidationError(
        'VALIDATOR_IDENTITY_MISMATCH',
        `ValidationRequest expects ${request.validator_identity}, received ${this.identity}`,
      )
    }

    const results: CriterionValidationResult[] = []
    for (const assertion of request.assertions) {
      let candidates = request.evidence_refs.filter(evidence => (
        evidence.assertion_supported.includes(assertion.criterion_id)
        && (assertion.evidence_type === undefined || evidence.evidence_type === assertion.evidence_type)
      ))
      if (assertion.expected_evidence_id !== undefined) {
        candidates = candidates.filter(evidence => evidence.evidence_id === assertion.expected_evidence_id)
      }
      const evidence = candidates[0]
      if (evidence === undefined) {
        results.push(Object.freeze({
          criterion_id: assertion.criterion_id,
          status: 'INCONCLUSIVE',
          evidence_ref_ids: Object.freeze([]),
          reason_code: 'CHECKPOINT_EVIDENCE_MISSING',
          bounded_reason: 'No referenced EvidenceRef supports this assertion.',
        }))
        continue
      }
      const observed = this.observeEvidence?.(evidence)
      const observationMatches = evidence.artifact_ref !== undefined
        ? artifactRefsMatch(evidence, request.artifact_refs)
        : observed?.content_identity === evidence.content_identity
      if (!observationMatches || (observed !== undefined && observed.content_identity !== evidence.content_identity)
        || candidates.some(item => item.content_identity !== evidence.content_identity)) {
        results.push(Object.freeze({
          criterion_id: assertion.criterion_id,
          status: 'INCONCLUSIVE',
          evidence_ref_ids: Object.freeze([evidence.evidence_id]),
          reason_code: 'CHECKPOINT_STALE_EVIDENCE',
          bounded_reason: 'Evidence lacks an unambiguous current observation from the evidence authority.',
        }))
        continue
      }
      if (
        assertion.expected_content_identity !== undefined
        && evidence.content_identity !== assertion.expected_content_identity
      ) {
        results.push(Object.freeze({
          criterion_id: assertion.criterion_id,
          status: 'FAIL',
          evidence_ref_ids: Object.freeze([evidence.evidence_id]),
          reason_code: 'ASSERTION_NOT_SATISFIED',
          bounded_reason: 'Evidence content identity does not match the assertion.',
        }))
        continue
      }
      const check = assertion.check ?? (evidence.evidence_type === 'TEST_RESULT' ? 'TEST_RESULT' : 'REFERENCE_IDENTITY')
      const tests = observed?.test_result
      const validTests = tests !== undefined && [tests.exit_code, tests.passed, tests.failed]
        .every(value => Number.isSafeInteger(value) && value >= 0)
      const assertionStatus: ValidationStatus = check === 'TEST_RESULT'
        ? !validTests ? 'INCONCLUSIVE' : tests!.exit_code === 0 && tests!.failed === 0 ? 'PASS' : 'FAIL'
        : check === 'SCHEMA_VALID'
          ? typeof observed?.schema_valid !== 'boolean' ? 'INCONCLUSIVE' : observed.schema_valid ? 'PASS' : 'FAIL'
          : 'PASS'
      results.push(Object.freeze({
        criterion_id: assertion.criterion_id,
        status: assertionStatus,
        evidence_ref_ids: Object.freeze([evidence.evidence_id]),
        reason_code: assertionStatus === 'PASS' ? 'ASSERTION_VERIFIED'
          : assertionStatus === 'FAIL' ? 'ASSERTION_NOT_SATISFIED' : 'CHECKPOINT_EVIDENCE_MISSING',
        bounded_reason: 'Evaluated the declared check against the current read-only evidence observation.',
      }))
    }

    const status = results.some(item => item.status === 'FAIL')
      ? 'FAIL'
      : results.some(item => item.status === 'INCONCLUSIVE')
        ? 'INCONCLUSIVE'
        : 'PASS'
    const failureClassification = status === 'FAIL'
      ? results.find(item => item.status === 'FAIL')?.reason_code === 'CHECKPOINT_STALE_EVIDENCE'
        ? 'CHECKPOINT_STALE_EVIDENCE'
        : 'VALIDATION_FAILED'
      : status === 'INCONCLUSIVE'
        ? 'VALIDATION_INCONCLUSIVE'
        : undefined
    return createValidationResult({
      validation_id: request.validation_id,
      checkpoint_id: request.checkpoint_id,
      execution_domain_id: request.execution_domain_id,
      handoff_id: request.handoff_id,
      handoff_revision: request.handoff_revision,
      validator_identity: this.identity,
      status,
      assertion_results: results,
      evidence_refs: request.evidence_refs,
      ...(failureClassification === undefined ? {} : { failure_classification: failureClassification }),
      reason_code: status === 'PASS'
        ? 'VALIDATION_PASSED'
        : status === 'FAIL'
          ? 'VALIDATION_FAILED'
          : 'VALIDATION_INCONCLUSIVE',
      logical_sequence: request.logical_sequence,
    })
  }
}

export class CheckpointRuntime {
  readonly contract: CheckpointContract

  private statusValue: CheckpointStatus = 'PENDING'
  private readonly controlledBarrier: CheckpointBarrier
  private readonly evidenceById = new Map<string, EvidenceRef>()
  private readonly validationRequestsById = new Map<string, ValidationRequest>()
  private readonly requestsByKey = new Map<string, ValidationRequest>()
  private readonly validationResultsById = new Map<string, ValidationResult>()
  private readonly pendingValidations = new Map<string, Promise<ValidationResult>>()
  private readonly invalidatedValidations = new Set<string>()
  private readonly decisionsById = new Map<string, CheckpointDecision>()
  private readonly decisionsByKey = new Map<string, CheckpointDecision>()
  private activeValidationId?: string
  private decisionValue?: CheckpointDecision
  private previousEvidenceIds?: ReadonlySet<string>
  private currentArtifactRefsValue: readonly ArtifactRef[]
  private readonly controlAuthorityId: string
  private readonly trace?: TraceCollector
  private readonly domain?: ExecutionDomain
  private readonly handoff?: HandoffContract
  private readonly currentHandoff?: () => CurrentHandoffReference
  private readonly assertApprovalCurrent?: () => void

  constructor(options: CheckpointRuntimeOptions) {
    this.contract = normalizeCheckpointContract(options.contract)
    this.domain = options.execution_domain
    this.trace = options.execution_domain?.trace ?? options.trace
    this.handoff = options.handoff ?? this.domain?.handoff
    this.currentHandoff = options.current_handoff
    this.assertApprovalCurrent = options.assert_approval_current
    this.controlAuthorityId = identifier('control_authority_id', options.control_authority_id ?? this.contract.created_by)
    this.currentArtifactRefsValue = normalizeArtifactRefs(options.current_artifact_refs ?? [])
    if (this.handoff !== undefined) assertCheckpointHandoffBinding(this.contract, this.handoff)
    if (this.domain !== undefined) {
      if (this.domain.record.execution_domain_id !== this.contract.execution_domain_id) {
        throw new CheckpointValidationError('CHECKPOINT_DOMAIN_MISMATCH', 'Checkpoint does not reference its ExecutionDomain')
      }
      assertCheckpointHandoffBinding(this.contract, this.domain.handoff)
      if (options.trace !== undefined && options.trace !== this.domain.trace) {
        throw new TypeError('Checkpoint and ExecutionDomain must share the same TraceCollector')
      }
    }
    if (this.contract.acceptance_criteria_ref.handoff_criteria_ids.length > 0 && this.handoff === undefined) {
      throw new CheckpointValidationError('CHECKPOINT_CRITERIA_MISMATCH', 'Handoff criteria require the admitted Handoff contract')
    }
    this.controlledBarrier = new CheckpointBarrier(violation => {
      void this.emitTrace({ event_type: 'STATE_CHANGED', status: 'BLOCKED', reason_code: violation.code })
    })
    this.assertCurrentHandoff()
    this.domain?.registerCheckpoint(this.contract.checkpoint_id, {
      assert: operation => this.assertProtectedContinuationAllowed(operation),
      active: () => this.controlledBarrier.active,
      approved: () => this.statusValue === 'APPROVED',
      assertCompletionCurrent: this.assertApprovalCurrent,
    })
    void this.emitTrace({
      event_type: 'CHECKPOINT_CREATED',
      status: 'SUCCEEDED',
      supervisor_identity: this.controlAuthorityId,
      causal_parent_ref: this.contract.causal_parent_ref ?? this.contract.trigger.causal_event_ref,
    })
  }

  get status(): CheckpointStatus { return this.statusValue }

  get barrier(): Readonly<Pick<CheckpointBarrier, 'state' | 'active' | 'violations'>> {
    return Object.freeze({
      state: this.controlledBarrier.state,
      active: this.controlledBarrier.active,
      violations: this.controlledBarrier.violations,
    })
  }

  get evidence(): readonly EvidenceRef[] { return Object.freeze([...this.evidenceById.values()]) }
  get validationResults(): readonly ValidationResult[] { return Object.freeze([...this.validationResultsById.values()]) }
  get currentValidationResult(): ValidationResult | undefined {
    return this.activeValidationId === undefined ? undefined : this.validationResultsById.get(this.activeValidationId)
  }
  get decision(): CheckpointDecision | undefined { return this.decisionValue }
  get currentArtifactRefs(): readonly Readonly<ArtifactRef>[] { return this.currentArtifactRefsValue }

  async reach(): Promise<void> {
    this.assertCurrentHandoff()
    if (this.statusValue !== 'PENDING') {
      if (this.statusValue === 'CANCELLED') {
        throw new CheckpointValidationError('CHECKPOINT_CANCELLED', 'A cancelled Checkpoint cannot be reached')
      }
      return
    }
    if (this.domain !== undefined && !['ADMITTED', 'RUNNING', 'WAITING_FOR_CHECKPOINT'].includes(this.domain.status)) {
      throw new CheckpointValidationError('CHECKPOINT_STATE_FAILURE', 'ExecutionDomain cannot enter Checkpoint wait')
    }
    this.transition('WAITING_FOR_EVIDENCE')
    this.controlledBarrier.activate()
    if (this.contract.required_evidence.length === 0) this.transition('READY_FOR_VALIDATION')
    await this.domain?.waitForCheckpoint()
    await this.emitTrace({
      event_type: 'CHECKPOINT_REACHED',
      status: 'SUCCEEDED',
      causal_parent_ref: this.contract.causal_parent_ref ?? this.contract.trigger.causal_event_ref,
    })
  }

  async submitEvidence(input: EvidenceRef): Promise<EvidenceSubmissionResult> {
    const evidence = normalizeEvidenceRef(input)
    this.assertEvidenceBinding(evidence)
    this.assertCurrentHandoff()
    const existing = this.evidenceById.get(evidence.evidence_id)
    if (existing !== undefined) {
      if (existing.evidence_digest !== evidence.evidence_digest) {
        throw new CheckpointValidationError('EVIDENCE_REPLAY_CONFLICT', 'Evidence identity was reused with different content')
      }
      return Object.freeze({ kind: 'DUPLICATE', evidence: existing })
    }
    if (this.statusValue !== 'WAITING_FOR_EVIDENCE' && this.statusValue !== 'READY_FOR_VALIDATION') {
      throw new CheckpointValidationError('CHECKPOINT_STATE_FAILURE', 'New evidence requires an evidence collection state')
    }
    assertNoStaleEvidence([evidence], this.currentArtifactRefsValue)
    this.evidenceById.set(evidence.evidence_id, evidence)
    if (this.statusValue === 'WAITING_FOR_EVIDENCE' && this.hasRequiredEvidence([...this.evidenceById.values()])) {
      this.transition('READY_FOR_VALIDATION')
    }
    await this.emitTrace({ event_type: 'EVIDENCE_SUBMITTED', status: 'SUCCEEDED', evidence_ref_ids: [evidence.evidence_id] })
    return Object.freeze({ kind: 'NEW', evidence })
  }

  observeCurrentArtifactRefs(refs: readonly ArtifactRef[]): void {
    this.currentArtifactRefsValue = normalizeArtifactRefs(refs)
    const request = this.activeValidationId === undefined ? undefined : this.validationRequestsById.get(this.activeValidationId)
    if (this.statusValue === 'VALIDATING' && request !== undefined
      && request.evidence_refs.some(evidence => !artifactRefsMatch(evidence, this.currentArtifactRefsValue))) {
      this.invalidateStaleValidation(request.validation_id)
    }
  }

  assertProtectedContinuationAllowed(operation = 'protected continuation'): void {
    this.controlledBarrier.assertProtectedContinuationAllowed(operation)
    this.assertCurrentHandoff()
    if (this.statusValue === 'CANCELLED') {
      throw new CheckpointValidationError('CHECKPOINT_CANCELLED', 'Checkpoint was cancelled')
    }
  }

  assertArtifactMutationAllowed(operation = 'artifact mutation'): void {
    this.assertProtectedContinuationAllowed(operation)
  }

  assertSideEffectAllowed(operation = 'side effect'): void {
    this.assertProtectedContinuationAllowed(operation)
  }

  async startValidation(input: ValidationRequest): Promise<ValidationRequest> {
    const request = normalizeValidationRequest(input)
    this.assertCurrentHandoff()
    const existing = this.validationRequestsById.get(request.validation_id) ?? this.requestsByKey.get(request.idempotency_key)
    if (existing !== undefined) {
      if (existing.request_digest !== request.request_digest) {
        throw new ValidationReplayConflictError('Validation ID or idempotency key was reused with different content')
      }
      return existing
    }
    const previous = this.activeValidationId === undefined ? undefined : this.validationResultsById.get(this.activeValidationId)
    const validatorRetry = this.statusValue === 'VALIDATING' && previous?.failure_classification === 'VALIDATOR_FAILURE'
    if (this.statusValue !== 'READY_FOR_VALIDATION' && !validatorRetry) {
      throw new CheckpointValidationError('CHECKPOINT_STATE_FAILURE', 'Validation requires READY_FOR_VALIDATION or an explicit Validator failure retry')
    }
    this.assertRequestBinding(request)
    this.validationRequestsById.set(request.validation_id, request)
    this.requestsByKey.set(request.idempotency_key, request)
    this.activeValidationId = request.validation_id
    if (!validatorRetry) this.transition('VALIDATING')
    await this.emitTrace({
      event_type: 'VALIDATION_STARTED', status: 'STARTED',
      validation_id: request.validation_id, validator_identity: request.validator_identity,
      evidence_ref_ids: request.evidence_refs.map(item => item.evidence_id),
    })
    return request
  }

  async validate(input: ValidationRequest, validator: Validator): Promise<ValidationResult> {
    if (validator.identity !== input.validator_identity) {
      throw new CheckpointValidationError('VALIDATOR_IDENTITY_MISMATCH', 'Validator identity does not match its request')
    }
    const request = await this.startValidation(input)
    const result = this.validationResultsById.get(request.validation_id)
    if (result !== undefined) return result
    const pending = this.pendingValidations.get(request.validation_id)
    if (pending !== undefined) return pending
    this.assertActiveValidation(request.validation_id)
    const evaluation = this.evaluate(request, validator)
    this.pendingValidations.set(request.validation_id, evaluation)
    try {
      return await evaluation
    } finally {
      this.pendingValidations.delete(request.validation_id)
    }
  }

  private async evaluate(request: ValidationRequest, validator: Validator): Promise<ValidationResult> {
    let result: ValidationResult
    try {
      result = normalizeValidationResult(await validator.validate(request))
      this.assertResultBinding(result, request)
    } catch {
      result = createValidationResult({
        validation_id: request.validation_id, checkpoint_id: request.checkpoint_id,
        execution_domain_id: request.execution_domain_id, handoff_id: request.handoff_id,
        handoff_revision: request.handoff_revision, validator_identity: request.validator_identity,
        status: 'INCONCLUSIVE',
        assertion_results: request.assertions.map(assertion => ({
          criterion_id: assertion.criterion_id, status: 'INCONCLUSIVE', evidence_ref_ids: [],
          reason_code: 'VALIDATOR_FAILURE',
          bounded_reason: 'Validator failed to produce a valid structured assertion result.',
        })),
        evidence_refs: request.evidence_refs, failure_classification: 'VALIDATOR_FAILURE',
        reason_code: 'VALIDATOR_FAILURE', logical_sequence: request.logical_sequence,
      })
    }
    return this.applyValidationResult(result)
  }

  async applyValidationResult(input: ValidationResult): Promise<ValidationResult> {
    const result = normalizeValidationResult(input)
    this.assertCurrentHandoff()
    const existing = this.validationResultsById.get(result.validation_id)
    if (existing !== undefined) {
      if (existing.result_digest !== result.result_digest) {
        throw new ValidationReplayConflictError('Validation result identity was reused with different content')
      }
      return existing
    }
    this.assertActiveValidation(result.validation_id)
    const request = this.validationRequestsById.get(result.validation_id)!
    this.assertResultBinding(result, request)
    try {
      assertNoStaleEvidence(request.evidence_refs, this.currentArtifactRefsValue)
    } catch (error) {
      this.invalidateStaleValidation(request.validation_id)
      throw error
    }
    this.validationResultsById.set(result.validation_id, result)
    await this.emitTrace({
      event_type: 'VALIDATION_COMPLETED', status: validationTraceStatus(result.status),
      validation_id: result.validation_id, validator_identity: result.validator_identity,
      evidence_ref_ids: result.evidence_refs.map(item => item.evidence_id),
      reason_code: result.failure_classification,
    })
    return result
  }

  async applyDecision(input: CheckpointDecision): Promise<CheckpointDecision> {
    const decision = normalizeDecision(input)
    if (decision.checkpoint_id !== this.contract.checkpoint_id) {
      throw new CheckpointValidationError('CHECKPOINT_HANDOFF_MISMATCH', 'Decision does not reference this Checkpoint')
    }
    const existing = this.decisionsById.get(decision.decision_id) ?? this.decisionsByKey.get(decision.idempotency_key)
    if (existing !== undefined) {
      if (existing.decision_digest !== decision.decision_digest) {
        throw new CheckpointDecisionReplayConflictError('Decision ID or idempotency key was reused with different content')
      }
      return existing
    }
    if (decision.decided_by !== this.controlAuthorityId) {
      throw new CheckpointValidationError('CHECKPOINT_DECISION_AUTHORITY', 'Only the admitted control authority can decide this Checkpoint')
    }
    if (['APPROVED', 'REJECTED', 'ESCALATED', 'CANCELLED'].includes(this.statusValue)) {
      throw new CheckpointDecisionReplayConflictError('A terminal Checkpoint cannot accept another Decision')
    }
    if (decision.decision !== 'ABORT' && decision.decision !== 'ESCALATE') this.assertCurrentHandoff()
    const result = this.activeValidationId === undefined ? undefined : this.validationResultsById.get(this.activeValidationId)
    if (decision.validation_id !== undefined && (
      result === undefined || result.validation_id !== decision.validation_id
    )) {
      throw new CheckpointValidationError('CHECKPOINT_DECISION_FAILURE', 'Decision must reference the current completed validation')
    }
    let next: CheckpointStatus
    switch (decision.decision) {
      case 'APPROVE_CONTINUE':
      case 'REJECT_RETRY':
      case 'REJECT_RECOVER': {
        const expected = decision.decision === 'APPROVE_CONTINUE' ? 'PASS' : 'FAIL'
        if (this.statusValue !== 'VALIDATING' || result?.status !== expected || decision.validation_id !== result.validation_id) {
          throw new CheckpointValidationError('CHECKPOINT_DECISION_FAILURE', 'Decision requires an explicitly referenced current ' + expected + ' result')
        }
        if (decision.decision === 'APPROVE_CONTINUE') {
          assertNoStaleEvidence(this.validationRequestsById.get(result.validation_id)!.evidence_refs, this.currentArtifactRefsValue)
          if (this.domain !== undefined && this.domain.status !== 'WAITING_FOR_CHECKPOINT') {
            throw new CheckpointValidationError('CHECKPOINT_STATE_FAILURE', 'Only a waiting ExecutionDomain can continue')
          }
        }
        next = decision.decision === 'APPROVE_CONTINUE' ? 'APPROVED' : 'REJECTED'
        break
      }
      case 'REQUEST_MORE_EVIDENCE':
        if (this.statusValue !== 'WAITING_FOR_EVIDENCE' && (
          this.statusValue !== 'VALIDATING' || result === undefined || result.status === 'PASS'
          || result.failure_classification === 'VALIDATOR_FAILURE'
          || decision.validation_id !== result.validation_id
          || (result.status === 'INCONCLUSIVE' && this.contract.validation_policy.inconclusive_transition === 'ESCALATED')
        )) {
          throw new CheckpointValidationError('CHECKPOINT_DECISION_FAILURE', 'More evidence is not permitted for this validation state or policy')
        }
        next = 'WAITING_FOR_EVIDENCE'
        break
      case 'ESCALATE':
        next = 'ESCALATED'
        break
      case 'ABORT':
        next = 'CANCELLED'
        break
    }
    // No await or caller callback follows this check before the state commit.
    if (next === 'APPROVED') this.assertApprovalCurrent?.()
    if (next !== this.statusValue) this.transition(next)
    if (next === 'WAITING_FOR_EVIDENCE') {
      this.previousEvidenceIds = new Set(this.evidenceById.keys())
      this.activeValidationId = undefined
    }
    this.decisionsById.set(decision.decision_id, decision)
    this.decisionsByKey.set(decision.idempotency_key, decision)
    this.decisionValue = decision
    if (next === 'APPROVED') this.controlledBarrier.release()
    await this.emitTrace({
      event_type: 'CHECKPOINT_DECIDED', status: 'SUCCEEDED',
      decision_id: decision.decision_id, supervisor_identity: decision.decided_by,
      validation_id: decision.validation_id, causal_parent_ref: decision.causal_parent_ref,
    })
    if (next === 'APPROVED' && this.domain?.status === 'WAITING_FOR_CHECKPOINT' && !this.domain.hasActiveCheckpoints) {
      await this.domain.resumeAfterCheckpoint()
    } else if (next === 'CANCELLED' && this.domain?.status === 'WAITING_FOR_CHECKPOINT') {
      await this.domain.cancel()
    } else if ((next === 'REJECTED' || next === 'ESCALATED') && this.domain?.status === 'WAITING_FOR_CHECKPOINT') {
      await this.domain.block()
    }
    return decision
  }

  async cancel(): Promise<void> {
    if (this.statusValue === 'CANCELLED') return
    await this.applyDecision(createCheckpointDecision({
      decision_id: 'cancel-' + this.contract.checkpoint_digest.slice(0, 32),
      checkpoint_id: this.contract.checkpoint_id, decided_by: this.controlAuthorityId,
      decision: 'ABORT', reason_code: 'CHECKPOINT_CANCELLED', logical_sequence: this.contract.logical_sequence,
    }))
  }

  private assertRequestBinding(request: ValidationRequest): void {
    if (request.checkpoint_id !== this.contract.checkpoint_id || request.handoff_id !== this.contract.handoff_id) {
      throw new CheckpointValidationError('CHECKPOINT_HANDOFF_MISMATCH', 'ValidationRequest does not reference the Checkpoint Handoff')
    }
    if (request.execution_domain_id !== this.contract.execution_domain_id) {
      throw new CheckpointValidationError('CHECKPOINT_DOMAIN_MISMATCH', 'ValidationRequest does not reference the Checkpoint Domain')
    }
    const digest = this.contract.handoff_contract_digest ?? this.handoff?.contract_digest
    if (request.handoff_revision !== this.contract.handoff_revision || request.handoff_contract_digest !== digest) {
      throw new CheckpointValidationError('HANDOFF_REVISION_MISMATCH', 'ValidationRequest Handoff revision or digest mismatch')
    }
    if (request.requested_by !== this.controlAuthorityId) {
      throw new CheckpointValidationError('CHECKPOINT_DECISION_AUTHORITY', 'Validation must be requested by the control authority')
    }
    if (request.validator_identity === this.domain?.context.identity.agent_id
      || [...this.evidenceById.values()].some(item => item.produced_by === request.validator_identity)) {
      throw new CheckpointValidationError('VALIDATOR_IDENTITY_MISMATCH', 'Validator must be independent of the producing Executor')
    }
    if (canonicalJson(request.validation_policy) !== canonicalJson(this.contract.validation_policy)) {
      throw new CheckpointValidationError('CHECKPOINT_DECISION_FAILURE', 'ValidationRequest cannot replace Checkpoint policy')
    }
    const handoffCriteria = new Set(this.contract.acceptance_criteria_ref.handoff_criteria_ids)
    const explicitCriteria = new Map(this.contract.acceptance_criteria_ref.checkpoint_criteria.map(item => [item.criterion_id, item]))
    if (request.assertions.length !== handoffCriteria.size + explicitCriteria.size) {
      throw new CheckpointValidationError('CHECKPOINT_CRITERIA_MISMATCH', 'ValidationRequest must cover all Checkpoint criteria')
    }
    for (const assertion of request.assertions) {
      const explicit = explicitCriteria.get(assertion.criterion_id)
      const source = this.handoff?.acceptance_criteria.find(item => item.id === assertion.criterion_id)
      if (explicit !== undefined
        ? canonicalJson(explicit) !== canonicalJson(assertion)
        : !handoffCriteria.has(assertion.criterion_id) || assertion.description !== source?.description) {
        throw new CheckpointValidationError('CHECKPOINT_CRITERIA_MISMATCH', 'ValidationRequest cannot omit or redefine Checkpoint criteria')
      }
    }
    for (const evidence of request.evidence_refs) {
      if (this.evidenceById.get(evidence.evidence_id)?.evidence_digest !== evidence.evidence_digest) {
        throw new CheckpointValidationError('CHECKPOINT_EVIDENCE_MISSING', 'ValidationRequest evidence was not admitted')
      }
      this.assertEvidenceBinding(evidence)
    }
    if (!this.hasRequiredEvidence(request.evidence_refs)
      || (this.previousEvidenceIds !== undefined && !request.evidence_refs.some(item => !this.previousEvidenceIds!.has(item.evidence_id)))) {
      throw new CheckpointValidationError('CHECKPOINT_EVIDENCE_MISSING', 'ValidationRequest is missing required current or newly requested evidence')
    }
    assertNoStaleEvidence(request.evidence_refs, request.artifact_refs)
    assertNoStaleEvidence(request.evidence_refs, this.currentArtifactRefsValue)
  }

  private assertEvidenceBinding(evidence: EvidenceRef): void {
    if (evidence.checkpoint_id !== this.contract.checkpoint_id || evidence.handoff_id !== this.contract.handoff_id) {
      throw new CheckpointValidationError('CHECKPOINT_HANDOFF_MISMATCH', 'Evidence does not reference this Checkpoint Handoff')
    }
    if (evidence.execution_domain_id !== this.contract.execution_domain_id) {
      throw new CheckpointValidationError('CHECKPOINT_DOMAIN_MISMATCH', 'Evidence does not reference this ExecutionDomain')
    }
    if (evidence.handoff_revision !== this.contract.handoff_revision) {
      throw new CheckpointValidationError('HANDOFF_REVISION_MISMATCH', 'Evidence references another Handoff revision')
    }
    const criteria = new Set([
      ...this.contract.acceptance_criteria_ref.handoff_criteria_ids,
      ...this.contract.acceptance_criteria_ref.checkpoint_criteria.map(item => item.criterion_id),
    ])
    if (evidence.assertion_supported.some(id => !criteria.has(id))) {
      throw new CheckpointValidationError('CHECKPOINT_CRITERIA_MISMATCH', 'Evidence references undeclared Checkpoint criteria')
    }
  }

  private assertResultBinding(result: ValidationResult, request: ValidationRequest): void {
    if (result.validation_id !== request.validation_id || result.checkpoint_id !== request.checkpoint_id
      || result.execution_domain_id !== request.execution_domain_id || result.handoff_id !== request.handoff_id
      || result.handoff_revision !== request.handoff_revision || result.validator_identity !== request.validator_identity) {
      throw new CheckpointValidationError('VALIDATOR_IDENTITY_MISMATCH', 'ValidationResult identity does not match its request')
    }
    const requestEvidence = new Map(request.evidence_refs.map(item => [item.evidence_id, item]))
    const resultEvidence = new Map(result.evidence_refs.map(item => [item.evidence_id, item]))
    if (result.evidence_refs.some(item => requestEvidence.get(item.evidence_id)?.evidence_digest !== item.evidence_digest)) {
      throw new CheckpointValidationError('CHECKPOINT_EVIDENCE_MISSING', 'ValidationResult references evidence outside its request')
    }
    const assertions = new Map(request.assertions.map(item => [item.criterion_id, item]))
    if (result.assertion_results.length !== assertions.size || result.assertion_results.some(item => !assertions.has(item.criterion_id))) {
      throw new CheckpointValidationError('CHECKPOINT_CRITERIA_MISMATCH', 'ValidationResult must cover every requested assertion exactly once')
    }
    for (const criterion of result.assertion_results) {
      const assertion = assertions.get(criterion.criterion_id)!
      if (criterion.status !== 'INCONCLUSIVE' && criterion.evidence_ref_ids.length === 0) {
        throw new CheckpointValidationError('CHECKPOINT_EVIDENCE_MISSING', 'PASS and FAIL require criterion evidence')
      }
      for (const id of criterion.evidence_ref_ids) {
        const evidence = resultEvidence.get(id)
        if (evidence === undefined || !evidence.assertion_supported.includes(criterion.criterion_id)
          || (assertion.evidence_type !== undefined && evidence.evidence_type !== assertion.evidence_type)
          || (assertion.expected_evidence_id !== undefined && id !== assertion.expected_evidence_id)
          || (criterion.status === 'PASS' && assertion.expected_content_identity !== undefined
            && evidence.content_identity !== assertion.expected_content_identity)) {
          throw new CheckpointValidationError('CHECKPOINT_EVIDENCE_MISSING', 'Criterion evidence does not support the requested assertion')
        }
      }
    }
  }

  private assertActiveValidation(validationId: string): void {
    if (this.invalidatedValidations.has(validationId)) {
      throw new CheckpointValidationError('CHECKPOINT_STALE_EVIDENCE', 'Validation was invalidated by an artifact version change')
    }
    if (this.statusValue !== 'VALIDATING' || this.activeValidationId !== validationId) {
      throw new CheckpointValidationError('CHECKPOINT_STATE_FAILURE', 'Validation is no longer active for this Checkpoint')
    }
  }

  private assertCurrentHandoff(): void {
    this.domain?.assertCurrentHandoff()
    const current = this.currentHandoff?.()
    if (current === undefined) return
    const digest = this.contract.handoff_contract_digest ?? this.handoff?.contract_digest
    if (current.handoff_id !== this.contract.handoff_id || current.handoff_revision !== this.contract.handoff_revision
      || (digest !== undefined && current.contract_digest !== digest)) {
      throw new CheckpointValidationError('HANDOFF_REVISION_MISMATCH', 'Checkpoint is bound to a superseded Handoff revision')
    }
  }

  private invalidateStaleValidation(validationId: string): void {
    this.invalidatedValidations.add(validationId)
    this.activeValidationId = undefined
    this.previousEvidenceIds = new Set(this.evidenceById.keys())
    this.transition(this.contract.validation_policy.inconclusive_transition)
    void this.emitTrace({
      event_type: 'STATE_CHANGED', status: 'BLOCKED',
      validation_id: validationId, reason_code: 'CHECKPOINT_STALE_EVIDENCE',
    })
  }

  private hasRequiredEvidence(evidence: readonly EvidenceRef[]): boolean {
    return this.contract.required_evidence.every(requirement => evidence.some(item => (
      item.evidence_type === requirement.evidence_type && item.assertion_supported.includes(requirement.criterion_id)
      && artifactRefsMatch(item, this.currentArtifactRefsValue)
    )))
  }

  private transition(next: CheckpointStatus): void {
    if (!isCheckpointTransitionAllowed(this.statusValue, next)) {
      throw new CheckpointValidationError('CHECKPOINT_STATE_FAILURE', 'Illegal Checkpoint transition: ' + this.statusValue + ' -> ' + next)
    }
    this.statusValue = next
  }

  private async emitTrace(input: {
    event_type: 'CHECKPOINT_REACHED' | 'EVIDENCE_SUBMITTED' | 'VALIDATION_STARTED'
      | 'VALIDATION_COMPLETED' | 'CHECKPOINT_DECIDED' | 'CHECKPOINT_CREATED' | 'STATE_CHANGED'
    status: 'OBSERVED' | 'STARTED' | 'SUCCEEDED' | 'FAILED' | 'BLOCKED' | 'CANCELLED'
    evidence_ref_ids?: readonly string[]
    validation_id?: string
    validator_identity?: string
    decision_id?: string
    supervisor_identity?: string
    causal_parent_ref?: string
    reason_code?: string
  }): Promise<void> {
    const { reason_code: reasonCode, ...metadata } = input
    await this.trace?.append({
      ...metadata,
      checkpoint_id: this.contract.checkpoint_id,
      execution_domain_id: this.contract.execution_domain_id,
      handoff_id: this.contract.handoff_id,
      handoff_revision: this.contract.handoff_revision,
      ...(this.domain === undefined ? {} : { execution_attempt_id: this.domain.record.execution_attempt_id }),
      ...(reasonCode === undefined ? {} : {
        error_metadata: createRuntimeErrorMetadata({
          name: 'CheckpointValidationError', message: reasonCode, code: reasonCode,
        }),
      }),
    })
  }
}

export class CheckpointValidationRegistry {
  private readonly byIdentity = new Map<string, CheckpointRuntime>()
  private readonly byDeduplicationKey = new Map<string, CheckpointRuntime>()

  admit(
    contract: CheckpointContract,
    options: Omit<CheckpointRuntimeOptions, 'contract'> = {},
  ): CheckpointAdmissionResult {
    const normalizedContract = normalizeCheckpointContract(contract)
    const identity = checkpointIdentity(normalizedContract)
    const existing = this.byIdentity.get(identity)
    if (existing !== undefined) {
      if (existing.contract.checkpoint_digest !== normalizedContract.checkpoint_digest) {
        throw new CheckpointReplayConflictError(
          `Checkpoint ${normalizedContract.checkpoint_id} was admitted with different immutable content`,
        )
      }
      return Object.freeze({ kind: 'DUPLICATE', checkpoint: existing })
    }
    if (normalizedContract.deduplication_key !== undefined) {
      const deduplicated = this.byDeduplicationKey.get(normalizedContract.deduplication_key)
      if (deduplicated !== undefined) {
        return Object.freeze({ kind: 'DUPLICATE', checkpoint: deduplicated })
      }
    }
    const checkpoint = new CheckpointRuntime({ ...options, contract: normalizedContract })
    this.byIdentity.set(identity, checkpoint)
    if (normalizedContract.deduplication_key !== undefined) {
      this.byDeduplicationKey.set(normalizedContract.deduplication_key, checkpoint)
    }
    return Object.freeze({ kind: 'ADMITTED', checkpoint })
  }

  get(contract: Pick<
    CheckpointContract,
    'execution_domain_id' | 'handoff_id' | 'handoff_revision' | 'checkpoint_id'
  >): CheckpointRuntime | undefined {
    return this.byIdentity.get(checkpointIdentity(contract))
  }
}

export function createValidatorIdentity(input: {
  agent_id?: string
  service_id?: string
}): string {
  if ((input.agent_id === undefined) === (input.service_id === undefined)) {
    throw new TypeError('Validator identity requires exactly one of agent_id or service_id')
  }
  return identifier('validator_identity', input.agent_id ?? input.service_id)
}

export function validatorIdentityFromAgent(identity: AgentIdentity): string {
  if (identity.agent_role !== 'reviewer') {
    throw new CheckpointValidationError('VALIDATOR_IDENTITY_MISMATCH', 'An Agent Validator must have the reviewer role')
  }
  return identifier('validator_identity', identity.agent_id)
}

export function evidenceContentIdentity(artifact: ArtifactRef): string {
  return artifactIdentity(artifact)
}

export function checkpointContractDigest(contract: CheckpointContract): string {
  return contract.checkpoint_digest
}

export function validationRequestDigest(request: ValidationRequest): string {
  return request.request_digest
}

export function validationResultDigest(result: ValidationResult): string {
  return result.result_digest
}

export function checkpointDecisionDigest(decision: CheckpointDecision): string {
  return decision.decision_digest
}

export function serializeCheckpointContract(contract: CheckpointContract): string {
  return canonicalJson(contract)
}
