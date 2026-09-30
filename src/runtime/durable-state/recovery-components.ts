import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { sha256Canonical } from '../../integration/supervisor-contract-v1/semantics.js'
import {
  parseStableSnapshot,
  type SnapshotContract,
} from '../execution-domain/recovery.js'
import { createExecutionAttempt } from '../execution-attempt.js'
import {
  addBudgetUsage,
  createBudgetUsage,
  isZeroBudgetUsage,
  subtractBudgetUsage,
  type BudgetUsage,
} from '../budget/budget-types.js'
import {
  parseBudgetLedgerSnapshot,
  type BudgetLedgerSnapshot,
  type BudgetLedgerStore,
} from '../budget/budget-ledger-store.js'
import {
  atomicReplace,
  isIoCode,
  withWriterGate,
} from './local-io.js'
import {
  DurableStateError,
  type DurableReference,
  type DurableWorkflowState,
} from './state.js'
import {
  DurableWorkflowStateStore,
  type LeaseToken,
} from './workflow-state-store.js'
import {
  contextReference,
  contextProjectionReference,
  ContextProjectionError,
  DurableContextProjectionStore,
  validateRecoveryProjection,
  type ContextProjectionRecord,
  type ContextProjectionValidation,
} from '../context/context-projection.js'

export const DURABLE_SNAPSHOT_SCHEMA_VERSION = 1 as const
export const TRACE_SEGMENT_SCHEMA_VERSION = 1 as const
export const RECOVERY_COMPONENT_SCHEMA_VERSION = 1 as const

export const SNAPSHOT_TRUST_STATES = [
  'STABLE_VALID',
  'ORPHAN',
  'CORRUPT',
  'STALE',
  'MISSING',
  'UNSUPPORTED_VERSION',
] as const
export type SnapshotTrustState = (typeof SNAPSHOT_TRUST_STATES)[number]

export const BUDGET_TRUST_STATES = [
  'CLEAN',
  'RESERVATION_SAFE_TO_RELEASE',
  'USAGE_COMMITTED',
  'USAGE_AMBIGUOUS',
  'LEDGER_CORRUPT',
  'LEDGER_GENERATION_CONFLICT',
] as const
export type BudgetTrustState = (typeof BUDGET_TRUST_STATES)[number]

export const TRACE_TRUST_STATES = [
  'CONTINUOUS',
  'DEGRADED_WITH_GAP',
  'MISSING_SEGMENT',
  'CORRUPT_SINK',
] as const
export type TraceTrustState = (typeof TRACE_TRUST_STATES)[number]

export const BUDGET_RECOVERY_RESULTS = [
  'CLEAN',
  'RELEASED_UNSENT',
  'COMMITTED_ACTUAL',
  'COMMITTED_CONSERVATIVE',
  'AMBIGUOUS_HOLD',
  'MANUAL_RECONCILIATION_REQUIRED',
] as const
export type BudgetRecoveryResultState = (typeof BUDGET_RECOVERY_RESULTS)[number]

export const PROVIDER_DISPATCH_STATES = [
  'RESERVED_NOT_DISPATCHED',
  'DISPATCH_INTENT_RECORDED',
  'DISPATCH_STATUS_AMBIGUOUS',
  'COMMITTED_ACTUAL',
  'COMMITTED_CONSERVATIVE',
  'RELEASED_UNSENT',
] as const
export type ProviderDispatchState = (typeof PROVIDER_DISPATCH_STATES)[number]

export const RECOVERY_READINESS_STATES = [
  'READY',
  'SNAPSHOT_INVALID',
  'BUDGET_AMBIGUOUS',
  'TRACE_DEGRADED',
  'CONTEXT_PROJECTION_MISSING',
  'CONTEXT_PROJECTION_STALE',
  'CONTEXT_DIGEST_MISMATCH',
  'CONTEXT_POLICY_VIOLATION',
  'CONTEXT_SOURCE_UNAVAILABLE',
  'CONTEXT_DEGRADED',
  'STATE_CORRUPT',
  'LEASE_CONFLICT',
  'WORKSPACE_RECOVERY_REQUIRED',
] as const
export type RecoveryReadinessState = (typeof RECOVERY_READINESS_STATES)[number]

export class RecoveryComponentError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message)
    this.name = 'RecoveryComponentError'
  }
}

type JsonObject = Record<string, unknown>

function object(value: unknown, code: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RecoveryComponentError(code)
  }
  return value as JsonObject
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new RecoveryComponentError('RECOVERY_COMPONENT_INVALID', `${field} is invalid`)
  }
  return value
}

function digest(value: unknown, field: string): string {
  const result = nonEmpty(value, field)
  if (!/^[a-f0-9]{64}$/.test(result)) {
    throw new RecoveryComponentError('RECOVERY_COMPONENT_INVALID', `${field} is not a digest`)
  }
  return result
}

function safeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new RecoveryComponentError('RECOVERY_COMPONENT_INVALID', `${field} is invalid`)
  }
  return value as number
}

function now(): string { return new Date().toISOString() }

function recordPath(directory: string, prefix: string, id: string): string {
  return path.join(directory, `${prefix}-${sha256Canonical(id)}.json`)
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (isIoCode(error, 'ENOENT')) return false
    throw error
  }
}

async function readJson(file: string, missingCode: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch (error) {
    if (isIoCode(error, 'ENOENT')) throw new RecoveryComponentError(missingCode)
    if (error instanceof RecoveryComponentError) throw error
    throw new RecoveryComponentError('RECOVERY_COMPONENT_CORRUPT')
  }
}

function componentReference(
  ref: string,
  componentDigest: string | null,
  generation?: number,
): DurableReference {
  return Object.freeze({
    ref,
    digest: componentDigest,
    ...(generation === undefined ? {} : { generation }),
    durability: 'DURABLE' as const,
  })
}

export type DurableSnapshotRecord = Readonly<{
  schema_version: typeof DURABLE_SNAPSHOT_SCHEMA_VERSION
  snapshot_id: string
  workflow_id: string
  task_id: string
  run_id: string
  handoff_id: string
  handoff_revision: number
  execution_domain_id: string
  execution_attempt_id: string
  checkpoint_id: string
  checkpoint_decision_id: string
  created_from_state_generation: number
  created_logical_sequence: number
  contract: SnapshotContract
  artifact_lineage_head_ref: string | null
  workspace_state_ref: string
  budget_state_ref: string
  trace_cursor_ref: string
  context_projection_ref: string
  permission_scope_ref: string
  resource_scope_ref: string | null
  status: 'STABLE_VALID'
  snapshot_digest: string
}>

type DurableSnapshotCore = Omit<DurableSnapshotRecord, 'snapshot_digest'>

export type CreateDurableSnapshotInput = Readonly<{
  snapshot: SnapshotContract
  workflow_id: string
  task_id: string
  run_id: string
  execution_attempt_id: string
  created_from_state_generation: number
  created_logical_sequence: number
  artifact_lineage_head_ref?: string | null
  context_projection_ref?: string
  permission_scope_ref?: string
  resource_scope_ref?: string | null
}>

