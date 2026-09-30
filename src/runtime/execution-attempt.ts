import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const DurableIdentifierSchema = z.string().min(1).max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
export const ExecutionAttemptIdSchema = z.string()
  .regex(/^attempt-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
export const LogicalSequenceSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const EXECUTION_ATTEMPT_STATUSES = [
  'CREATED', 'RUNNING', 'INTERRUPTED', 'COMPLETED', 'FAILED', 'ABORTED',
] as const

export const ExecutionAttemptIdentitySchema = z.object({
  execution_attempt_id: ExecutionAttemptIdSchema,
  execution_domain_id: DurableIdentifierSchema,
  task_id: DurableIdentifierSchema,
  run_id: DurableIdentifierSchema,
  handoff_id: DurableIdentifierSchema,
  handoff_revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  parent_attempt_id: ExecutionAttemptIdSchema.nullable(),
  recovery_from_attempt_id: ExecutionAttemptIdSchema.nullable(),
  attempt_index: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  status: z.enum(EXECUTION_ATTEMPT_STATUSES),
  // Instance allocation sequence, independent of wall clock and provider retries.
  started_logical_sequence: LogicalSequenceSchema,
  ended_logical_sequence: LogicalSequenceSchema.nullable(),
  failure_ref: DurableIdentifierSchema.nullable(),
}).strict()

export type ExecutionAttemptIdentity = z.infer<typeof ExecutionAttemptIdentitySchema>
export type ExecutionAttemptStatus = ExecutionAttemptIdentity['status']
export type NewExecutionAttempt = Omit<ExecutionAttemptIdentity,
  'execution_attempt_id' | 'status' | 'ended_logical_sequence' | 'failure_ref'>

export function createExecutionAttemptId(): string {
  return `attempt-${randomUUID()}`
}

export function isTerminalAttempt(status: ExecutionAttemptStatus): boolean {
  return status !== 'CREATED' && status !== 'RUNNING'
}

export function canTransitionAttempt(from: ExecutionAttemptStatus, to: ExecutionAttemptStatus): boolean {
  if (isTerminalAttempt(from)) return false
  return from === 'CREATED'
    ? ['RUNNING', 'INTERRUPTED', 'FAILED', 'ABORTED'].includes(to)
    : ['INTERRUPTED', 'COMPLETED', 'FAILED', 'ABORTED'].includes(to)
}

export function createExecutionAttempt(input: NewExecutionAttempt): ExecutionAttemptIdentity {
  const parsed = ExecutionAttemptIdentitySchema.safeParse({
    ...input,
    execution_attempt_id: createExecutionAttemptId(),
    status: 'CREATED',
    ended_logical_sequence: null,
    failure_ref: null,
  })
  if (!parsed.success) throw new TypeError('Invalid execution attempt identity')
  return parsed.data
}

export function transitionExecutionAttempt(
  attempt: ExecutionAttemptIdentity,
  status: ExecutionAttemptStatus,
  sequence: number,
  failureRef: string | null = null,
): ExecutionAttemptIdentity {
  if (!canTransitionAttempt(attempt.status, status) || sequence <= attempt.started_logical_sequence) {
    throw new TypeError('Invalid execution attempt transition')
  }
  const result = ExecutionAttemptIdentitySchema.safeParse({
    ...attempt, status, failure_ref: failureRef,
    ended_logical_sequence: isTerminalAttempt(status) ? sequence : null,
  })
  if (!result.success) throw new TypeError('Invalid execution attempt transition')
  return result.data
}
