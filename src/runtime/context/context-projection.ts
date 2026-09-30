import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { sha256Canonical } from '../../integration/supervisor-contract-v1/semantics.js'
import { assertRuntimeIdentifier } from '../identity.js'
import { atomicReplace, isIoCode, withWriterGate } from '../durable-state/local-io.js'
import type { DurableReference, DurableWorkflowState } from '../durable-state/state.js'
import { createAgentContext, type AgentContext, type AgentContextMetadata } from '../agent-context.js'

export const CONTEXT_SCHEMA_VERSION = 1 as const

export const CONTEXT_KINDS = [
  'SUPERVISOR_PRIVATE',
  'EXECUTOR_PRIVATE',
  'VALIDATOR_PRIVATE',
  'SHARED_TASK',
  'RECOVERY_PROJECTION',
] as const
export type ContextKind = (typeof CONTEXT_KINDS)[number]

export const CONTEXT_OWNER_TYPES = [
  'SUPERVISOR',
  'EXECUTOR',
  'VALIDATOR',
  'WORKFLOW',
  'RECOVERY_CONTROLLER',
] as const
export type ContextOwnerType = (typeof CONTEXT_OWNER_TYPES)[number]

export const CONTEXT_PROJECTION_KINDS = [
  'TASK_HANDOFF',
  'VALIDATOR',
  'RECOVERY',
] as const
export type ContextProjectionKind = (typeof CONTEXT_PROJECTION_KINDS)[number]

export const CONTEXT_TRUST_CLASSIFICATIONS = [
  'USER_PROVIDED',
  'CONTRACTUAL',
  'VALIDATED_ARTIFACT_DERIVED',
  'SUPERVISOR_APPROVED',
  'EXECUTOR_UNVERIFIED',
  'RECOVERY_DERIVED',
] as const
export type ContextTrustClassification = (typeof CONTEXT_TRUST_CLASSIFICATIONS)[number]

export const CONTEXT_PRIVACY_CATEGORIES = [
  'CREDENTIAL',
  'SECRET_TOOL_OUTPUT',
  'PRIVATE_REASONING',
  'RAW_CONVERSATION',
  'PRIVATE_EXECUTOR',
  'PRIVATE_SUPERVISOR',
  'PRIVATE_VALIDATOR',
  'SHARED_TASK',
  'VALIDATED_ARTIFACT_REF',
  'APPROVED_SUMMARY',
  'ENVIRONMENT_FACT_REF',
  'RECOVERY_METADATA',
] as const
export type ContextPrivacyCategory = (typeof CONTEXT_PRIVACY_CATEGORIES)[number]

export const CONTEXT_RECOVERY_FACT_TRUST = [
  'USER_PROVIDED',
  'CONTRACTUAL',
  'VALIDATED_ARTIFACT_DERIVED',
  'SUPERVISOR_APPROVED',
  'RECOVERY_DERIVED',
] as const

export class ContextProjectionError extends Error {
  constructor(readonly code: string, message = code) {
    super(message)
    this.name = 'ContextProjectionError'
  }
}

type JsonObject = Record<string, unknown>

function object(value: unknown, code = 'CONTEXT_CORRUPT'): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContextProjectionError(code)
  }
  return value as JsonObject
}

function text(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ContextProjectionError('CONTEXT_INVALID', `${field} is invalid`)
  }
  try { assertRuntimeIdentifier(field, value) } catch {
    throw new ContextProjectionError('CONTEXT_INVALID', `${field} is not a runtime identifier`)
  }
  return value
}

function boundedText(value: unknown, field: string, max = 2048): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ContextProjectionError('CONTEXT_INVALID', `${field} is invalid`)
  }
  return value
}

function sequence(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ContextProjectionError('CONTEXT_INVALID', `${field} is invalid`)
  }
  return value as number
}

function digest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new ContextProjectionError('CONTEXT_DIGEST_MISMATCH', `${field} is not a SHA-256 digest`)
  }
  return value
}

function optionalText(value: unknown, field: string): string | null {
  return value === undefined || value === null ? null : text(value, field)
}

function uniqueRefs(values: readonly string[] | undefined, field: string): readonly string[] {
  const normalized = [...(values ?? [])].map((value, index) => text(value, `${field}[${index}]`))
  if (normalized.length > 256 || new Set(normalized).size !== normalized.length) {
    throw new ContextProjectionError('CONTEXT_INVALID', `${field} must contain unique references`)
  }
  normalized.sort()
  return Object.freeze(normalized)
}

const NEVER_PERSIST_PATTERN = /api[_-]?key|authorization|credential|private[_-]?reasoning|chain[_-]?of[_-]?thought|raw[_-]?conversation|secret[_-]?tool|hidden[_-]?probe|transcript/i

