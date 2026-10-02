import { randomUUID } from 'node:crypto'
import { open, mkdir, readFile, readdir, rename, unlink } from 'node:fs/promises'
import process from 'node:process'
import path from 'node:path'
import { z } from 'zod'

import { sha256Canonical } from '../../integration/supervisor-contract-v1/semantics.js'
import {
  atomicReplace,
  isIoCode,
  withWriterGate,
  type WriterGateRecoveryAuthority,
} from './local-io.js'
import type { DurableWorkflowStateStore, LeaseToken } from './workflow-state-store.js'

export const PROCESS_LIFECYCLE_SCHEMA_VERSION = 1 as const

export const PROCESS_LIFECYCLE_STATES = [
  'STARTING',
  'ACTIVE',
  'QUIESCING',
  'STOPPED_CLEAN',
  'STARTUP_FAILED',
] as const
export type ProcessLifecycleState = (typeof PROCESS_LIFECYCLE_STATES)[number]

export const PROCESS_STARTUP_RESULTS = [
  'NORMAL_START',
  'RECOVERY_START',
  'UNCLEAN_TERMINATION_DETECTED',
  'STARTUP_BLOCKED_LEASE_CONFLICT',
  'STARTUP_BLOCKED_STATE_CORRUPT',
  'STARTUP_BLOCKED_RECOVERY_REQUIRED',
  'STARTUP_FAILED',
] as const
export type ProcessStartupResult = (typeof PROCESS_STARTUP_RESULTS)[number]

export const GRACEFUL_SHUTDOWN_RESULTS = [
  'CLEAN',
  'CLEAN_WITH_RECOVERY_REQUIRED',
  'SHUTDOWN_TIMEOUT',
  'PERSISTENCE_FAILED',
  'SIDE_EFFECT_AMBIGUOUS',
  'LEASE_RELEASE_FAILED',
  'FORCED_TERMINATION_REQUIRED',
] as const
export type GracefulShutdownResultState = (typeof GRACEFUL_SHUTDOWN_RESULTS)[number]

export const SHUTDOWN_SOURCES = [
  'SIGINT',
  'SIGTERM',
  'SIGBREAK',
  'CLI',
  'INTERNAL',
  'FATAL',
] as const
export type ShutdownSource = (typeof SHUTDOWN_SOURCES)[number]

export const RUNTIME_ADMISSION_STATES = ['CLOSED', 'OPEN', 'QUIESCING'] as const
export type RuntimeAdmissionState = (typeof RUNTIME_ADMISSION_STATES)[number]

export class ProcessLifecycleError extends Error {
  constructor(readonly code: string, message = code) {
    super(message)
    this.name = 'ProcessLifecycleError'
  }
}

function now(): string {
  return new Date().toISOString()
}

function text(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProcessLifecycleError('PROCESS_RECORD_INVALID', field)
  }
  return value
}

function positiveInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new ProcessLifecycleError('PROCESS_RECORD_INVALID', field)
  }
  return value as number
}

function freezeRecord<T extends Record<string, unknown>>(value: T): Readonly<T> {
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) Object.freeze(child)
    else if (child !== null && typeof child === 'object') Object.freeze(child)
  }
  return Object.freeze(value)
}

