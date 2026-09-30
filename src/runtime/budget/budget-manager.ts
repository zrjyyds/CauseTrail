import { createHash } from 'node:crypto'

import type { AgentContext } from '../agent-context.js'
import { createAgentContext } from '../agent-context.js'
import {
  traceCorrelationFromAgentContext,
  type TraceCollector,
} from '../trace/index.js'
import {
  InMemoryBudgetLedgerStore,
  createBudgetLedgerId,
  parseBudgetLedgerSnapshot,
  type BudgetConsumptionRecord,
  type BudgetLedgerSnapshot,
  type BudgetLedgerStore,
  type BudgetReservationRecord,
} from './budget-ledger-store.js'
import {
  RUNTIME_BUDGET_SCHEMA_VERSION,
  BudgetExceeded,
  addBudgetUsage,
  budgetGrantDigest,
  calculateBudgetRemaining,
  createBudgetContext,
  createBudgetGrant,
  createBudgetUsage,
  findBudgetViolations,
  isZeroBudgetUsage,
  normalizeBudgetOperation,
  subtractBudgetUsage,
  type BudgetAccountingQuality,
  type BudgetContext,
  type BudgetContextQuality,
  type BudgetGrant,
  type BudgetOperation,
  type BudgetOperationRecord,
  type BudgetUsage,
  type BudgetViolation,
} from './budget-types.js'

export type BudgetManagerOptions = Readonly<{
  context: AgentContext
  budget_grant: BudgetGrant | unknown
  store?: BudgetLedgerStore
  clock?: () => Date
  accounting_quality?: BudgetContextQuality
  trace?: TraceCollector
}>

export class BudgetOperationConflict extends Error {
  readonly code = 'BUDGET_OPERATION_CONFLICT'
  readonly operation_id: string

  constructor(operationId: string, message: string) {
    super(message)
    this.name = 'BudgetOperationConflict'
    this.operation_id = operationId
  }
}

export class BudgetReconciliationRequired extends Error {
  readonly code = 'BUDGET_RECONCILIATION_REQUIRED'
  readonly execution_state = 'BLOCKED' as const
  readonly retryable = false
  readonly reservation: BudgetReservationRecord

  constructor(reservation: BudgetReservationRecord) {
    super(
      `Budget operation ${reservation.operation.operation_id} already has reservation state ${reservation.state}`,
    )
    this.name = 'BudgetReconciliationRequired'
    this.reservation = reservation
  }
}

export type BudgetReservationReceipt = Readonly<{
  reservation: BudgetReservationRecord
  /** Only the caller that atomically created the record may dispatch work. */
  acquired: boolean
}>

function timestamp(clock: () => Date): string {
  const value = clock()
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('BudgetManager clock must return a valid Date')
  }
  return value.toISOString()
}

function usageEqual(left: BudgetUsage, right: BudgetUsage): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function operationEqual(
  left: BudgetOperationRecord,
  right: BudgetOperationRecord,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function reservationId(input: {
  ledger_id: string
  operation_id: string
}): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([
      'minicode-runtime-budget-reservation/v1',
      input.ledger_id,
      input.operation_id,
    ]))
    .digest('hex')
  return `budget-reservation-${digest.slice(0, 32)}`
}

function replaceReservation(
  snapshot: BudgetLedgerSnapshot,
  replacement: BudgetReservationRecord,
): readonly BudgetReservationRecord[] {
  return Object.freeze(snapshot.reservations.map(record => (
    record.reservation_id === replacement.reservation_id
      ? replacement
      : record
  )))
}

function createInitialLedger(input: {
  context: AgentContext
  grant: BudgetGrant
  now: string
}): BudgetLedgerSnapshot {
  return parseBudgetLedgerSnapshot({
    schema_version: RUNTIME_BUDGET_SCHEMA_VERSION,
    ledger_id: createBudgetLedgerId({
      task_id: input.context.run.task_id,
      run_id: input.context.run.run_id,
      grant_id: input.grant.grant_id,
    }),
    task_id: input.context.run.task_id,
    run_id: input.context.run.run_id,
    session_id: input.context.run.session_id,
    agent_id: input.context.identity.agent_id,
    agent_role: input.context.identity.agent_role,
    grant_id: input.grant.grant_id,
    root_grant_id: input.grant.root_grant_id,
    grant_digest: budgetGrantDigest(input.grant),
    revision: 0,
    consumed: createBudgetUsage(),
    reserved: createBudgetUsage(),
    reservations: [],
    consumptions: [],
    created_at: input.now,
    updated_at: input.now,
  })
}

