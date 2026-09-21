import { z } from 'zod'

import {
  AGENT_ROLES,
  ARTIFACT_KINDS,
  BUDGET_GRANT_SCOPES,
  EVIDENCE_CANDIDATE_EVENT_TYPES,
  EXECUTION_STATES,
  FAILURE_ORIGINS,
  INTEGRATION_FAILURE_KINDS,
  INTEGRATION_SCHEMA_VERSION,
  REVIEW_DECISIONS,
  REVIEW_STAGES,
  REVIEW_STATES,
  REVISION_CONTINUATION_MODES,
  RUNTIME_EVENT_TYPES,
  SEAL_STATES,
  createReviewIdempotencyKey,
} from './types.js'

export const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)

export const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/)

export const TimestampSchema = z.string().datetime({ offset: true })

export function isPortableArtifactPath(value: string): boolean {
  if (
    value.length === 0
    || value.includes('\\')
    || value.startsWith('/')
    || /^[A-Za-z]:/.test(value)
  ) {
    return false
  }

  const reservedWindowsName = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i
  const invalidWindowsCharacters = /[<>:"|?*\u0000-\u001f]/
  const segments = value.split('/')
  return segments.every(segment =>
    segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !segment.endsWith('.')
    && !segment.endsWith(' ')
    && !invalidWindowsCharacters.test(segment)
    && !reservedWindowsName.test(segment))
}

export const AgentIdentitySchema = z.object({
  agent_id: IdentifierSchema,
  agent_role: z.enum(AGENT_ROLES),
}).passthrough()

export const RunIdentitySchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  task_id: IdentifierSchema,
  run_id: IdentifierSchema,
  session_id: IdentifierSchema.optional(),
  agent: AgentIdentitySchema,
  review_id: IdentifierSchema.optional(),
  parent_run_id: IdentifierSchema.optional(),
}).passthrough().superRefine((value, context) => {
  if (value.parent_run_id === value.run_id) {
    context.addIssue({
      code: 'custom',
      path: ['parent_run_id'],
      message: 'parent_run_id must differ from run_id',
    })
  }
})

export const TaskContractRefSchema = z.object({
  contract_id: IdentifierSchema,
  digest: Sha256Schema,
}).passthrough()

export const ArtifactRefSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  artifact_id: IdentifierSchema,
  task_id: IdentifierSchema,
  run_id: IdentifierSchema,
  kind: z.enum(ARTIFACT_KINDS),
  relative_path: z.string().max(1024).refine(
    isPortableArtifactPath,
    'relative_path must be a normalized portable relative path',
  ),
  sha256: Sha256Schema,
  size_bytes: z.number().int().nonnegative(),
  media_type: z.string().min(1).max(128).regex(
    /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/,
  ),
  created_at: TimestampSchema,
  producer: z.literal('MINICODE'),
}).passthrough()

export const CostLimitSchema = z.object({
  currency: z.literal('USD'),
  amount_micros: z.number().int().nonnegative(),
}).passthrough()

export const BudgetLimitsSchema = z.object({
  max_turns: z.number().int().nonnegative().optional(),
  max_tool_calls: z.number().int().nonnegative().optional(),
  max_input_tokens: z.number().int().nonnegative().optional(),
  max_output_tokens: z.number().int().nonnegative().optional(),
  max_cost: CostLimitSchema.optional(),
  max_provider_attempts: z.number().int().nonnegative().optional(),
  max_agent_attempts: z.number().int().nonnegative().optional(),
  max_revisions: z.number().int().nonnegative().optional(),
}).passthrough().superRefine((value, context) => {
  const bounded = [
    value.max_turns,
    value.max_tool_calls,
    value.max_input_tokens,
    value.max_output_tokens,
    value.max_cost,
    value.max_provider_attempts,
    value.max_agent_attempts,
    value.max_revisions,
  ].some(limit => limit !== undefined)

  if (!bounded) {
    context.addIssue({
      code: 'custom',
      message: 'at least one budget limit is required',
    })
  }
})

