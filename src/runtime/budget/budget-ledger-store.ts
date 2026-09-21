import { createHash } from 'node:crypto'

import {
  RUNTIME_BUDGET_SCHEMA_VERSION,
  BUDGET_USAGE_KEYS,
  addBudgetUsage,
  createBudgetUsage,
  isZeroBudgetUsage,
  normalizeBudgetOperation,
  runtimeRoleFromRecord,
  type BudgetAccountingQuality,
  type BudgetOperationRecord,
  type BudgetUsage,
} from './budget-types.js'
import { assertRuntimeIdentifier } from '../identity.js'

export const BUDGET_RESERVATION_STATES = [
  'RESERVED',
  'COMMITTED',
  'RELEASED',
] as const

export type BudgetReservationState =
  (typeof BUDGET_RESERVATION_STATES)[number]

export type BudgetReservationRecord = Readonly<{
  reservation_id: string
  operation: BudgetOperationRecord
  estimate: BudgetUsage
  state: BudgetReservationState
  created_at: string
  updated_at: string
  actual?: BudgetUsage
  accounting_quality?: BudgetAccountingQuality
  release_reason?: string
}>

export type BudgetConsumptionRecord = Readonly<{
  operation: BudgetOperationRecord
  delta: BudgetUsage
  accounting_quality: BudgetAccountingQuality
  consumed_at: string
}>

/**
 * Complete run-scoped accounting state. Storage implementations must replace
 * this record atomically; trace events are deliberately not the source of
 * truth.
 */
export type BudgetLedgerSnapshot = Readonly<{
  schema_version: typeof RUNTIME_BUDGET_SCHEMA_VERSION
  ledger_id: string
  task_id: string
  run_id: string
  session_id: string
  agent_id: string
  agent_role: ReturnType<typeof runtimeRoleFromRecord>
  grant_id: string
  root_grant_id: string
  grant_digest: string
  revision: number
  consumed: BudgetUsage
  reserved: BudgetUsage
  reservations: readonly BudgetReservationRecord[]
  consumptions: readonly BudgetConsumptionRecord[]
  created_at: string
  updated_at: string
}>

export type BudgetLedgerMutation = (
  current: BudgetLedgerSnapshot | undefined,
) => BudgetLedgerSnapshot

/**
 * Persistence seam for a durable implementation. `transact` must serialize
 * mutations for one key and publish the returned snapshot atomically.
 */
export interface BudgetLedgerStore {
  read(key: string): Promise<BudgetLedgerSnapshot | undefined>
  transact(key: string, mutation: BudgetLedgerMutation): Promise<BudgetLedgerSnapshot>
}

type UnknownRecord = Record<string, unknown>

function requireRecord(value: unknown, path: string): UnknownRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`)
  }
  return value as UnknownRecord
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${path} must be a non-empty string`)
  }
  return value
}

function requireIdentifier(value: unknown, path: string): string {
  const identifier = requireString(value, path)
  assertRuntimeIdentifier(path, identifier)
  return identifier
}

function requireTimestamp(value: unknown, path: string): string {
  const timestamp = requireString(value, path)
  if (!Number.isFinite(Date.parse(timestamp))) {
    throw new TypeError(`${path} must be an ISO timestamp`)
  }
  return timestamp
}

function requireSafeInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${path} must be a non-negative safe integer`)
  }
  return value
}

function requireAccountingQuality(
  value: unknown,
  path: string,
): BudgetAccountingQuality {
  if (value !== 'ACTUAL' && value !== 'ESTIMATED') {
    throw new TypeError(`${path} must be ACTUAL or ESTIMATED`)
  }
  return value
}

function parseUsage(value: unknown, path: string): BudgetUsage {
  const record = requireRecord(value, path)
  const keys = Object.keys(record)
  for (const key of BUDGET_USAGE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      throw new TypeError(`${path}.${key} is required`)
    }
  }
  if (keys.some(key => !(BUDGET_USAGE_KEYS as readonly string[]).includes(key))) {
    throw new TypeError(`${path} contains an unsupported accounting dimension`)
  }
  return createBudgetUsage(record as Partial<BudgetUsage>)
}

function parseOperation(value: unknown, path: string): BudgetOperationRecord {
  const record = requireRecord(value, path)
  const agentId = record.agent_id
  const agentRole = record.agent_role
  if ((agentId === undefined) !== (agentRole === undefined)) {
    throw new TypeError(`${path} agent_id and agent_role must be present together`)
  }
  return normalizeBudgetOperation({
    operation_id: requireIdentifier(record.operation_id, `${path}.operation_id`),
    kind: requireString(record.kind, `${path}.kind`) as never,
    ...(agentId === undefined
      ? {}
      : {
          actor: {
            agent_id: requireIdentifier(agentId, `${path}.agent_id`),
            agent_role: runtimeRoleFromRecord(agentRole),
            model_identity: { routing_profile: 'ledger-rehydration' },
            capabilities: [],
          },
        }),
    ...(record.request_id === undefined
      ? {}
      : { request_id: requireIdentifier(record.request_id, `${path}.request_id`) }),
    ...(record.tool_name === undefined
      ? {}
      : { tool_name: requireString(record.tool_name, `${path}.tool_name`) }),
  })
}

function parseReservation(value: unknown, index: number): BudgetReservationRecord {
  const path = `BudgetLedgerSnapshot.reservations[${index}]`
  const record = requireRecord(value, path)
  const state = requireString(record.state, `${path}.state`)
  if (!(BUDGET_RESERVATION_STATES as readonly string[]).includes(state)) {
    throw new TypeError(`${path}.state is invalid`)
  }
  const actual = record.actual === undefined
    ? undefined
    : parseUsage(record.actual, `${path}.actual`)
  const accountingQuality = record.accounting_quality === undefined
    ? undefined
    : requireAccountingQuality(record.accounting_quality, `${path}.accounting_quality`)
  if ((actual === undefined) !== (accountingQuality === undefined)) {
    throw new TypeError(`${path} actual and accounting_quality must be present together`)
  }
  if (state === 'COMMITTED' && actual === undefined) {
    throw new TypeError(`${path} committed reservation requires actual usage`)
  }
  if (state !== 'COMMITTED' && actual !== undefined) {
    throw new TypeError(`${path} only committed reservation may contain actual usage`)
  }
  const releaseReason = record.release_reason === undefined
    ? undefined
    : requireString(record.release_reason, `${path}.release_reason`)
  if (state === 'RELEASED' && releaseReason === undefined) {
    throw new TypeError(`${path} released reservation requires release_reason`)
  }
  if (state !== 'RELEASED' && releaseReason !== undefined) {
    throw new TypeError(`${path} release_reason is valid only for RELEASED`)
  }
  const estimate = parseUsage(record.estimate, `${path}.estimate`)
  if (isZeroBudgetUsage(estimate)) {
    throw new TypeError(`${path}.estimate must not be empty`)
  }
  return Object.freeze({
    reservation_id: requireIdentifier(record.reservation_id, `${path}.reservation_id`),
    operation: parseOperation(record.operation, `${path}.operation`),
    estimate,
    state: state as BudgetReservationState,
    created_at: requireTimestamp(record.created_at, `${path}.created_at`),
    updated_at: requireTimestamp(record.updated_at, `${path}.updated_at`),
    ...(actual === undefined ? {} : { actual }),
    ...(accountingQuality === undefined ? {} : { accounting_quality: accountingQuality }),
    ...(releaseReason === undefined ? {} : { release_reason: releaseReason }),
  })
}

function parseConsumption(value: unknown, index: number): BudgetConsumptionRecord {
  const path = `BudgetLedgerSnapshot.consumptions[${index}]`
  const record = requireRecord(value, path)
  const delta = parseUsage(record.delta, `${path}.delta`)
  if (isZeroBudgetUsage(delta)) {
    throw new TypeError(`${path}.delta must not be empty`)
  }
  return Object.freeze({
    operation: parseOperation(record.operation, `${path}.operation`),
    delta,
    accounting_quality: requireAccountingQuality(
      record.accounting_quality,
      `${path}.accounting_quality`,
    ),
    consumed_at: requireTimestamp(record.consumed_at, `${path}.consumed_at`),
  })
}

function usageEqual(left: BudgetUsage, right: BudgetUsage): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function parseBudgetLedgerSnapshot(value: unknown): BudgetLedgerSnapshot {
  const record = requireRecord(value, 'BudgetLedgerSnapshot')
  if (record.schema_version !== RUNTIME_BUDGET_SCHEMA_VERSION) {
    throw new TypeError('BudgetLedgerSnapshot.schema_version is unsupported')
  }
  if (!Array.isArray(record.reservations) || !Array.isArray(record.consumptions)) {
    throw new TypeError('BudgetLedgerSnapshot records must be arrays')
  }
  const reservations = Object.freeze(record.reservations.map(parseReservation))
  const consumptions = Object.freeze(record.consumptions.map(parseConsumption))
  const consumed = parseUsage(record.consumed, 'BudgetLedgerSnapshot.consumed')
  const reserved = parseUsage(record.reserved, 'BudgetLedgerSnapshot.reserved')

  const operationIds = [
    ...reservations.map(entry => entry.operation.operation_id),
    ...consumptions.map(entry => entry.operation.operation_id),
  ]
  if (new Set(operationIds).size !== operationIds.length) {
    throw new TypeError('BudgetLedgerSnapshot operation_id values must be unique')
  }
  const reservationIds = reservations.map(entry => entry.reservation_id)
  if (new Set(reservationIds).size !== reservationIds.length) {
    throw new TypeError('BudgetLedgerSnapshot reservation_id values must be unique')
  }

  const derivedReserved = reservations
    .filter(entry => entry.state === 'RESERVED')
    .reduce((total, entry) => addBudgetUsage(total, entry.estimate), createBudgetUsage())
  const derivedConsumed = [
    ...reservations
      .filter(entry => entry.state === 'COMMITTED')
      .map(entry => entry.actual ?? createBudgetUsage()),
    ...consumptions.map(entry => entry.delta),
  ].reduce((total, usage) => addBudgetUsage(total, usage), createBudgetUsage())
  if (!usageEqual(reserved, derivedReserved) || !usageEqual(consumed, derivedConsumed)) {
    throw new TypeError('BudgetLedgerSnapshot aggregates do not match its records')
  }

  const revision = requireSafeInteger(record.revision, 'BudgetLedgerSnapshot.revision')
  const derivedRevision = consumptions.length + reservations.reduce(
    (total, entry) => total + (entry.state === 'RESERVED' ? 1 : 2),
    0,
  )
  if (revision !== derivedRevision) {
    throw new TypeError('BudgetLedgerSnapshot revision does not match its records')
  }

  const grantDigest = requireString(
    record.grant_digest,
    'BudgetLedgerSnapshot.grant_digest',
  )
  if (!/^[a-f0-9]{64}$/.test(grantDigest)) {
    throw new TypeError('BudgetLedgerSnapshot.grant_digest must be SHA-256')
  }

  return Object.freeze({
    schema_version: RUNTIME_BUDGET_SCHEMA_VERSION,
    ledger_id: requireIdentifier(record.ledger_id, 'BudgetLedgerSnapshot.ledger_id'),
    task_id: requireIdentifier(record.task_id, 'BudgetLedgerSnapshot.task_id'),
    run_id: requireIdentifier(record.run_id, 'BudgetLedgerSnapshot.run_id'),
    session_id: requireIdentifier(record.session_id, 'BudgetLedgerSnapshot.session_id'),
    agent_id: requireIdentifier(record.agent_id, 'BudgetLedgerSnapshot.agent_id'),
    agent_role: runtimeRoleFromRecord(record.agent_role),
    grant_id: requireIdentifier(record.grant_id, 'BudgetLedgerSnapshot.grant_id'),
    root_grant_id: requireIdentifier(
      record.root_grant_id,
      'BudgetLedgerSnapshot.root_grant_id',
    ),
    grant_digest: grantDigest,
    revision,
    consumed,
    reserved,
    reservations,
    consumptions,
    created_at: requireTimestamp(record.created_at, 'BudgetLedgerSnapshot.created_at'),
    updated_at: requireTimestamp(record.updated_at, 'BudgetLedgerSnapshot.updated_at'),
  })
}

export function serializeBudgetLedgerSnapshot(snapshot: BudgetLedgerSnapshot): string {
  return JSON.stringify(parseBudgetLedgerSnapshot(snapshot))
}

export function deserializeBudgetLedgerSnapshot(serialized: string): BudgetLedgerSnapshot {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `BudgetLedgerSnapshot is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return parseBudgetLedgerSnapshot(value)
}