function snapshotCore(input: CreateDurableSnapshotInput): DurableSnapshotCore {
  const snapshot = parseStableSnapshot(input.snapshot)
  if (snapshot.snapshot_kind !== 'APPROVED_CHECKPOINT' || snapshot.source_decision_id === undefined) {
    throw new RecoveryComponentError('SNAPSHOT_APPROVAL_REQUIRED')
  }
  const taskId = nonEmpty(input.task_id, 'task_id')
  const runId = nonEmpty(input.run_id, 'run_id')
  if (snapshot.handoff_id.length === 0 || snapshot.execution_domain_id.length === 0) {
    throw new RecoveryComponentError('SNAPSHOT_IDENTITY_INVALID')
  }
  const core: DurableSnapshotCore = {
    schema_version: DURABLE_SNAPSHOT_SCHEMA_VERSION,
    snapshot_id: snapshot.snapshot_id,
    workflow_id: nonEmpty(input.workflow_id, 'workflow_id'),
    task_id: taskId,
    run_id: runId,
    handoff_id: snapshot.handoff_id,
    handoff_revision: snapshot.handoff_revision,
    execution_domain_id: snapshot.execution_domain_id,
    execution_attempt_id: nonEmpty(input.execution_attempt_id, 'execution_attempt_id'),
    checkpoint_id: snapshot.checkpoint_id,
    checkpoint_decision_id: snapshot.source_decision_id,
    created_from_state_generation: safeInteger(
      input.created_from_state_generation,
      'created_from_state_generation',
    ),
    created_logical_sequence: safeInteger(
      input.created_logical_sequence,
      'created_logical_sequence',
    ),
    contract: snapshot,
    artifact_lineage_head_ref: input.artifact_lineage_head_ref ?? null,
    workspace_state_ref: snapshot.workspace_state_ref,
    budget_state_ref: snapshot.budget_state_ref,
    trace_cursor_ref: `trace-cursor-${snapshot.trace_position}`,
    context_projection_ref: input.context_projection_ref ?? snapshot.context_state_ref,
    permission_scope_ref: input.permission_scope_ref ?? snapshot.permission_state_ref,
    resource_scope_ref: input.resource_scope_ref ?? null,
    status: 'STABLE_VALID',
  }
  return core
}

export function createDurableSnapshotRecord(
  input: CreateDurableSnapshotInput,
): DurableSnapshotRecord {
  const core = snapshotCore(input)
  return Object.freeze({
    ...core,
    snapshot_digest: sha256Canonical(core),
  })
}

export function parseDurableSnapshotRecord(value: unknown): DurableSnapshotRecord {
  const record = object(value, 'SNAPSHOT_CORRUPT')
  if (record.schema_version !== DURABLE_SNAPSHOT_SCHEMA_VERSION) {
    throw new RecoveryComponentError('SNAPSHOT_UNSUPPORTED_VERSION')
  }
  const contract = parseStableSnapshot(record.contract)
  const core = snapshotCore({
    snapshot: contract,
    workflow_id: nonEmpty(record.workflow_id, 'workflow_id'),
    task_id: nonEmpty(record.task_id, 'task_id'),
    run_id: nonEmpty(record.run_id, 'run_id'),
    execution_attempt_id: nonEmpty(record.execution_attempt_id, 'execution_attempt_id'),
    created_from_state_generation: safeInteger(record.created_from_state_generation, 'created_from_state_generation'),
    created_logical_sequence: safeInteger(record.created_logical_sequence, 'created_logical_sequence'),
    artifact_lineage_head_ref: record.artifact_lineage_head_ref as string | null | undefined,
    context_projection_ref: nonEmpty(record.context_projection_ref, 'context_projection_ref'),
    permission_scope_ref: nonEmpty(record.permission_scope_ref, 'permission_scope_ref'),
    resource_scope_ref: record.resource_scope_ref === null
      ? null
      : nonEmpty(record.resource_scope_ref, 'resource_scope_ref'),
  })
  if (record.snapshot_id !== core.snapshot_id
    || record.handoff_id !== core.handoff_id
    || record.handoff_revision !== core.handoff_revision
    || record.execution_domain_id !== core.execution_domain_id
    || record.execution_attempt_id !== core.execution_attempt_id
    || record.checkpoint_id !== core.checkpoint_id
    || record.checkpoint_decision_id !== core.checkpoint_decision_id
    || record.status !== 'STABLE_VALID'
    || record.snapshot_digest !== sha256Canonical(core)) {
    throw new RecoveryComponentError('SNAPSHOT_DIGEST_MISMATCH')
  }
  return Object.freeze({ ...core, snapshot_digest: digest(record.snapshot_digest, 'snapshot_digest') })
}

export type SnapshotStoreWriteResult = Readonly<{
  kind: 'ADMITTED' | 'DUPLICATE'
  record: DurableSnapshotRecord
}>

export class DurableSnapshotStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = path.join(directory, 'snapshots')
  }

  async write(record: DurableSnapshotRecord): Promise<SnapshotStoreWriteResult> {
    const normalized = parseDurableSnapshotRecord(record)
    const file = recordPath(this.directory, 'snapshot', normalized.snapshot_id)
    return withWriterGate(this.directory, async () => {
      if (await exists(file)) {
        const existing = await this.readFile(file)
        if (existing.snapshot_digest !== normalized.snapshot_digest) {
          throw new RecoveryComponentError('SNAPSHOT_IMMUTABILITY_CONFLICT')
        }
        return Object.freeze({ kind: 'DUPLICATE' as const, record: existing })
      }
      await mkdir(this.directory, { recursive: true })
      await atomicReplace(file, `${JSON.stringify(normalized)}\n`)
      return Object.freeze({ kind: 'ADMITTED' as const, record: normalized })
    })
  }

  async read(snapshotId: string): Promise<DurableSnapshotRecord> {
    const file = recordPath(this.directory, 'snapshot', nonEmpty(snapshotId, 'snapshot_id'))
    try {
      return await this.readFile(file)
    } catch (error) {
      if (error instanceof RecoveryComponentError) throw error
      throw new RecoveryComponentError('SNAPSHOT_CORRUPT')
    }
  }

  async list(): Promise<readonly DurableSnapshotRecord[]> {
    let names: string[]
    try { names = await readdir(this.directory) } catch (error) {
      if (isIoCode(error, 'ENOENT')) return []
      throw new RecoveryComponentError('SNAPSHOT_CORRUPT')
    }
    const records: DurableSnapshotRecord[] = []
    for (const name of names.filter(item => item.startsWith('snapshot-') && item.endsWith('.json'))) {
      records.push(await this.readFile(path.join(this.directory, name)))
    }
    return Object.freeze(records)
  }

  async classify(
    reference: DurableReference | null,
    authoritativeGeneration: number,
  ): Promise<{ trust: SnapshotTrustState, record?: DurableSnapshotRecord }> {
    if (reference === null) return Object.freeze({ trust: 'MISSING' as const })
    try {
      const record = await this.read(reference.ref)
      if (reference.digest !== record.snapshot_digest) {
        return Object.freeze({ trust: 'CORRUPT' as const })
      }
      if (record.created_from_state_generation > authoritativeGeneration) {
        return Object.freeze({ trust: 'STALE' as const })
      }
      return Object.freeze({ trust: 'STABLE_VALID' as const, record })
    } catch (error) {
      const code = error instanceof RecoveryComponentError ? error.code : 'SNAPSHOT_CORRUPT'
      if (code === 'SNAPSHOT_NOT_FOUND') return Object.freeze({ trust: 'MISSING' as const })
      if (code === 'SNAPSHOT_UNSUPPORTED_VERSION') return Object.freeze({ trust: 'UNSUPPORTED_VERSION' as const })
      return Object.freeze({ trust: 'CORRUPT' as const })
    }
  }

  async isOrphan(record: DurableSnapshotRecord, authoritative: DurableReference | null): Promise<boolean> {
    return authoritative?.ref !== record.snapshot_id || authoritative.digest !== record.snapshot_digest
  }

  private async readFile(file: string): Promise<DurableSnapshotRecord> {
    try {
      return parseDurableSnapshotRecord(await readJson(file, 'SNAPSHOT_NOT_FOUND'))
    } catch (error) {
      if (error instanceof RecoveryComponentError) throw error
      throw new RecoveryComponentError('SNAPSHOT_CORRUPT')
    }
  }
}

