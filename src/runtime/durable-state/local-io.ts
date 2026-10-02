import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import process from 'node:process'
import path from 'node:path'
import { z } from 'zod'
import { sha256Canonical } from '../../integration/supervisor-contract-v1/semantics.js'
import { DurableStateError } from './state.js'

export function isIoCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === code
}

// Extends the legacy atomicJson same-directory replacement pattern. Unique
// temp names and explicit file sync are required; legacy state semantics are not.
export async function atomicReplace(
  destination: string,
  text: string,
  beforeReplace?: () => Promise<void>,
): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.tmp`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(text, 'utf8')
      await file.sync()
    } finally { await file.close() }
    await beforeReplace?.()
    await rename(temporary, destination)
  } finally {
    await unlink(temporary).catch(error => { if (!isIoCode(error, 'ENOENT')) throw error })
  }
}

export const WRITER_GATE_SCHEMA_VERSION = 1 as const

const WriterGateSchema = z.object({
  schema_version: z.literal(WRITER_GATE_SCHEMA_VERSION),
  writer_gate_id: z.string().uuid(),
  scope_ref: z.string().min(1).max(512),
  owner_process_instance_id: z.string().uuid().nullable(),
  owner_process_epoch: z.number().int().positive().nullable(),
  owner_pid: z.number().int().positive().nullable(),
  owner_token_ref: z.string().uuid().nullable(),
  acquired_at: z.string().min(1).max(64),
  gate_generation: z.string().uuid(),
  record_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type WriterGateRecord = Readonly<z.infer<typeof WriterGateSchema>>

export type WriterGateOwner = Readonly<{
  process_instance_id: string | null
  process_epoch: number | null
  pid: number | null
  owner_token_ref: string | null
}>

export type WriterGatePreviousProcess = Readonly<{
  process_instance_id: string
  process_epoch: number
  pid: number | null
  owner_token_ref: string
  state: string
  clean_shutdown_marker: boolean
}>

export type WriterGateRecoveryAuthority = Readonly<{
  process_instance_id: string
  process_epoch: number
  pid: number | null
  owner_token_ref: string
  assert_runtime_owner: () => Promise<void>
  admission_state: () => string
  previous_process: WriterGatePreviousProcess | null
}>

export type WriterGateOptions = Readonly<{
  scope_ref?: string
  owner?: WriterGateOwner
  recovery?: WriterGateRecoveryAuthority
}>

const WriterGateReclamationSchema = z.object({
  schema_version: z.literal(WRITER_GATE_SCHEMA_VERSION),
  reclamation_id: z.string().uuid(),
  old_gate_id: z.string().uuid(),
  old_owner_process_instance_id: z.string().uuid(),
  old_owner_process_epoch: z.number().int().positive(),
  old_owner_pid: z.number().int().positive().nullable(),
  new_process_instance_id: z.string().uuid(),
  new_process_epoch: z.number().int().positive(),
  new_gate_id: z.string().uuid(),
  reason: z.enum(['UNCLEAN_TERMINATION', 'CLEAN_RELEASE_RESIDUAL']),
  observed_previous_state: z.string().min(1).max(64),
  archive_file: z.string().min(1).max(512),
  reclaimed_at: z.string().min(1).max(64),
  record_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

export type WriterGateReclamationRecord = Readonly<z.infer<typeof WriterGateReclamationSchema>>

function writerGateCore(input: Omit<WriterGateRecord, 'record_digest'>): Omit<WriterGateRecord, 'record_digest'> {
  return {
    schema_version: input.schema_version,
    writer_gate_id: input.writer_gate_id,
    scope_ref: input.scope_ref,
    owner_process_instance_id: input.owner_process_instance_id,
    owner_process_epoch: input.owner_process_epoch,
    owner_pid: input.owner_pid,
    owner_token_ref: input.owner_token_ref,
    acquired_at: input.acquired_at,
    gate_generation: input.gate_generation,
  }
}

function reclamationCore(
  input: Omit<WriterGateReclamationRecord, 'record_digest'>,
): Omit<WriterGateReclamationRecord, 'record_digest'> {
  return {
    schema_version: input.schema_version,
    reclamation_id: input.reclamation_id,
    old_gate_id: input.old_gate_id,
    old_owner_process_instance_id: input.old_owner_process_instance_id,
    old_owner_process_epoch: input.old_owner_process_epoch,
    old_owner_pid: input.old_owner_pid,
    new_process_instance_id: input.new_process_instance_id,
    new_process_epoch: input.new_process_epoch,
    new_gate_id: input.new_gate_id,
    reason: input.reason,
    observed_previous_state: input.observed_previous_state,
    archive_file: input.archive_file,
    reclaimed_at: input.reclaimed_at,
  }
}

function createWriterGateReclamationRecord(input: Omit<WriterGateReclamationRecord, 'record_digest'>): WriterGateReclamationRecord {
  const core = reclamationCore(input)
  const parsed = WriterGateReclamationSchema.safeParse({ ...core, record_digest: sha256Canonical(core) })
  if (!parsed.success) throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
  return Object.freeze(parsed.data)
}

export function createWriterGateRecord(
  scopeRef: string,
  owner: WriterGateOwner = { process_instance_id: null, process_epoch: null, pid: null, owner_token_ref: null },
  writerGateId = randomUUID(),
): WriterGateRecord {
  const core = writerGateCore({
    schema_version: WRITER_GATE_SCHEMA_VERSION,
    writer_gate_id: writerGateId,
    scope_ref: scopeRef,
    owner_process_instance_id: owner.process_instance_id,
    owner_process_epoch: owner.process_epoch,
    owner_pid: owner.pid,
    owner_token_ref: owner.owner_token_ref,
    acquired_at: new Date().toISOString(),
    gate_generation: randomUUID(),
  })
  const parsed = WriterGateSchema.safeParse({ ...core, record_digest: sha256Canonical(core) })
  if (!parsed.success) throw new DurableStateError('WRITER_GATE_CORRUPT')
  return Object.freeze(parsed.data)
}

export function parseWriterGateRecord(value: unknown): WriterGateRecord {
  const parsed = WriterGateSchema.safeParse(value)
  if (!parsed.success || sha256Canonical(writerGateCore(parsed.data)) !== parsed.data.record_digest) {
    throw new DurableStateError('WRITER_GATE_CORRUPT')
  }
  return Object.freeze(parsed.data)
}

export function writerGateHistoryDirectory(directory: string): string {
  return path.join(directory, 'writer-gate-history')
}

export function writerGateArchivePath(directory: string, gateId: string): string {
  return path.join(writerGateHistoryDirectory(directory), `stale-${gateId}.json`)
}

export function writerGateReclamationPath(directory: string, gateId: string): string {
  return path.join(writerGateHistoryDirectory(directory), `reclaim-${gateId}.json`)
}

function parseWriterGateReclamation(value: unknown): WriterGateReclamationRecord {
  const parsed = WriterGateReclamationSchema.safeParse(value)
  if (!parsed.success || sha256Canonical(reclamationCore(parsed.data)) !== parsed.data.record_digest) {
    throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
  }
  return Object.freeze(parsed.data)
}

async function localProcessAlive(pid: number): Promise<boolean | null> {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (isIoCode(error, 'ESRCH')) return false
    return null
  }
}

async function readWriterGate(file: string): Promise<WriterGateRecord> {
  try {
    return parseWriterGateRecord(JSON.parse(await readFile(file, 'utf8')) as unknown)
  } catch (error) {
    if (error instanceof DurableStateError) throw error
    if (isIoCode(error, 'ENOENT')) throw new DurableStateError('WRITER_GATE_ALREADY_RECLAIMED')
    throw new DurableStateError('WRITER_GATE_CORRUPT')
  }
}

async function findPriorReclamation(
  directory: string,
  processInstanceId: string,
): Promise<WriterGateReclamationRecord | null> {
  const files = await readdir(writerGateHistoryDirectory(directory)).catch(error => {
    if (isIoCode(error, 'ENOENT')) return [] as string[]
    throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
  })
  for (const file of files.filter(item => item.startsWith('reclaim-') && item.endsWith('.json'))) {
    try {
      const record = parseWriterGateReclamation(JSON.parse(
        await readFile(path.join(writerGateHistoryDirectory(directory), file), 'utf8'),
      ) as unknown)
      if (record.old_owner_process_instance_id === processInstanceId) return record
    } catch (error) {
      if (error instanceof DurableStateError) throw error
      throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
    }
  }
  return null
}

export async function reclaimStaleWriterGate(
  directory: string,
  authority: WriterGateRecoveryAuthority,
  newGateId: string = randomUUID(),
): Promise<WriterGateReclamationRecord> {
  if (authority.admission_state() !== 'CLOSED') {
    throw new DurableStateError('WRITER_GATE_RECOVERY_NOT_AUTHORIZED')
  }
  try { await authority.assert_runtime_owner() }
  catch { throw new DurableStateError('WRITER_GATE_RECOVERY_NOT_AUTHORIZED') }

  const gatePath = path.join(directory, 'writer.lock')
  let gate: WriterGateRecord
  try {
    gate = await readWriterGate(gatePath)
  } catch (error) {
    if (error instanceof DurableStateError && error.code === 'WRITER_GATE_ALREADY_RECLAIMED') {
      const prior = await findPriorReclamation(directory, authority.previous_process?.process_instance_id ?? '')
      if (prior) return prior
    }
    throw error
  }
  const previous = authority.previous_process
  if (previous === null
    || gate.owner_process_instance_id !== previous.process_instance_id
    || gate.owner_process_epoch !== previous.process_epoch
    || gate.owner_token_ref !== previous.owner_token_ref
    || gate.owner_pid !== previous.pid) {
    throw new DurableStateError('WRITER_GATE_OWNER_MISMATCH')
  }
  if (gate.owner_pid === null) throw new DurableStateError('WRITER_GATE_OWNER_AMBIGUOUS')
  const alive = await localProcessAlive(gate.owner_pid)
  if (alive === true) throw new DurableStateError('WRITER_GATE_LIVE_OWNER')
  if (alive === null) throw new DurableStateError('WRITER_GATE_OWNER_AMBIGUOUS')

  const historyDirectory = writerGateHistoryDirectory(directory)
  const archiveFile = writerGateArchivePath(directory, gate.writer_gate_id)
  const reclamationFile = writerGateReclamationPath(directory, gate.writer_gate_id)
  try {
    await mkdir(historyDirectory, { recursive: true })
  } catch {
    throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
  }
  try {
    await rename(gatePath, archiveFile)
  } catch (error) {
    if (isIoCode(error, 'EEXIST')) {
      const archived = await readWriterGate(archiveFile)
      if (archived.writer_gate_id !== gate.writer_gate_id) {
        throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
      }
    } else if (isIoCode(error, 'ENOENT')) {
      const prior = await findPriorReclamation(directory, previous.process_instance_id)
      if (prior) return prior
      throw new DurableStateError('WRITER_GATE_ALREADY_RECLAIMED')
    } else {
      throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
    }
  }
  const record = createWriterGateReclamationRecord({
    schema_version: WRITER_GATE_SCHEMA_VERSION,
    reclamation_id: randomUUID(),
    old_gate_id: gate.writer_gate_id,
    old_owner_process_instance_id: previous.process_instance_id,
    old_owner_process_epoch: previous.process_epoch,
    old_owner_pid: previous.pid,
    new_process_instance_id: authority.process_instance_id,
    new_process_epoch: authority.process_epoch,
    new_gate_id: newGateId,
    reason: previous.clean_shutdown_marker ? 'CLEAN_RELEASE_RESIDUAL' : 'UNCLEAN_TERMINATION',
    observed_previous_state: previous.state,
    archive_file: path.basename(archiveFile),
    reclaimed_at: new Date().toISOString(),
  })
  try {
    await atomicReplace(reclamationFile, JSON.stringify(record) + '\n')
  } catch {
    throw new DurableStateError('WRITER_GATE_RECOVERY_FAILED')
  }
  return record
}

/**
 * Serializes BOTH fencing changes and commits, closing the check/rename race.
 * Local filesystem only. A stranded workflow gate can only be reclaimed by a
 * successor that already owns the RuntimeProcessLock and has closed admission.
 * Ordinary writers still fail closed on an existing gate.
 */
export async function withWriterGate<T>(
  directory: string,
  action: () => Promise<T>,
  options: WriterGateOptions = {},
): Promise<T> {
  await mkdir(directory, { recursive: true })
  const gatePath = path.join(directory, 'writer.lock')
  const scopeRef = options.scope_ref ?? 'local-writer-gate'
  const owner = options.owner ?? {
    process_instance_id: null,
    process_epoch: null,
    pid: typeof process.pid === 'number' ? process.pid : null,
    owner_token_ref: null,
  }
  const record = createWriterGateRecord(scopeRef, owner)
  let gate: Awaited<ReturnType<typeof open>>
  try {
    gate = await open(gatePath, 'wx', 0o600)
  } catch (error) {
    if (!isIoCode(error, 'EEXIST')) throw new DurableStateError('DURABLE_STATE_IO_FAILED')
    if (!options.recovery) throw new DurableStateError('LEASE_ALREADY_HELD')
    await reclaimStaleWriterGate(directory, options.recovery, record.writer_gate_id)
    gate = await open(gatePath, 'wx', 0o600).catch(retryError => {
      throw new DurableStateError(isIoCode(retryError, 'EEXIST')
        ? 'LEASE_ALREADY_HELD' : 'WRITER_GATE_RECOVERY_FAILED')
    })
  }
  try {
    await gate.writeFile(JSON.stringify(record) + '\n', 'utf8')
    await gate.sync()
  } catch {
    await gate.close()
    await unlink(gatePath).catch(() => undefined)
    throw new DurableStateError('DURABLE_STATE_IO_FAILED')
  }
  try { return await action() }
  finally {
    await gate.close()
    await unlink(gatePath).catch(error => {
      if (!isIoCode(error, 'ENOENT')) throw new DurableStateError('DURABLE_STATE_IO_FAILED')
    })
  }
}
