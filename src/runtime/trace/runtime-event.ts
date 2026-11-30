import { z } from 'zod'
import type { ProviderRequestTelemetry } from '../../types.js'

import {
  ArtifactRefSchema,
  type ArtifactRef,
} from '../../integration/supervisor-contract-v1/index.js'
import { redactTraceValue } from '../../debug/trace-redaction.js'
import {
  RUNTIME_AGENT_ROLES,
  type ModelIdentity,
  type RuntimeAgentRole,
} from '../identity.js'
import type {
  ModelIdentity as ProviderModelIdentity,
} from '../provider/model-types.js'
import {
  BUDGET_ACCOUNTING_QUALITIES,
  BUDGET_USAGE_KEYS,
  type BudgetAccountingQuality,
  type BudgetRemaining,
  type BudgetUsage,
  type BudgetViolation,
} from '../budget/budget-types.js'

export const RUNTIME_TRACE_SCHEMA_VERSION = 2 as const

export const RUNTIME_EVENT_TYPES = [
  'RUN_STARTED',
  'TASK_RECEIVED',
  'MODEL_REQUESTED',
  'MODEL_RESPONDED',
  'TOOL_CALLED',
  'TOOL_COMPLETED',
  'CHECKPOINT_CREATED',
  'CHECKPOINT_REACHED',
  'EVIDENCE_SUBMITTED',
  'VALIDATION_STARTED',
  'VALIDATION_COMPLETED',
  'CHECKPOINT_DECIDED',
  'SNAPSHOT_CREATED',
  'FAILURE_RECORDED',
  'ARTIFACT_INVALIDATED',
  'RECOVERY_DECIDED',
  'STATE_CHANGED',
  'ERROR_OCCURRED',
  'RUN_COMPLETED',
] as const

export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number]

export const RUNTIME_EVENT_STATUSES = [
  'OBSERVED',
  'STARTED',
  'SUCCEEDED',
  'FAILED',
  'BLOCKED',
  'CANCELLED',
] as const

export type RuntimeEventStatus = (typeof RUNTIME_EVENT_STATUSES)[number]

export type RuntimeErrorMetadata = Readonly<{
  name: string
  message: string
  code?: string
}>

export const RUNTIME_BUDGET_EVENT_ACTIONS = [
  'RESERVED',
  'COMMITTED',
  'RELEASED',
  'CONSUMED',
  'EXHAUSTED',
] as const

export type RuntimeBudgetEventAction =
  (typeof RUNTIME_BUDGET_EVENT_ACTIONS)[number]

/** Bounded accounting fact. It is Runtime telemetry, never Evidence. */
export type RuntimeBudgetMetadata = Readonly<{
  action: RuntimeBudgetEventAction
  grant_id: string
  operation_id: string
  reservation_id?: string
  delta: BudgetUsage
  remaining: BudgetRemaining
  accounting_quality?: BudgetAccountingQuality
  violations?: readonly BudgetViolation[]
}>

export const RUNTIME_PERMISSION_EVENT_ACTIONS = [
  'TOOL_PERMISSION_DENIED',
  'TOOL_PERMISSION_ALLOWED',
  'TOOL_NOT_FOUND',
] as const

export type RuntimePermissionEventAction =
  (typeof RUNTIME_PERMISSION_EVENT_ACTIONS)[number]

export const RUNTIME_PERMISSION_REASONS = [
  'ALLOWED',
  'EXPLICITLY_DENIED',
  'NOT_ALLOWED',
  'ROLE_CEILING',
  'RESOURCE_SCOPE_MISSING',
  'RESOURCE_OUTSIDE_SCOPE',
  'RESOURCE_TYPE_NOT_ALLOWED',
  'TOOL_NOT_FOUND',
] as const

export type RuntimePermissionReason =
  (typeof RUNTIME_PERMISSION_REASONS)[number]

export const RUNTIME_PERMISSION_DIMENSIONS = [
  'CAPABILITY',
  'RESOURCE',
] as const

export type RuntimePermissionDimension =
  (typeof RUNTIME_PERMISSION_DIMENSIONS)[number]

/** Bounded authorization fact. It is Runtime telemetry, never Evidence. */
export type RuntimePermissionMetadata = Readonly<{
  action: RuntimePermissionEventAction
  policy_version: string
  reason: RuntimePermissionReason
  dimension?: RuntimePermissionDimension
  scope_id?: string
  resource_id?: string
  tool_execution_started?: boolean
}>