export type ProviderDispatchRecoveryRecord = Readonly<{
  schema_version: typeof RECOVERY_COMPONENT_SCHEMA_VERSION
  request_id: string
  operation_id: string
  reservation_id: string
  ledger_id: string
  task_id: string
  run_id: string
  execution_attempt_id: string
  retry_index: number
  estimate: BudgetUsage
  usage: BudgetUsage | null
  state: ProviderDispatchState
  dispatch_confirmation: 'NOT_SENT' | 'SENT' | 'UNKNOWN'
  workflow_provider_attempt_count: number
  attempt_provider_attempt_count: number
  max_provider_attempts: number
  reason_code: string | null
  updated_at: string
  record_digest: string
}>

type ProviderDispatchCore = Omit<ProviderDispatchRecoveryRecord, 'record_digest'>

function parseDispatchRecord(value: unknown): ProviderDispatchRecoveryRecord {
  const record = object(value, 'BUDGET_LEDGER_CORRUPT')
  if (record.schema_version !== RECOVERY_COMPONENT_SCHEMA_VERSION) {
    throw new RecoveryComponentError('BUDGET_LEDGER_CORRUPT')
  }
  const estimate = createBudgetUsage(record.estimate as Partial<BudgetUsage>)
  const usage = record.usage === null ? null : createBudgetUsage(record.usage as Partial<BudgetUsage>)
  const core: ProviderDispatchCore = {
    schema_version: RECOVERY_COMPONENT_SCHEMA_VERSION,
    request_id: nonEmpty(record.request_id, 'request_id'),
    operation_id: nonEmpty(record.operation_id, 'operation_id'),
    reservation_id: nonEmpty(record.reservation_id, 'reservation_id'),
    ledger_id: nonEmpty(record.ledger_id, 'ledger_id'),
    task_id: nonEmpty(record.task_id, 'task_id'),
    run_id: nonEmpty(record.run_id, 'run_id'),
    execution_attempt_id: nonEmpty(record.execution_attempt_id, 'execution_attempt_id'),
    retry_index: safeInteger(record.retry_index, 'retry_index'),
    estimate,
    usage,
    state: record.state as ProviderDispatchState,
    dispatch_confirmation: record.dispatch_confirmation as ProviderDispatchRecoveryRecord['dispatch_confirmation'],
    workflow_provider_attempt_count: safeInteger(record.workflow_provider_attempt_count, 'workflow_provider_attempt_count'),
    attempt_provider_attempt_count: safeInteger(record.attempt_provider_attempt_count, 'attempt_provider_attempt_count'),
    max_provider_attempts: safeInteger(record.max_provider_attempts, 'max_provider_attempts'),
    reason_code: record.reason_code === null ? null : nonEmpty(record.reason_code, 'reason_code'),
    updated_at: nonEmpty(record.updated_at, 'updated_at'),
  }
  if (!(PROVIDER_DISPATCH_STATES as readonly string[]).includes(core.state)) {
    throw new RecoveryComponentError('BUDGET_LEDGER_CORRUPT')
  }
  if (!['NOT_SENT', 'SENT', 'UNKNOWN'].includes(core.dispatch_confirmation)) {
    throw new RecoveryComponentError('BUDGET_LEDGER_CORRUPT')
  }
  const recordDigest = digest(record.record_digest, 'record_digest')
  if (recordDigest !== sha256Canonical(core)) {
    throw new RecoveryComponentError('BUDGET_LEDGER_CORRUPT')
  }
  return Object.freeze({ ...core, record_digest: recordDigest })
}

function dispatchRecord(input: Omit<ProviderDispatchCore, 'record_digest'>): ProviderDispatchRecoveryRecord {
  const core: ProviderDispatchCore = {
    ...input,
    estimate: createBudgetUsage(input.estimate),
    usage: input.usage === null ? null : createBudgetUsage(input.usage),
  }
  return Object.freeze({ ...core, record_digest: sha256Canonical(core) })
}

export type ProviderDispatchAdmissionInput = Readonly<{
  request_id: string
  operation_id: string
  reservation_id: string
  ledger_id: string
  task_id: string
  run_id: string
  execution_attempt_id: string
  retry_index: number
  estimate: BudgetUsage
  max_provider_attempts: number
  now?: string
}>