function assertLedgerBinding(
  snapshot: BudgetLedgerSnapshot,
  context: AgentContext,
  grant: BudgetGrant,
): void {
  const expected = {
    ledger_id: createBudgetLedgerId({
      task_id: context.run.task_id,
      run_id: context.run.run_id,
      grant_id: grant.grant_id,
    }),
    task_id: context.run.task_id,
    run_id: context.run.run_id,
    session_id: context.run.session_id,
    agent_id: context.identity.agent_id,
    agent_role: context.identity.agent_role,
    grant_id: grant.grant_id,
    root_grant_id: grant.root_grant_id,
    grant_digest: budgetGrantDigest(grant),
  }
  for (const [key, value] of Object.entries(expected)) {
    if (snapshot[key as keyof BudgetLedgerSnapshot] !== value) {
      throw new TypeError(`Budget ledger ${key} does not match Runtime context/grant`)
    }
  }
}

function assertNoOperationCollision(
  snapshot: BudgetLedgerSnapshot,
  operation: BudgetOperationRecord,
): void {
  const reservation = snapshot.reservations.find(
    entry => entry.operation.operation_id === operation.operation_id,
  )
  const consumption = snapshot.consumptions.find(
    entry => entry.operation.operation_id === operation.operation_id,
  )
  const existing = reservation?.operation ?? consumption?.operation
  if (existing && !operationEqual(existing, operation)) {
    throw new BudgetOperationConflict(
      operation.operation_id,
      `operation_id ${operation.operation_id} was reused with different semantics`,
    )
  }
}

/**
 * Run/agent-scoped accounting authority. Every state change goes through the
 * injected store transaction; Runtime trace emission occurs only afterwards.
 */
export class BudgetManager {
  readonly contextIdentity: AgentContext
  readonly grant: BudgetGrant
  readonly ledgerKey: string
  readonly accountingQuality: BudgetContextQuality
  private readonly store: BudgetLedgerStore
  private readonly clock: () => Date
  private trace?: TraceCollector

  private constructor(options: BudgetManagerOptions) {
    this.contextIdentity = createAgentContext(options.context)
    this.grant = createBudgetGrant(options.budget_grant)
    if (
      this.grant.task_id !== this.contextIdentity.run.task_id
      || this.grant.run_id !== this.contextIdentity.run.run_id
    ) {
      throw new TypeError('BudgetGrant task_id/run_id must match AgentContext')
    }
    this.ledgerKey = createBudgetLedgerId({
      task_id: this.grant.task_id,
      run_id: this.grant.run_id,
      grant_id: this.grant.grant_id,
    })
    this.accountingQuality = options.accounting_quality ?? 'LOGICAL_PARTIAL'
    this.store = options.store ?? new InMemoryBudgetLedgerStore()
    this.clock = options.clock ?? (() => new Date())
    if (options.trace) this.connectTrace(options.trace)
  }

  static async create(options: BudgetManagerOptions): Promise<BudgetManager> {
    const manager = new BudgetManager(options)
    const now = timestamp(manager.clock)
    await manager.store.transact(manager.ledgerKey, current => {
      if (current) {
        assertLedgerBinding(current, manager.contextIdentity, manager.grant)
        return current
      }
      return createInitialLedger({
        context: manager.contextIdentity,
        grant: manager.grant,
        now,
      })
    })
    return manager
  }

  assertContext(context: AgentContext): void {
    const normalized = createAgentContext(context)
    if (
      normalized.run.task_id !== this.contextIdentity.run.task_id
      || normalized.run.run_id !== this.contextIdentity.run.run_id
      || normalized.run.session_id !== this.contextIdentity.run.session_id
      || normalized.identity.agent_id !== this.contextIdentity.identity.agent_id
      || normalized.identity.agent_role !== this.contextIdentity.identity.agent_role
    ) {
      throw new TypeError('BudgetManager identity does not match AgentContext')
    }
  }

