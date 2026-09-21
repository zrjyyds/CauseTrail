export const INTEGRATION_SCHEMA_VERSION = 'minicode-supervisor-integration/v1' as const

export type IntegrationSchemaVersion = typeof INTEGRATION_SCHEMA_VERSION

export const AGENT_ROLES = [
  'SINGLE',
  'SUPERVISOR',
  'EXECUTOR',
  'REVIEWER',
] as const

export type AgentRole = (typeof AGENT_ROLES)[number]

export type AgentIdentity = {
  agent_id: string
  agent_role: AgentRole
}

export type RunIdentity = {
  schema_version: IntegrationSchemaVersion
  task_id: string
  run_id: string
  session_id?: string
  agent: AgentIdentity
  review_id?: string
  parent_run_id?: string
}

export type TaskContractRef = {
  contract_id: string
  digest: string
}

export const ARTIFACT_KINDS = [
  'CODE_DIFF',
  'TEST_RESULT',
  'SHELL_OUTPUT',
  'GENERATED_REPORT',
  'OTHER',
] as const

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export type ArtifactRef = {
  schema_version: IntegrationSchemaVersion
  artifact_id: string
  task_id: string
  run_id: string
  kind: ArtifactKind
  relative_path: string
  sha256: string
  size_bytes: number
  media_type: string
  created_at: string
  producer: 'MINICODE'
}

export type CostLimit = {
  currency: 'USD'
  amount_micros: number
}

export type BudgetLimits = {
  max_turns?: number
  max_tool_calls?: number
  max_input_tokens?: number
  max_output_tokens?: number
  max_cost?: CostLimit
  max_provider_attempts?: number
  max_agent_attempts?: number
  max_revisions?: number
}

export type BudgetUsage = {
  turns: number
  tool_calls: number
  input_tokens: number
  output_tokens: number
  cost_amount_micros: number
  provider_attempts: number
  agent_attempts: number
  revisions: number
}

export const BUDGET_GRANT_SCOPES = [
  'INITIAL_EXECUTION',
  'REVISION_EXECUTION',
  'SEALED_CHILD_EXECUTION',
] as const

export type BudgetGrantScope = (typeof BUDGET_GRANT_SCOPES)[number]

export type BudgetGrant = {
  schema_version: IntegrationSchemaVersion
  grant_id: string
  root_grant_id: string
  allocation_sequence: number
  task_id: string
  run_id: string
  scope: BudgetGrantScope
  revision_no: number
  issued_by: 'SUPERVISOR'
  accounting_owner: 'MINICODE_RUNTIME'
  issued_at: string
  deadline?: string
  parent_grant_id?: string
  parent_usage_ack_id?: string
  allocated_before: BudgetUsage
  root_limits: BudgetLimits
  limits: BudgetLimits
}

export type BudgetAllocationLineageState = {
  root_grant_id: string
  head_grant_id: string
  state_revision: number
}

/**
 * Supervisor-owned durable reference state for atomic grant admission.
 * This is persistence/conformance state, not a transport payload and not
 * MiniCode's actual usage accounting record.
 */
export type BudgetAllocationLedgerState = {
  schema_version: IntegrationSchemaVersion
  owner: 'SUPERVISOR'
  lineages: Record<string, BudgetAllocationLineageState>
  run_root_bindings: Record<string, string>
  grants: Record<string, BudgetGrant>
}

export const EXECUTION_STATES = [
  'PENDING',
  'RUNNING',
  'WAITING_TOOL',
  'WAITING_HUMAN',
  'BLOCKED',
  'FAILED',
  'COMPLETED',
  'CANCELLED',
] as const

export type ExecutionState = (typeof EXECUTION_STATES)[number]

export const REVIEW_STATES = [
  'PENDING',
  'REVIEWING',
  'REVISE',
  'APPROVED',
  'BLOCKED',
  'WAITING_HUMAN',
  'REJECTED',
  'CANCELLED',
] as const