const IdentitySchema = z.object({
  process_instance_id: z.string().uuid(),
  process_epoch: z.number().int().positive(),
  host_scope_id: z.string().min(1).max(256),
  pid: z.number().int().positive().nullable(),
  started_at: z.string().min(1).max(64),
  runtime_version: z.string().min(1).max(256),
  previous_process_instance_id: z.string().uuid().nullable(),
  owner_token_ref: z.string().uuid(),
  identity_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type ProcessInstanceIdentity = Readonly<z.infer<typeof IdentitySchema>>

function identityCore(input: Omit<ProcessInstanceIdentity, 'identity_digest'>): Omit<ProcessInstanceIdentity, 'identity_digest'> {
  return {
    process_instance_id: input.process_instance_id,
    process_epoch: input.process_epoch,
    host_scope_id: input.host_scope_id,
    pid: input.pid,
    started_at: input.started_at,
    runtime_version: input.runtime_version,
    previous_process_instance_id: input.previous_process_instance_id,
    owner_token_ref: input.owner_token_ref,
  }
}

export function createProcessInstanceIdentity(input: Readonly<{
  process_epoch: number
  host_scope_id: string
  runtime_version: string
  previous_process_instance_id?: string | null
  pid?: number | null
  started_at?: string
  process_instance_id?: string
  owner_token_ref?: string
}>): ProcessInstanceIdentity {
  const core = identityCore({
    process_instance_id: input.process_instance_id ?? randomUUID(),
    process_epoch: positiveInteger(input.process_epoch, 'process_epoch'),
    host_scope_id: text(input.host_scope_id, 'host_scope_id', 256),
    pid: input.pid === undefined ? (typeof process.pid === 'number' ? process.pid : null) : input.pid,
    started_at: input.started_at ?? now(),
    runtime_version: text(input.runtime_version, 'runtime_version', 256),
    previous_process_instance_id: input.previous_process_instance_id ?? null,
    owner_token_ref: input.owner_token_ref ?? randomUUID(),
  })
  const parsed = IdentitySchema.safeParse({ ...core, identity_digest: sha256Canonical(core) })
  if (!parsed.success) throw new ProcessLifecycleError('PROCESS_RECORD_INVALID')
  return freezeRecord(parsed.data)
}

export function parseProcessInstanceIdentity(value: unknown): ProcessInstanceIdentity {
  const parsed = IdentitySchema.safeParse(value)
  if (!parsed.success) throw new ProcessLifecycleError('PROCESS_RECORD_CORRUPT')
  const expected = sha256Canonical(identityCore(parsed.data))
  if (expected !== parsed.data.identity_digest) {
    throw new ProcessLifecycleError('PROCESS_DIGEST_MISMATCH')
  }
  return freezeRecord(parsed.data)
}

const RecordSchema = z.object({
  schema_version: z.literal(PROCESS_LIFECYCLE_SCHEMA_VERSION),
  revision: z.number().int().positive(),
  identity: IdentitySchema,
  state: z.enum(PROCESS_LIFECYCLE_STATES),
  started_at: z.string().min(1).max(64),
  active_since: z.string().min(1).max(64).nullable(),
  quiescing_since: z.string().min(1).max(64).nullable(),
  clean_stopped_at: z.string().min(1).max(64).nullable(),
  shutdown_reason: z.string().min(1).max(512).nullable(),
  shutdown_request_id: z.string().uuid().nullable(),
  shutdown_source: z.enum(SHUTDOWN_SOURCES).nullable(),
  shutdown_deadline: z.string().min(1).max(64).nullable(),
  previous_process_instance_id: z.string().uuid().nullable(),
  owned_workflow_refs: z.array(z.string().min(1).max(512)),
  lease_fence_refs: z.array(z.string().min(1).max(512)),
  last_durable_sequence: z.number().int().nonnegative(),
  final_state_generation_ref: z.number().int().positive().nullable(),
  clean_shutdown_marker: z.boolean(),
  failure_ref: z.string().min(1).max(512).nullable(),
  startup_result: z.enum(PROCESS_STARTUP_RESULTS).nullable(),
  record_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type ProcessLifecycleRecord = Readonly<z.infer<typeof RecordSchema>>

type RecordCore = Omit<ProcessLifecycleRecord, 'record_digest'>

function recordCore(input: RecordCore): RecordCore {
  return {
    schema_version: input.schema_version,
    revision: input.revision,
    identity: input.identity,
    state: input.state,
    started_at: input.started_at,
    active_since: input.active_since,
    quiescing_since: input.quiescing_since,
    clean_stopped_at: input.clean_stopped_at,
    shutdown_reason: input.shutdown_reason,
    shutdown_request_id: input.shutdown_request_id,
    shutdown_source: input.shutdown_source,
    shutdown_deadline: input.shutdown_deadline,
    previous_process_instance_id: input.previous_process_instance_id,
    owned_workflow_refs: [...input.owned_workflow_refs].sort(),
    lease_fence_refs: [...input.lease_fence_refs].sort(),
    last_durable_sequence: input.last_durable_sequence,
    final_state_generation_ref: input.final_state_generation_ref,
    clean_shutdown_marker: input.clean_shutdown_marker,
    failure_ref: input.failure_ref,
    startup_result: input.startup_result,
  }
}

function createRecord(input: RecordCore): ProcessLifecycleRecord {
  const core = recordCore(input)
  const parsed = RecordSchema.safeParse({ ...core, record_digest: sha256Canonical(core) })
  if (!parsed.success) throw new ProcessLifecycleError('PROCESS_RECORD_INVALID')
  return freezeRecord({
    ...parsed.data,
    identity: parseProcessInstanceIdentity(parsed.data.identity),
    owned_workflow_refs: Object.freeze([...parsed.data.owned_workflow_refs]),
    lease_fence_refs: Object.freeze([...parsed.data.lease_fence_refs]),
  }) as ProcessLifecycleRecord
}

export function parseProcessLifecycleRecord(value: unknown): ProcessLifecycleRecord {
  const parsed = RecordSchema.safeParse(value)
  if (!parsed.success) throw new ProcessLifecycleError('PROCESS_RECORD_CORRUPT')
  const identity = parseProcessInstanceIdentity(parsed.data.identity)
  const expected = sha256Canonical(recordCore({ ...parsed.data, identity }))
  if (expected !== parsed.data.record_digest) {
    throw new ProcessLifecycleError('PROCESS_DIGEST_MISMATCH')
  }
  return createRecord({ ...parsed.data, identity })
}

function transitionAllowed(from: ProcessLifecycleState, to: ProcessLifecycleState): boolean {
  if (from === to) return true
  if (from === 'STARTING') return to === 'ACTIVE' || to === 'STARTUP_FAILED'
  if (from === 'ACTIVE') return to === 'QUIESCING' || to === 'STARTUP_FAILED'
  if (from === 'QUIESCING') return to === 'STOPPED_CLEAN'
  return false
}

function startupFailureResult(error: unknown): ProcessStartupResult {
  if (!(error instanceof ProcessLifecycleError)) return 'STARTUP_FAILED'
  if (error.code === 'PROCESS_LOCK_HELD'
    || error.code === 'PROCESS_LOCK_STALE_UNPROVEN'
    || error.code === 'PROCESS_LOCK_STALE_TAKEOVER_FAILED'
    || error.code === 'LEASE_ALREADY_HELD') {
    return 'STARTUP_BLOCKED_LEASE_CONFLICT'
  }
  if (error.code === 'PROCESS_LOCK_CORRUPT'
    || error.code === 'PROCESS_STATE_CORRUPT'
    || error.code === 'PROCESS_HEAD_MISMATCH'
    || error.code === 'PROCESS_DIGEST_MISMATCH'
    || error.code === 'PROCESS_LOCK_DIGEST_MISMATCH') {
    return 'STARTUP_BLOCKED_STATE_CORRUPT'
  }
  return 'STARTUP_FAILED'
}

function nextRecord(
  current: ProcessLifecycleRecord,
  state: ProcessLifecycleState,
  patch: Partial<Omit<RecordCore, 'schema_version' | 'revision' | 'identity' | 'state'>>,
  clock: () => string,
): ProcessLifecycleRecord {
  if (!transitionAllowed(current.state, state)) {
    throw new ProcessLifecycleError('PROCESS_STATE_TRANSITION_INVALID')
  }
  const timestamp = clock()
  const next: RecordCore = {
    ...current,
    revision: current.revision + 1,
    state,
    active_since: state === 'ACTIVE' && current.active_since === null ? timestamp : current.active_since,
    quiescing_since: state === 'QUIESCING' && current.quiescing_since === null ? timestamp : current.quiescing_since,
    clean_stopped_at: state === 'STOPPED_CLEAN' ? (current.clean_stopped_at ?? timestamp) : current.clean_stopped_at,
    clean_shutdown_marker: state === 'STOPPED_CLEAN' ? true : current.clean_shutdown_marker,
    ...patch,
    owned_workflow_refs: patch.owned_workflow_refs ?? current.owned_workflow_refs,
    lease_fence_refs: patch.lease_fence_refs ?? current.lease_fence_refs,
  }
  return createRecord(next)
}

export type ProcessLifecycleStoreFiles = Readonly<{
  directory: string
  history_directory: string
  head: string
}>

type ProcessHead = Readonly<{
  schema_version: 1
  process_instance_id: string
  revision: number
  record_digest: string
  head_digest: string
}>

function createHead(record: ProcessLifecycleRecord): ProcessHead {
  const core = {
    schema_version: 1 as const,
    process_instance_id: record.identity.process_instance_id,
    revision: record.revision,
    record_digest: record.record_digest,
  }
  return Object.freeze({ ...core, head_digest: sha256Canonical(core) })
}

function parseHead(value: unknown): ProcessHead {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ProcessLifecycleError('PROCESS_STATE_CORRUPT')
  }
  const item = value as Record<string, unknown>
  if (item.schema_version !== 1 || typeof item.process_instance_id !== 'string'
    || typeof item.revision !== 'number' || typeof item.record_digest !== 'string'
    || typeof item.head_digest !== 'string') {
    throw new ProcessLifecycleError('PROCESS_STATE_CORRUPT')
  }
  const core = {
    schema_version: 1 as const,
    process_instance_id: item.process_instance_id,
    revision: item.revision,
    record_digest: item.record_digest,
  }
  if (sha256Canonical(core) !== item.head_digest) {
    throw new ProcessLifecycleError('PROCESS_DIGEST_MISMATCH')
  }
  return Object.freeze({
    ...core,
    head_digest: item.head_digest,
  })
}

async function readJson(file: string, code: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown
  } catch (error) {
    if (isIoCode(error, 'ENOENT')) throw new ProcessLifecycleError(code)
    throw new ProcessLifecycleError('PROCESS_STATE_CORRUPT')
  }
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await readFile(file)
    return true
  } catch (error) {
    if (isIoCode(error, 'ENOENT')) return false
    throw error
  }
}

function recordPath(historyDirectory: string, processId: string, revision: number): string {
  return path.join(historyDirectory, 'process-' + processId + '-' + String(revision) + '.json')
}

export type DurableProcessLifecycleStoreOptions = Readonly<{
  directory: string
  host_scope_id?: string
  runtime_version?: string
  pid?: number | null
  clock?: () => Date
}>

export class DurableProcessLifecycleStore {
  readonly files: ProcessLifecycleStoreFiles
  private readonly hostScopeId: string
  private readonly runtimeVersion: string
  private readonly pid: number | null
  private readonly clock: () => Date

  constructor(options: DurableProcessLifecycleStoreOptions) {
    this.files = {
      directory: options.directory,
      history_directory: path.join(options.directory, 'process-lifecycle'),
      head: path.join(options.directory, 'process-lifecycle-head.json'),
    }
    this.hostScopeId = text(options.host_scope_id ?? 'local-host', 'host_scope_id', 256)
    this.runtimeVersion = text(options.runtime_version ?? process.version, 'runtime_version', 256)
    this.pid = options.pid === undefined
      ? (typeof process.pid === 'number' ? process.pid : null)
      : options.pid
    this.clock = () => (options.clock ?? (() => new Date()))()
  }

  async createStarting(): Promise<{ record: ProcessLifecycleRecord, previous: ProcessLifecycleRecord | null }> {
    return withWriterGate(this.files.directory, async () => {
      const previous = await this.readLatestUnderGate()
      const identity = createProcessInstanceIdentity({
        process_epoch: previous === null ? 1 : previous.identity.process_epoch + 1,
        host_scope_id: this.hostScopeId,
        runtime_version: this.runtimeVersion,
        previous_process_instance_id: previous?.identity.process_instance_id ?? null,
        pid: this.pid,
        started_at: this.clock().toISOString(),
      })
      const record = createRecord({
        schema_version: PROCESS_LIFECYCLE_SCHEMA_VERSION,
        revision: 1,
        identity,
        state: 'STARTING',
        started_at: identity.started_at,
        active_since: null,
        quiescing_since: null,
        clean_stopped_at: null,
        shutdown_reason: null,
        shutdown_request_id: null,
        shutdown_source: null,
        shutdown_deadline: null,
        previous_process_instance_id: identity.previous_process_instance_id,
        owned_workflow_refs: [],
        lease_fence_refs: [],
        last_durable_sequence: 0,
        final_state_generation_ref: null,
        clean_shutdown_marker: false,
        failure_ref: null,
        startup_result: null,
      })
      await this.writeRecordUnderGate(record)
      await this.writeHeadUnderGate(record)
      return { record, previous }
    })
  }

  async latest(): Promise<ProcessLifecycleRecord | null> {
    return withWriterGate(this.files.directory, () => this.readLatestUnderGate())
  }

  async readProcess(processInstanceId: string): Promise<ProcessLifecycleRecord> {
    const files = await readdir(this.files.history_directory).catch(error => {
      if (isIoCode(error, 'ENOENT')) throw new ProcessLifecycleError('PROCESS_STATE_NOT_FOUND')
      throw error
    })
    const prefix = 'process-' + processInstanceId + '-'
    const candidates = files
      .filter(file => file.startsWith(prefix) && file.endsWith('.json'))
      .sort((left, right) => {
        const leftRevision = Number(left.slice(prefix.length, -'.json'.length))
        const rightRevision = Number(right.slice(prefix.length, -'.json'.length))
        return rightRevision - leftRevision
      })
    if (candidates.length === 0) throw new ProcessLifecycleError('PROCESS_STATE_NOT_FOUND')
    return parseProcessLifecycleRecord(await readJson(
      path.join(this.files.history_directory, candidates[0]!),
      'PROCESS_STATE_NOT_FOUND',
    ))
  }

  async listHistory(): Promise<readonly ProcessLifecycleRecord[]> {
    const files = await readdir(this.files.history_directory).catch(error => {
      if (isIoCode(error, 'ENOENT')) return []
      throw error
    })
    const records: ProcessLifecycleRecord[] = []
    for (const file of files.filter(item => item.startsWith('process-') && item.endsWith('.json'))) {
      records.push(parseProcessLifecycleRecord(await readJson(
        path.join(this.files.history_directory, file),
        'PROCESS_STATE_CORRUPT',
      )))
    }
    records.sort((left, right) => (
      left.identity.process_epoch - right.identity.process_epoch
      || left.revision - right.revision
    ))
    return Object.freeze(records)
  }

  async update(
    processInstanceId: string,
    expectedRevision: number,
    state: ProcessLifecycleState,
    patch: Partial<Omit<RecordCore, 'schema_version' | 'revision' | 'identity' | 'state'>> = {},
  ): Promise<ProcessLifecycleRecord> {
    return withWriterGate(this.files.directory, async () => {
      const current = await this.readProcessUnderGate(processInstanceId)
      if (current.revision !== expectedRevision) {
        throw new ProcessLifecycleError('STALE_PROCESS_RECORD')
      }
      const next = nextRecord(current, state, patch, () => this.clock().toISOString())
      await this.writeRecordUnderGate(next)
      const head = await this.readHeadUnderGate()
      if (head?.process_instance_id === processInstanceId) await this.writeHeadUnderGate(next)
      return next
    })
  }

  async appendLifecycleFact(
    processInstanceId: string,
    expectedRevision: number,
    patch: Partial<Omit<RecordCore, 'schema_version' | 'revision' | 'identity' | 'state'>>,
  ): Promise<ProcessLifecycleRecord> {
    const current = await this.readProcess(processInstanceId)
    return this.update(processInstanceId, expectedRevision, current.state, patch)
  }

  private async readLatestUnderGate(): Promise<ProcessLifecycleRecord | null> {
    const head = await this.readHeadUnderGate()
    if (head === null) {
      const files = await readdir(this.files.history_directory).catch(error => {
        if (isIoCode(error, 'ENOENT')) return []
        throw error
      })
      if (files.some(file => file.startsWith('process-'))) {
        throw new ProcessLifecycleError('PROCESS_STATE_CORRUPT')
      }
      return null
    }
    const record = await this.readProcessUnderGate(head.process_instance_id)
    if (record.revision !== head.revision || record.record_digest !== head.record_digest) {
      throw new ProcessLifecycleError('PROCESS_HEAD_MISMATCH')
    }
    return record
  }

  private async readHeadUnderGate(): Promise<ProcessHead | null> {
    if (!await fileExists(this.files.head)) return null
    return parseHead(await readJson(this.files.head, 'PROCESS_STATE_CORRUPT'))
  }

  private async readProcessUnderGate(processInstanceId: string): Promise<ProcessLifecycleRecord> {
    const files = await readdir(this.files.history_directory).catch(error => {
      if (isIoCode(error, 'ENOENT')) throw new ProcessLifecycleError('PROCESS_STATE_NOT_FOUND')
      throw error
    })
    const prefix = 'process-' + processInstanceId + '-'
    const candidates = files
      .filter(file => file.startsWith(prefix) && file.endsWith('.json'))
      .sort((left, right) => Number(right.slice(prefix.length, -'.json'.length)) - Number(left.slice(prefix.length, -'.json'.length)))
    if (candidates.length === 0) throw new ProcessLifecycleError('PROCESS_STATE_NOT_FOUND')
    return parseProcessLifecycleRecord(await readJson(
      path.join(this.files.history_directory, candidates[0]!),
      'PROCESS_STATE_NOT_FOUND',
    ))
  }

  private async writeRecordUnderGate(record: ProcessLifecycleRecord): Promise<void> {
    await mkdir(this.files.history_directory, { recursive: true })
    const file = recordPath(this.files.history_directory, record.identity.process_instance_id, record.revision)
    if (await fileExists(file)) {
      const existing = parseProcessLifecycleRecord(await readJson(file, 'PROCESS_STATE_CORRUPT'))
      if (existing.record_digest !== record.record_digest) {
        throw new ProcessLifecycleError('PROCESS_IDENTITY_CONFLICT')
      }
      return
    }
    await atomicReplace(file, JSON.stringify(record) + '\n')
  }

  private async writeHeadUnderGate(record: ProcessLifecycleRecord): Promise<void> {
    const head = createHead(record)
    await atomicReplace(this.files.head, JSON.stringify(head) + '\n')
  }
}

export const PROCESS_LOCK_SCHEMA_VERSION = 1 as const

const ProcessLockSchema = z.object({
  schema_version: z.literal(PROCESS_LOCK_SCHEMA_VERSION),
  process_instance_id: z.string().uuid(),
  process_epoch: z.number().int().positive(),
  pid: z.number().int().positive().nullable(),
  started_at: z.string().min(1).max(64),
  owner_token: z.string().uuid(),
  lock_generation: z.string().uuid(),
  record_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type ProcessLockRecord = Readonly<z.infer<typeof ProcessLockSchema>>

function processLockCore(input: Omit<ProcessLockRecord, 'record_digest'>): Omit<ProcessLockRecord, 'record_digest'> {
  return {
    schema_version: input.schema_version,
    process_instance_id: input.process_instance_id,
    process_epoch: input.process_epoch,
    pid: input.pid,
    started_at: input.started_at,
    owner_token: input.owner_token,
    lock_generation: input.lock_generation,
  }
}

export function createProcessLockRecord(
  identity: ProcessInstanceIdentity,
): ProcessLockRecord {
  const core = processLockCore({
    schema_version: PROCESS_LOCK_SCHEMA_VERSION,
    process_instance_id: identity.process_instance_id,
    process_epoch: identity.process_epoch,
    pid: identity.pid,
    started_at: identity.started_at,
    owner_token: identity.owner_token_ref,
    lock_generation: randomUUID(),
  })
  const parsed = ProcessLockSchema.safeParse({ ...core, record_digest: sha256Canonical(core) })
  if (!parsed.success) throw new ProcessLifecycleError('PROCESS_LOCK_CORRUPT')
  return Object.freeze(parsed.data)
}

export function parseProcessLockRecord(value: unknown): ProcessLockRecord {
  const parsed = ProcessLockSchema.safeParse(value)
  if (!parsed.success) throw new ProcessLifecycleError('PROCESS_LOCK_CORRUPT')
  if (sha256Canonical(processLockCore(parsed.data)) !== parsed.data.record_digest) {
    throw new ProcessLifecycleError('PROCESS_LOCK_DIGEST_MISMATCH')
  }
  return Object.freeze(parsed.data)
}

export function processLockFilePath(directory: string): string {
  return path.join(directory, 'runtime-process.lock')
}

async function processAlive(pid: number): Promise<boolean | null> {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (isIoCode(error, 'ESRCH')) return false
    return null
  }
}

export class RuntimeProcessLock {
  readonly directory: string
  private handle: Awaited<ReturnType<typeof open>> | null = null
  private record: ProcessLockRecord | null = null

  constructor(directory: string) {
    this.directory = directory
  }

  get held(): boolean {
    return this.handle !== null && this.record !== null
  }

  get ownerRecord(): ProcessLockRecord | null {
    return this.record
  }

  async acquire(identity: ProcessInstanceIdentity): Promise<ProcessLockRecord> {
    if (this.held) {
      if (this.record?.process_instance_id === identity.process_instance_id) return this.record
      throw new ProcessLifecycleError('PROCESS_LOCK_HELD')
    }
    await mkdir(this.directory, { recursive: true })
    const file = processLockFilePath(this.directory)
    const record = createProcessLockRecord(identity)
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await open(file, 'wx', 0o600)
    } catch (error) {
      if (!isIoCode(error, 'EEXIST')) throw new ProcessLifecycleError('PROCESS_LOCK_IO_FAILED')
      const existing = parseProcessLockRecord(await readJson(file, 'PROCESS_LOCK_CORRUPT'))
      if (existing.pid === null) throw new ProcessLifecycleError('PROCESS_LOCK_STALE_UNPROVEN')
      const alive = await processAlive(existing.pid)
      if (alive !== false) throw new ProcessLifecycleError('PROCESS_LOCK_HELD')
      const stale = file + '.stale-' + randomUUID()
      try {
        await rename(file, stale)
        await unlink(stale)
      } catch {
        throw new ProcessLifecycleError('PROCESS_LOCK_STALE_TAKEOVER_FAILED')
      }
      handle = await open(file, 'wx', 0o600).catch(() => {
        throw new ProcessLifecycleError('PROCESS_LOCK_HELD')
      })
    }
    try {
      await handle.writeFile(JSON.stringify(record) + '\n', 'utf8')
      await handle.sync()
    } catch {
      await handle.close()
      await unlink(file).catch(() => undefined)
      throw new ProcessLifecycleError('PROCESS_LOCK_IO_FAILED')
    }
    this.handle = handle
    this.record = record
    return record
  }

  async assertOwner(identity: ProcessInstanceIdentity): Promise<void> {
    if (!this.record || !this.handle) throw new ProcessLifecycleError('PROCESS_LOCK_NOT_HELD')
    const current = parseProcessLockRecord(await readJson(
      processLockFilePath(this.directory),
      'PROCESS_LOCK_NOT_HELD',
    ))
    if (current.process_instance_id !== identity.process_instance_id
      || current.owner_token !== identity.owner_token_ref
      || current.process_epoch !== identity.process_epoch
      || current.lock_generation !== this.record.lock_generation) {
      throw new ProcessLifecycleError('PROCESS_STALE_OWNER')
    }
  }

  async release(): Promise<void> {
    if (!this.handle || !this.record) return
    const file = processLockFilePath(this.directory)
    const current = parseProcessLockRecord(await readJson(file, 'PROCESS_LOCK_NOT_HELD'))
    if (current.lock_generation !== this.record.lock_generation) {
      throw new ProcessLifecycleError('PROCESS_STALE_OWNER')
    }
    await this.handle.close()
    this.handle = null
    this.record = null
    await unlink(file).catch(error => {
      if (!isIoCode(error, 'ENOENT')) throw new ProcessLifecycleError('PROCESS_LOCK_RELEASE_FAILED')
    })
  }
}

export class RuntimeAdmissionGate {
  private stateValue: RuntimeAdmissionState = 'CLOSED'

  state(): RuntimeAdmissionState {
    return this.stateValue
  }

  open(): void {
    if (this.stateValue !== 'CLOSED') throw new ProcessLifecycleError('ADMISSION_STATE_TRANSITION_INVALID')
    this.stateValue = 'OPEN'
  }

  beginQuiescing(): void {
    if (this.stateValue === 'QUIESCING') return
    if (this.stateValue !== 'OPEN') throw new ProcessLifecycleError('ADMISSION_STATE_TRANSITION_INVALID')
    this.stateValue = 'QUIESCING'
  }

  close(): void {
    this.stateValue = 'CLOSED'
  }

  assertOpen(operation = 'workload'): void {
    if (this.stateValue !== 'OPEN') {
      throw new ProcessLifecycleError('RUNTIME_ADMISSION_CLOSED', operation + ':' + this.stateValue)
    }
  }
}

/**
 * Creates the narrow bootstrap authority used only to retire a writer gate
 * left by a predecessor process.  It is intentionally separate from workflow
 * lease/fence authority: this object can reclaim serialization state before a
 * successor has acquired the new workflow fence, but it cannot mutate workflow
 * state or open workload admission.
 */
export function createWriterGateRecoveryAuthority(input: Readonly<{
  process: ProcessLifecycleRecord
  previous: ProcessLifecycleRecord | null
  processLock: RuntimeProcessLock
  admission: RuntimeAdmissionGate
}>): WriterGateRecoveryAuthority {
  return {
    process_instance_id: input.process.identity.process_instance_id,
    process_epoch: input.process.identity.process_epoch,
    pid: input.process.identity.pid,
    owner_token_ref: input.process.identity.owner_token_ref,
    assert_runtime_owner: () => input.processLock.assertOwner(input.process.identity),
    admission_state: () => input.admission.state(),
    previous_process: input.previous === null ? null : {
      process_instance_id: input.previous.identity.process_instance_id,
      process_epoch: input.previous.identity.process_epoch,
      pid: input.previous.identity.pid,
      owner_token_ref: input.previous.identity.owner_token_ref,
      state: input.previous.state,
      clean_shutdown_marker: input.previous.clean_shutdown_marker,
    },
  }
}

export type WorkloadAdmissionGuard = Readonly<{
  assertProviderDispatch(): Promise<void>
  assertMutation(): Promise<void>
  /** Used inside an already-held workflow mutation authority interval. */
  assertMutationWithinAuthority?(): Promise<void>
}>

export class RuntimeWorkloadGuard implements WorkloadAdmissionGuard {
  constructor(private readonly options: {
    admission: RuntimeAdmissionGate
    processLock: RuntimeProcessLock
    processIdentity: ProcessInstanceIdentity
    workflowStore?: DurableWorkflowStateStore
    lease?: LeaseToken
    execution_attempt_id?: string
    fencing_epoch?: number
  }) {}

  async assertProviderDispatch(): Promise<void> {
    await this.assert('provider dispatch')
  }

  async assertMutation(): Promise<void> {
    await this.assert('mutation')
  }

  async assertMutationWithinAuthority(): Promise<void> {
    await this.assert('mutation', false)
  }

  private async assert(operation: string, checkWorkflow = true): Promise<void> {
    this.options.admission.assertOpen(operation)
    await this.options.processLock.assertOwner(this.options.processIdentity)
    if (checkWorkflow && this.options.workflowStore && this.options.lease
      && this.options.execution_attempt_id !== undefined
      && this.options.fencing_epoch !== undefined) {
      await this.options.workflowStore.assertMutationAuthority(
        this.options.lease,
        this.options.execution_attempt_id,
        this.options.fencing_epoch,
      )
    }
  }
}

export type ProcessStartupCheck = Readonly<{
  safe_to_activate: boolean
  workflow_ready?: boolean
  startup_result?: ProcessStartupResult
  failure_ref?: string
}>

export type ProcessStartupOutcome = Readonly<{
  process: ProcessLifecycleRecord
  previous: ProcessLifecycleRecord | null
  startup_result: ProcessStartupResult
  process_ready: boolean
  workflow_ready: boolean
  process_lock: RuntimeProcessLock
  admission: RuntimeAdmissionGate
  release_workflow: () => Promise<void>
}>

export class ProcessStartupController {
  private result: ProcessStartupOutcome | null = null
  private startInFlight: Promise<ProcessStartupOutcome> | null = null

  constructor(private readonly options: {
    store: DurableProcessLifecycleStore
    processLock: RuntimeProcessLock
    admission?: RuntimeAdmissionGate
  }) {}

  async start(input: Readonly<{
    acquire_workflow_ownership?: (identity: ProcessInstanceIdentity) => Promise<{
      release?: () => Promise<void>
      lease_ref?: string
    }>
    check_recovery?: (input: {
      process: ProcessInstanceIdentity
      previous: ProcessLifecycleRecord | null
    }) => Promise<ProcessStartupCheck>
  }> = {}): Promise<ProcessStartupOutcome> {
    if (this.result) return this.result
    if (this.startInFlight) return this.startInFlight
    this.startInFlight = this.startOnce(input)
    try {
      this.result = await this.startInFlight
      return this.result
    } finally {
      this.startInFlight = null
    }
  }

  private async startOnce(input: Readonly<{
    acquire_workflow_ownership?: (identity: ProcessInstanceIdentity) => Promise<{
      release?: () => Promise<void>
      lease_ref?: string
    }>
    check_recovery?: (input: {
      process: ProcessInstanceIdentity
      previous: ProcessLifecycleRecord | null
    }) => Promise<ProcessStartupCheck>
  }>): Promise<ProcessStartupOutcome> {
    const admission = this.options.admission ?? new RuntimeAdmissionGate()
    const created = await this.options.store.createStarting()
    let process = created.record
    let workflowRelease: () => Promise<void> = async () => undefined
    let processLockHeld = false
    try {
      await this.options.processLock.acquire(process.identity)
      processLockHeld = true
      const unclean = created.previous !== null
        && created.previous.state !== 'STOPPED_CLEAN'
        && created.previous.startup_result !== 'STARTUP_BLOCKED_LEASE_CONFLICT'
      if (unclean) {
        process = await this.options.store.update(
          process.identity.process_instance_id,
          process.revision,
          'STARTING',
          { startup_result: 'UNCLEAN_TERMINATION_DETECTED' },
        )
      }
      if (input.acquire_workflow_ownership) {
        const ownership = await input.acquire_workflow_ownership(process.identity)
        workflowRelease = ownership.release ?? workflowRelease
        process = await this.options.store.appendLifecycleFact(
          process.identity.process_instance_id,
          process.revision,
          { lease_fence_refs: ownership.lease_ref ? [ownership.lease_ref] : process.lease_fence_refs },
        )
      }
      const check = input.check_recovery
        ? await input.check_recovery({ process: process.identity, previous: created.previous })
        : (unclean
          ? { safe_to_activate: false, startup_result: 'STARTUP_BLOCKED_RECOVERY_REQUIRED' as const }
          : { safe_to_activate: true, workflow_ready: true })
      if (!check.safe_to_activate) {
        process = await this.options.store.update(
          process.identity.process_instance_id,
          process.revision,
          'STARTUP_FAILED',
          {
            startup_result: check.startup_result ?? (unclean
              ? 'STARTUP_BLOCKED_RECOVERY_REQUIRED'
              : 'STARTUP_FAILED'),
            failure_ref: check.failure_ref ?? 'STARTUP_BLOCKED_RECOVERY_REQUIRED',
          },
        )
        await workflowRelease()
        await this.options.processLock.release()
        return {
          process,
          previous: created.previous,
          startup_result: process.startup_result ?? 'STARTUP_FAILED',
          process_ready: false,
          workflow_ready: false,
          process_lock: this.options.processLock,
          admission,
          release_workflow: async () => undefined,
        }
      }
      process = await this.options.store.update(
        process.identity.process_instance_id,
        process.revision,
        'ACTIVE',
        {
          startup_result: check.startup_result ?? (unclean ? 'RECOVERY_START' : 'NORMAL_START'),
        },
      )
      admission.open()
      return {
        process,
        previous: created.previous,
        startup_result: process.startup_result ?? 'NORMAL_START',
        process_ready: true,
        workflow_ready: check.workflow_ready ?? true,
        process_lock: this.options.processLock,
        admission,
        release_workflow: workflowRelease,
      }
    } catch (error) {
      const failureRef = error instanceof ProcessLifecycleError ? error.code : 'STARTUP_FAILED'
      const startupResult = startupFailureResult(error)
      try {
        process = await this.options.store.update(
          process.identity.process_instance_id,
          process.revision,
          'STARTUP_FAILED',
          { startup_result: startupResult, failure_ref: failureRef },
        )
      } catch {
        // Preserve the original startup failure.
      }
      await workflowRelease().catch(() => undefined)
      if (processLockHeld) await this.options.processLock.release().catch(() => undefined)
      if (startupResult === 'STARTUP_BLOCKED_LEASE_CONFLICT'
        || startupResult === 'STARTUP_BLOCKED_STATE_CORRUPT') {
        return {
          process,
          previous: created.previous,
          startup_result: startupResult,
          process_ready: false,
          workflow_ready: false,
          process_lock: this.options.processLock,
          admission,
          release_workflow: async () => undefined,
        }
      }
      throw error
    }
  }
}

export type ShutdownOperation = Readonly<{
  recovery_required?: boolean
  side_effect_ambiguous?: boolean
}>

export type GracefulShutdownOutcome = Readonly<{
  shutdown_request_id: string
  result: GracefulShutdownResultState
  process: ProcessLifecycleRecord
  clean_marker_written: boolean
  workflow_lease_released: boolean
  process_lock_released: boolean
  recovery_required: boolean
}>

export class GracefulShutdownController {
  private shutdownPromise: Promise<GracefulShutdownOutcome> | null = null

  constructor(private readonly options: {
    store: DurableProcessLifecycleStore
    process: ProcessLifecycleRecord
    admission: RuntimeAdmissionGate
    processLock: RuntimeProcessLock
    release_workflow?: () => Promise<void>
    flush_authority?: () => Promise<void>
    clock?: () => Date
  }) {}

  requestShutdown(input: Readonly<{
    reason: string
    source: ShutdownSource
    deadline_ms?: number
    on_quiesce?: () => Promise<ShutdownOperation | void>
  }>): Promise<GracefulShutdownOutcome> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.shutdownPromise = this.run(input)
    return this.shutdownPromise
  }

  private async run(input: Readonly<{
    reason: string
    source: ShutdownSource
    deadline_ms?: number
    on_quiesce?: () => Promise<ShutdownOperation | void>
  }>): Promise<GracefulShutdownOutcome> {
    const requestId = randomUUID()
    const deadlineMs = input.deadline_ms ?? 5_000
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) {
      throw new ProcessLifecycleError('SHUTDOWN_DEADLINE_INVALID')
    }
    const deadline = new Date((this.options.clock ?? (() => new Date()))().getTime() + deadlineMs).toISOString()
    const deadlineAt = Date.now() + deadlineMs
    let process = await this.options.store.update(
      this.options.process.identity.process_instance_id,
      this.options.process.revision,
      'QUIESCING',
      {
        shutdown_reason: text(input.reason, 'shutdown_reason'),
        shutdown_request_id: requestId,
        shutdown_source: input.source,
        shutdown_deadline: deadline,
      },
    )
    this.options.admission.beginQuiescing()
    let operation: ShutdownOperation = {}
    try {
      operation = (await this.runBounded(input.on_quiesce ?? (async () => ({})), deadlineAt)) ?? {}
      await this.runBounded(this.options.flush_authority ?? (async () => undefined), deadlineAt)
    } catch (error) {
      process = await this.options.store.appendLifecycleFact(
        process.identity.process_instance_id,
        process.revision,
        { failure_ref: error instanceof ProcessLifecycleError ? error.code : 'PERSISTENCE_FAILED' },
      )
      return {
        shutdown_request_id: requestId,
        result: error instanceof ProcessLifecycleError && error.code === 'SHUTDOWN_TIMEOUT'
          ? 'SHUTDOWN_TIMEOUT'
          : 'PERSISTENCE_FAILED',
        process,
        clean_marker_written: false,
        workflow_lease_released: false,
        process_lock_released: false,
        recovery_required: true,
      }
    }
    process = await this.options.store.update(
      process.identity.process_instance_id,
      process.revision,
      'STOPPED_CLEAN',
      {
        final_state_generation_ref: process.revision,
      },
    )
    let workflowReleased = false
    try {
      await this.options.release_workflow?.()
      workflowReleased = true
    } catch {
      this.options.admission.close()
      return {
        shutdown_request_id: requestId,
        result: 'LEASE_RELEASE_FAILED',
        process,
        clean_marker_written: true,
        workflow_lease_released: false,
        process_lock_released: false,
        recovery_required: true,
      }
    }
    let lockReleased = false
    try {
      await this.options.processLock.release()
      lockReleased = true
    } catch {
      this.options.admission.close()
      return {
        shutdown_request_id: requestId,
        result: 'LEASE_RELEASE_FAILED',
        process,
        clean_marker_written: true,
        workflow_lease_released: workflowReleased,
        process_lock_released: false,
        recovery_required: true,
      }
    }
    this.options.admission.close()
    return {
      shutdown_request_id: requestId,
      result: operation.side_effect_ambiguous
        ? 'CLEAN_WITH_RECOVERY_REQUIRED'
        : operation.recovery_required
          ? 'CLEAN_WITH_RECOVERY_REQUIRED'
          : 'CLEAN',
      process,
      clean_marker_written: true,
      workflow_lease_released: workflowReleased,
      process_lock_released: lockReleased,
      recovery_required: Boolean(operation.recovery_required || operation.side_effect_ambiguous),
    }
  }

  private async runBounded<T>(operation: () => Promise<T>, deadlineAt: number): Promise<T> {
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) throw new ProcessLifecycleError('SHUTDOWN_TIMEOUT')
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ProcessLifecycleError('SHUTDOWN_TIMEOUT')), remainingMs)
    })
    try {
      return await Promise.race([operation(), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

export async function installSignalHandlers(
  controller: GracefulShutdownController,
  options: Readonly<{ signals?: readonly ShutdownSource[] }
> = {},
): Promise<() => void> {
  const signals = options.signals ?? ['SIGINT', 'SIGTERM']
  const handlers = new Map<string, () => void>()
  for (const source of signals) {
    const handler = () => {
      void controller.requestShutdown({
        reason: 'process signal ' + source,
        source,
      }).catch(() => undefined)
    }
    process.once(source, handler)
    handlers.set(source, handler)
  }
  return () => {
    for (const [source, handler] of handlers) process.off(source, handler)
  }
}

export async function installFatalHandlers(
  controller: GracefulShutdownController,
): Promise<() => void> {
  const uncaught = () => {
    void controller.requestShutdown({
      reason: 'uncaught runtime failure',
      source: 'FATAL',
    }).catch(() => undefined)
  }
  const unhandled = () => {
    void controller.requestShutdown({
      reason: 'unhandled runtime rejection',
      source: 'FATAL',
    }).catch(() => undefined)
  }
  process.once('uncaughtException', uncaught)
  process.once('unhandledRejection', unhandled)
  return () => {
    process.off('uncaughtException', uncaught)
    process.off('unhandledRejection', unhandled)
  }
}
