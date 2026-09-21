import { createHash } from 'node:crypto'
import { z } from 'zod'

import {
  BudgetGrantSchema,
  BudgetUsageSchema,
  type BudgetGrant as ContractBudgetGrant,
  type BudgetGrantScope,
} from '../../integration/supervisor-contract-v1/index.js'
import {
  RUNTIME_AGENT_ROLES,
  assertRuntimeIdentifier,
  createAgentIdentity,
  type AgentIdentity,
  type RuntimeAgentRole,
} from '../identity.js'

export const RUNTIME_BUDGET_SCHEMA_VERSION = 1 as const

export const BUDGET_USAGE_KEYS = [
  'turns',
  'tool_calls',
  'input_tokens',
  'output_tokens',
  'cost_amount_micros',
  'provider_attempts',
  'agent_attempts',
  'revisions',
] as const

export type BudgetUsageKey = (typeof BUDGET_USAGE_KEYS)[number]

export type BudgetUsage = Readonly<Record<BudgetUsageKey, number>>

export type BudgetRemaining = Readonly<Record<BudgetUsageKey, number | null>>

export type CostLimit = Readonly<{
  currency: 'USD'
  amount_micros: number
}>

export type BudgetLimits = Readonly<{
  max_turns?: number
  max_tool_calls?: number
  max_input_tokens?: number
  max_output_tokens?: number
  max_cost?: CostLimit
  max_provider_attempts?: number
  max_agent_attempts?: number
  max_revisions?: number
}>

export type BudgetGrant = Readonly<{
  schema_version: ContractBudgetGrant['schema_version']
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
}>

export const BUDGET_OPERATION_KINDS = [
  'TURN',
  'MODEL_REQUEST',
  'PROVIDER_ATTEMPT',
  'PROVIDER_RETRY',
  'ROUTER_FALLBACK',
  'TOOL_CALL',
  'TOOL_RETRY',
  'AGENT_RETRY',
  'SUPERVISOR_REVISION',
  'MANUAL',
] as const

export type BudgetOperationKind = (typeof BUDGET_OPERATION_KINDS)[number]

export type BudgetOperation = Readonly<{
  operation_id: string
  kind: BudgetOperationKind
  actor?: AgentIdentity
  request_id?: string
  tool_name?: string
}>

export type BudgetOperationRecord = Readonly<{
  operation_id: string
  kind: BudgetOperationKind
  agent_id?: string
  agent_role?: RuntimeAgentRole
  request_id?: string
  tool_name?: string
}>

export const BUDGET_ACCOUNTING_QUALITIES = [
  'ACTUAL',
  'ESTIMATED',
] as const

export type BudgetAccountingQuality =
  (typeof BUDGET_ACCOUNTING_QUALITIES)[number]

export const BUDGET_CONTEXT_QUALITIES = [
  'LOGICAL_PARTIAL',
  'PHYSICAL_STRICT',
] as const

export type BudgetContextQuality = (typeof BUDGET_CONTEXT_QUALITIES)[number]

export type BudgetViolation = Readonly<{
  code: string
  dimension: BudgetUsageKey | 'deadline'
  limit: number | string
  consumed: number
  reserved: number
  requested: number
}>

export type BudgetContext = Readonly<{
  schema_version: typeof RUNTIME_BUDGET_SCHEMA_VERSION
  task_id: string
  run_id: string
  agent_id: string
  agent_role: RuntimeAgentRole
  budget_grant: BudgetGrant
  consumed: BudgetUsage
  reserved: BudgetUsage
  remaining: BudgetRemaining
  active_reservation_ids: readonly string[]
  ledger_revision: number
  accounting_quality: BudgetContextQuality
  deadline_exceeded: boolean
  blocked: boolean
  violations: readonly BudgetViolation[]
}>

const LIMIT_BY_USAGE_KEY = Object.freeze({
  turns: 'max_turns',
  tool_calls: 'max_tool_calls',
  input_tokens: 'max_input_tokens',
  output_tokens: 'max_output_tokens',
  cost_amount_micros: 'max_cost',
  provider_attempts: 'max_provider_attempts',
  agent_attempts: 'max_agent_attempts',
  revisions: 'max_revisions',
} as const)