export type ReviewState = (typeof REVIEW_STATES)[number]

export const SEAL_STATES = ['UNSEALED', 'SEALED'] as const

export type SealState = (typeof SEAL_STATES)[number]

export type IntegrationState = {
  execution_state: ExecutionState
  review_state: ReviewState
  seal_state: SealState
}

export const REVIEW_STAGES = [
  'EXECUTION_REVIEW',
  'REVISION_REVIEW',
  'FINAL_VALIDATION',
] as const

export type ReviewStage = (typeof REVIEW_STAGES)[number]

export function createReviewIdempotencyKey(
  taskId: string,
  runId: string,
  revisionNo: number,
  reviewStage: ReviewStage,
): string {
  return [
    'review-v1',
    encodeURIComponent(taskId),
    encodeURIComponent(runId),
    String(revisionNo),
    reviewStage,
  ].join('/')
}

export type ReviewRequest = {
  schema_version: IntegrationSchemaVersion
  request_id: string
  idempotency_key: string
  task_id: string
  run_id: string
  session_id?: string
  parent_run_id?: string
  agent: AgentIdentity
  task_contract_ref: TaskContractRef
  revision_no: number
  review_stage: ReviewStage
  execution_state: ExecutionState
  candidate_digest: string
  artifact_refs: ArtifactRef[]
  runtime_event_ids: string[]
  budget_grant_id: string
  requested_at: string
}

export type RequiredEvidence = {
  criterion_id: string
  kind: ArtifactKind
  description: string
}

export const REVISION_CONTINUATION_MODES = [
  'CONTINUE_CURRENT_RUN',
  'CREATE_CHILD_RUN',
] as const

export type RevisionContinuationMode =
  (typeof REVISION_CONTINUATION_MODES)[number]

export type RevisionRequest = {
  schema_version: IntegrationSchemaVersion
  revision_id: string
  parent_review_id: string
  task_id: string
  source_run_id: string
  source_review_stage: ReviewStage
  revision_no: number
  source_seal_state: SealState
  continuation_mode: RevisionContinuationMode
  revision_reason: string
  required_changes: string[]
  required_evidence: RequiredEvidence[]
  budget_grant_id: string
  parent_seal_digest?: string
  created_at: string
}

export const INTEGRATION_FAILURE_KINDS = [
  'RUNTIME_FAILURE',
  'PROVIDER_FAILURE',
  'TOOL_FAILURE',
  'REVIEW_FAILURE',
  'TRANSPORT_FAILURE',
  'SCHEMA_FAILURE',
  'BUDGET_EXHAUSTED',
  'PERMISSION_DENIED',
  'CANCELLED',
] as const

export type IntegrationFailureKind =
  (typeof INTEGRATION_FAILURE_KINDS)[number]

export const FAILURE_ORIGINS = [
  'MINICODE_RUNTIME',
  'PROVIDER',
  'TOOL_RUNTIME',
  'SUPERVISOR_REVIEW',
  'TRANSPORT',
  'CONTRACT',
  'BUDGET',
  'PERMISSION',
  'USER',
] as const

export type FailureOrigin = (typeof FAILURE_ORIGINS)[number]

export type IntegrationFailure = {
  schema_version: IntegrationSchemaVersion
  failure_id: string
  kind: IntegrationFailureKind
  origin: FailureOrigin
  code: string
  message: string
  retryable: boolean
  task_id: string
  run_id?: string
  review_id?: string
  request_id?: string
  occurred_at: string
}

export const REVIEW_DECISIONS = [
  'APPROVED',
  'REVISE',
  'BLOCKED',
  'REJECTED',
  'CANCELLED',
] as const

export type ReviewDecisionKind = (typeof REVIEW_DECISIONS)[number]

