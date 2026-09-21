import { createHash } from 'node:crypto'

import {
  BudgetAllocationLedgerStateSchema,
  BudgetGrantSchema,
} from './schema.js'
import {
  IDENTITY_OWNERSHIP,
  INTEGRATION_SCHEMA_VERSION,
  createReviewIdempotencyKey,
  type ArtifactRef,
  type BudgetAllocationLedgerState,
  type BudgetGrant,
  type BudgetUsage,
  type ExecutionState,
  type IdentityAuthority,
  type IdentityField,
  type IntegrationFailureKind,
  type ReviewDecision,
  type ReviewRequest,
  type ReviewState,
  type SealState,
} from './types.js'

function normalizeCanonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeCanonical)
  }

  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) {
        result[key] = normalizeCanonical(item)
      }
    }
    return result
  }

  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('canonical JSON does not support non-finite numbers')
  }

  return value
}

export function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(normalizeCanonical(value))
  if (serialized === undefined) {
    throw new Error('value is not JSON serializable')
  }
  return serialized
}

export function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

export function digestReviewRequest(request: ReviewRequest): string {
  return sha256Canonical(request)
}

export type StoredReviewOperation = {
  idempotency_key: string
  request_digest: string
  review_id: string
}

export type ReviewReplayResult =
  | { kind: 'NEW'; request_digest: string }
  | { kind: 'DUPLICATE'; request_digest: string; review_id: string }
  | { kind: 'COLLISION'; request_digest: string; review_id: string }
  | { kind: 'INVALID'; request_digest: string; code: 'INVALID_IDEMPOTENCY_KEY' }

export function classifyReviewRequestReplay(
  stored: StoredReviewOperation | undefined,
  request: ReviewRequest,
): ReviewReplayResult {
  const requestDigest = digestReviewRequest(request)
  const expectedKey = createReviewIdempotencyKey(
    request.task_id,
    request.run_id,
    request.revision_no,
    request.review_stage,
  )
  if (request.idempotency_key !== expectedKey) {
    return {
      kind: 'INVALID',
      request_digest: requestDigest,
      code: 'INVALID_IDEMPOTENCY_KEY',
    }
  }
  if (!stored) {
    return { kind: 'NEW', request_digest: requestDigest }
  }
  if (stored.idempotency_key !== request.idempotency_key) {
    return {
      kind: 'COLLISION',
      request_digest: requestDigest,
      review_id: stored.review_id,
    }
  }

  if (stored.request_digest === requestDigest) {
    return {
      kind: 'DUPLICATE',
      request_digest: requestDigest,
      review_id: stored.review_id,
    }
  }

  return {
    kind: 'COLLISION',
    request_digest: requestDigest,
    review_id: stored.review_id,
  }
}

export function canCreateIdentityField(
  field: IdentityField,
  authority: IdentityAuthority,
): boolean {
  return IDENTITY_OWNERSHIP[field].authority === authority
}

export type ReviewRequestContext = {
  known_task_ids: ReadonlySet<string>
  known_run_ids: ReadonlySet<string>
  current_revision_by_run: ReadonlyMap<string, number>
}

export function validateReviewRequestContext(
  request: ReviewRequest,
  context: ReviewRequestContext,
): string[] {
  const errors: string[] = []
  if (!context.known_task_ids.has(request.task_id)) {
    errors.push('UNKNOWN_TASK')
  }
  if (!context.known_run_ids.has(request.run_id)) {
    errors.push('UNKNOWN_RUN')
  }

  const currentRevision = context.current_revision_by_run.get(request.run_id)
  if (currentRevision !== undefined && request.revision_no < currentRevision) {
    errors.push('STALE_REVISION')
  }
  if (currentRevision !== undefined && request.revision_no > currentRevision) {
    errors.push('FUTURE_REVISION')
  }
  if (
    request.idempotency_key
    !== createReviewIdempotencyKey(
      request.task_id,
      request.run_id,
      request.revision_no,
      request.review_stage,
    )
  ) {
    errors.push('INVALID_IDEMPOTENCY_KEY')
  }
  return errors
}

export type ArtifactObservation = {
  sha256: string
  size_bytes: number
  media_type: string
}