function assertSafeReference(value: string, field: string): string {
  if (NEVER_PERSIST_PATTERN.test(value)) {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', `${field} contains a prohibited sensitive reference`)
  }
  return value
}

function safeRefs(values: readonly string[] | undefined, field: string): readonly string[] {
  return Object.freeze(uniqueRefs(values, field).map(value => assertSafeReference(value, field)))
}

function enumValue<T extends readonly string[]>(value: unknown, values: T, field: string): T[number] {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new ContextProjectionError('CONTEXT_INVALID', `${field} is invalid`)
  }
  return value as T[number]
}

function freezeRecord<T extends Record<string, unknown>>(value: T): Readonly<T> {
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) Object.freeze(child)
    else if (child && typeof child === 'object') Object.freeze(child)
  }
  return Object.freeze(value)
}

export type ContextReference = Readonly<{
  context_id: string
  version: number
  digest: string
}>

export function contextReference(identity: ContextIdentity): ContextReference {
  return Object.freeze({
    context_id: identity.context_id,
    version: identity.version,
    digest: identity.digest,
  })
}

function parseContextReference(value: unknown, field: string): ContextReference {
  const input = object(value, 'CONTEXT_CORRUPT')
  return Object.freeze({
    context_id: text(input.context_id, `${field}.context_id`),
    version: sequence(input.version, `${field}.version`),
    digest: digest(input.digest, `${field}.digest`),
  })
}

export type ContextIdentity = Readonly<{
  schema_version: typeof CONTEXT_SCHEMA_VERSION
  context_id: string
  context_kind: ContextKind
  owner_type: ContextOwnerType
  owner_id: string
  workflow_id: string
  task_id: string
  execution_domain_id: string | null
  execution_attempt_id: string | null
  version: number
  digest: string
}>

type ContextIdentityCore = Omit<ContextIdentity, 'digest'>