  connectTrace(trace: TraceCollector): void {
    trace.assertRun(this.contextIdentity.run)
    this.trace = trace
  }

  async reserve(
    operationInput: BudgetOperation,
    estimateInput: Partial<BudgetUsage>,
  ): Promise<BudgetReservationReceipt> {
    const operation = this.normalizeOperation(operationInput)
    const estimate = createBudgetUsage(estimateInput)
    if (isZeroBudgetUsage(estimate)) {
      throw new TypeError('Budget reservation estimate must not be empty')
    }
    const now = timestamp(this.clock)
    let result: BudgetReservationRecord | undefined
    let acquired = false
    try {
      const snapshot = await this.store.transact(this.ledgerKey, current => {
        const ledger = this.requireLedger(current)
        assertNoOperationCollision(ledger, operation)
        const existing = ledger.reservations.find(
          entry => entry.operation.operation_id === operation.operation_id,
        )
        if (existing) {
          result = existing
          return ledger
        }
        const violations = findBudgetViolations({
          grant: this.grant,
          consumed: ledger.consumed,
          reserved: ledger.reserved,
          requested: estimate,
          now: new Date(now),
        })
        if (violations.length > 0) {
          throw new BudgetExceeded(operation.operation_id, violations)
        }
        result = Object.freeze({
          reservation_id: reservationId({
            ledger_id: ledger.ledger_id,
            operation_id: operation.operation_id,
          }),
          operation,
          estimate,
          state: 'RESERVED' as const,
          created_at: now,
          updated_at: now,
        })
        acquired = true
        return parseBudgetLedgerSnapshot({
          ...ledger,
          revision: ledger.revision + 1,
          reserved: addBudgetUsage(ledger.reserved, estimate),
          reservations: [...ledger.reservations, result],
          updated_at: now,
        })
      })
      if (!result) throw new Error('Budget reservation transaction produced no result')
      if (acquired) {
        await this.emitFact('RESERVED', operation, estimate, snapshot, result.reservation_id)
      }
      return Object.freeze({ reservation: result, acquired })
    } catch (error) {
      if (error instanceof BudgetExceeded) {
        await this.emitExceeded(operation, estimate, error.violations)
      }
      throw error
    }
  }

  async commit(
    reservationIdValue: string,
    actualInput: Partial<BudgetUsage>,
    accountingQuality: BudgetAccountingQuality = 'ACTUAL',
  ): Promise<BudgetReservationRecord> {
    const actual = createBudgetUsage(actualInput)
    const now = timestamp(this.clock)
    let result: BudgetReservationRecord | undefined
    let applied = false
    const snapshot = await this.store.transact(this.ledgerKey, current => {
      const ledger = this.requireLedger(current)
      const existing = ledger.reservations.find(
        entry => entry.reservation_id === reservationIdValue,
      )
      if (!existing) {
        throw new TypeError(`Unknown budget reservation: ${reservationIdValue}`)
      }
      if (existing.state === 'COMMITTED') {
        if (
          !usageEqual(existing.actual ?? createBudgetUsage(), actual)
          || existing.accounting_quality !== accountingQuality
        ) {
          throw new BudgetOperationConflict(
            existing.operation.operation_id,
            `reservation ${reservationIdValue} was committed with different actual usage`,
          )
        }
        result = existing
        return ledger
      }
      if (existing.state === 'RELEASED') {
        throw new BudgetOperationConflict(
          existing.operation.operation_id,
          `released reservation ${reservationIdValue} cannot be committed`,
        )
      }
      result = Object.freeze({
        ...existing,
        state: 'COMMITTED' as const,
        actual,
        accounting_quality: accountingQuality,
        updated_at: now,
      })
      applied = true
      return parseBudgetLedgerSnapshot({
        ...ledger,
        revision: ledger.revision + 1,
        consumed: addBudgetUsage(ledger.consumed, actual),
        reserved: subtractBudgetUsage(ledger.reserved, existing.estimate),
        reservations: replaceReservation(ledger, result),
        updated_at: now,
      })
    })
    if (!result) throw new Error('Budget commit transaction produced no result')
    if (applied) {
      await this.emitFact(
        'COMMITTED',
        result.operation,
        actual,
        snapshot,
        result.reservation_id,
        accountingQuality,
      )
    }
    return result
  }