export type RuntimeEvent = Readonly<{
  schema_version: typeof RUNTIME_TRACE_SCHEMA_VERSION
  event_id: string
  run_id: string
  task_id: string
  session_id: string
  parent_run_id?: string
  agent_id: string | null
  agent_role: RuntimeAgentRole | null
  event_type: RuntimeEventType
  timestamp: string
  sequence: number
  status: RuntimeEventStatus
  execution_domain_id?: string
  handoff_id?: string
  handoff_revision?: number
  execution_attempt_id?: string
  checkpoint_id?: string
  evidence_ref_ids?: readonly string[]
  validation_id?: string
  validator_identity?: string
  decision_id?: string
  supervisor_identity?: string
  causal_parent_ref?: string
  snapshot_id?: string
  failure_id?: string
  recovery_id?: string
  recovery_attempt_id?: string
  /** Logical Agent routing intent from AgentIdentity. */
  model_identity?: ModelIdentity
  /** Actual Provider/model selected for this dispatch, when Router-managed. */
  provider_model_identity?: ProviderModelIdentity
  provider_metadata?: ProviderRequestTelemetry
  tool_name?: string
  tool_call_id?: string
  artifact_refs: readonly Readonly<ArtifactRef>[]
  error_metadata?: RuntimeErrorMetadata
  budget_metadata?: RuntimeBudgetMetadata
  permission_metadata?: RuntimePermissionMetadata
}>

const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)

const ModelIdentitySchema = z.object({
  routing_profile: z.string().min(1).max(128),
  preferred_target_id: z.string().min(1).max(128).optional(),
}).strict()

const ProviderModelIdentitySchema = z.object({
  provider_id: IdentifierSchema,
  model_id: z
    .string()
    .min(1)
    .max(256)
    .refine(value => !/[\u0000-\u001f\u007f]/.test(value)),
  model_version: z
    .string()
    .min(1)
    .max(128)
    .refine(value => !/[\u0000-\u001f\u007f]/.test(value)),
}).strict()

const RuntimeErrorMetadataSchema = z.object({
  name: z.string().min(1).max(128),
  message: z.string().min(1).max(2048),
  code: z.string().min(1).max(128).optional(),
}).strict()

const ProviderTelemetrySchema = z.object({
  logical_request_id: IdentifierSchema,
  physical_attempts: z.array(z.object({
    physical_attempt_id: IdentifierSchema,
    budget_reservation_id: IdentifierSchema.optional(),
    attempt_number: z.number().int().positive(),
    started_at: z.string().datetime(),
    completed_at: z.string().datetime().optional(),
    status: z.number().int().nonnegative().optional(),
    request_id: IdentifierSchema.optional(),
    outcome: z.enum(['SUCCEEDED', 'FAILED']),
    error_code: IdentifierSchema.optional(),
    retry_delay_ms: z.number().nonnegative().max(5000).optional(),
  }).strict()).max(100),
  request_id: IdentifierSchema.optional(),
  latency_ms: z.number().finite().nonnegative().optional(),
  stream: z.boolean(),
  tool_call_count: z.number().int().nonnegative().optional(),
  finish_reason: z.string().max(128).optional(),
  usage: z.object({
    cachedInputTokens: z.number().int().nonnegative().optional(),
    reasoningTokens: z.number().int().nonnegative().optional(),
    totalTokensSource: z.enum(['PROVIDER_REPORTED', 'SUM_OF_REPORTED_COMPONENTS']).optional(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    source: z.string().min(1).max(128),
  }).strict().optional(),
}).strict()

const BudgetUsageSchema = z.object({
  turns: z.number().int().nonnegative(),
  tool_calls: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cost_amount_micros: z.number().int().nonnegative(),
  provider_attempts: z.number().int().nonnegative(),
  agent_attempts: z.number().int().nonnegative(),
  revisions: z.number().int().nonnegative(),
}).strict()

const BudgetRemainingSchema = z.object({
  turns: z.number().int().nonnegative().nullable(),
  tool_calls: z.number().int().nonnegative().nullable(),
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  cost_amount_micros: z.number().int().nonnegative().nullable(),
  provider_attempts: z.number().int().nonnegative().nullable(),
  agent_attempts: z.number().int().nonnegative().nullable(),
  revisions: z.number().int().nonnegative().nullable(),
}).strict()

const BudgetViolationSchema = z.object({
  code: z.string().min(1).max(128),
  dimension: z.enum([...BUDGET_USAGE_KEYS, 'deadline']),
  limit: z.union([z.number().int().nonnegative(), z.string().min(1)]),
  consumed: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  requested: z.number().int().nonnegative(),
}).strict()

const RuntimeBudgetMetadataSchema = z.object({
  action: z.enum(RUNTIME_BUDGET_EVENT_ACTIONS),
  grant_id: IdentifierSchema,
  operation_id: IdentifierSchema,
  reservation_id: IdentifierSchema.optional(),
  delta: BudgetUsageSchema,
  remaining: BudgetRemainingSchema,
  accounting_quality: z.enum(BUDGET_ACCOUNTING_QUALITIES).optional(),
  violations: z.array(BudgetViolationSchema).optional(),
}).strict().superRefine((metadata, context) => {
  if (metadata.action === 'EXHAUSTED' && (metadata.violations?.length ?? 0) === 0) {
    context.addIssue({
      code: 'custom',
      path: ['violations'],
      message: 'EXHAUSTED budget event requires at least one violation',
    })
  }
  if (metadata.action !== 'EXHAUSTED' && metadata.violations !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['violations'],
      message: 'violations are valid only for EXHAUSTED budget events',
    })
  }
})