export const BudgetUsageSchema = z.object({
  turns: z.number().int().nonnegative(),
  tool_calls: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  cost_amount_micros: z.number().int().nonnegative(),
  provider_attempts: z.number().int().nonnegative(),
  agent_attempts: z.number().int().nonnegative(),
  revisions: z.number().int().nonnegative(),
}).passthrough()

export const BudgetGrantSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  grant_id: IdentifierSchema,
  root_grant_id: IdentifierSchema,
  allocation_sequence: z.number().int().nonnegative(),
  task_id: IdentifierSchema,
  run_id: IdentifierSchema,
  scope: z.enum(BUDGET_GRANT_SCOPES),
  revision_no: z.number().int().nonnegative(),
  issued_by: z.literal('SUPERVISOR'),
  accounting_owner: z.literal('MINICODE_RUNTIME'),
  issued_at: TimestampSchema,
  deadline: TimestampSchema.optional(),
  parent_grant_id: IdentifierSchema.optional(),
  parent_usage_ack_id: IdentifierSchema.optional(),
  allocated_before: BudgetUsageSchema,
  root_limits: BudgetLimitsSchema,
  limits: BudgetLimitsSchema,
}).passthrough().superRefine((value, context) => {
  if (value.deadline && Date.parse(value.deadline) <= Date.parse(value.issued_at)) {
    context.addIssue({
      code: 'custom',
      path: ['deadline'],
      message: 'deadline must be later than issued_at',
    })
  }

  if (value.scope !== 'INITIAL_EXECUTION' && !value.parent_grant_id) {
    context.addIssue({
      code: 'custom',
      path: ['parent_grant_id'],
      message: 'derived execution grants require parent_grant_id',
    })
  }

  if (
    value.scope !== 'INITIAL_EXECUTION'
    && (!value.parent_usage_ack_id || value.allocation_sequence === 0)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['parent_usage_ack_id'],
      message: 'derived grants require a parent usage acknowledgement and sequence',
    })
  }

  if (
    value.scope === 'INITIAL_EXECUTION'
    && (
      value.revision_no !== 0
      || value.allocation_sequence !== 0
      || value.parent_grant_id
      || value.parent_usage_ack_id
      || [
        value.allocated_before.turns,
        value.allocated_before.tool_calls,
        value.allocated_before.input_tokens,
        value.allocated_before.output_tokens,
        value.allocated_before.cost_amount_micros,
        value.allocated_before.provider_attempts,
        value.allocated_before.agent_attempts,
        value.allocated_before.revisions,
      ].some(amount => amount !== 0)
    )
  ) {
    context.addIssue({
      code: 'custom',
      message: 'initial execution grant must be allocation zero with no predecessor',
    })
  }

  const allocations = [
    ['max_turns', 'turns'],
    ['max_tool_calls', 'tool_calls'],
    ['max_input_tokens', 'input_tokens'],
    ['max_output_tokens', 'output_tokens'],
    ['max_provider_attempts', 'provider_attempts'],
    ['max_agent_attempts', 'agent_attempts'],
    ['max_revisions', 'revisions'],
  ] as const

  for (const [limitKey, usageKey] of allocations) {
    const rootLimit = value.root_limits[limitKey]
    const grantLimit = value.limits[limitKey]
    const allocated = value.allocated_before[usageKey]
    if (rootLimit === undefined) {
      if (grantLimit !== undefined || allocated !== 0) {
        context.addIssue({
          code: 'custom',
          path: ['root_limits', limitKey],
          message: `${limitKey} allocation requires a root limit`,
        })
      }
    } else if (grantLimit === undefined || allocated + grantLimit > rootLimit) {
      context.addIssue({
        code: 'custom',
        path: ['limits', limitKey],
        message: `${limitKey} must fit the remaining root allocation`,
      })
    }
  }

  const rootCost = value.root_limits.max_cost?.amount_micros
  const grantCost = value.limits.max_cost?.amount_micros
  const allocatedCost = value.allocated_before.cost_amount_micros
  if (rootCost === undefined) {
    if (grantCost !== undefined || allocatedCost !== 0) {
      context.addIssue({
        code: 'custom',
        path: ['root_limits', 'max_cost'],
        message: 'cost allocation requires a root cost limit',
      })
    }
  } else if (grantCost === undefined || allocatedCost + grantCost > rootCost) {
    context.addIssue({
      code: 'custom',
      path: ['limits', 'max_cost'],
      message: 'max_cost must fit the remaining root allocation',
    })
  }
})