type ReviewDecisionBase = {
  schema_version: IntegrationSchemaVersion
  review_id: string
  request_id: string
  idempotency_key: string
  task_id: string
  run_id: string
  revision_no: number
  review_stage: ReviewStage
  summary: string
  decided_at: string
  failure?: IntegrationFailure
}

export type ReviewDecision =
  | (ReviewDecisionBase & {
      decision: 'REVISE'
      revision_request: RevisionRequest
    })
  | (ReviewDecisionBase & {
      decision: Exclude<ReviewDecisionKind, 'REVISE'>
      revision_request?: never
    })

export const RUNTIME_EVENT_TYPES = [
  'run.started',
  'run.completed',
  'run.failed',
  'run.blocked',
  'tool.completed',
  'tool.failed',
  'tool.denied',
  'artifact.produced',
  'validation.completed',
  'budget.acknowledged',
  'budget.exhausted',
  'candidate.completed',
  'revision.completed',
] as const

export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number]

export const EVIDENCE_CANDIDATE_EVENT_TYPES = [
  'artifact.produced',
  'validation.completed',
  'candidate.completed',
  'revision.completed',
] as const satisfies readonly RuntimeEventType[]

export type RuntimeEventEnvelope = {
  schema_version: IntegrationSchemaVersion
  event_id: string
  task_id: string
  run_id: string
  producer: 'MINICODE'
  event_type: RuntimeEventType
  sequence: number
  occurred_at: string
  agent?: AgentIdentity
  execution_state?: ExecutionState
  evidence_candidate: boolean
  artifact_refs: ArtifactRef[]
  summary?: string
  failure?: IntegrationFailure
}

export type ReviewPort = {
  review(request: ReviewRequest): Promise<ReviewDecision>
}

export const IDENTITY_OWNERSHIP = {
  task_id: {
    required: 'ALWAYS',
    authority: 'SUPERVISOR_CONTRACT_ADMISSION',
    direction: 'SUPERVISOR_TO_MINICODE_THEN_ROUND_TRIP',
    lifecycle: 'Created once per admitted task and immutable for that task.',
  },
  run_id: {
    required: 'ALWAYS',
    authority: 'MINICODE_RUNTIME',
    direction: 'MINICODE_TO_SUPERVISOR_THEN_ROUND_TRIP',
    lifecycle: 'Created once per physical run; a sealed continuation gets a new run_id.',
  },
  session_id: {
    required: 'OPTIONAL',
    authority: 'MINICODE_SESSION',
    direction: 'MINICODE_TO_SUPERVISOR',
    lifecycle: 'Correlates UI/session history and may span multiple runs.',
  },
  agent_id: {
    required: 'AGENT_EVENTS',
    authority: 'MINICODE_RUNTIME',
    direction: 'MINICODE_TO_SUPERVISOR',
    lifecycle: 'Stable for one agent instance within a run.',
  },
  agent_role: {
    required: 'AGENT_EVENTS',
    authority: 'MINICODE_RUNTIME',
    direction: 'MINICODE_TO_SUPERVISOR',
    lifecycle: 'Fixed for the agent identity and constrained by admitted policy.',
  },
  review_id: {
    required: 'AFTER_REVIEW_ACCEPTANCE',
    authority: 'SUPERVISOR_REVIEW',
    direction: 'SUPERVISOR_TO_MINICODE_THEN_ROUND_TRIP',
    lifecycle: 'Absent before acceptance; immutable for one accepted review operation.',
  },
  parent_run_id: {
    required: 'CHILD_RUN_ONLY',
    authority: 'MINICODE_RUNTIME',
    direction: 'MINICODE_TO_SUPERVISOR_THEN_ROUND_TRIP',
    lifecycle: 'Set when creating a child and permanently names its sealed parent.',
  },
} as const

export type IdentityField = keyof typeof IDENTITY_OWNERSHIP
export type IdentityAuthority =
  (typeof IDENTITY_OWNERSHIP)[IdentityField]['authority']