const RuntimePermissionMetadataSchema = z.object({
  action: z.enum(RUNTIME_PERMISSION_EVENT_ACTIONS),
  policy_version: z
    .string()
    .min(1)
    .max(128)
    .refine(value => !/[\u0000-\u001f\u007f]/.test(value)),
  reason: z.enum(RUNTIME_PERMISSION_REASONS),
  dimension: z.enum(RUNTIME_PERMISSION_DIMENSIONS).optional(),
  scope_id: IdentifierSchema.optional(),
  resource_id: IdentifierSchema.optional(),
  tool_execution_started: z.boolean().optional(),
}).strict().superRefine((metadata, context) => {
  if (
    metadata.action === 'TOOL_NOT_FOUND'
    && metadata.reason !== 'TOOL_NOT_FOUND'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'TOOL_NOT_FOUND action requires TOOL_NOT_FOUND reason',
    })
  }
  if (
    metadata.action === 'TOOL_PERMISSION_DENIED'
    && (metadata.reason === 'TOOL_NOT_FOUND' || metadata.reason === 'ALLOWED')
  ) {
    context.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'TOOL_PERMISSION_DENIED cannot use this reason',
    })
  }
  if (
    metadata.action === 'TOOL_PERMISSION_ALLOWED'
    && metadata.reason !== 'ALLOWED'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'TOOL_PERMISSION_ALLOWED requires ALLOWED reason',
    })
  }
  if (
    metadata.action === 'TOOL_PERMISSION_ALLOWED'
    && metadata.dimension === undefined
  ) {
    context.addIssue({
      code: 'custom',
      path: ['dimension'],
      message: 'TOOL_PERMISSION_ALLOWED requires a permission dimension',
    })
  }
  if (
    metadata.dimension === 'RESOURCE'
    && metadata.scope_id === undefined
    && metadata.reason !== 'RESOURCE_SCOPE_MISSING'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['scope_id'],
      message: 'Resource permission metadata requires scope_id',
    })
  }
  if (
    metadata.dimension === 'CAPABILITY'
    && (metadata.scope_id !== undefined || metadata.resource_id !== undefined)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['dimension'],
      message: 'Capability permission metadata cannot include resource IDs',
    })
  }
})

const AGENT_EVENT_TYPES = new Set<RuntimeEventType>([
  'MODEL_REQUESTED',
  'MODEL_RESPONDED',
  'TOOL_CALLED',
  'TOOL_COMPLETED',
  'ERROR_OCCURRED',
])

const ROOT_EVENT_TYPES = new Set<RuntimeEventType>([
  'RUN_STARTED',
  'TASK_RECEIVED',
  'RUN_COMPLETED',
])

const MODEL_EVENT_TYPES = new Set<RuntimeEventType>([
  'MODEL_REQUESTED',
  'MODEL_RESPONDED',
])

const TOOL_EVENT_TYPES = new Set<RuntimeEventType>([
  'TOOL_CALLED',
  'TOOL_COMPLETED',
])

const ALLOWED_EVENT_STATUSES: Readonly<
  Record<RuntimeEventType, readonly RuntimeEventStatus[]>