export const BudgetAllocationLineageStateSchema = z.object({
  root_grant_id: IdentifierSchema,
  head_grant_id: IdentifierSchema,
  state_revision: z.number().int().nonnegative(),
}).passthrough()

export const BudgetAllocationLedgerStateSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  owner: z.literal('SUPERVISOR'),
  lineages: z.record(z.string().min(1), BudgetAllocationLineageStateSchema),
  run_root_bindings: z.record(z.string().min(1), z.string().min(1)),
  grants: z.record(z.string().min(1), BudgetGrantSchema),
}).passthrough()

export const IntegrationStateSchema = z.object({
  execution_state: z.enum(EXECUTION_STATES),
  review_state: z.enum(REVIEW_STATES),
  seal_state: z.enum(SEAL_STATES),
}).passthrough().superRefine((value, context) => {
  if (
    value.seal_state === 'SEALED'
    && !['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(
      value.execution_state,
    )
  ) {
    context.addIssue({
      code: 'custom',
      path: ['execution_state'],
      message: 'SEALED requires a terminal execution state',
    })
  }
  if (value.seal_state === 'SEALED' && value.review_state !== 'APPROVED') {
    context.addIssue({
      code: 'custom',
      path: ['review_state'],
      message: 'SEALED requires an approved review axis',
    })
  }
})

export const ReviewRequestSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  request_id: IdentifierSchema,
  idempotency_key: z.string().min(1).max(512),
  task_id: IdentifierSchema,
  run_id: IdentifierSchema,
  session_id: IdentifierSchema.optional(),
  parent_run_id: IdentifierSchema.optional(),
  agent: AgentIdentitySchema,
  task_contract_ref: TaskContractRefSchema,
  revision_no: z.number().int().nonnegative(),
  review_stage: z.enum(REVIEW_STAGES),
  execution_state: z.enum(EXECUTION_STATES),
  candidate_digest: Sha256Schema,
  artifact_refs: z.array(ArtifactRefSchema).min(1),
  runtime_event_ids: z.array(IdentifierSchema),
  budget_grant_id: IdentifierSchema,
  requested_at: TimestampSchema,
}).passthrough().superRefine((value, context) => {
  if (value.parent_run_id === value.run_id) {
    context.addIssue({
      code: 'custom',
      path: ['parent_run_id'],
      message: 'parent_run_id must differ from run_id',
    })
  }

  if (
    value.idempotency_key
    !== createReviewIdempotencyKey(
      value.task_id,
      value.run_id,
      value.revision_no,
      value.review_stage,
    )
  ) {
    context.addIssue({
      code: 'custom',
      path: ['idempotency_key'],
      message: 'idempotency_key must be the canonical review identity',
    })
  }

  if (value.review_stage === 'EXECUTION_REVIEW' && value.revision_no !== 0) {
    context.addIssue({
      code: 'custom',
      path: ['revision_no'],
      message: 'EXECUTION_REVIEW must use revision_no 0',
    })
  }

  if (value.review_stage === 'REVISION_REVIEW' && value.revision_no === 0) {
    context.addIssue({
      code: 'custom',
      path: ['revision_no'],
      message: 'REVISION_REVIEW must use revision_no greater than 0',
    })
  }

  value.artifact_refs.forEach((artifact, index) => {
    if (artifact.task_id !== value.task_id || artifact.run_id !== value.run_id) {
      context.addIssue({
        code: 'custom',
        path: ['artifact_refs', index],
        message: 'artifact identity must match the review request',
      })
    }
  })
})

export const RequiredEvidenceSchema = z.object({
  criterion_id: IdentifierSchema,
  kind: z.enum(ARTIFACT_KINDS),
  description: z.string().min(1).max(2048),
}).passthrough()