export class DurableProviderDispatchStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = path.join(directory, 'provider-dispatch')
  }

  async admit(input: ProviderDispatchAdmissionInput): Promise<ProviderDispatchRecoveryRecord> {
    return withWriterGate(this.directory, async () => {
      const existing = await this.readOptional(input.request_id)
      if (existing !== undefined) return existing
      const records = await this.listUnderGate()
      const workflowCount = records
        .filter(record => record.task_id === input.task_id && record.run_id === input.run_id)
        .reduce((max, record) => Math.max(max, record.workflow_provider_attempt_count), 0) + 1
      if (workflowCount > input.max_provider_attempts) {
        throw new RecoveryComponentError('BUDGET_PROVIDER_ATTEMPT_LIMIT')
      }
      const attemptCount = records
        .filter(record => record.execution_attempt_id === input.execution_attempt_id)
        .reduce((max, record) => Math.max(max, record.attempt_provider_attempt_count), 0) + 1
      const record = dispatchRecord({
        schema_version: RECOVERY_COMPONENT_SCHEMA_VERSION,
        request_id: nonEmpty(input.request_id, 'request_id'),
        operation_id: nonEmpty(input.operation_id, 'operation_id'),
        reservation_id: nonEmpty(input.reservation_id, 'reservation_id'),
        ledger_id: nonEmpty(input.ledger_id, 'ledger_id'),
        task_id: nonEmpty(input.task_id, 'task_id'),
        run_id: nonEmpty(input.run_id, 'run_id'),
        execution_attempt_id: nonEmpty(input.execution_attempt_id, 'execution_attempt_id'),
        retry_index: safeInteger(input.retry_index, 'retry_index'),
        estimate: input.estimate,
        usage: null,
        state: 'RESERVED_NOT_DISPATCHED',
        dispatch_confirmation: 'NOT_SENT',
        workflow_provider_attempt_count: workflowCount,
        attempt_provider_attempt_count: attemptCount,
        max_provider_attempts: safeInteger(input.max_provider_attempts, 'max_provider_attempts'),
        reason_code: null,
        updated_at: input.now ?? now(),
      })
      await mkdir(this.directory, { recursive: true })
      await atomicReplace(recordPath(this.directory, 'dispatch', record.request_id), `${JSON.stringify(record)}\n`)
      return record
    })
  }

  async read(requestId: string): Promise<ProviderDispatchRecoveryRecord> {
    const result = await this.readOptional(requestId)
    if (result === undefined) throw new RecoveryComponentError('DISPATCH_RECORD_NOT_FOUND')
    return result
  }

  async list(): Promise<readonly ProviderDispatchRecoveryRecord[]> {
    return this.listUnderGate()
  }

  async markIntent(requestId: string): Promise<ProviderDispatchRecoveryRecord> {
    return this.transition(requestId, current => ({
      ...current,
      state: 'DISPATCH_INTENT_RECORDED',
      dispatch_confirmation: 'UNKNOWN',
      reason_code: 'DISPATCH_INTENT_RECORDED',
      updated_at: now(),
    }))
  }

  async markSent(requestId: string): Promise<ProviderDispatchRecoveryRecord> {
    return this.transition(requestId, current => ({
      ...current,
      state: 'DISPATCH_INTENT_RECORDED',
      dispatch_confirmation: 'SENT',
      reason_code: 'DISPATCH_CONFIRMED',
      updated_at: now(),
    }))
  }

  async markUsage(requestId: string, usage: BudgetUsage): Promise<ProviderDispatchRecoveryRecord> {
    return this.transition(requestId, current => ({
      ...current,
      state: 'DISPATCH_INTENT_RECORDED',
      dispatch_confirmation: 'SENT',
      usage,
      reason_code: 'USAGE_RECORDED',
      updated_at: now(),
    }))
  }

  async reconcile(
    requestId: string,
    ledgerStore: BudgetLedgerStore,
    ledgerKey: string,
  ): Promise<BudgetRecoveryResult> {
    return withWriterGate(this.directory, async () => {
      const record = await this.read(requestId)
      const ledger = await ledgerStore.read(ledgerKey)
      if (ledger === undefined) throw new RecoveryComponentError('BUDGET_LEDGER_NOT_FOUND')
      const reservation = ledger.reservations.find(item => item.reservation_id === record.reservation_id)
      if (reservation === undefined) throw new RecoveryComponentError('BUDGET_RESERVATION_NOT_FOUND')
      if (record.state === 'RELEASED_UNSENT' || reservation.state === 'RELEASED') {
        return this.result(record, 'RELEASED_UNSENT', ledger.revision, 'RESERVATION_RELEASED')
      }
      if (record.state === 'COMMITTED_ACTUAL' || record.state === 'COMMITTED_CONSERVATIVE') {
        const resultState = record.state
        if (reservation.state !== 'COMMITTED') {
          await this.commitLedger(ledgerStore, ledgerKey, record, record.usage ?? record.estimate,
            resultState === 'COMMITTED_ACTUAL' ? 'ACTUAL' : 'ESTIMATED')
        }
        const nextLedger = await ledgerStore.read(ledgerKey)
        return this.result(record, resultState, nextLedger?.revision ?? ledger.revision, 'IDEMPOTENT_RECONCILIATION')
      }
      if (record.state === 'RESERVED_NOT_DISPATCHED' && record.dispatch_confirmation === 'NOT_SENT') {
        await this.releaseLedger(ledgerStore, ledgerKey, record)
        const next = await this.transitionUnderGate(record.request_id, current => ({
          ...current,
          state: 'RELEASED_UNSENT',
          reason_code: 'PROVIDER_NOT_DISPATCHED',
          updated_at: now(),
        }))
        const nextLedger = await ledgerStore.read(ledgerKey)
        return this.result(next, 'RELEASED_UNSENT', nextLedger?.revision ?? ledger.revision, 'PROVIDER_NOT_DISPATCHED')
      }
      if (record.dispatch_confirmation === 'SENT' && record.usage !== null) {
        await this.commitLedger(ledgerStore, ledgerKey, record, record.usage, 'ACTUAL')
        const next = await this.transitionUnderGate(record.request_id, current => ({
          ...current,
          state: 'COMMITTED_ACTUAL',
          updated_at: now(),
        }))
        const nextLedger = await ledgerStore.read(ledgerKey)
        return this.result(next, 'COMMITTED_ACTUAL', nextLedger?.revision ?? ledger.revision, 'USAGE_RECONCILED')
      }
      if (record.dispatch_confirmation === 'SENT') {
        await this.commitLedger(ledgerStore, ledgerKey, record, record.estimate, 'ESTIMATED')
        const next = await this.transitionUnderGate(record.request_id, current => ({
          ...current,
          state: 'COMMITTED_CONSERVATIVE',
          updated_at: now(),
        }))
        const nextLedger = await ledgerStore.read(ledgerKey)
        return this.result(next, 'COMMITTED_CONSERVATIVE', nextLedger?.revision ?? ledger.revision, 'USAGE_UNKNOWN')
      }
      return this.result(record, 'AMBIGUOUS_HOLD', ledger.revision, 'DISPATCH_STATUS_UNKNOWN')
    })
  }

  private async transition(
    requestId: string,
    update: (record: ProviderDispatchRecoveryRecord) => ProviderDispatchCore,
  ): Promise<ProviderDispatchRecoveryRecord> {
    return withWriterGate(this.directory, () => this.transitionUnderGate(requestId, update))
  }

  private async transitionUnderGate(
    requestId: string,
    update: (record: ProviderDispatchRecoveryRecord) => ProviderDispatchCore,
  ): Promise<ProviderDispatchRecoveryRecord> {
    const current = await this.read(requestId)
    const updated = update(current)
    const { record_digest: _ignored, ...withoutDigest } = updated as ProviderDispatchCore & { record_digest?: string }
    const next = dispatchRecord(withoutDigest)
    if (next.request_id !== current.request_id || next.workflow_provider_attempt_count !== current.workflow_provider_attempt_count) {
      throw new RecoveryComponentError('BUDGET_DISPATCH_IDENTITY_CONFLICT')
    }
    await atomicReplace(recordPath(this.directory, 'dispatch', requestId), `${JSON.stringify(next)}\n`)
    return next
  }

  private async readOptional(requestId: string): Promise<ProviderDispatchRecoveryRecord | undefined> {
    const file = recordPath(this.directory, 'dispatch', nonEmpty(requestId, 'request_id'))
    try { return parseDispatchRecord(await readJson(file, 'DISPATCH_RECORD_NOT_FOUND')) }
    catch (error) {
      if (error instanceof RecoveryComponentError && error.code === 'DISPATCH_RECORD_NOT_FOUND') return undefined
      throw error
    }
  }

  private async listUnderGate(): Promise<readonly ProviderDispatchRecoveryRecord[]> {
    let names: string[]
    try { names = await readdir(this.directory) } catch (error) {
      if (isIoCode(error, 'ENOENT')) return []
      throw new RecoveryComponentError('BUDGET_LEDGER_CORRUPT')
    }
    const records: ProviderDispatchRecoveryRecord[] = []
    for (const name of names.filter(item => item.startsWith('dispatch-') && item.endsWith('.json'))) {
      records.push(parseDispatchRecord(await readJson(path.join(this.directory, name), 'DISPATCH_RECORD_NOT_FOUND')))
    }
    return Object.freeze(records)
  }

  private async releaseLedger(
    ledgerStore: BudgetLedgerStore,
    ledgerKey: string,
    record: ProviderDispatchRecoveryRecord,
  ): Promise<void> {
    await ledgerStore.transact(ledgerKey, current => {
      if (current === undefined) throw new RecoveryComponentError('BUDGET_LEDGER_NOT_FOUND')
      const reservation = current.reservations.find(item => item.reservation_id === record.reservation_id)
      if (reservation === undefined) throw new RecoveryComponentError('BUDGET_RESERVATION_NOT_FOUND')
      if (reservation.state === 'RELEASED') return current
      if (reservation.state === 'COMMITTED') throw new RecoveryComponentError('BUDGET_RECONCILIATION_CONFLICT')
      const replacement = {
        ...reservation,
        state: 'RELEASED' as const,
        release_reason: 'PROVIDER_NOT_DISPATCHED',
        updated_at: now(),
      }
      return parseBudgetLedgerSnapshot({
        ...current,
        revision: current.revision + 1,
        reserved: subtractBudgetUsage(current.reserved, reservation.estimate),
        reservations: current.reservations.map(item => item.reservation_id === replacement.reservation_id ? replacement : item),
        updated_at: now(),
      })
    })
  }

  private async commitLedger(
    ledgerStore: BudgetLedgerStore,
    ledgerKey: string,
    record: ProviderDispatchRecoveryRecord,
    usage: BudgetUsage,
    quality: 'ACTUAL' | 'ESTIMATED',
  ): Promise<void> {
    if (isZeroBudgetUsage(usage)) throw new RecoveryComponentError('BUDGET_USAGE_INVALID')
    await ledgerStore.transact(ledgerKey, current => {
      if (current === undefined) throw new RecoveryComponentError('BUDGET_LEDGER_NOT_FOUND')
      const reservation = current.reservations.find(item => item.reservation_id === record.reservation_id)
      if (reservation === undefined) throw new RecoveryComponentError('BUDGET_RESERVATION_NOT_FOUND')
      if (reservation.state === 'COMMITTED') {
        if (JSON.stringify(reservation.actual) !== JSON.stringify(usage)
          || reservation.accounting_quality !== quality) {
          throw new RecoveryComponentError('BUDGET_RECONCILIATION_CONFLICT')
        }
        return current
      }
      if (reservation.state === 'RELEASED') throw new RecoveryComponentError('BUDGET_RECONCILIATION_CONFLICT')
      const replacement = {
        ...reservation,
        state: 'COMMITTED' as const,
        actual: usage,
        accounting_quality: quality,
        updated_at: now(),
      }
      return parseBudgetLedgerSnapshot({
        ...current,
        revision: current.revision + 1,
        consumed: addBudgetUsage(current.consumed, usage),
        reserved: subtractBudgetUsage(current.reserved, reservation.estimate),
        reservations: current.reservations.map(item => item.reservation_id === replacement.reservation_id ? replacement : item),
        updated_at: now(),
      })
    })
  }

  private result(
    record: ProviderDispatchRecoveryRecord,
    state: BudgetRecoveryResultState,
    generation: number,
    reason_code: string,
  ): BudgetRecoveryResult {
    return Object.freeze({
      state,
      request_id: record.request_id,
      reservation_id: record.reservation_id,
      source_attempt_id: record.execution_attempt_id,
      ledger_id: record.ledger_id,
      ledger_generation: generation,
      reason_code,
      provider_admission_allowed: state === 'CLEAN' || state === 'RELEASED_UNSENT'
        || state === 'COMMITTED_ACTUAL' || state === 'COMMITTED_CONSERVATIVE',
    })
  }
}