export function createBudgetLedgerId(input: {
  task_id: string
  run_id: string
  grant_id: string
}): string {
  assertRuntimeIdentifier('task_id', input.task_id)
  assertRuntimeIdentifier('run_id', input.run_id)
  assertRuntimeIdentifier('grant_id', input.grant_id)
  const digest = createHash('sha256')
    .update(JSON.stringify([
      'minicode-runtime-budget-ledger/v1',
      input.task_id,
      input.run_id,
      input.grant_id,
    ]))
    .digest('hex')
  return `budget-ledger-${digest.slice(0, 32)}`
}

/**
 * Atomic single-process reference store. It can be rehydrated/exported for
 * restart tests; production crash durability belongs to a future adapter that
 * implements the same transaction contract.
 */
export class InMemoryBudgetLedgerStore implements BudgetLedgerStore {
  private readonly records = new Map<string, BudgetLedgerSnapshot>()
  private readonly queues = new Map<string, Promise<void>>()

  constructor(initial: Readonly<Record<string, unknown>> = {}) {
    for (const [key, snapshot] of Object.entries(initial)) {
      this.records.set(key, parseBudgetLedgerSnapshot(snapshot))
    }
  }

  async read(key: string): Promise<BudgetLedgerSnapshot | undefined> {
    await (this.queues.get(key) ?? Promise.resolve())
    return this.records.get(key)
  }

  transact(
    key: string,
    mutation: BudgetLedgerMutation,
  ): Promise<BudgetLedgerSnapshot> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    let resolveQueue: () => void = () => {}
    const queue = new Promise<void>(resolve => {
      resolveQueue = resolve
    })
    const tail = previous.then(() => queue)
    this.queues.set(key, tail)

    return previous.then(() => {
      const next = parseBudgetLedgerSnapshot(mutation(this.records.get(key)))
      this.records.set(key, next)
      return next
    }).finally(() => {
      resolveQueue()
      if (this.queues.get(key) === tail) this.queues.delete(key)
    })
  }

  async export(): Promise<Readonly<Record<string, BudgetLedgerSnapshot>>> {
    await Promise.all(this.queues.values())
    return Object.freeze(Object.fromEntries(
      [...this.records.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, snapshot]) => [key, parseBudgetLedgerSnapshot(snapshot)]),
    ))
  }
}

export function hasBudgetUsage(value: BudgetUsage): boolean {
  return !isZeroBudgetUsage(value)
}