export const RevisionRequestSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  revision_id: IdentifierSchema,
  parent_review_id: IdentifierSchema,
  task_id: IdentifierSchema,
  source_run_id: IdentifierSchema,
  source_review_stage: z.enum(REVIEW_STAGES),
  revision_no: z.number().int().positive(),
  source_seal_state: z.enum(SEAL_STATES),
  continuation_mode: z.enum(REVISION_CONTINUATION_MODES),
  revision_reason: z.string().min(1).max(4096),
  required_changes: z.array(z.string().min(1).max(2048)).min(1),
  required_evidence: z.array(RequiredEvidenceSchema),
  budget_grant_id: IdentifierSchema,
  parent_seal_digest: Sha256Schema.optional(),
  created_at: TimestampSchema,
}).passthrough().superRefine((value, context) => {
  const childRequired =
    value.source_seal_state === 'SEALED'
    || value.source_review_stage === 'FINAL_VALIDATION'

  if (childRequired && value.continuation_mode !== 'CREATE_CHILD_RUN') {
    context.addIssue({
      code: 'custom',
      path: ['continuation_mode'],
      message: 'sealed or final-validation revision must create a child run',
    })
  }

  if (!childRequired && value.continuation_mode !== 'CONTINUE_CURRENT_RUN') {
    context.addIssue({
      code: 'custom',
      path: ['continuation_mode'],
      message: 'ordinary unsealed revision must continue the current run',
    })
  }

  if (value.source_seal_state === 'SEALED' && !value.parent_seal_digest) {
    context.addIssue({
      code: 'custom',
      path: ['parent_seal_digest'],
      message: 'sealed parent continuation requires parent_seal_digest',
    })
  }
})

const FAILURE_ORIGIN_BY_KIND = {
  RUNTIME_FAILURE: 'MINICODE_RUNTIME',
  PROVIDER_FAILURE: 'PROVIDER',
  TOOL_FAILURE: 'TOOL_RUNTIME',
  REVIEW_FAILURE: 'SUPERVISOR_REVIEW',
  TRANSPORT_FAILURE: 'TRANSPORT',
  SCHEMA_FAILURE: 'CONTRACT',
  BUDGET_EXHAUSTED: 'BUDGET',
  PERMISSION_DENIED: 'PERMISSION',
  CANCELLED: 'USER',
} as const

export const IntegrationFailureSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  failure_id: IdentifierSchema,
  kind: z.enum(INTEGRATION_FAILURE_KINDS),
  origin: z.enum(FAILURE_ORIGINS),
  code: z.string().min(1).max(128).regex(/^[A-Z0-9_]+$/),
  message: z.string().min(1).max(4096),
  retryable: z.boolean(),
  task_id: IdentifierSchema,
  run_id: IdentifierSchema.optional(),
  review_id: IdentifierSchema.optional(),
  request_id: IdentifierSchema.optional(),
  occurred_at: TimestampSchema,
}).passthrough().superRefine((value, context) => {
  if (value.origin !== FAILURE_ORIGIN_BY_KIND[value.kind]) {
    context.addIssue({
      code: 'custom',
      path: ['origin'],
      message: 'failure origin must match failure kind',
    })
  }
})