  async release(
    reservationIdValue: string,
    reason = 'operation was not dispatched',
  ): Promise<BudgetReservationRecord> {
    if (reason.length === 0 || reason.length > 512) {
      throw new TypeError('Budget release reason must contain between 1 and 512 characters')
    }
    const now = timestamp(this.clock)
    let result: BudgetReservationRecord | undefined
    let applied = false
    const snapshot = await this.store.transact(this.ledgerKey, current => {
      const ledger = this.requireLedger(current)
      const existing = ledger.reservations.find(
        entry => entry.reservation_id === reservationIdValue,
      )
      if (!existing) {
        throw new TypeError(`Unknown budget reservation: ${reservationIdValue}`)
      }
      if (existing.state === 'RELEASED') {
        if (existing.release_reason !== reason) {
          throw new BudgetOperationConflict(
            existing.operation.operation_id,
            `reservation ${reservationIdValue} was released with a different reason`,
          )
        }
        result = existing
        return ledger
      }
      if (existing.state === 'COMMITTED') {
        throw new BudgetOperationConflict(
          existing.operation.operation_id,
          `committed reservation ${reservationIdValue} cannot be released`,
        )
      }
      result = Object.freeze({
        ...existing,
        state: 'RELEASED' as const,
        release_reason: reason,
        updated_at: now,
      })
      applied = true
      return parseBudgetLedgerSnapshot({
        ...ledger,
        revision: ledger.revision + 1,
        reserved: subtractBudgetUsage(ledger.reserved, existing.estimate),
        reservations: replaceReservation(ledger, result),
        updated_at: now,
      })
    })
    if (!result) throw new Error('Budget release transaction produced no result')
    if (applied) {
      await this.emitFact(
        'RELEASED',
        result.operation,
        result.estimate,
        snapshot,
        result.reservation_id,
      )
    }
    return result
  }

  async consume(
    operationInput: BudgetOperation,
    deltaInput: Partial<BudgetUsage>,
    accountingQuality: BudgetAccountingQuality = 'ACTUAL',
  ): Promise<BudgetContext> {
    const operation = this.normalizeOperation(operationInput)
    const delta = createBudgetUsage(deltaInput)
    if (isZeroBudgetUsage(delta)) {
      throw new TypeError('Budget consumption delta must not be empty')
    }
    const now = timestamp(this.clock)
    let applied = false
    try {
      const snapshot = await this.store.transact(this.ledgerKey, current => {
        const ledger = this.requireLedger(current)
        assertNoOperationCollision(ledger, operation)
        const existing = ledger.consumptions.find(
          entry => entry.operation.operation_id === operation.operation_id,
        )
        if (existing) {
          if (
            !usageEqual(existing.delta, delta)
            || existing.accounting_quality !== accountingQuality
          ) {
            throw new BudgetOperationConflict(
              operation.operation_id,
              `operation_id ${operation.operation_id} was retried with different consumption`,
            )
          }
          return ledger
        }
        const violations = findBudgetViolations({
          grant: this.grant,
          consumed: ledger.consumed,
          reserved: ledger.reserved,
          requested: delta,
          now: new Date(now),
        })
        if (violations.length > 0) {
          throw new BudgetExceeded(operation.operation_id, violations)
        }
        const record: BudgetConsumptionRecord = Object.freeze({
          operation,
          delta,
          accounting_quality: accountingQuality,
          consumed_at: now,
        })
        applied = true
        return parseBudgetLedgerSnapshot({
          ...ledger,
          revision: ledger.revision + 1,
          consumed: addBudgetUsage(ledger.consumed, delta),
          consumptions: [...ledger.consumptions, record],
          updated_at: now,
        })
      })
      if (applied) {
        await this.emitFact(
          'CONSUMED',
          operation,
          delta,
          snapshot,
          undefined,
          accountingQuality,
        )
      }
      return this.contextFrom(snapshot)
    } catch (error) {
      if (error instanceof BudgetExceeded) {
        await this.emitExceeded(operation, delta, error.violations)
      }
      throw error
    }
  }

  async remaining(): Promise<BudgetContext['remaining']> {
    return (await this.getContext()).remaining
  }