export const EMPTY_BUDGET_USAGE: BudgetUsage = Object.freeze({
  turns: 0,
  tool_calls: 0,
  input_tokens: 0,
  output_tokens: 0,
  cost_amount_micros: 0,
  provider_attempts: 0,
  agent_attempts: 0,
  revisions: 0,
})

function assertSafeNonNegativeInteger(field: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`)
  }
}

function freezeUsage(value: Record<BudgetUsageKey, number>): BudgetUsage {
  for (const key of BUDGET_USAGE_KEYS) {
    assertSafeNonNegativeInteger(key, value[key])
  }
  return Object.freeze({ ...value })
}

export function createBudgetUsage(input: Partial<BudgetUsage> = {}): BudgetUsage {
  const parsed = BudgetUsageSchema.parse({
    ...EMPTY_BUDGET_USAGE,
    ...input,
  })
  return freezeUsage({
    turns: parsed.turns,
    tool_calls: parsed.tool_calls,
    input_tokens: parsed.input_tokens,
    output_tokens: parsed.output_tokens,
    cost_amount_micros: parsed.cost_amount_micros,
    provider_attempts: parsed.provider_attempts,
    agent_attempts: parsed.agent_attempts,
    revisions: parsed.revisions,
  })
}

function cloneLimits(input: ContractBudgetGrant['limits']): BudgetLimits {
  const result: {
    max_turns?: number
    max_tool_calls?: number
    max_input_tokens?: number
    max_output_tokens?: number
    max_cost?: CostLimit
    max_provider_attempts?: number
    max_agent_attempts?: number
    max_revisions?: number
  } = {}

  const integerKeys = [
    'max_turns',
    'max_tool_calls',
    'max_input_tokens',
    'max_output_tokens',
    'max_provider_attempts',
    'max_agent_attempts',
    'max_revisions',
  ] as const
  for (const key of integerKeys) {
    const value = input[key]
    if (value === undefined) continue
    assertSafeNonNegativeInteger(`limits.${key}`, value)
    result[key] = value
  }
  if (input.max_cost !== undefined) {
    assertSafeNonNegativeInteger(
      'limits.max_cost.amount_micros',
      input.max_cost.amount_micros,
    )
    result.max_cost = Object.freeze({
      currency: input.max_cost.currency,
      amount_micros: input.max_cost.amount_micros,
    })
  }
  return Object.freeze(result)
}

export function createBudgetGrant(input: unknown): BudgetGrant {
  const parsed = BudgetGrantSchema.parse(input) as ContractBudgetGrant
  const grant = {
    schema_version: parsed.schema_version,
    grant_id: parsed.grant_id,
    root_grant_id: parsed.root_grant_id,
    allocation_sequence: parsed.allocation_sequence,
    task_id: parsed.task_id,
    run_id: parsed.run_id,
    scope: parsed.scope,
    revision_no: parsed.revision_no,
    issued_by: parsed.issued_by,
    accounting_owner: parsed.accounting_owner,
    issued_at: parsed.issued_at,
    ...(parsed.deadline === undefined ? {} : { deadline: parsed.deadline }),
    ...(parsed.parent_grant_id === undefined
      ? {}
      : { parent_grant_id: parsed.parent_grant_id }),
    ...(parsed.parent_usage_ack_id === undefined
      ? {}
      : { parent_usage_ack_id: parsed.parent_usage_ack_id }),
    allocated_before: createBudgetUsage(parsed.allocated_before),
    root_limits: cloneLimits(parsed.root_limits),
    limits: cloneLimits(parsed.limits),
  } as const

  assertSafeNonNegativeInteger('allocation_sequence', grant.allocation_sequence)
  assertSafeNonNegativeInteger('revision_no', grant.revision_no)
  return Object.freeze(grant)
}

export function serializeBudgetGrant(grant: BudgetGrant): string {
  return JSON.stringify(createBudgetGrant(grant))
}

export function deserializeBudgetGrant(serialized: string): BudgetGrant {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `BudgetGrant is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return createBudgetGrant(value)
}

function safeAdd(left: number, right: number, field: string): number {
  const result = left + right
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new RangeError(`${field} exceeds safe integer accounting range`)
  }
  return result
}