export type BudgetRecoveryResult = Readonly<{
  state: BudgetRecoveryResultState
  request_id: string
  reservation_id: string
  source_attempt_id: string
  ledger_id: string
  ledger_generation: number
  reason_code: string
  provider_admission_allowed: boolean
}>

type BudgetLedgerEnvelope = Readonly<{
  schema_version: typeof RECOVERY_COMPONENT_SCHEMA_VERSION
  ledger: BudgetLedgerSnapshot
  ledger_digest: string
}>

function parseBudgetEnvelope(value: unknown): BudgetLedgerEnvelope {
  const record = object(value, 'BUDGET_LEDGER_CORRUPT')
  if (record.schema_version !== RECOVERY_COMPONENT_SCHEMA_VERSION) {
    throw new RecoveryComponentError('BUDGET_LEDGER_CORRUPT')
  }
  const ledger = parseBudgetLedgerSnapshot(record.ledger)
  const ledgerDigest = digest(record.ledger_digest, 'ledger_digest')
  if (ledgerDigest !== sha256Canonical(ledger)) {
    throw new RecoveryComponentError('BUDGET_LEDGER_DIGEST_MISMATCH')
  }
  return Object.freeze({ schema_version: RECOVERY_COMPONENT_SCHEMA_VERSION, ledger, ledger_digest: ledgerDigest })
}

export function budgetLedgerDigest(ledger: BudgetLedgerSnapshot): string {
  return sha256Canonical(parseBudgetLedgerSnapshot(ledger))
}

export class DurableBudgetLedgerStore implements BudgetLedgerStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = path.join(directory, 'budget-ledgers')
  }

  async read(key: string): Promise<BudgetLedgerSnapshot | undefined> {
    const file = recordPath(this.directory, 'ledger', nonEmpty(key, 'ledger_key'))
    try {
      const envelope = parseBudgetEnvelope(await readJson(file, 'BUDGET_LEDGER_NOT_FOUND'))
      return envelope.ledger
    } catch (error) {
      if (error instanceof RecoveryComponentError && error.code === 'BUDGET_LEDGER_NOT_FOUND') return undefined
      throw error
    }
  }

  async readReference(reference: DurableReference): Promise<{
    ledger: BudgetLedgerSnapshot
    digest: string
    generation: number
  }> {
    const ledger = await this.read(reference.ref)
    if (ledger === undefined) throw new RecoveryComponentError('BUDGET_LEDGER_NOT_FOUND')
    const ledgerDigest = budgetLedgerDigest(ledger)
    if (reference.digest !== ledgerDigest || (reference.generation !== undefined && reference.generation !== ledger.revision)) {
      throw new RecoveryComponentError('BUDGET_LEDGER_GENERATION_CONFLICT')
    }
    return Object.freeze({ ledger, digest: ledgerDigest, generation: ledger.revision })
  }

  async transact(key: string, mutation: (current: BudgetLedgerSnapshot | undefined) => BudgetLedgerSnapshot): Promise<BudgetLedgerSnapshot> {
    return withWriterGate(this.directory, async () => {
      const current = await this.read(key)
      const next = parseBudgetLedgerSnapshot(mutation(current))
      const envelope: BudgetLedgerEnvelope = Object.freeze({
        schema_version: RECOVERY_COMPONENT_SCHEMA_VERSION,
        ledger: next,
        ledger_digest: budgetLedgerDigest(next),
      })
      await mkdir(this.directory, { recursive: true })
      await atomicReplace(recordPath(this.directory, 'ledger', key), `${JSON.stringify(envelope)}\n`)
      return next
    })
  }
}

export type TraceSegmentRecord = Readonly<{
  schema_version: typeof TRACE_SEGMENT_SCHEMA_VERSION
  trace_segment_id: string
  task_id: string
  run_id: string
  session_id: string
  execution_attempt_id: string
  previous_trace_segment_ref: string | null
  recovery_from_attempt_id: string | null
  recovery_snapshot_ref: string | null
  first_local_sequence: number
  last_local_sequence: number
  sink_ref: string | null
  status: 'CONTINUOUS' | 'DEGRADED_WITH_GAP'
  segment_digest: string
}>

type TraceSegmentCore = Omit<TraceSegmentRecord, 'segment_digest'>

export type CreateTraceSegmentInput = Readonly<{
  trace_segment_id?: string
  task_id: string
  run_id: string
  session_id: string
  execution_attempt_id: string
  previous_trace_segment_ref?: string | null
  recovery_from_attempt_id?: string | null
  recovery_snapshot_ref?: string | null
  first_local_sequence?: number
  last_local_sequence?: number
  sink_ref?: string | null
  status?: TraceSegmentRecord['status']
}>

export function createTraceSegmentRecord(input: CreateTraceSegmentInput): TraceSegmentRecord {
  const first = safeInteger(input.first_local_sequence ?? 1, 'first_local_sequence')
  const last = safeInteger(input.last_local_sequence ?? first, 'last_local_sequence')
  if (last < first) throw new RecoveryComponentError('TRACE_SEGMENT_INVALID')
  const core: TraceSegmentCore = {
    schema_version: TRACE_SEGMENT_SCHEMA_VERSION,
    trace_segment_id: input.trace_segment_id ?? `trace-segment-${randomUUID()}`,
    task_id: nonEmpty(input.task_id, 'task_id'),
    run_id: nonEmpty(input.run_id, 'run_id'),
    session_id: nonEmpty(input.session_id, 'session_id'),
    execution_attempt_id: nonEmpty(input.execution_attempt_id, 'execution_attempt_id'),
    previous_trace_segment_ref: input.previous_trace_segment_ref ?? null,
    recovery_from_attempt_id: input.recovery_from_attempt_id ?? null,
    recovery_snapshot_ref: input.recovery_snapshot_ref ?? null,
    first_local_sequence: first,
    last_local_sequence: last,
    sink_ref: input.sink_ref ?? null,
    status: input.status ?? 'CONTINUOUS',
  }
  if (core.recovery_from_attempt_id === null && core.recovery_snapshot_ref !== null) {
    throw new RecoveryComponentError('TRACE_SEGMENT_INVALID')
  }
  return Object.freeze({ ...core, segment_digest: sha256Canonical(core) })
}