export function createContextIdentity(input: Readonly<{
  context_id?: string
  context_kind: ContextKind
  owner_type: ContextOwnerType
  owner_id: string
  workflow_id: string
  task_id: string
  execution_domain_id?: string | null
  execution_attempt_id?: string | null
  version?: number
}>): ContextIdentity {
  const core: ContextIdentityCore = {
    schema_version: CONTEXT_SCHEMA_VERSION,
    context_id: text(input.context_id ?? `context-${randomUUID()}`, 'context_id'),
    context_kind: enumValue(input.context_kind, CONTEXT_KINDS, 'context_kind'),
    owner_type: enumValue(input.owner_type, CONTEXT_OWNER_TYPES, 'owner_type'),
    owner_id: text(input.owner_id, 'owner_id'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    execution_domain_id: optionalText(input.execution_domain_id, 'execution_domain_id'),
    execution_attempt_id: optionalText(input.execution_attempt_id, 'execution_attempt_id'),
    version: sequence(input.version ?? 1, 'version'),
  }
  if (core.context_kind === 'EXECUTOR_PRIVATE'
    && (core.execution_domain_id === null || core.execution_attempt_id === null)) {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', 'Executor private context must bind domain and attempt')
  }
  if (core.context_kind === 'RECOVERY_PROJECTION' && core.execution_attempt_id === null) {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', 'Recovery projection context must bind an attempt')
  }
  return freezeRecord({ ...core, digest: sha256Canonical(core) })
}

export function parseContextIdentity(value: unknown): ContextIdentity {
  const input = object(value)
  const core: ContextIdentityCore = {
    schema_version: input.schema_version as typeof CONTEXT_SCHEMA_VERSION,
    context_id: text(input.context_id, 'context_id'),
    context_kind: enumValue(input.context_kind, CONTEXT_KINDS, 'context_kind'),
    owner_type: enumValue(input.owner_type, CONTEXT_OWNER_TYPES, 'owner_type'),
    owner_id: text(input.owner_id, 'owner_id'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    execution_domain_id: optionalText(input.execution_domain_id, 'execution_domain_id'),
    execution_attempt_id: optionalText(input.execution_attempt_id, 'execution_attempt_id'),
    version: sequence(input.version, 'version'),
  }
  if (core.schema_version !== CONTEXT_SCHEMA_VERSION) {
    throw new ContextProjectionError('CONTEXT_UNSUPPORTED_VERSION')
  }
  const expected = sha256Canonical(core)
  if (input.digest !== expected) throw new ContextProjectionError('CONTEXT_DIGEST_MISMATCH')
  const parsed = createContextIdentity(core)
  if (parsed.digest !== input.digest) throw new ContextProjectionError('CONTEXT_DIGEST_MISMATCH')
  return parsed
}

export type SharedTaskContextRecord = Readonly<{
  schema_version: typeof CONTEXT_SCHEMA_VERSION
  identity: ContextIdentity
  version: number
  previous_version: ContextReference | null
  workflow_id: string
  task_id: string
  handoff_ref: Readonly<{ handoff_id: string, handoff_revision: number, handoff_digest: string }>
  constraint_refs: readonly string[]
  acceptance_criteria_refs: readonly string[]
  validated_artifact_refs: readonly string[]
  approved_summary_refs: readonly string[]
  environment_fact_refs: readonly string[]
  source_refs: readonly string[]
  updated_by: string
  reason: string
  context_digest: string
}>

type SharedTaskContextCore = Omit<SharedTaskContextRecord, 'context_digest'>

function sharedCore(input: Readonly<{
  identity: ContextIdentity
  previous_version?: ContextReference | null
  workflow_id: string
  task_id: string
  handoff_ref: Readonly<{ handoff_id: string, handoff_revision: number, handoff_digest: string }>
  constraint_refs?: readonly string[]
  acceptance_criteria_refs?: readonly string[]
  validated_artifact_refs?: readonly string[]
  approved_summary_refs?: readonly string[]
  environment_fact_refs?: readonly string[]
  source_refs?: readonly string[]
  updated_by: string
  reason: string
}>): SharedTaskContextCore {
  const identity = parseContextIdentity(input.identity)
  if (identity.context_kind !== 'SHARED_TASK') {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', 'SharedTaskContext must use SHARED_TASK identity')
  }
  const handoff = object(input.handoff_ref)
  const handoffRevision = sequence(handoff.handoff_revision, 'handoff_ref.handoff_revision')
  const core: SharedTaskContextCore = {
    schema_version: CONTEXT_SCHEMA_VERSION,
    identity,
    version: sequence(identity.version, 'version'),
    previous_version: input.previous_version === undefined || input.previous_version === null
      ? null
      : parseContextReference(input.previous_version, 'previous_version'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    handoff_ref: Object.freeze({
      handoff_id: text(handoff.handoff_id, 'handoff_ref.handoff_id'),
      handoff_revision: handoffRevision,
      handoff_digest: digest(handoff.handoff_digest, 'handoff_ref.handoff_digest'),
    }) as Readonly<{ handoff_id: string, handoff_revision: number, handoff_digest: string }>,
    constraint_refs: safeRefs(input.constraint_refs, 'constraint_refs'),
    acceptance_criteria_refs: safeRefs(input.acceptance_criteria_refs, 'acceptance_criteria_refs'),
    validated_artifact_refs: safeRefs(input.validated_artifact_refs, 'validated_artifact_refs'),
    approved_summary_refs: safeRefs(input.approved_summary_refs, 'approved_summary_refs'),
    environment_fact_refs: safeRefs(input.environment_fact_refs, 'environment_fact_refs'),
    source_refs: safeRefs(input.source_refs, 'source_refs'),
    updated_by: text(input.updated_by, 'updated_by'),
    reason: boundedText(input.reason, 'reason'),
  }
  if (core.workflow_id !== identity.workflow_id || core.task_id !== identity.task_id) {
    throw new ContextProjectionError('CONTEXT_IDENTITY_MISMATCH')
  }
  return freezeRecord(core)
}

export function createSharedTaskContextRecord(input: Readonly<{
  context_id?: string
  workflow_id: string
  task_id: string
  handoff_ref: Readonly<{ handoff_id: string, handoff_revision: number, handoff_digest: string }>
  constraint_refs?: readonly string[]
  acceptance_criteria_refs?: readonly string[]
  validated_artifact_refs?: readonly string[]
  approved_summary_refs?: readonly string[]
  environment_fact_refs?: readonly string[]
  source_refs?: readonly string[]
  updated_by: string
  reason: string
}>): SharedTaskContextRecord {
  const identity = createContextIdentity({
    context_id: input.context_id,
    context_kind: 'SHARED_TASK',
    owner_type: 'WORKFLOW',
    owner_id: input.task_id,
    workflow_id: input.workflow_id,
    task_id: input.task_id,
    version: 1,
  })
  const core = sharedCore({ ...input, identity })
  return freezeRecord({ ...core, context_digest: sha256Canonical(core) })
}

export function createNextSharedTaskContext(
  previous: SharedTaskContextRecord,
  input: Omit<Parameters<typeof createSharedTaskContextRecord>[0], 'context_id' | 'workflow_id' | 'task_id'>,
): SharedTaskContextRecord {
  const parsed = parseSharedTaskContextRecord(previous)
  const identity = createContextIdentity({
    context_id: parsed.identity.context_id,
    context_kind: 'SHARED_TASK',
    owner_type: 'WORKFLOW',
    owner_id: parsed.task_id,
    workflow_id: parsed.workflow_id,
    task_id: parsed.task_id,
    version: parsed.version + 1,
  })
  const core = sharedCore({
    ...input,
    identity,
    workflow_id: parsed.workflow_id,
    task_id: parsed.task_id,
    previous_version: contextReference(parsed.identity),
  })
  return freezeRecord({ ...core, context_digest: sha256Canonical(core) })
}

export function parseSharedTaskContextRecord(value: unknown): SharedTaskContextRecord {
  const input = object(value)
  const core = sharedCore({
    identity: parseContextIdentity(input.identity),
    previous_version: input.previous_version === null
      ? null
      : parseContextReference(input.previous_version, 'previous_version'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    handoff_ref: (() => {
      const handoff = object(input.handoff_ref)
      return {
        handoff_id: text(handoff.handoff_id, 'handoff_ref.handoff_id'),
        handoff_revision: sequence(handoff.handoff_revision, 'handoff_ref.handoff_revision'),
        handoff_digest: digest(handoff.handoff_digest, 'handoff_ref.handoff_digest'),
      }
    })(),
    constraint_refs: input.constraint_refs as string[],
    acceptance_criteria_refs: input.acceptance_criteria_refs as string[],
    validated_artifact_refs: input.validated_artifact_refs as string[],
    approved_summary_refs: input.approved_summary_refs as string[],
    environment_fact_refs: input.environment_fact_refs as string[],
    source_refs: input.source_refs as string[],
    updated_by: text(input.updated_by, 'updated_by'),
    reason: boundedText(input.reason, 'reason'),
  })
  if (input.context_digest !== sha256Canonical(core)) {
    throw new ContextProjectionError('CONTEXT_DIGEST_MISMATCH')
  }
  return freezeRecord({ ...core, context_digest: digest(input.context_digest, 'context_digest') })
}

export type ContextProjectionRecord = Readonly<{
  schema_version: typeof CONTEXT_SCHEMA_VERSION
  projection_id: string
  projection_kind: ContextProjectionKind
  version: number
  workflow_id: string
  task_id: string
  handoff_id: string
  handoff_revision: number
  handoff_digest: string
  source_context_refs: readonly ContextReference[]
  target_identity: ContextIdentity
  target_role: string
  snapshot_ref: DurableReference | null
  included_shared_refs: readonly string[]
  included_artifact_refs: readonly string[]
  included_summary_refs: readonly string[]
  advisory_refs: readonly string[]
  required_fact_refs: readonly Readonly<{ ref: string, trust: ContextTrustClassification }>[]
  included_categories: readonly ContextPrivacyCategory[]
  excluded_categories: readonly ContextPrivacyCategory[]
  created_by: string
  created_logical_sequence: number
  trust_classification: ContextTrustClassification
  purpose: string
  projection_digest: string
}>

type ContextProjectionCore = Omit<ContextProjectionRecord, 'projection_digest'>

function durableReference(value: unknown, field: string): DurableReference | null {
  if (value === null || value === undefined) return null
  const input = object(value, 'CONTEXT_CORRUPT')
  const result: DurableReference = {
    ref: text(input.ref, `${field}.ref`),
    digest: input.digest === null ? null : digest(input.digest, `${field}.digest`),
    ...(input.generation === undefined ? {} : { generation: sequence(input.generation, `${field}.generation`) }),
    durability: input.durability === 'DURABLE' ? 'DURABLE' : input.durability === 'REFERENCE_ONLY'
      ? 'REFERENCE_ONLY' : (() => { throw new ContextProjectionError('CONTEXT_INVALID', `${field}.durability is invalid`) })(),
  }
  return Object.freeze(result)
}

function normalizeRequiredFacts(values: readonly Readonly<{ ref: string, trust: ContextTrustClassification }>[] | undefined): readonly Readonly<{ ref: string, trust: ContextTrustClassification }>[] {
  const facts = (values ?? []).map((value, index) => Object.freeze({
    ref: assertSafeReference(text(value.ref, `required_fact_refs[${index}].ref`), `required_fact_refs[${index}].ref`),
    trust: enumValue(value.trust, CONTEXT_TRUST_CLASSIFICATIONS, `required_fact_refs[${index}].trust`),
  }))
  if (facts.some(value => value.trust === 'EXECUTOR_UNVERIFIED')) {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', 'Executor-unverified claims cannot satisfy required recovery facts')
  }
  return Object.freeze(facts.sort((left, right) => left.ref.localeCompare(right.ref)))
}

function projectionCore(input: Readonly<{
  projection_id?: string
  projection_kind: ContextProjectionKind
  version?: number
  workflow_id: string
  task_id: string
  handoff_id: string
  handoff_revision: number
  handoff_digest: string
  source_context_refs?: readonly ContextReference[]
  target_identity: ContextIdentity
  target_role: string
  snapshot_ref?: DurableReference | null
  included_shared_refs?: readonly string[]
  included_artifact_refs?: readonly string[]
  included_summary_refs?: readonly string[]
  advisory_refs?: readonly string[]
  required_fact_refs?: readonly Readonly<{ ref: string, trust: ContextTrustClassification }>[]
  included_categories?: readonly ContextPrivacyCategory[]
  excluded_categories?: readonly ContextPrivacyCategory[]
  created_by: string
  created_logical_sequence: number
  trust_classification: ContextTrustClassification
  purpose: string
}>): ContextProjectionCore {
  const target = parseContextIdentity(input.target_identity)
  const kind = enumValue(input.projection_kind, CONTEXT_PROJECTION_KINDS, 'projection_kind')
  const includedCategories = [...new Set((input.included_categories ?? []).map((value, index) =>
    enumValue(value, CONTEXT_PRIVACY_CATEGORIES, `included_categories[${index}]`)))].sort()
  if (includedCategories.some(value => ['CREDENTIAL', 'SECRET_TOOL_OUTPUT', 'PRIVATE_REASONING', 'RAW_CONVERSATION'].includes(value))) {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', 'Projection includes a never-persist category')
  }
  const core: ContextProjectionCore = {
    schema_version: CONTEXT_SCHEMA_VERSION,
    projection_id: text(input.projection_id ?? `projection-${randomUUID()}`, 'projection_id'),
    projection_kind: kind,
    version: sequence(input.version ?? 1, 'version'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    handoff_id: text(input.handoff_id, 'handoff_id'),
    handoff_revision: sequence(input.handoff_revision, 'handoff_revision'),
    handoff_digest: digest(input.handoff_digest, 'handoff_digest'),
    source_context_refs: Object.freeze((input.source_context_refs ?? []).map((value, index) => parseContextReference(value, `source_context_refs[${index}]`)).sort((left, right) => left.context_id.localeCompare(right.context_id))),
    target_identity: target,
    target_role: boundedText(input.target_role, 'target_role', 128),
    snapshot_ref: durableReference(input.snapshot_ref, 'snapshot_ref'),
    included_shared_refs: safeRefs(input.included_shared_refs, 'included_shared_refs'),
    included_artifact_refs: safeRefs(input.included_artifact_refs, 'included_artifact_refs'),
    included_summary_refs: safeRefs(input.included_summary_refs, 'included_summary_refs'),
    advisory_refs: safeRefs(input.advisory_refs, 'advisory_refs'),
    required_fact_refs: normalizeRequiredFacts(input.required_fact_refs),
    included_categories: Object.freeze(includedCategories),
    excluded_categories: Object.freeze([...new Set((input.excluded_categories ?? []).map((value, index) =>
      enumValue(value, CONTEXT_PRIVACY_CATEGORIES, `excluded_categories[${index}]`)))].sort()),
    created_by: text(input.created_by, 'created_by'),
    created_logical_sequence: sequence(input.created_logical_sequence, 'created_logical_sequence'),
    trust_classification: enumValue(input.trust_classification, CONTEXT_TRUST_CLASSIFICATIONS, 'trust_classification'),
    purpose: boundedText(input.purpose, 'purpose'),
  }
  if (core.task_id !== target.task_id || core.workflow_id !== target.workflow_id) {
    throw new ContextProjectionError('CONTEXT_IDENTITY_MISMATCH')
  }
  if (kind === 'RECOVERY' && core.snapshot_ref === null) {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', 'Recovery projection requires an exact Snapshot reference')
  }
  if (target.context_kind !== 'EXECUTOR_PRIVATE' && kind === 'RECOVERY') {
    throw new ContextProjectionError('CONTEXT_POLICY_VIOLATION', 'Recovery projection target must be Executor private context')
  }
  return freezeRecord(core)
}

export type CreateContextProjectionInput = Parameters<typeof projectionCore>[0]

export function createContextProjectionRecord(input: CreateContextProjectionInput): ContextProjectionRecord {
  const core = projectionCore(input)
  return freezeRecord({ ...core, projection_digest: sha256Canonical(core) })
}

export function createRecoveryProjection(input: Omit<CreateContextProjectionInput, 'projection_kind'>): ContextProjectionRecord {
  return createContextProjectionRecord({ ...input, projection_kind: 'RECOVERY' })
}

export function createValidatorContextProjection(input: Omit<CreateContextProjectionInput, 'projection_kind' | 'target_identity' | 'target_role'> & {
  validator_identity: ContextIdentity
}): ContextProjectionRecord {
  return createContextProjectionRecord({
    ...input,
    projection_kind: 'VALIDATOR',
    target_identity: input.validator_identity,
    target_role: 'validator',
    included_categories: ['SHARED_TASK', 'VALIDATED_ARTIFACT_REF', 'APPROVED_SUMMARY', 'RECOVERY_METADATA'],
    excluded_categories: ['PRIVATE_EXECUTOR', 'PRIVATE_SUPERVISOR', 'PRIVATE_VALIDATOR', 'RAW_CONVERSATION', 'PRIVATE_REASONING', 'CREDENTIAL', 'SECRET_TOOL_OUTPUT'],
  })
}

export function parseContextProjectionRecord(value: unknown): ContextProjectionRecord {
  const input = object(value)
  const core = projectionCore({
    projection_id: text(input.projection_id, 'projection_id'),
    projection_kind: enumValue(input.projection_kind, CONTEXT_PROJECTION_KINDS, 'projection_kind'),
    version: sequence(input.version, 'version'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    handoff_id: text(input.handoff_id, 'handoff_id'),
    handoff_revision: sequence(input.handoff_revision, 'handoff_revision'),
    handoff_digest: digest(input.handoff_digest, 'handoff_digest'),
    source_context_refs: input.source_context_refs as ContextReference[],
    target_identity: parseContextIdentity(input.target_identity),
    target_role: boundedText(input.target_role, 'target_role', 128),
    snapshot_ref: input.snapshot_ref === null ? null : durableReference(input.snapshot_ref, 'snapshot_ref'),
    included_shared_refs: input.included_shared_refs as string[],
    included_artifact_refs: input.included_artifact_refs as string[],
    included_summary_refs: input.included_summary_refs as string[],
    advisory_refs: input.advisory_refs as string[],
    required_fact_refs: input.required_fact_refs as Readonly<{ ref: string, trust: ContextTrustClassification }>[],
    included_categories: input.included_categories as ContextPrivacyCategory[],
    excluded_categories: input.excluded_categories as ContextPrivacyCategory[],
    created_by: text(input.created_by, 'created_by'),
    created_logical_sequence: sequence(input.created_logical_sequence, 'created_logical_sequence'),
    trust_classification: enumValue(input.trust_classification, CONTEXT_TRUST_CLASSIFICATIONS, 'trust_classification'),
    purpose: boundedText(input.purpose, 'purpose'),
  })
  if (input.schema_version !== CONTEXT_SCHEMA_VERSION || input.projection_digest !== sha256Canonical(core)) {
    throw new ContextProjectionError('CONTEXT_DIGEST_MISMATCH')
  }
  return freezeRecord({ ...core, projection_digest: digest(input.projection_digest, 'projection_digest') })
}

export type ContextProjectionValidation = Readonly<{
  trust: 'VALID' | 'MISSING' | 'STALE' | 'DIGEST_MISMATCH' | 'POLICY_VIOLATION' | 'SOURCE_UNAVAILABLE' | 'DEGRADED'
  blocking: boolean
  reason_codes: readonly string[]
  projection: ContextProjectionRecord | null
}>

export function validateRecoveryProjection(input: Readonly<{
  projection: ContextProjectionRecord
  state: DurableWorkflowState
  snapshotRef?: DurableReference | null
  snapshotId?: string | null
  availableSourceRefs?: readonly ContextReference[]
  required?: boolean
}>): ContextProjectionValidation {
  const projection = parseContextProjectionRecord(input.projection)
  const reasons: string[] = []
  if (projection.projection_kind !== 'RECOVERY') reasons.push('CONTEXT_PROJECTION_KIND_MISMATCH')
  if (projection.task_id !== input.state.workflow.task_id) reasons.push('CONTEXT_WORKFLOW_IDENTITY_MISMATCH')
  if (projection.handoff_id !== input.state.current_handoff_ref.handoff_id
    || projection.handoff_revision !== input.state.current_handoff_ref.handoff_revision
    || projection.handoff_digest !== input.state.current_handoff_ref.contract_digest) {
    reasons.push('HANDOFF_REVISION_MISMATCH')
  }
  const expectedSnapshot = input.snapshotRef ?? input.state.latest_stable_snapshot_ref
  if (expectedSnapshot === null || expectedSnapshot === undefined || projection.snapshot_ref === null
    || projection.snapshot_ref.ref !== expectedSnapshot.ref
    || projection.snapshot_ref.digest !== expectedSnapshot.digest
    || (input.snapshotId !== undefined && input.snapshotId !== null && projection.snapshot_ref.ref !== input.snapshotId)) {
    reasons.push('CONTEXT_PROJECTION_STALE')
  }
  if (projection.required_fact_refs.some(fact => fact.trust === 'EXECUTOR_UNVERIFIED')) {
    reasons.push('CONTEXT_POLICY_VIOLATION')
  }
  if (input.availableSourceRefs !== undefined) {
    for (const source of projection.source_context_refs) {
      const available = input.availableSourceRefs.find(ref => ref.context_id === source.context_id && ref.version === source.version)
      if (available === undefined) reasons.push('CONTEXT_SOURCE_UNAVAILABLE')
      else if (available.digest !== source.digest) reasons.push('CONTEXT_DIGEST_MISMATCH')
    }
  }
  const blocking = reasons.length > 0
  const trust = reasons.includes('CONTEXT_POLICY_VIOLATION') ? 'POLICY_VIOLATION'
    : reasons.includes('HANDOFF_REVISION_MISMATCH') || reasons.includes('CONTEXT_PROJECTION_STALE') ? 'STALE'
      : reasons.includes('CONTEXT_DIGEST_MISMATCH') ? 'DIGEST_MISMATCH'
        : reasons.includes('CONTEXT_SOURCE_UNAVAILABLE') ? 'SOURCE_UNAVAILABLE'
          : reasons.length > 0 ? 'SOURCE_UNAVAILABLE' : 'VALID'
  return Object.freeze({ trust, blocking, reason_codes: Object.freeze(reasons), projection })
}

export function contextProjectionReference(record: ContextProjectionRecord): DurableReference {
  return Object.freeze({
    ref: record.projection_id,
    digest: record.projection_digest,
    generation: record.version,
    durability: 'DURABLE',
  })
}

export function canSatisfyRecoveryFact(trust: ContextTrustClassification): boolean {
  return (CONTEXT_RECOVERY_FACT_TRUST as readonly string[]).includes(trust)
}

export function createFreshRecoveryAgentContext(input: Readonly<{
  agent_id: string
  task_id: string
  run_id: string
  session_id: string
  execution_domain_id: string
  execution_attempt_id: string
  projection: ContextProjectionRecord
  readiness: Readonly<{ blocking: boolean, status?: string }>
  model_identity?: { routing_profile: string, preferred_target_id?: string }
  capabilities?: readonly ('plan' | 'delegate' | 'workspace.read' | 'workspace.write' | 'command.execute' | 'network.access' | 'review' | 'state.commit')[]
}>): AgentContext {
  if (input.readiness.blocking) throw new ContextProjectionError('CONTEXT_READINESS_BLOCKED')
  const projection = parseContextProjectionRecord(input.projection)
  if (projection.projection_kind !== 'RECOVERY'
    || projection.target_identity.execution_attempt_id !== input.execution_attempt_id
    || projection.target_identity.execution_domain_id !== input.execution_domain_id
    || projection.target_identity.task_id !== input.task_id) {
    throw new ContextProjectionError('CONTEXT_PROJECTION_TARGET_MISMATCH')
  }
  const identity = projection.target_identity
  return createAgentContext({
    identity: {
      agent_id: input.agent_id,
      agent_role: 'executor',
      model_identity: input.model_identity ?? { routing_profile: 'recovery-executor' },
      capabilities: input.capabilities ?? ['workspace.read'],
    },
    run: {
      task_id: input.task_id,
      run_id: input.run_id,
      session_id: input.session_id,
    },
    metadata: {
      context_id: identity.context_id,
      context_kind: identity.context_kind,
      context_owner_type: identity.owner_type,
      context_owner_id: identity.owner_id,
      context_version: identity.version,
      context_digest: identity.digest,
      execution_domain_id: input.execution_domain_id,
      execution_attempt_id: input.execution_attempt_id,
      recovery_projection_id: projection.projection_id,
      recovery_projection_digest: projection.projection_digest,
      recovery_snapshot_ref: projection.snapshot_ref?.ref ?? null,
    } satisfies AgentContextMetadata,
  })
}

export type ContextProjectionStoreWriteResult = Readonly<{
  kind: 'ADMITTED' | 'DUPLICATE'
  record: ContextProjectionRecord
}>

export class DurableContextProjectionStore {
  readonly directory: string
  readonly sharedDirectory: string

  constructor(directory: string) {
    this.directory = path.join(directory, 'context-projections')
    this.sharedDirectory = path.join(directory, 'shared-contexts')
  }

  async writeProjection(record: ContextProjectionRecord): Promise<ContextProjectionStoreWriteResult> {
    const normalized = parseContextProjectionRecord(record)
    const file = this.recordPath(this.directory, 'projection', normalized.projection_id)
    return withWriterGate(this.directory, async () => {
      if (await this.exists(file)) {
        const existing = await this.readProjectionFile(file)
        if (existing.projection_digest !== normalized.projection_digest) {
          throw new ContextProjectionError('CONTEXT_PROJECTION_REPLAY_CONFLICT')
        }
        return Object.freeze({ kind: 'DUPLICATE' as const, record: existing })
      }
      await mkdir(this.directory, { recursive: true })
      await atomicReplace(file, `${JSON.stringify(normalized)}\n`)
      return Object.freeze({ kind: 'ADMITTED' as const, record: normalized })
    })
  }

  async write(record: ContextProjectionRecord): Promise<ContextProjectionStoreWriteResult> {
    return this.writeProjection(record)
  }

  async readProjection(projectionId: string): Promise<ContextProjectionRecord> {
    return this.readProjectionFile(this.recordPath(this.directory, 'projection', text(projectionId, 'projection_id')))
  }

  async read(projectionId: string): Promise<ContextProjectionRecord> {
    return this.readProjection(projectionId)
  }

  async listProjections(): Promise<readonly ContextProjectionRecord[]> {
    return this.list(this.directory, 'projection', file => parseContextProjectionRecord(file))
  }

  async isOrphan(record: ContextProjectionRecord, authoritative: DurableReference | null): Promise<boolean> {
    return authoritative?.ref !== record.projection_id || authoritative.digest !== record.projection_digest
  }

  async writeSharedContext(record: SharedTaskContextRecord): Promise<SharedTaskContextRecord> {
    const normalized = parseSharedTaskContextRecord(record)
    const file = this.sharedRecordPath(normalized.identity.context_id, normalized.version)
    return withWriterGate(this.sharedDirectory, async () => {
      if (await this.exists(file)) {
        const existing = await this.readSharedContextFile(file)
        if (existing.context_digest !== normalized.context_digest) {
          throw new ContextProjectionError('CONTEXT_REPLAY_CONFLICT')
        }
        return existing
      }
      await mkdir(this.sharedDirectory, { recursive: true })
      await atomicReplace(file, `${JSON.stringify(normalized)}\n`)
      return normalized
    })
  }

  async readSharedContext(contextId: string, version?: number): Promise<SharedTaskContextRecord> {
    const normalizedId = text(contextId, 'context_id')
    if (version !== undefined) {
      return this.readSharedContextFile(this.sharedRecordPath(normalizedId, version))
    }
    const records = await this.list(this.sharedDirectory, 'context-', value => parseSharedTaskContextRecord(value))
    const matches = records.filter(record => record.identity.context_id === normalizedId)
    const latest = [...matches].sort((left, right) => right.version - left.version)[0]
    if (latest === undefined) throw new ContextProjectionError('CONTEXT_SOURCE_UNAVAILABLE')
    return latest
  }

  private recordPath(directory: string, prefix: string, id: string): string {
    return path.join(directory, `${prefix}-${sha256Canonical(id)}.json`)
  }

  private sharedRecordPath(contextId: string, version: number): string {
    return path.join(this.sharedDirectory, `context-${sha256Canonical([contextId, version])}.json`)
  }

  private async exists(file: string): Promise<boolean> {
    try { await stat(file); return true } catch (error) { if (isIoCode(error, 'ENOENT')) return false; throw error }
  }

  private async readJson(file: string, missingCode: string): Promise<unknown> {
    try { return JSON.parse(await readFile(file, 'utf8')) as unknown }
    catch (error) {
      if (isIoCode(error, 'ENOENT')) throw new ContextProjectionError(missingCode)
      throw new ContextProjectionError('CONTEXT_CORRUPT')
    }
  }

  private async readProjectionFile(file: string): Promise<ContextProjectionRecord> {
    try { return parseContextProjectionRecord(await this.readJson(file, 'CONTEXT_PROJECTION_MISSING')) }
    catch (error) { if (error instanceof ContextProjectionError) throw error; throw new ContextProjectionError('CONTEXT_CORRUPT') }
  }

  private async readSharedContextFile(file: string): Promise<SharedTaskContextRecord> {
    try { return parseSharedTaskContextRecord(await this.readJson(file, 'CONTEXT_SOURCE_UNAVAILABLE')) }
    catch (error) { if (error instanceof ContextProjectionError) throw error; throw new ContextProjectionError('CONTEXT_CORRUPT') }
  }

  private async list<T>(directory: string, prefix: string, parser: (value: unknown) => T): Promise<readonly T[]> {
    let names: string[]
    try { names = await readdir(directory) } catch (error) { if (isIoCode(error, 'ENOENT')) return []; throw new ContextProjectionError('CONTEXT_CORRUPT') }
    const result: T[] = []
    for (const name of names.filter(item => item.startsWith(prefix) && item.endsWith('.json'))) {
      result.push(parser(await this.readJson(path.join(directory, name), 'CONTEXT_CORRUPT')))
    }
    return Object.freeze(result)
  }
}