> = Object.freeze({
  RUN_STARTED: ['STARTED'],
  TASK_RECEIVED: ['OBSERVED'],
  MODEL_REQUESTED: ['STARTED'],
  MODEL_RESPONDED: ['SUCCEEDED', 'FAILED', 'CANCELLED'],
  TOOL_CALLED: ['STARTED'],
  TOOL_COMPLETED: ['SUCCEEDED', 'FAILED', 'BLOCKED', 'CANCELLED'],
  CHECKPOINT_CREATED: ['SUCCEEDED'],
  CHECKPOINT_REACHED: ['SUCCEEDED'],
  EVIDENCE_SUBMITTED: ['SUCCEEDED'],
  VALIDATION_STARTED: ['STARTED'],
  VALIDATION_COMPLETED: ['SUCCEEDED', 'FAILED', 'BLOCKED'],
  CHECKPOINT_DECIDED: ['SUCCEEDED'],
  SNAPSHOT_CREATED: ['SUCCEEDED'],
  FAILURE_RECORDED: ['FAILED'],
  ARTIFACT_INVALIDATED: ['SUCCEEDED'],
  RECOVERY_DECIDED: ['SUCCEEDED'],
  STATE_CHANGED: RUNTIME_EVENT_STATUSES,
  ERROR_OCCURRED: ['FAILED'],
  RUN_COMPLETED: ['SUCCEEDED', 'FAILED', 'BLOCKED', 'CANCELLED'],
})

export const RuntimeEventSchema = z.object({
  schema_version: z.literal(RUNTIME_TRACE_SCHEMA_VERSION),
  event_id: IdentifierSchema,
  run_id: IdentifierSchema,
  task_id: IdentifierSchema,
  session_id: IdentifierSchema,
  parent_run_id: IdentifierSchema.optional(),
  agent_id: IdentifierSchema.nullable(),
  agent_role: z.enum(RUNTIME_AGENT_ROLES).nullable(),
  event_type: z.enum(RUNTIME_EVENT_TYPES),
  timestamp: z.string().datetime({ offset: true }),
  sequence: z.number().int().positive(),
  status: z.enum(RUNTIME_EVENT_STATUSES),
  execution_domain_id: IdentifierSchema.optional(),
  handoff_id: IdentifierSchema.optional(),
  handoff_revision: z.number().int().nonnegative().optional(),
  execution_attempt_id: IdentifierSchema.optional(),
  checkpoint_id: IdentifierSchema.optional(),
  evidence_ref_ids: z.array(IdentifierSchema).max(256).optional(),
  validation_id: IdentifierSchema.optional(),
  validator_identity: IdentifierSchema.optional(),
  decision_id: IdentifierSchema.optional(),
  supervisor_identity: IdentifierSchema.optional(),
  causal_parent_ref: IdentifierSchema.optional(),
  snapshot_id: IdentifierSchema.optional(),
  failure_id: IdentifierSchema.optional(),
  recovery_id: IdentifierSchema.optional(),
  recovery_attempt_id: IdentifierSchema.optional(),
  model_identity: ModelIdentitySchema.optional(),
  provider_model_identity: ProviderModelIdentitySchema.optional(),
  provider_metadata: ProviderTelemetrySchema.optional(),
  tool_name: z.string().min(1).max(128).optional(),
  tool_call_id: z.string().min(1).max(256).optional(),
  artifact_refs: z.array(ArtifactRefSchema),
  error_metadata: RuntimeErrorMetadataSchema.optional(),
  budget_metadata: RuntimeBudgetMetadataSchema.optional(),
  permission_metadata: RuntimePermissionMetadataSchema.optional(),
}).strict().superRefine((event, context) => {
  if (!ALLOWED_EVENT_STATUSES[event.event_type].includes(event.status)) {
    context.addIssue({
      code: 'custom',
      path: ['status'],
      message: `${event.status} is not valid for ${event.event_type}`,
    })
  }

  const hasAgentId = event.agent_id !== null
  const hasAgentRole = event.agent_role !== null
  if (hasAgentId !== hasAgentRole) {
    context.addIssue({
      code: 'custom',
      path: ['agent_id'],
      message: 'agent_id and agent_role must both be null or both be present',
    })
  }

  if (AGENT_EVENT_TYPES.has(event.event_type) && !hasAgentId) {
    context.addIssue({
      code: 'custom',
      path: ['agent_id'],
      message: `${event.event_type} requires an Agent actor`,
    })
  }

  if (ROOT_EVENT_TYPES.has(event.event_type) && hasAgentId) {
    context.addIssue({
      code: 'custom',
      path: ['agent_id'],
      message: `${event.event_type} is a root Runtime event and must not impersonate an Agent`,
    })
  }

  if (MODEL_EVENT_TYPES.has(event.event_type) && !event.model_identity) {
    context.addIssue({
      code: 'custom',
      path: ['model_identity'],
      message: `${event.event_type} requires logical model_identity`,
    })
  }

  if (
    event.provider_model_identity
    && !MODEL_EVENT_TYPES.has(event.event_type)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['provider_model_identity'],
      message: 'provider_model_identity is valid only for model events',
    })
  }

  if (TOOL_EVENT_TYPES.has(event.event_type) && !event.tool_name) {
    context.addIssue({
      code: 'custom',
      path: ['tool_name'],
      message: `${event.event_type} requires tool_name`,
    })
  }

  if (event.event_type === 'ERROR_OCCURRED' && !event.error_metadata) {
    context.addIssue({
      code: 'custom',
      path: ['error_metadata'],
      message: 'ERROR_OCCURRED requires error_metadata',
    })
  }

  if (event.budget_metadata && event.event_type !== 'STATE_CHANGED') {
    context.addIssue({
      code: 'custom',
      path: ['budget_metadata'],
      message: 'budget_metadata is valid only for STATE_CHANGED',
    })
  }

  if (
    event.budget_metadata?.action === 'EXHAUSTED'
    && event.status !== 'BLOCKED'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['status'],
      message: 'EXHAUSTED budget event must use BLOCKED status',
    })
  }

  if (event.permission_metadata && event.event_type !== 'STATE_CHANGED') {
    context.addIssue({
      code: 'custom',
      path: ['permission_metadata'],
      message: 'permission_metadata is valid only for STATE_CHANGED',
    })
  }

  if (event.permission_metadata && (!hasAgentId || !event.tool_name)) {
    context.addIssue({
      code: 'custom',
      path: ['permission_metadata'],
      message: 'permission_metadata requires an Agent actor and tool_name',
    })
  }

  if (
    event.permission_metadata?.action === 'TOOL_PERMISSION_DENIED'
    && event.status !== 'BLOCKED'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['status'],
      message: 'TOOL_PERMISSION_DENIED event must use BLOCKED status',
    })
  }

  if (
    event.permission_metadata?.action === 'TOOL_PERMISSION_ALLOWED'
    && event.status !== 'OBSERVED'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['status'],
      message: 'TOOL_PERMISSION_ALLOWED event must use OBSERVED status',
    })
  }

  if (
    event.permission_metadata?.action === 'TOOL_NOT_FOUND'
    && event.status !== 'FAILED'
  ) {
    context.addIssue({
      code: 'custom',
      path: ['status'],
      message: 'TOOL_NOT_FOUND event must use FAILED status',
    })
  }

  event.artifact_refs.forEach((artifact, index) => {
    if (artifact.task_id !== event.task_id || artifact.run_id !== event.run_id) {
      context.addIssue({
        code: 'custom',
        path: ['artifact_refs', index],
        message: 'artifact identity must match the Runtime event',
      })
    }
  })
})