  async getContext(): Promise<BudgetContext> {
    return this.contextFrom(this.requireLedger(await this.store.read(this.ledgerKey)))
  }

  async getLedgerSnapshot(): Promise<BudgetLedgerSnapshot> {
    return this.requireLedger(await this.store.read(this.ledgerKey))
  }

  private requireLedger(
    current: BudgetLedgerSnapshot | undefined,
  ): BudgetLedgerSnapshot {
    if (!current) throw new Error('Budget ledger has not been initialized')
    assertLedgerBinding(current, this.contextIdentity, this.grant)
    return current
  }

  private normalizeOperation(operation: BudgetOperation): BudgetOperationRecord {
    if (
      operation.actor !== undefined
      && (
        operation.actor.agent_id !== this.contextIdentity.identity.agent_id
        || operation.actor.agent_role !== this.contextIdentity.identity.agent_role
      )
    ) {
      throw new TypeError('Budget operation actor must match BudgetManager identity')
    }
    return normalizeBudgetOperation({
      ...operation,
      actor: operation.actor ?? this.contextIdentity.identity,
    })
  }

  private contextFrom(snapshot: BudgetLedgerSnapshot): BudgetContext {
    const violations = findBudgetViolations({
      grant: this.grant,
      consumed: snapshot.consumed,
      reserved: snapshot.reserved,
      now: this.clock(),
    })
    return createBudgetContext({
      task_id: snapshot.task_id,
      run_id: snapshot.run_id,
      agent_id: snapshot.agent_id,
      agent_role: snapshot.agent_role,
      budget_grant: this.grant,
      consumed: snapshot.consumed,
      reserved: snapshot.reserved,
      remaining: calculateBudgetRemaining(
        this.grant,
        snapshot.consumed,
        snapshot.reserved,
      ),
      active_reservation_ids: snapshot.reservations
        .filter(record => record.state === 'RESERVED')
        .map(record => record.reservation_id)
        .sort(),
      ledger_revision: snapshot.revision,
      accounting_quality: this.accountingQuality,
      deadline_exceeded: violations.some(value => value.dimension === 'deadline'),
      blocked: violations.length > 0,
      violations,
    })
  }

  private async emitFact(
    action: 'RESERVED' | 'COMMITTED' | 'RELEASED' | 'CONSUMED',
    operation: BudgetOperationRecord,
    delta: BudgetUsage,
    snapshot: BudgetLedgerSnapshot,
    reservationIdValue?: string,
    accountingQuality?: BudgetAccountingQuality,
  ): Promise<void> {
    if (!this.trace) return
    try {
      await this.trace.bind(
        this.contextIdentity.identity,
        traceCorrelationFromAgentContext(this.contextIdentity),
      ).append({
        event_type: 'STATE_CHANGED',
        status: 'OBSERVED',
        budget_metadata: {
          action,
          grant_id: this.grant.grant_id,
          operation_id: operation.operation_id,
          ...(reservationIdValue === undefined
            ? {}
            : { reservation_id: reservationIdValue }),
          delta,
          remaining: calculateBudgetRemaining(
            this.grant,
            snapshot.consumed,
            snapshot.reserved,
          ),
          ...(accountingQuality === undefined
            ? {}
            : { accounting_quality: accountingQuality }),
        },
      })
    } catch {
      // Accounting is already durable; optional trace facts stay best effort.
    }
  }

  private async emitExceeded(
    operation: BudgetOperationRecord,
    requested: BudgetUsage,
    violations: readonly BudgetViolation[],
  ): Promise<void> {
    if (!this.trace) return
    try {
      const snapshot = this.requireLedger(await this.store.read(this.ledgerKey))
      await this.trace.bind(
        this.contextIdentity.identity,
        traceCorrelationFromAgentContext(this.contextIdentity),
      ).append({
        event_type: 'STATE_CHANGED',
        status: 'BLOCKED',
        budget_metadata: {
          action: 'EXHAUSTED',
          grant_id: this.grant.grant_id,
          operation_id: operation.operation_id,
          delta: requested,
          remaining: calculateBudgetRemaining(
            this.grant,
            snapshot.consumed,
            snapshot.reserved,
          ),
          violations,
        },
      })
    } catch {
      // The original BudgetExceeded remains authoritative.
    }
  }
}