export function parseTraceSegmentRecord(value: unknown): TraceSegmentRecord {
  const record = object(value, 'TRACE_SEGMENT_CORRUPT')
  const core = createTraceSegmentRecord({
    trace_segment_id: nonEmpty(record.trace_segment_id, 'trace_segment_id'),
    task_id: nonEmpty(record.task_id, 'task_id'),
    run_id: nonEmpty(record.run_id, 'run_id'),
    session_id: nonEmpty(record.session_id, 'session_id'),
    execution_attempt_id: nonEmpty(record.execution_attempt_id, 'execution_attempt_id'),
    previous_trace_segment_ref: record.previous_trace_segment_ref as string | null,
    recovery_from_attempt_id: record.recovery_from_attempt_id as string | null,
    recovery_snapshot_ref: record.recovery_snapshot_ref as string | null,
    first_local_sequence: safeInteger(record.first_local_sequence, 'first_local_sequence'),
    last_local_sequence: safeInteger(record.last_local_sequence, 'last_local_sequence'),
    sink_ref: record.sink_ref as string | null,
    status: record.status as TraceSegmentRecord['status'],
  })
  if (record.schema_version !== TRACE_SEGMENT_SCHEMA_VERSION || record.segment_digest !== core.segment_digest) {
    throw new RecoveryComponentError('TRACE_SEGMENT_DIGEST_MISMATCH')
  }
  return core
}

export class DurableTraceSegmentStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = path.join(directory, 'trace-segments')
  }

  async write(record: TraceSegmentRecord): Promise<TraceSegmentRecord> {
    const normalized = parseTraceSegmentRecord(record)
    const file = recordPath(this.directory, 'segment', normalized.trace_segment_id)
    return withWriterGate(this.directory, async () => {
      if (await exists(file)) {
        const existing = parseTraceSegmentRecord(await readJson(file, 'TRACE_SEGMENT_NOT_FOUND'))
        if (existing.segment_digest !== normalized.segment_digest) {
          throw new RecoveryComponentError('TRACE_SEGMENT_IMMUTABILITY_CONFLICT')
        }
        return existing
      }
      await mkdir(this.directory, { recursive: true })
      await atomicReplace(file, `${JSON.stringify(normalized)}\n`)
      return normalized
    })
  }

  async read(segmentId: string): Promise<TraceSegmentRecord> {
    try {
      return parseTraceSegmentRecord(await readJson(
        recordPath(this.directory, 'segment', nonEmpty(segmentId, 'trace_segment_id')),
        'TRACE_SEGMENT_NOT_FOUND',
      ))
    } catch (error) {
      if (error instanceof RecoveryComponentError) throw error
      throw new RecoveryComponentError('TRACE_SEGMENT_CORRUPT')
    }
  }
}

export function snapshotReference(record: DurableSnapshotRecord): DurableReference {
  return componentReference(record.snapshot_id, record.snapshot_digest, record.created_from_state_generation)
}

export function budgetReference(ledger: BudgetLedgerSnapshot): DurableReference {
  return componentReference(ledger.ledger_id, budgetLedgerDigest(ledger), ledger.revision)
}

export function traceReference(record: TraceSegmentRecord): NonNullable<DurableWorkflowState['trace_ref']> {
  return Object.freeze({
    run_id: record.run_id,
    session_id: record.session_id,
    last_logical_sequence: record.last_local_sequence,
    execution_attempt_id: record.execution_attempt_id,
    sink_ref: record.sink_ref,
    segment_id: record.trace_segment_id,
    segment_digest: record.segment_digest,
    segment_local_sequence: record.last_local_sequence,
    previous_segment_ref: record.previous_trace_segment_ref,
    recovery_from_attempt_id: record.recovery_from_attempt_id,
    recovery_snapshot_ref: record.recovery_snapshot_ref === null
      ? null
      : componentReference(record.recovery_snapshot_ref, null),
  })
}

export type RecoveryComponentRefs = Readonly<{
  snapshot: DurableReference
  budget: DurableReference
  trace: NonNullable<DurableWorkflowState['trace_ref']>
  context_projection?: DurableReference
}>

export async function commitRecoverySet(input: Readonly<{
  workflowStore: DurableWorkflowStateStore
  lease: LeaseToken
  expectedGeneration: number
  snapshotStore: DurableSnapshotStore
  snapshot: DurableSnapshotRecord
  budgetStore: DurableBudgetLedgerStore
  budgetKey: string
  traceStore: DurableTraceSegmentStore
  traceSegment: TraceSegmentRecord
  contextProjectionStore?: DurableContextProjectionStore
  contextProjection?: ContextProjectionRecord
}>): Promise<{ state: DurableWorkflowState, refs: RecoveryComponentRefs }> {
  const snapshotResult = await input.snapshotStore.write(input.snapshot)
  const snapshot = snapshotResult.record
  const budget = await input.budgetStore.read(input.budgetKey)
  if (budget === undefined) throw new RecoveryComponentError('BUDGET_LEDGER_NOT_FOUND')
  const trace = await input.traceStore.write(input.traceSegment)
  const projection = input.contextProjection === undefined
    ? null
    : input.contextProjectionStore === undefined
      ? (() => { throw new RecoveryComponentError('CONTEXT_PROJECTION_STORE_REQUIRED') })()
      : (await input.contextProjectionStore.writeProjection(input.contextProjection)).record
  const current = await input.workflowStore.load()
  if (current.state_generation !== input.expectedGeneration
    || snapshot.task_id !== current.workflow.task_id
    || snapshot.run_id !== current.workflow.run_id
    || snapshot.handoff_id !== current.current_handoff_ref.handoff_id
    || snapshot.handoff_revision !== current.current_handoff_ref.handoff_revision
    || snapshot.execution_domain_id !== current.current_execution_domain_ref.execution_domain_id
    || !current.execution_attempts.some(attempt => attempt.execution_attempt_id === snapshot.execution_attempt_id)
    || budget.task_id !== current.workflow.task_id
    || budget.run_id !== current.workflow.run_id
    || trace.task_id !== current.workflow.task_id
    || trace.run_id !== current.workflow.run_id
    || !current.execution_attempts.some(attempt => attempt.execution_attempt_id === trace.execution_attempt_id)
    || (projection !== null && (projection.task_id !== current.workflow.task_id
      || projection.handoff_id !== current.current_handoff_ref.handoff_id
      || projection.handoff_revision !== current.current_handoff_ref.handoff_revision
      || projection.handoff_digest !== current.current_handoff_ref.contract_digest))) {
    throw new RecoveryComponentError('RECOVERY_COMPONENT_IDENTITY_MISMATCH')
  }
  if (snapshot.created_from_state_generation !== input.expectedGeneration) {
    throw new RecoveryComponentError('SNAPSHOT_GENERATION_CONFLICT')
  }
  if (projection !== null) {
    const expectedSnapshot = snapshotReference(snapshot)
    if (projection.snapshot_ref === null
      || projection.snapshot_ref.ref !== expectedSnapshot.ref
      || projection.snapshot_ref.digest !== expectedSnapshot.digest) {
      throw new RecoveryComponentError('CONTEXT_PROJECTION_STALE')
    }
  }
  const refs: RecoveryComponentRefs = Object.freeze({
    snapshot: snapshotReference(snapshot),
    budget: budgetReference(budget),
    trace: traceReference(trace),
    ...(projection === null ? {} : { context_projection: contextProjectionReference(projection) }),
  })
  const state = await input.workflowStore.update(input.lease, input.expectedGeneration, current => ({
    ...current,
    state_generation: current.state_generation + 1,
    logical_sequence: current.logical_sequence + 1,
    latest_stable_snapshot_ref: refs.snapshot,
    budget_state_ref: refs.budget,
    budget_recovery_ref: current.budget_recovery_ref ?? null,
    trace_ref: refs.trace,
    ...(projection === null ? {} : {
      context_ref: {
        context_id: projection.target_identity.context_id,
        owner_id: projection.target_identity.owner_id,
        projection_ref: refs.context_projection!,
        context_kind: projection.target_identity.context_kind,
        version: projection.target_identity.version,
        context_digest: projection.target_identity.digest,
      },
    }),
  }))
  return Object.freeze({ state, refs })
}