export function validateArtifactObservation(
  reference: ArtifactRef,
  observed: ArtifactObservation,
): string[] {
  const errors: string[] = []
  if (reference.sha256 !== observed.sha256) {
    errors.push('HASH_MISMATCH')
  }
  if (reference.size_bytes !== observed.size_bytes) {
    errors.push('SIZE_MISMATCH')
  }
  if (reference.media_type !== observed.media_type) {
    errors.push('MEDIA_TYPE_MISMATCH')
  }
  return errors
}

export type ExecutionTransitionReason = 'NORMAL' | 'CHECKPOINT_RESUME' | 'REVISION'

const EXECUTION_TRANSITIONS: Record<ExecutionState, readonly ExecutionState[]> = {
  PENDING: ['RUNNING', 'BLOCKED', 'CANCELLED'],
  RUNNING: [
    'WAITING_TOOL',
    'WAITING_HUMAN',
    'BLOCKED',
    'FAILED',
    'COMPLETED',
    'CANCELLED',
  ],
  WAITING_TOOL: ['RUNNING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  WAITING_HUMAN: ['RUNNING', 'BLOCKED', 'CANCELLED'],
  BLOCKED: ['RUNNING', 'CANCELLED'],
  FAILED: [],
  COMPLETED: ['RUNNING'],
  CANCELLED: [],
}

export function isExecutionStateTransitionAllowed(
  from: ExecutionState,
  to: ExecutionState,
  reason: ExecutionTransitionReason = 'NORMAL',
): boolean {
  if (from === to) return true
  if (from === 'COMPLETED' && to === 'RUNNING') {
    return reason === 'REVISION'
  }
  if (from === 'BLOCKED' && to === 'RUNNING') {
    return reason === 'CHECKPOINT_RESUME' || reason === 'REVISION'
  }
  return EXECUTION_TRANSITIONS[from].includes(to)
}

const REVIEW_TRANSITIONS: Record<ReviewState, readonly ReviewState[]> = {
  PENDING: ['REVIEWING', 'BLOCKED', 'WAITING_HUMAN', 'CANCELLED'],
  REVIEWING: [
    'REVISE',
    'APPROVED',
    'BLOCKED',
    'WAITING_HUMAN',
    'REJECTED',
    'CANCELLED',
  ],
  REVISE: ['PENDING', 'REVIEWING', 'BLOCKED', 'WAITING_HUMAN', 'CANCELLED'],
  APPROVED: [],
  BLOCKED: ['REVIEWING', 'WAITING_HUMAN', 'CANCELLED'],
  WAITING_HUMAN: ['REVIEWING', 'BLOCKED', 'REJECTED', 'CANCELLED'],
  REJECTED: [],
  CANCELLED: [],
}

export function isReviewStateTransitionAllowed(
  from: ReviewState,
  to: ReviewState,
): boolean {
  return from === to || REVIEW_TRANSITIONS[from].includes(to)
}

export function isSealStateTransitionAllowed(
  from: SealState,
  to: SealState,
): boolean {
  return from === to || (from === 'UNSEALED' && to === 'SEALED')
}

export type RunMutation =
  | 'READ'
  | 'APPEND_RUNTIME_EVENT'
  | 'CONTINUE_CURRENT_RUN'
  | 'CREATE_CHILD_RUN'

export function isRunMutationAllowed(
  sealState: SealState,
  mutation: RunMutation,
): boolean {
  if (mutation === 'READ' || mutation === 'CREATE_CHILD_RUN') return true
  return sealState === 'UNSEALED'
}

export function validateReviewDecisionCorrelation(
  request: ReviewRequest,
  decision: ReviewDecision,
): string[] {
  const errors: string[] = []
  const pairs = [
    ['request_id', request.request_id, decision.request_id],
    ['idempotency_key', request.idempotency_key, decision.idempotency_key],
    ['task_id', request.task_id, decision.task_id],
    ['run_id', request.run_id, decision.run_id],
    ['revision_no', request.revision_no, decision.revision_no],
    ['review_stage', request.review_stage, decision.review_stage],
  ] as const

  for (const [field, expected, actual] of pairs) {
    if (expected !== actual) {
      errors.push(`MISMATCH_${field.toUpperCase()}`)
    }
  }
  return errors
}

export type FailureProjection = {
  execution_effect: ExecutionState | 'UNCHANGED'
  review_effect: ReviewState | 'UNCHANGED'
  task_outcome: 'UNCHANGED'
}

export function classifyIntegrationFailure(
  kind: IntegrationFailureKind,
): FailureProjection {
  switch (kind) {
    case 'RUNTIME_FAILURE':
    case 'TOOL_FAILURE':
      return {
        execution_effect: 'FAILED',
        review_effect: 'UNCHANGED',
        task_outcome: 'UNCHANGED',
      }
    case 'PROVIDER_FAILURE':
    case 'BUDGET_EXHAUSTED':
    case 'PERMISSION_DENIED':
      return {
        execution_effect: 'BLOCKED',
        review_effect: 'UNCHANGED',
        task_outcome: 'UNCHANGED',
      }
    case 'REVIEW_FAILURE':
    case 'SCHEMA_FAILURE':
      return {
        execution_effect: 'UNCHANGED',
        review_effect: 'BLOCKED',
        task_outcome: 'UNCHANGED',
      }
    case 'TRANSPORT_FAILURE':
      return {
        execution_effect: 'UNCHANGED',
        review_effect: 'UNCHANGED',
        task_outcome: 'UNCHANGED',
      }
    case 'CANCELLED':
      return {
        execution_effect: 'CANCELLED',
        review_effect: 'CANCELLED',
        task_outcome: 'UNCHANGED',
      }
  }
}

export const EMPTY_BUDGET_USAGE: BudgetUsage = {
  turns: 0,
  tool_calls: 0,
  input_tokens: 0,
  output_tokens: 0,
  cost_amount_micros: 0,
  provider_attempts: 0,
  agent_attempts: 0,
  revisions: 0,
}

export function aggregateBudgetUsage(
  usages: readonly BudgetUsage[],
): BudgetUsage {
  return usages.reduce<BudgetUsage>(
    (total, usage) => ({
      turns: total.turns + usage.turns,
      tool_calls: total.tool_calls + usage.tool_calls,
      input_tokens: total.input_tokens + usage.input_tokens,
      output_tokens: total.output_tokens + usage.output_tokens,
      cost_amount_micros:
        total.cost_amount_micros + usage.cost_amount_micros,
      provider_attempts: total.provider_attempts + usage.provider_attempts,
      agent_attempts: total.agent_attempts + usage.agent_attempts,
      revisions: total.revisions + usage.revisions,
    }),
    { ...EMPTY_BUDGET_USAGE },
  )
}

export function createEmptyBudgetAllocationLedger(): BudgetAllocationLedgerState {
  return {
    schema_version: INTEGRATION_SCHEMA_VERSION,
    owner: 'SUPERVISOR',
    lineages: {},
    run_root_bindings: {},
    grants: {},
  }
}

export function createBudgetRunBindingKey(
  taskId: string,
  runId: string,
): string {
  return `budget-run-v1/${encodeURIComponent(taskId)}/${encodeURIComponent(runId)}`
}

export function createBudgetRootStorageKey(
  taskId: string,
  rootGrantId: string,
): string {
  return `budget-root-v1/${encodeURIComponent(taskId)}/${encodeURIComponent(rootGrantId)}`
}

export function createBudgetGrantStorageKey(
  taskId: string,
  grantId: string,
): string {
  return `budget-grant-v1/${encodeURIComponent(taskId)}/${encodeURIComponent(grantId)}`
}

export function validateBudgetAllocationLedgerConsistency(
  state: BudgetAllocationLedgerState,
): string[] {
  const errors: string[] = []
  const expectedRunBindings: Record<string, string> = {}
  const grantsByRoot: Record<string, BudgetGrant[]> = {}

  for (const [storedGrantKey, grant] of Object.entries(state.grants)) {
    const expectedGrantKey = createBudgetGrantStorageKey(
      grant.task_id,
      grant.grant_id,
    )
    if (storedGrantKey !== expectedGrantKey) {
      errors.push('GRANT_INDEX_KEY_MISMATCH')
    }

    const rootKey = createBudgetRootStorageKey(
      grant.task_id,
      grant.root_grant_id,
    )
    const runKey = createBudgetRunBindingKey(grant.task_id, grant.run_id)
    const priorRoot = expectedRunBindings[runKey]
    if (priorRoot !== undefined && priorRoot !== rootKey) {
      errors.push('RUN_BOUND_TO_MULTIPLE_ROOTS')
    }
    expectedRunBindings[runKey] = rootKey
    ;(grantsByRoot[rootKey] ??= []).push(grant)
  }

  if (
    canonicalJson(state.run_root_bindings)
    !== canonicalJson(expectedRunBindings)
  ) {
    errors.push('RUN_BINDING_INDEX_MISMATCH')
  }

  for (const [rootKey, grants] of Object.entries(grantsByRoot)) {
    const lineage = state.lineages[rootKey]
    if (!lineage) {
      errors.push('MISSING_ROOT_LINEAGE')
      continue
    }

    if (grants.some(grant => grant.root_grant_id !== lineage.root_grant_id)) {
      errors.push('LINEAGE_ROOT_ID_MISMATCH')
    }
    if (validateBudgetGrantLineage(grants).length > 0) {
      errors.push('INVALID_ROOT_LINEAGE')
    }

    const head = [...grants].sort(
      (left, right) => right.allocation_sequence - left.allocation_sequence,
    )[0]!
    if (lineage.head_grant_id !== head.grant_id) {
      errors.push('LINEAGE_HEAD_MISMATCH')
    }
    if (lineage.state_revision !== head.allocation_sequence) {
      errors.push('LINEAGE_REVISION_MISMATCH')
    }
  }

  for (const rootKey of Object.keys(state.lineages)) {
    if (!grantsByRoot[rootKey]) errors.push('ORPHAN_ROOT_LINEAGE')
  }
  return [...new Set(errors)]
}

export type BudgetGrantAdmissionResult =
  | {
      kind: 'ACCEPTED'
      state: BudgetAllocationLedgerState
      expected_state_revision: number | null
      lineage_revision: number
    }
  | { kind: 'DUPLICATE'; state: BudgetAllocationLedgerState }
  | { kind: 'REJECTED'; errors: string[] }

/**
 * Pure reference reducer for Supervisor's durable allocation ledger.
 * Persistence must apply each ACCEPTED result with a unique insert (initial)
 * or compare-and-swap on expected_state_revision and the current head
 * (derived). The reducer intentionally performs no I/O.
 */
export function admitBudgetGrant(
  stateInput: unknown,
  candidateInput: unknown,
): BudgetGrantAdmissionResult {
  const stateResult = BudgetAllocationLedgerStateSchema.safeParse(stateInput)
  if (!stateResult.success) {
    return { kind: 'REJECTED', errors: ['INVALID_BUDGET_LEDGER_STATE'] }
  }
  const state = stateResult.data as BudgetAllocationLedgerState
  if (validateBudgetAllocationLedgerConsistency(state).length > 0) {
    return { kind: 'REJECTED', errors: ['INVALID_BUDGET_LEDGER_STATE'] }
  }
  const candidateResult = BudgetGrantSchema.safeParse(candidateInput)
  if (!candidateResult.success) {
    return { kind: 'REJECTED', errors: ['INVALID_BUDGET_GRANT'] }
  }
  const candidate = candidateResult.data as BudgetGrant

  const grantKey = createBudgetGrantStorageKey(
    candidate.task_id,
    candidate.grant_id,
  )
  const storedGrant = state.grants[grantKey]
  if (storedGrant) {
    if (canonicalJson(storedGrant) === canonicalJson(candidate)) {
      return { kind: 'DUPLICATE', state }
    }
    return { kind: 'REJECTED', errors: ['GRANT_ID_COLLISION'] }
  }

  const runKey = createBudgetRunBindingKey(candidate.task_id, candidate.run_id)
  const rootKey = createBudgetRootStorageKey(
    candidate.task_id,
    candidate.root_grant_id,
  )
  const boundRoot = state.run_root_bindings[runKey]
  const lineage = state.lineages[rootKey]

  if (candidate.scope === 'INITIAL_EXECUTION') {
    const errors: string[] = []
    if (boundRoot !== undefined) errors.push('RUN_ALREADY_BOUND_TO_ROOT')
    if (lineage !== undefined) errors.push('ROOT_ALREADY_EXISTS')
    if (errors.length > 0) return { kind: 'REJECTED', errors }

    return {
      kind: 'ACCEPTED',
      expected_state_revision: null,
      lineage_revision: 0,
      state: {
        ...state,
        lineages: {
          ...state.lineages,
          [rootKey]: {
            root_grant_id: candidate.root_grant_id,
            head_grant_id: candidate.grant_id,
            state_revision: 0,
          },
        },
        run_root_bindings: {
          ...state.run_root_bindings,
          [runKey]: rootKey,
        },
        grants: {
          ...state.grants,
          [grantKey]: candidate,
        },
      },
    }
  }

  if (!lineage) {
    return { kind: 'REJECTED', errors: ['UNKNOWN_ROOT_ALLOCATION'] }
  }
  if (
    candidate.scope === 'SEALED_CHILD_EXECUTION'
    && boundRoot !== undefined
  ) {
    return { kind: 'REJECTED', errors: ['CHILD_RUN_ALREADY_BOUND'] }
  }
  if (
    candidate.scope === 'REVISION_EXECUTION'
    && boundRoot === undefined
  ) {
    return { kind: 'REJECTED', errors: ['REVISION_RUN_NOT_BOUND'] }
  }
  if (boundRoot !== undefined && boundRoot !== rootKey) {
    return { kind: 'REJECTED', errors: ['RUN_ROOT_CONFLICT'] }
  }
  if (candidate.parent_grant_id !== lineage.head_grant_id) {
    return { kind: 'REJECTED', errors: ['STALE_ALLOCATION_HEAD'] }
  }

  const parentKey = createBudgetGrantStorageKey(
    candidate.task_id,
    lineage.head_grant_id,
  )
  const parent = state.grants[parentKey]
  if (!parent) {
    return { kind: 'REJECTED', errors: ['MISSING_ALLOCATION_HEAD'] }
  }

  const errors = validateDerivedBudgetGrant(parent, candidate)
  if (errors.length > 0) return { kind: 'REJECTED', errors }

  const nextRevision = lineage.state_revision + 1
  return {
    kind: 'ACCEPTED',
    expected_state_revision: lineage.state_revision,
    lineage_revision: nextRevision,
    state: {
      ...state,
      lineages: {
        ...state.lineages,
        [rootKey]: {
          ...lineage,
          head_grant_id: candidate.grant_id,
          state_revision: nextRevision,
        },
      },
      run_root_bindings: {
        ...state.run_root_bindings,
        [runKey]: rootKey,
      },
      grants: {
        ...state.grants,
        [grantKey]: candidate,
      },
    },
  }
}

export function validateBudgetUsage(
  grant: BudgetGrant,
  usage: BudgetUsage,
  now = new Date(),
): string[] {
  const errors: string[] = []
  const comparisons = [
    ['MAX_TURNS_EXCEEDED', usage.turns, grant.limits.max_turns],
    ['MAX_TOOL_CALLS_EXCEEDED', usage.tool_calls, grant.limits.max_tool_calls],
    ['MAX_INPUT_TOKENS_EXCEEDED', usage.input_tokens, grant.limits.max_input_tokens],
    ['MAX_OUTPUT_TOKENS_EXCEEDED', usage.output_tokens, grant.limits.max_output_tokens],
    [
      'MAX_PROVIDER_ATTEMPTS_EXCEEDED',
      usage.provider_attempts,
      grant.limits.max_provider_attempts,
    ],
    [
      'MAX_AGENT_ATTEMPTS_EXCEEDED',
      usage.agent_attempts,
      grant.limits.max_agent_attempts,
    ],
    ['MAX_REVISIONS_EXCEEDED', usage.revisions, grant.limits.max_revisions],
  ] as const

  for (const [code, consumed, limit] of comparisons) {
    if (limit !== undefined && consumed > limit) {
      errors.push(code)
    }
  }

  const maxCost = grant.limits.max_cost?.amount_micros
  if (maxCost !== undefined && usage.cost_amount_micros > maxCost) {
    errors.push('MAX_COST_EXCEEDED')
  }
  if (grant.deadline && now.getTime() > Date.parse(grant.deadline)) {
    errors.push('DEADLINE_EXCEEDED')
  }
  return errors
}

export function validateDerivedBudgetGrant(
  parent: BudgetGrant,
  child: BudgetGrant,
): string[] {
  const errors: string[] = []
  if (child.parent_grant_id !== parent.grant_id) {
    errors.push('PARENT_GRANT_MISMATCH')
  }
  if (child.task_id !== parent.task_id) {
    errors.push('TASK_ID_MISMATCH')
  }
  if (child.root_grant_id !== parent.root_grant_id) {
    errors.push('ROOT_GRANT_MISMATCH')
  }
  if (canonicalJson(child.root_limits) !== canonicalJson(parent.root_limits)) {
    errors.push('ROOT_LIMITS_MISMATCH')
  }
  if (child.allocation_sequence !== parent.allocation_sequence + 1) {
    errors.push('ALLOCATION_SEQUENCE_MISMATCH')
  }
  if (child.scope === 'REVISION_EXECUTION') {
    if (child.run_id !== parent.run_id) errors.push('REVISION_RUN_MISMATCH')
    if (child.revision_no !== parent.revision_no + 1) {
      errors.push('REVISION_SEQUENCE_MISMATCH')
    }
  } else if (child.scope === 'SEALED_CHILD_EXECUTION') {
    if (child.run_id === parent.run_id) errors.push('CHILD_RUN_REQUIRED')
    if (child.revision_no !== 0) errors.push('CHILD_REVISION_MUST_START_AT_ZERO')
  } else {
    errors.push('DERIVED_SCOPE_REQUIRED')
  }
  if (
    parent.deadline
    && (
      !child.deadline
      || Date.parse(child.deadline) > Date.parse(parent.deadline)
    )
  ) {
    errors.push('DEADLINE_EXTENSION')
  }

  const expectedAllocated = aggregateBudgetUsage([
    parent.allocated_before,
    budgetAllocationForLimits(parent),
  ])
  if (canonicalJson(child.allocated_before) !== canonicalJson(expectedAllocated)) {
    errors.push('ALLOCATED_BEFORE_MISMATCH')
  }
  return errors
}

export function budgetAllocationForLimits(
  grant: BudgetGrant,
): BudgetUsage {
  return {
    turns: grant.limits.max_turns ?? 0,
    tool_calls: grant.limits.max_tool_calls ?? 0,
    input_tokens: grant.limits.max_input_tokens ?? 0,
    output_tokens: grant.limits.max_output_tokens ?? 0,
    cost_amount_micros: grant.limits.max_cost?.amount_micros ?? 0,
    provider_attempts: grant.limits.max_provider_attempts ?? 0,
    agent_attempts: grant.limits.max_agent_attempts ?? 0,
    revisions: grant.limits.max_revisions ?? 0,
  }
}

export function validateBudgetGrantLineage(
  grants: readonly BudgetGrant[],
): string[] {
  if (grants.length === 0) return ['EMPTY_GRANT_LINEAGE']

  const errors: string[] = []
  const ordered = [...grants].sort(
    (left, right) => left.allocation_sequence - right.allocation_sequence,
  )
  const grantIds = new Set<string>()
  const sequences = new Set<number>()

  for (const grant of ordered) {
    if (grantIds.has(grant.grant_id)) errors.push('DUPLICATE_GRANT_ID')
    if (sequences.has(grant.allocation_sequence)) {
      errors.push('DUPLICATE_ALLOCATION_SEQUENCE')
    }
    grantIds.add(grant.grant_id)
    sequences.add(grant.allocation_sequence)
  }

  if (
    ordered[0]!.scope !== 'INITIAL_EXECUTION'
    || ordered[0]!.allocation_sequence !== 0
  ) {
    errors.push('MISSING_INITIAL_ALLOCATION')
  }

  const seenRuns = new Set<string>([
    createBudgetRunBindingKey(ordered[0]!.task_id, ordered[0]!.run_id),
  ])

  for (let index = 1; index < ordered.length; index++) {
    const child = ordered[index]!
    errors.push(...validateDerivedBudgetGrant(ordered[index - 1]!, child))
    const runKey = createBudgetRunBindingKey(child.task_id, child.run_id)
    if (child.scope === 'SEALED_CHILD_EXECUTION' && seenRuns.has(runKey)) {
      errors.push('CHILD_RUN_REUSED')
    }
    seenRuns.add(runKey)
  }
  return [...new Set(errors)]
}