export const ReviewDecisionSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  review_id: IdentifierSchema,
  request_id: IdentifierSchema,
  idempotency_key: z.string().min(1).max(512),
  task_id: IdentifierSchema,
  run_id: IdentifierSchema,
  revision_no: z.number().int().nonnegative(),
  review_stage: z.enum(REVIEW_STAGES),
  decision: z.enum(REVIEW_DECISIONS),
  summary: z.string().min(1).max(4096),
  decided_at: TimestampSchema,
  failure: IntegrationFailureSchema.optional(),
  revision_request: RevisionRequestSchema.optional(),
}).passthrough().superRefine((value, context) => {
  if (
    value.idempotency_key
    !== createReviewIdempotencyKey(
      value.task_id,
      value.run_id,
      value.revision_no,
      value.review_stage,
    )
  ) {
    context.addIssue({
      code: 'custom',
      path: ['idempotency_key'],
      message: 'idempotency_key must echo the canonical review identity',
    })
  }

  if (value.decision === 'REVISE' && !value.revision_request) {
    context.addIssue({
      code: 'custom',
      path: ['revision_request'],
      message: 'REVISE decision requires revision_request',
    })
    return
  }

  if (value.decision !== 'REVISE' && value.revision_request) {
    context.addIssue({
      code: 'custom',
      path: ['revision_request'],
      message: 'only REVISE decision may include revision_request',
    })
  }

  if (value.decision === 'APPROVED' && value.failure) {
    context.addIssue({
      code: 'custom',
      path: ['failure'],
      message: 'APPROVED decision cannot include a failure',
    })
  }

  const revision = value.revision_request
  if (revision) {
    if (
      revision.parent_review_id !== value.review_id
      || revision.task_id !== value.task_id
      || revision.source_run_id !== value.run_id
      || revision.source_review_stage !== value.review_stage
      || revision.revision_no !== value.revision_no + 1
    ) {
      context.addIssue({
        code: 'custom',
        path: ['revision_request'],
        message: 'revision_request must correlate to its review decision',
      })
    }
  }
})

const EVIDENCE_EVENT_TYPES = new Set<string>(EVIDENCE_CANDIDATE_EVENT_TYPES)
const FAILURE_EVENT_TYPES = new Set<string>([
  'run.failed',
  'run.blocked',
  'tool.failed',
  'tool.denied',
  'budget.exhausted',
])

export const RuntimeEventEnvelopeSchema = z.object({
  schema_version: z.literal(INTEGRATION_SCHEMA_VERSION),
  event_id: IdentifierSchema,
  task_id: IdentifierSchema,
  run_id: IdentifierSchema,
  producer: z.literal('MINICODE'),
  event_type: z.enum(RUNTIME_EVENT_TYPES),
  sequence: z.number().int().nonnegative(),
  occurred_at: TimestampSchema,
  agent: AgentIdentitySchema.optional(),
  execution_state: z.enum(EXECUTION_STATES).optional(),
  evidence_candidate: z.boolean(),
  artifact_refs: z.array(ArtifactRefSchema),
  summary: z.string().max(2048).optional(),
  failure: IntegrationFailureSchema.optional(),
}).passthrough().superRefine((value, context) => {
  if (value.evidence_candidate && !EVIDENCE_EVENT_TYPES.has(value.event_type)) {
    context.addIssue({
      code: 'custom',
      path: ['evidence_candidate'],
      message: 'event type is not eligible to become an evidence candidate',
    })
  }

  if (value.evidence_candidate && value.artifact_refs.length === 0) {
    context.addIssue({
      code: 'custom',
      path: ['artifact_refs'],
      message: 'evidence candidate event requires at least one artifact reference',
    })
  }

  if (FAILURE_EVENT_TYPES.has(value.event_type) && !value.failure) {
    context.addIssue({
      code: 'custom',
      path: ['failure'],
      message: 'failed, denied, blocked, or exhausted event requires failure metadata',
    })
  }

  value.artifact_refs.forEach((artifact, index) => {
    if (artifact.task_id !== value.task_id || artifact.run_id !== value.run_id) {
      context.addIssue({
        code: 'custom',
        path: ['artifact_refs', index],
        message: 'artifact identity must match the runtime event',
      })
    }
  })
})

export const SupervisorContractV1Schemas = {
  agent_identity: AgentIdentitySchema,
  run_identity: RunIdentitySchema,
  task_contract_ref: TaskContractRefSchema,
  artifact_ref: ArtifactRefSchema,
  budget_grant: BudgetGrantSchema,
  budget_allocation_ledger_state: BudgetAllocationLedgerStateSchema,
  integration_state: IntegrationStateSchema,
  review_request: ReviewRequestSchema,
  review_decision: ReviewDecisionSchema,
  revision_request: RevisionRequestSchema,
  integration_failure: IntegrationFailureSchema,
  runtime_event: RuntimeEventEnvelopeSchema,
} as const