export type RecoveryReadinessResult = Readonly<{
  status: RecoveryReadinessState
  blocking: boolean
  snapshot_trust: SnapshotTrustState
  budget_trust: BudgetTrustState
  trace_trust: TraceTrustState
  context_trust: ContextProjectionValidation['trust']
  source_manifest_generation: number
  source_attempt_id: string | null
  recovery_snapshot: DurableSnapshotRecord | null
  budget_recovery_result: BudgetRecoveryResult | null
  trace_continuation: TraceSegmentRecord | null
  context_projection: ContextProjectionRecord | null
  reason_codes: readonly string[]
}>

export async function evaluateRecoveryReadiness(input: Readonly<{
  state: DurableWorkflowState
  snapshotStore: DurableSnapshotStore
  budgetStore: DurableBudgetLedgerStore
  traceStore: DurableTraceSegmentStore
  budgetRecoveryResult?: BudgetRecoveryResult | null
  requireWorkspaceRecovery?: boolean
  contextProjectionStore?: DurableContextProjectionStore
  requireContextProjection?: boolean
}>): Promise<RecoveryReadinessResult> {
  const state = input.state
  const snapshotResult = await input.snapshotStore.classify(
    state.latest_stable_snapshot_ref,
    state.state_generation,
  )
  let budgetTrust: BudgetTrustState = 'CLEAN'
  let budgetLedger: BudgetLedgerSnapshot | null = null
  const budgetRef = state.budget_state_ref
  if (budgetRef === null) {
    budgetTrust = 'USAGE_AMBIGUOUS'
  } else {
    try {
      budgetLedger = (await input.budgetStore.readReference(budgetRef)).ledger
    } catch (error) {
      budgetTrust = error instanceof RecoveryComponentError && error.code === 'BUDGET_LEDGER_GENERATION_CONFLICT'
        ? 'LEDGER_GENERATION_CONFLICT'
        : 'LEDGER_CORRUPT'
    }
  }
  let traceTrust: TraceTrustState = 'DEGRADED_WITH_GAP'
  let traceSegment: TraceSegmentRecord | null = null
  if (state.trace_ref?.segment_id !== undefined && state.trace_ref.segment_id !== null) {
    try {
      traceSegment = await input.traceStore.read(state.trace_ref.segment_id)
      traceTrust = traceSegment.segment_digest === state.trace_ref.segment_digest
        ? (traceSegment.status === 'DEGRADED_WITH_GAP' ? 'DEGRADED_WITH_GAP' : 'CONTINUOUS')
        : 'CORRUPT_SINK'
    } catch (error) {
      traceTrust = error instanceof RecoveryComponentError && error.code === 'TRACE_SEGMENT_NOT_FOUND'
        ? 'MISSING_SEGMENT'
        : 'CORRUPT_SINK'
    }
  }
  const projectionRef = state.context_ref?.projection_ref ?? null
  const contextRequired = input.requireContextProjection === true || projectionRef !== null
  let contextTrust: ContextProjectionValidation['trust'] = 'VALID'
  let contextProjection: ContextProjectionRecord | null = null
  let contextValidation: ContextProjectionValidation | null = null
  if (projectionRef === null) {
    if (input.requireContextProjection === true) contextTrust = 'MISSING'
  } else if (input.contextProjectionStore === undefined) {
    contextTrust = 'SOURCE_UNAVAILABLE'
  } else {
    try {
      const loaded = await input.contextProjectionStore.readProjection(projectionRef.ref)
      if (projectionRef.digest !== loaded.projection_digest) {
        contextTrust = 'DIGEST_MISMATCH'
      } else if (state.context_ref !== null
        && (state.context_ref.context_id !== loaded.target_identity.context_id
          || (state.context_ref.context_digest !== undefined
            && state.context_ref.context_digest !== loaded.target_identity.digest))) {
        contextTrust = 'DIGEST_MISMATCH'
      } else {
        const availableSourceRefs = []
        for (const source of loaded.source_context_refs) {
          try {
            const sourceRecord = await input.contextProjectionStore.readSharedContext(source.context_id, source.version)
            availableSourceRefs.push(contextReference(sourceRecord.identity))
          } catch {
            // The validator below records the missing source as a blocking condition.
          }
        }
        contextValidation = validateRecoveryProjection({
          projection: loaded,
          state,
          snapshotRef: state.latest_stable_snapshot_ref,
          availableSourceRefs,
        })
        contextTrust = contextValidation.trust
        contextProjection = loaded
      }
    } catch (error) {
      contextTrust = error instanceof ContextProjectionError && error.code === 'CONTEXT_PROJECTION_MISSING'
        ? 'MISSING'
        : error instanceof ContextProjectionError && error.code === 'CONTEXT_UNSUPPORTED_VERSION'
          ? 'SOURCE_UNAVAILABLE'
          : error instanceof ContextProjectionError && error.code === 'CONTEXT_DIGEST_MISMATCH'
            ? 'DIGEST_MISMATCH'
            : 'SOURCE_UNAVAILABLE'
    }
  }
  const reasons: string[] = []
  let identityMismatch = false
  if (snapshotResult.trust !== 'STABLE_VALID') reasons.push(`SNAPSHOT_${snapshotResult.trust}`)
  if (budgetTrust !== 'CLEAN') reasons.push(`BUDGET_${budgetTrust}`)
  if (traceTrust !== 'CONTINUOUS') reasons.push(`TRACE_${traceTrust}`)
  if (contextRequired && contextTrust !== 'VALID') reasons.push(`CONTEXT_${contextTrust}`)
  if (contextValidation !== null) reasons.push(...contextValidation.reason_codes)
  if (input.budgetRecoveryResult !== undefined && input.budgetRecoveryResult !== null
    && !input.budgetRecoveryResult.provider_admission_allowed) {
    reasons.push(`BUDGET_RECOVERY_${input.budgetRecoveryResult.state}`)
  }
  if (snapshotResult.record !== undefined) {
    const record = snapshotResult.record
    const attemptKnown = state.execution_attempts.some(
      attempt => attempt.execution_attempt_id === record.execution_attempt_id,
    )
    if (record.task_id !== state.workflow.task_id
      || record.run_id !== state.workflow.run_id
      || record.handoff_id !== state.current_handoff_ref.handoff_id
      || record.handoff_revision !== state.current_handoff_ref.handoff_revision
      || record.execution_domain_id !== state.current_execution_domain_ref.execution_domain_id
      || !attemptKnown) {
      reasons.push('SNAPSHOT_WORKFLOW_IDENTITY_MISMATCH')
      identityMismatch = true
    }
  }
  if (budgetLedger !== null && (budgetLedger.task_id !== state.workflow.task_id || budgetLedger.run_id !== state.workflow.run_id)) {
    reasons.push('BUDGET_WORKFLOW_IDENTITY_MISMATCH')
    budgetTrust = 'LEDGER_CORRUPT'
    identityMismatch = true
  }
  if (traceSegment !== null && (traceSegment.task_id !== state.workflow.task_id
    || traceSegment.run_id !== state.workflow.run_id
    || !state.execution_attempts.some(attempt => attempt.execution_attempt_id === traceSegment.execution_attempt_id))) {
    reasons.push('TRACE_WORKFLOW_IDENTITY_MISMATCH')
    identityMismatch = true
  }
  const budgetUnsafe = input.budgetRecoveryResult !== undefined && input.budgetRecoveryResult !== null
    && !input.budgetRecoveryResult.provider_admission_allowed
  const contextBlocking = contextRequired && (
    contextTrust === 'MISSING'
    || contextTrust === 'STALE'
    || contextTrust === 'DIGEST_MISMATCH'
    || contextTrust === 'POLICY_VIOLATION'
    || contextTrust === 'SOURCE_UNAVAILABLE'
    || contextValidation?.blocking === true
  )
  const hardBlock = snapshotResult.trust !== 'STABLE_VALID'
    || budgetTrust !== 'CLEAN'
    || identityMismatch
    || budgetUnsafe
    || contextBlocking
  const status: RecoveryReadinessState = hardBlock
    ? (snapshotResult.trust !== 'STABLE_VALID' ? 'SNAPSHOT_INVALID'
      : budgetTrust !== 'CLEAN' ? 'BUDGET_AMBIGUOUS'
        : budgetUnsafe ? 'BUDGET_AMBIGUOUS'
          : contextTrust === 'MISSING' ? 'CONTEXT_PROJECTION_MISSING'
            : contextTrust === 'STALE' ? 'CONTEXT_PROJECTION_STALE'
              : contextTrust === 'DIGEST_MISMATCH' ? 'CONTEXT_DIGEST_MISMATCH'
                : contextTrust === 'POLICY_VIOLATION' ? 'CONTEXT_POLICY_VIOLATION'
                  : contextTrust === 'SOURCE_UNAVAILABLE' ? 'CONTEXT_SOURCE_UNAVAILABLE'
                    : 'STATE_CORRUPT')
    : input.requireWorkspaceRecovery === true
      ? 'WORKSPACE_RECOVERY_REQUIRED'
      : contextTrust === 'DEGRADED' ? 'CONTEXT_DEGRADED'
        : traceTrust !== 'CONTINUOUS' ? 'TRACE_DEGRADED' : 'READY'
  const blocking = hardBlock || status === 'WORKSPACE_RECOVERY_REQUIRED'
  return Object.freeze({
    status,
    blocking,
    snapshot_trust: snapshotResult.trust,
    budget_trust: budgetTrust,
    trace_trust: traceTrust,
    context_trust: contextTrust,
    source_manifest_generation: state.state_generation,
    source_attempt_id: state.active_attempt_id,
    recovery_snapshot: snapshotResult.record ?? null,
    budget_recovery_result: input.budgetRecoveryResult ?? null,
    trace_continuation: traceSegment,
    context_projection: contextProjection,
    reason_codes: Object.freeze(reasons),
  })
}