function freezeArtifactRef(artifact: ArtifactRef): Readonly<ArtifactRef> {
  return Object.freeze({
    schema_version: artifact.schema_version,
    artifact_id: artifact.artifact_id,
    task_id: artifact.task_id,
    run_id: artifact.run_id,
    kind: artifact.kind,
    relative_path: artifact.relative_path,
    sha256: artifact.sha256,
    size_bytes: artifact.size_bytes,
    media_type: artifact.media_type,
    created_at: artifact.created_at,
    producer: artifact.producer,
  })
}

export function parseRuntimeEvent(value: unknown): RuntimeEvent {
  const event = RuntimeEventSchema.parse(value)
  const modelIdentity = event.model_identity
    ? Object.freeze({ ...event.model_identity })
    : undefined
  const providerModelIdentity = event.provider_model_identity
    ? Object.freeze({ ...event.provider_model_identity })
    : undefined
  const errorMetadata = event.error_metadata
    ? Object.freeze({ ...event.error_metadata })
    : undefined
  const artifactRefs = Object.freeze(event.artifact_refs.map(freezeArtifactRef))
  const budgetMetadata = event.budget_metadata === undefined
    ? undefined
    : Object.freeze({
        ...event.budget_metadata,
        delta: Object.freeze({ ...event.budget_metadata.delta }),
        remaining: Object.freeze({ ...event.budget_metadata.remaining }),
        ...(event.budget_metadata.violations === undefined
          ? {}
          : {
              violations: Object.freeze(
                event.budget_metadata.violations.map(item => Object.freeze({ ...item })),
              ),
            }),
      })
  const permissionMetadata = event.permission_metadata === undefined
    ? undefined
    : Object.freeze({ ...event.permission_metadata })

  return Object.freeze({
    schema_version: event.schema_version,
    event_id: event.event_id,
    run_id: event.run_id,
    task_id: event.task_id,
    session_id: event.session_id,
    ...(event.parent_run_id === undefined
      ? {}
      : { parent_run_id: event.parent_run_id }),
    agent_id: event.agent_id,
    agent_role: event.agent_role,
    event_type: event.event_type,
    timestamp: event.timestamp,
    sequence: event.sequence,
    status: event.status,
    ...(event.execution_domain_id === undefined
      ? {}
      : { execution_domain_id: event.execution_domain_id }),
    ...(event.handoff_id === undefined
      ? {}
      : { handoff_id: event.handoff_id }),
    ...(event.handoff_revision === undefined
      ? {}
      : { handoff_revision: event.handoff_revision }),
    ...(event.execution_attempt_id === undefined
      ? {}
      : { execution_attempt_id: event.execution_attempt_id }),
    ...(event.checkpoint_id === undefined
      ? {}
      : { checkpoint_id: event.checkpoint_id }),
    ...(event.evidence_ref_ids === undefined
      ? {}
      : { evidence_ref_ids: Object.freeze([...event.evidence_ref_ids]) }),
    ...(event.validation_id === undefined
      ? {}
      : { validation_id: event.validation_id }),
    ...(event.validator_identity === undefined
      ? {}
      : { validator_identity: event.validator_identity }),
    ...(event.decision_id === undefined
      ? {}
      : { decision_id: event.decision_id }),
    ...(event.supervisor_identity === undefined
      ? {}
      : { supervisor_identity: event.supervisor_identity }),
    ...(event.causal_parent_ref === undefined
      ? {}
      : { causal_parent_ref: event.causal_parent_ref }),
    ...(event.snapshot_id === undefined
      ? {}
      : { snapshot_id: event.snapshot_id }),
    ...(event.failure_id === undefined
      ? {}
      : { failure_id: event.failure_id }),
    ...(event.recovery_id === undefined
      ? {}
      : { recovery_id: event.recovery_id }),
    ...(event.recovery_attempt_id === undefined
      ? {}
      : { recovery_attempt_id: event.recovery_attempt_id }),
    ...(modelIdentity === undefined ? {} : { model_identity: modelIdentity }),
    ...(providerModelIdentity === undefined
      ? {}
      : { provider_model_identity: providerModelIdentity }),
    ...(event.provider_metadata === undefined ? {} : { provider_metadata: Object.freeze({
      ...event.provider_metadata,
      physical_attempts: Object.freeze(event.provider_metadata.physical_attempts.map(attempt => Object.freeze({ ...attempt }))),
      ...(event.provider_metadata.usage ? { usage: Object.freeze({ ...event.provider_metadata.usage }) } : {}),
    }) }),
    ...(event.tool_name === undefined ? {} : { tool_name: event.tool_name }),
    ...(event.tool_call_id === undefined
      ? {}
      : { tool_call_id: event.tool_call_id }),
    artifact_refs: artifactRefs,
    ...(errorMetadata === undefined ? {} : { error_metadata: errorMetadata }),
    ...(budgetMetadata === undefined ? {} : { budget_metadata: budgetMetadata }),
    ...(permissionMetadata === undefined
      ? {}
      : { permission_metadata: permissionMetadata }),
  })
}

function safeString(value: unknown, fallback: string): string {
  const raw = typeof value === 'string' && value.length > 0 ? value : fallback
  const redacted = String(redactTraceValue(raw))
  return redacted.slice(0, 2048) || fallback
}

export function createRuntimeErrorMetadata(
  error: unknown,
  fallbackCode?: string,
): RuntimeErrorMetadata {
  const record = typeof error === 'object' && error !== null
    ? error as Record<string, unknown>
    : undefined
  const name = safeString(record?.name, 'Error').slice(0, 128)
  const message = safeString(record?.message ?? error, 'Runtime operation failed')
  const rawCode = record?.code ?? fallbackCode
  const code = typeof rawCode === 'string' && rawCode.length > 0
    ? safeString(rawCode, fallbackCode ?? 'RUNTIME_ERROR').slice(0, 128)
    : undefined

  return Object.freeze({
    name,
    message,
    ...(code === undefined ? {} : { code }),
  })
}