export function addBudgetUsage(...values: readonly BudgetUsage[]): BudgetUsage {
  const result = { ...EMPTY_BUDGET_USAGE }
  for (const value of values) {
    for (const key of BUDGET_USAGE_KEYS) {
      result[key] = safeAdd(result[key], value[key], key)
    }
  }
  return freezeUsage(result)
}

export function subtractBudgetUsage(
  left: BudgetUsage,
  right: BudgetUsage,
): BudgetUsage {
  const result = { ...EMPTY_BUDGET_USAGE }
  for (const key of BUDGET_USAGE_KEYS) {
    const value = left[key] - right[key]
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${key} release exceeds reserved usage`)
    }
    result[key] = value
  }
  return freezeUsage(result)
}

export function isZeroBudgetUsage(value: BudgetUsage): boolean {
  return BUDGET_USAGE_KEYS.every(key => value[key] === 0)
}

export function budgetLimitFor(
  limits: BudgetLimits,
  key: BudgetUsageKey,
): number | undefined {
  const limitKey = LIMIT_BY_USAGE_KEY[key]
  if (limitKey === 'max_cost') return limits.max_cost?.amount_micros
  return limits[limitKey]
}

export function calculateBudgetRemaining(
  grant: BudgetGrant,
  consumed: BudgetUsage,
  reserved: BudgetUsage,
): BudgetRemaining {
  const remaining = {} as Record<BudgetUsageKey, number | null>
  for (const key of BUDGET_USAGE_KEYS) {
    const limit = budgetLimitFor(grant.limits, key)
    remaining[key] = limit === undefined
      ? null
      : Math.max(0, limit - consumed[key] - reserved[key])
  }
  return Object.freeze(remaining)
}

export function normalizeBudgetOperation(
  operation: BudgetOperation,
): BudgetOperationRecord {
  assertRuntimeIdentifier('operation_id', operation.operation_id)
  if (!(BUDGET_OPERATION_KINDS as readonly string[]).includes(operation.kind)) {
    throw new TypeError(`Unsupported budget operation kind: ${String(operation.kind)}`)
  }
  if (operation.request_id !== undefined) {
    assertRuntimeIdentifier('request_id', operation.request_id)
  }
  if (
    operation.tool_name !== undefined
    && (operation.tool_name.length === 0 || operation.tool_name.length > 128)
  ) {
    throw new TypeError('tool_name must contain between 1 and 128 characters')
  }

  const actor = operation.actor === undefined
    ? undefined
    : createAgentIdentity(operation.actor)
  return Object.freeze({
    operation_id: operation.operation_id,
    kind: operation.kind,
    ...(actor === undefined
      ? {}
      : { agent_id: actor.agent_id, agent_role: actor.agent_role }),
    ...(operation.request_id === undefined
      ? {}
      : { request_id: operation.request_id }),
    ...(operation.tool_name === undefined
      ? {}
      : { tool_name: operation.tool_name }),
  })
}

export function createBudgetOperationId(input: {
  run_id: string
  agent_id: string
  kind: BudgetOperationKind
  parent_operation_id: string
  sequence: number
}): string {
  assertRuntimeIdentifier('run_id', input.run_id)
  assertRuntimeIdentifier('agent_id', input.agent_id)
  assertRuntimeIdentifier('parent_operation_id', input.parent_operation_id)
  assertSafeNonNegativeInteger('sequence', input.sequence)
  const digest = createHash('sha256')
    .update(JSON.stringify([
      'minicode-runtime-budget-operation/v1',
      input.run_id,
      input.agent_id,
      input.kind,
      input.parent_operation_id,
      input.sequence,
    ]))
    .digest('hex')
  return `budget-op-${digest.slice(0, 32)}`
}

export function budgetGrantDigest(grant: BudgetGrant): string {
  return createHash('sha256').update(serializeBudgetGrant(grant)).digest('hex')
}

export function findBudgetViolations(input: {
  grant: BudgetGrant
  consumed: BudgetUsage
  reserved: BudgetUsage
  requested?: BudgetUsage
  now: Date
}): readonly BudgetViolation[] {
  const requested = input.requested ?? EMPTY_BUDGET_USAGE
  const violations: BudgetViolation[] = []
  for (const key of BUDGET_USAGE_KEYS) {
    const limit = budgetLimitFor(input.grant.limits, key)
    if (limit === undefined) continue
    const total = safeAdd(
      safeAdd(input.consumed[key], input.reserved[key], key),
      requested[key],
      key,
    )
    if (total > limit) {
      violations.push(Object.freeze({
        code: `MAX_${key.toUpperCase()}_EXCEEDED`,
        dimension: key,
        limit,
        consumed: input.consumed[key],
        reserved: input.reserved[key],
        requested: requested[key],
      }))
    }
  }
  if (
    input.grant.deadline !== undefined
    && input.now.getTime() >= Date.parse(input.grant.deadline)
  ) {
    violations.push(Object.freeze({
      code: 'DEADLINE_EXCEEDED',
      dimension: 'deadline',
      limit: input.grant.deadline,
      consumed: 0,
      reserved: 0,
      requested: 0,
    }))
  }
  return Object.freeze(violations)
}

export class BudgetExceeded extends Error {
  readonly code = 'BUDGET_EXHAUSTED'
  readonly execution_state = 'BLOCKED' as const
  readonly retryable = false
  readonly operation_id: string
  readonly violations: readonly BudgetViolation[]

  constructor(operationId: string, violations: readonly BudgetViolation[]) {
    super(`Budget exhausted for operation ${operationId}`)
    this.name = 'BudgetExceeded'
    this.operation_id = operationId
    this.violations = Object.freeze([...violations])
  }
}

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
  limit: z.union([z.number().int().nonnegative(), z.string().datetime({ offset: true })]),
  consumed: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  requested: z.number().int().nonnegative(),
}).strict()

const BudgetContextSchema = z.object({
  schema_version: z.literal(RUNTIME_BUDGET_SCHEMA_VERSION),
  task_id: z.string().min(1),
  run_id: z.string().min(1),
  agent_id: z.string().min(1),
  agent_role: z.enum(RUNTIME_AGENT_ROLES),
  budget_grant: BudgetGrantSchema,
  consumed: BudgetUsageSchema,
  reserved: BudgetUsageSchema,
  remaining: BudgetRemainingSchema,
  active_reservation_ids: z.array(z.string().min(1)),
  ledger_revision: z.number().int().nonnegative(),
  accounting_quality: z.enum(BUDGET_CONTEXT_QUALITIES),
  deadline_exceeded: z.boolean(),
  blocked: z.boolean(),
  violations: z.array(BudgetViolationSchema),
}).strict()

export function createBudgetContext(input: Omit<BudgetContext, 'schema_version'>): BudgetContext {
  const parsed = BudgetContextSchema.parse({
    schema_version: RUNTIME_BUDGET_SCHEMA_VERSION,
    ...input,
  })
  const violations = Object.freeze(parsed.violations.map(value => Object.freeze({ ...value })))
  const remaining = Object.freeze({ ...parsed.remaining }) as BudgetRemaining
  return Object.freeze({
    schema_version: RUNTIME_BUDGET_SCHEMA_VERSION,
    task_id: parsed.task_id,
    run_id: parsed.run_id,
    agent_id: parsed.agent_id,
    agent_role: parsed.agent_role,
    budget_grant: createBudgetGrant(parsed.budget_grant),
    consumed: createBudgetUsage(parsed.consumed),
    reserved: createBudgetUsage(parsed.reserved),
    remaining,
    active_reservation_ids: Object.freeze([...parsed.active_reservation_ids]),
    ledger_revision: parsed.ledger_revision,
    accounting_quality: parsed.accounting_quality,
    deadline_exceeded: parsed.deadline_exceeded,
    blocked: parsed.blocked,
    violations,
  })
}

export function serializeBudgetContext(context: BudgetContext): string {
  return JSON.stringify(createBudgetContext(context))
}

export function deserializeBudgetContext(serialized: string): BudgetContext {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `BudgetContext is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const parsed = BudgetContextSchema.parse(value)
  return createBudgetContext(parsed as BudgetContext)
}

export function runtimeRoleFromRecord(value: unknown): RuntimeAgentRole {
  if (
    typeof value !== 'string'
    || !(RUNTIME_AGENT_ROLES as readonly string[]).includes(value)
  ) {
    throw new TypeError('Invalid Runtime agent role in budget ledger')
  }
  return value as RuntimeAgentRole
}