export async function recoverInterruptedAttempt(input: Readonly<{
  workflowStore: DurableWorkflowStateStore
  snapshotStore: DurableSnapshotStore
  budgetStore: DurableBudgetLedgerStore
  dispatchStore: DurableProviderDispatchStore
  traceStore: DurableTraceSegmentStore
  takeover?: boolean
  requireWorkspaceRecovery?: boolean
  contextProjectionStore?: DurableContextProjectionStore
  requireContextProjection?: boolean
}>): Promise<Readonly<{
  readiness: RecoveryReadinessResult
  state: DurableWorkflowState
  lease: LeaseToken
  resumed_attempt_id: string | null
}>> {
  const lease = await input.workflowStore.acquireLease({ takeover: input.takeover === true })
  let state = await input.workflowStore.load()
  const activeAttempt = state.active_attempt_id
  if (activeAttempt === null) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
  const unresolved = (await input.dispatchStore.list()).filter(record => (
    record.execution_attempt_id === activeAttempt
    && !['COMMITTED_ACTUAL', 'COMMITTED_CONSERVATIVE', 'RELEASED_UNSENT'].includes(record.state)
  ))
  let budgetResult: BudgetRecoveryResult | null = null
  let budgetRecoveryRef: DurableReference | null = state.budget_recovery_ref ?? null
  if (unresolved.length > 0) {
    if (unresolved.length > 1) {
      budgetResult = Object.freeze({
        state: 'MANUAL_RECONCILIATION_REQUIRED',
        request_id: unresolved[0]!.request_id,
        reservation_id: unresolved[0]!.reservation_id,
        source_attempt_id: activeAttempt,
        ledger_id: unresolved[0]!.ledger_id,
        ledger_generation: 0,
        reason_code: 'MULTIPLE_UNRESOLVED_DISPATCHES',
        provider_admission_allowed: false,
      })
    } else {
      const request = unresolved[0]!
      budgetResult = await input.dispatchStore.reconcile(request.request_id, input.budgetStore, request.ledger_id)
    }
  }
  if (budgetResult !== null && budgetResult.provider_admission_allowed) {
    const dispatchRecord = await input.dispatchStore.read(budgetResult.request_id)
    const reconciledLedger = await input.budgetStore.read(budgetResult.ledger_id)
    if (reconciledLedger === undefined) throw new RecoveryComponentError('BUDGET_LEDGER_NOT_FOUND')
    budgetRecoveryRef = componentReference(
      dispatchRecord.request_id,
      dispatchRecord.record_digest,
      dispatchRecord.workflow_provider_attempt_count,
    )
    state = await input.workflowStore.update(lease, state.state_generation, current => ({
      ...current,
      state_generation: current.state_generation + 1,
      logical_sequence: current.logical_sequence + 1,
      budget_state_ref: budgetReference(reconciledLedger),
      budget_recovery_ref: budgetRecoveryRef,
    }))
  }
  const readiness = await evaluateRecoveryReadiness({
    state,
    snapshotStore: input.snapshotStore,
    budgetStore: input.budgetStore,
    traceStore: input.traceStore,
    budgetRecoveryResult: budgetResult,
    requireWorkspaceRecovery: input.requireWorkspaceRecovery,
    contextProjectionStore: input.contextProjectionStore,
    requireContextProjection: input.requireContextProjection,
  })
  if (readiness.blocking) {
    return Object.freeze({ readiness, state, lease, resumed_attempt_id: null })
  }
  state = await input.workflowStore.transitionAttempt(lease, state.state_generation, activeAttempt, 'INTERRUPTED')
  const source = state.execution_attempts.find(attempt => attempt.execution_attempt_id === activeAttempt)
  if (source === undefined) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
  const traceSegment = readiness.trace_continuation
  const nextAttempt = createExecutionAttempt({
    execution_domain_id: source.execution_domain_id,
    task_id: source.task_id,
    run_id: source.run_id,
    handoff_id: source.handoff_id,
    handoff_revision: source.handoff_revision,
    parent_attempt_id: source.execution_attempt_id,
    recovery_from_attempt_id: source.execution_attempt_id,
    attempt_index: state.execution_attempts.length + 1,
    started_logical_sequence: state.logical_sequence + 1,
  })
  const nextSegment = await input.traceStore.write(createTraceSegmentRecord({
    task_id: state.workflow.task_id,
    run_id: state.workflow.run_id,
    session_id: traceSegment?.session_id ?? 'recovery-session',
    execution_attempt_id: nextAttempt.execution_attempt_id,
    previous_trace_segment_ref: traceSegment?.trace_segment_id ?? null,
    recovery_from_attempt_id: activeAttempt,
    recovery_snapshot_ref: readiness.recovery_snapshot?.snapshot_id ?? null,
    first_local_sequence: 1,
    last_local_sequence: 1,
    status: traceSegment?.status === 'DEGRADED_WITH_GAP' ? 'DEGRADED_WITH_GAP' : 'CONTINUOUS',
  }))
  const withAttempt = await input.workflowStore.commit(lease, state.state_generation, {
    ...state,
    state_generation: state.state_generation + 1,
    logical_sequence: state.logical_sequence + 1,
    execution_attempts: [...state.execution_attempts, nextAttempt],
    active_attempt_id: nextAttempt.execution_attempt_id,
  })
  const finalState = await input.workflowStore.update(lease, withAttempt.state_generation, current => ({
    ...current,
    state_generation: current.state_generation + 1,
    logical_sequence: current.logical_sequence + 1,
    trace_ref: traceReference(nextSegment),
    budget_recovery_ref: budgetRecoveryRef,
  }))
  return Object.freeze({
    readiness,
    state: finalState,
    lease,
    resumed_attempt_id: nextAttempt.execution_attempt_id,
  })
}
