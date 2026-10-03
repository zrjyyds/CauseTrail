import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'

import { sha256Canonical } from '../../integration/supervisor-contract-v1/semantics.js'
import type { ArtifactLineageRegistry, ArtifactLineageRecord } from '../execution-domain/recovery.js'
import { atomicReplace, isIoCode, withWriterGate } from './local-io.js'
import type { DurableReference, DurableWorkflowState } from './state.js'
import type { DurableWorkflowStateStore, LeaseToken } from './workflow-state-store.js'
import type { WorkloadAdmissionGuard } from './process-lifecycle.js'

const execFile = promisify(execFileCallback)

export const WORKSPACE_SCHEMA_VERSION = 1 as const
export const SIDE_EFFECT_SCHEMA_VERSION = 1 as const

export const WORKSPACE_TRUST_STATES = [
  'STABLE_MATCH',
  'DIRTY_AFTER_STABLE_SNAPSHOT',
  'DIVERGED_EXTERNALLY',
  'PARTIAL_WRITE_SUSPECTED',
  'MISSING',
  'CORRUPT',
  'UNTRACKED_UNVERIFIED',
  'BASELINE_MISMATCH',
  'QUARANTINED',
] as const
export type WorkspaceTrustState = (typeof WORKSPACE_TRUST_STATES)[number]

export const WORKSPACE_RECOVERY_RESULTS = [
  'STABLE_MATCH',
  'APPROVED_RECONCILED_MATCH',
  'RESTORE_REQUIRED',
  'DIRTY_QUARANTINE_REQUIRED',
  'EXTERNAL_DIVERGENCE',
  'PARTIAL_WRITE_DETECTED',
  'SIDE_EFFECT_RECONCILIATION_REQUIRED',
  'MANUAL_INSPECTION_REQUIRED',
  'MISSING',
] as const
export type WorkspaceRecoveryResultState = (typeof WORKSPACE_RECOVERY_RESULTS)[number]

export const SIDE_EFFECT_CLASSES = [
  'READ_ONLY',
  'EXACT_FILE_WRITE',
  'OPAQUE_MUTATION',
  'DESTRUCTIVE_MUTATION',
  'EXTERNAL_IDEMPOTENT',
  'EXTERNAL_NON_IDEMPOTENT',
] as const
export type SideEffectClass = (typeof SIDE_EFFECT_CLASSES)[number]

export const REPLAY_SAFETY_CLASSES = [
  'SAFE_TO_REPLAY',
  'IDEMPOTENT_WITH_IDENTITY',
  'RECONCILIABLE_BEFORE_REPLAY',
  'NOT_SAFE_TO_REPLAY',
  'UNKNOWN',
] as const
export type ReplaySafetyClass = (typeof REPLAY_SAFETY_CLASSES)[number]

export const SIDE_EFFECT_STATUSES = [
  'PLANNED',
  'INTENT_DURABLE',
  'EXECUTION_STARTED',
  'COMMITTED_OBSERVED',
  'FAILED_OBSERVED',
  'STATUS_AMBIGUOUS',
  'RECONCILED',
  'ABORTED_BEFORE_EXECUTION',
] as const
export type SideEffectStatus = (typeof SIDE_EFFECT_STATUSES)[number]

export const SIDE_EFFECT_RECOVERY_RESULTS = [
  'NOT_EXECUTED',
  'COMMITTED_CONFIRMED',
  'SAFE_TO_RETRY',
  'RECONCILED_ALREADY_APPLIED',
  'AMBIGUOUS_BLOCK',
  'EXTERNAL_CONFIRMATION_REQUIRED',
  'ROLLBACK_REQUIRED',
  'MANUAL_INSPECTION_REQUIRED',
] as const
export type SideEffectRecoveryResultState = (typeof SIDE_EFFECT_RECOVERY_RESULTS)[number]

export class WorkspaceRecoveryError extends Error {
  constructor(readonly code: string, message = code) {
    super(message)
    this.name = 'WorkspaceRecoveryError'
  }
}

type JsonObject = Record<string, unknown>

function object(value: unknown, code = 'WORKSPACE_CORRUPT'): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkspaceRecoveryError(code)
  }
  return value as JsonObject
}

function text(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID', `${field} is invalid`)
  }
  return value
}

function optionalText(value: unknown, field: string, max = 512): string | null {
  return value === null || value === undefined ? null : text(value, field, max)
}

function integer(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID', `${field} is invalid`)
  }
  return value as number
}

function digest(value: unknown, field: string): string {
  const result = text(value, field, 64)
  if (!/^[a-f0-9]{64}$/.test(result)) {
    throw new WorkspaceRecoveryError('WORKSPACE_DIGEST_MISMATCH', `${field} is not a digest`)
  }
  return result
}

function optionalDigest(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : digest(value, field)
}

function enumValue<T extends readonly string[]>(value: unknown, values: T, field: string): T[number] {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID', `${field} is invalid`)
  }
  return value as T[number]
}

function sortedUnique(values: readonly string[], field: string): readonly string[] {
  const normalized = values.map((value, index) => text(value, `${field}[${index}]`, 1024))
  if (new Set(normalized).size !== normalized.length) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID', `${field} contains duplicates`)
  }
  normalized.sort()
  return Object.freeze(normalized)
}

function freezeRecord<T extends Record<string, unknown>>(value: T): Readonly<T> {
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) Object.freeze(child)
    else if (child !== null && typeof child === 'object') Object.freeze(child)
  }
  return Object.freeze(value)
}

function fileDigest(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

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
    if (isIoCode(error, 'ENOENT')) throw new WorkspaceRecoveryError(missingCode)
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_CORRUPT')
  }
}

function normalizeLogicalPath(value: string): string {
  const normalized = value.replaceAll('\\', '/')
  if (normalized.length === 0 || normalized.startsWith('/') || normalized.includes(':') || normalized.split('/').includes('..')) {
    throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
  }
  return normalized.replace(/^\.\//, '')
}

function withinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

/**
 * Resolve the full existing ancestor chain before a managed path is used.
 * This catches a junction/symlink in a parent directory even when the final
 * file does not exist yet.
 */
export async function assertContainedPath(root: string, target: string): Promise<void> {
  const lexicalRoot = path.resolve(root)
  const lexicalTarget = path.resolve(target)
  if (!withinRoot(lexicalRoot, lexicalTarget)) throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
  let cursor = lexicalTarget
  let canonicalRoot: string
  try {
    canonicalRoot = await realpath(lexicalRoot)
  } catch {
    throw new WorkspaceRecoveryError('WORKSPACE_MISSING')
  }
  while (true) {
    try {
      const canonical = await realpath(cursor)
      if (!withinRoot(canonicalRoot, canonical)) throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
      return
    } catch (error) {
      if (error instanceof WorkspaceRecoveryError) throw error
      if (!isIoCode(error, 'ENOENT')) throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
      // A dangling link is an existing unsafe target, not an absent suffix.
      const entry = await lstat(cursor).catch(failure => {
        if (isIoCode(failure, 'ENOENT')) return null
        throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
      })
      if (entry?.isSymbolicLink()) throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
      const parent = path.dirname(cursor)
      if (parent === cursor) throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
      cursor = parent
    }
  }
}

function identityCore(input: Omit<WorkspaceIdentity, 'state_digest'>): Omit<WorkspaceIdentity, 'state_digest'> {
  return input
}

export type WorkspaceIdentity = Readonly<{
  schema_version: typeof WORKSPACE_SCHEMA_VERSION
  workspace_id: string
  workflow_id: string
  task_id: string
  repository_identity: string
  workspace_root_locator: string
  execution_domain_id: string | null
  execution_attempt_id: string | null
  baseline_ref: string
  workspace_generation: number
  state_digest: string
}>

export function createWorkspaceIdentity(input: Readonly<{
  workspace_id?: string
  workflow_id: string
  task_id: string
  repository_identity: string
  workspace_root_locator: string
  execution_domain_id?: string | null
  execution_attempt_id?: string | null
  baseline_ref: string
  workspace_generation?: number
}>): WorkspaceIdentity {
  const repository = text(input.repository_identity, 'repository_identity')
  const baseline = text(input.baseline_ref, 'baseline_ref')
  const core: Omit<WorkspaceIdentity, 'state_digest'> = {
    schema_version: WORKSPACE_SCHEMA_VERSION,
    workspace_id: text(input.workspace_id ?? `workspace-${sha256Canonical({
      workflow_id: input.workflow_id,
      task_id: input.task_id,
      repository_identity: repository,
      baseline_ref: baseline,
    }).slice(0, 32)}`, 'workspace_id'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    repository_identity: repository,
    workspace_root_locator: path.resolve(text(input.workspace_root_locator, 'workspace_root_locator')),
    execution_domain_id: optionalText(input.execution_domain_id, 'execution_domain_id'),
    execution_attempt_id: optionalText(input.execution_attempt_id, 'execution_attempt_id'),
    baseline_ref: baseline,
    workspace_generation: integer(input.workspace_generation ?? 1, 'workspace_generation'),
  }
  return freezeRecord({ ...core, state_digest: sha256Canonical(identityCore(core)) })
}

export function parseWorkspaceIdentity(value: unknown): WorkspaceIdentity {
  const input = object(value)
  const core = {
    schema_version: input.schema_version as typeof WORKSPACE_SCHEMA_VERSION,
    workspace_id: text(input.workspace_id, 'workspace_id'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    task_id: text(input.task_id, 'task_id'),
    repository_identity: text(input.repository_identity, 'repository_identity'),
    workspace_root_locator: path.resolve(text(input.workspace_root_locator, 'workspace_root_locator')),
    execution_domain_id: optionalText(input.execution_domain_id, 'execution_domain_id'),
    execution_attempt_id: optionalText(input.execution_attempt_id, 'execution_attempt_id'),
    baseline_ref: text(input.baseline_ref, 'baseline_ref'),
    workspace_generation: integer(input.workspace_generation, 'workspace_generation'),
  } satisfies Omit<WorkspaceIdentity, 'state_digest'>
  if (core.schema_version !== WORKSPACE_SCHEMA_VERSION
    || input.state_digest !== sha256Canonical(identityCore(core))) {
    throw new WorkspaceRecoveryError('WORKSPACE_DIGEST_MISMATCH')
  }
  return createWorkspaceIdentity({ ...core, workspace_id: core.workspace_id, workspace_generation: core.workspace_generation })
}

export type ManagedFileRef = Readonly<{
  logical_path: string
  content_digest: string | null
  file_kind: 'FILE' | 'DIRECTORY' | 'SYMLINK' | 'MISSING'
  exists: boolean
  size: number | null
}>

function managedFileCore(input: ManagedFileRef): ManagedFileRef {
  return {
    logical_path: normalizeLogicalPath(input.logical_path),
    content_digest: input.content_digest,
    file_kind: input.file_kind,
    exists: input.exists,
    size: input.size,
  }
}

export function createManagedFileRef(input: ManagedFileRef): ManagedFileRef {
  const core = managedFileCore(input)
  if (core.exists && core.content_digest === null) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID')
  }
  if (!core.exists && (core.file_kind !== 'MISSING' || core.size !== null || core.content_digest !== null)) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID')
  }
  if (core.exists && core.file_kind === 'MISSING') throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID')
  return freezeRecord(core)
}

function normalizeManagedRefs(values: readonly ManagedFileRef[]): readonly ManagedFileRef[] {
  const refs = values.map(createManagedFileRef).sort((left, right) => left.logical_path.localeCompare(right.logical_path))
  if (new Set(refs.map(ref => ref.logical_path)).size !== refs.length) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID')
  }
  return Object.freeze(refs)
}

export type WorkspaceStateRef = Readonly<{
  schema_version: typeof WORKSPACE_SCHEMA_VERSION
  workspace_id: string
  repository_identity: string
  workspace_generation: number
  baseline_kind: 'GIT_COMMIT' | 'NON_GIT_MANAGED'
  git_head_ref: string | null
  git_tree_ref: string | null
  git_index_digest: string | null
  tracked_state_digest: string
  untracked_inventory_digest: string
  untracked_paths: readonly string[]
  managed_file_refs: readonly ManagedFileRef[]
  captured_by_attempt_id: string | null
  captured_logical_sequence: number
  state_digest: string
}>

type WorkspaceStateCore = Omit<WorkspaceStateRef, 'state_digest'>

function workspaceStateCore(input: Omit<WorkspaceStateRef, 'state_digest'>): WorkspaceStateCore {
  return {
    ...input,
    untracked_paths: sortedUnique(input.untracked_paths, 'untracked_paths'),
    managed_file_refs: normalizeManagedRefs(input.managed_file_refs),
  }
}

function workspaceStateDigestCore(core: WorkspaceStateCore): Readonly<Record<string, unknown>> {
  return {
    ...core,
    // File size is a useful observation, but it is not a stable identity across
    // Git worktrees because checkout/clean-filter line-ending normalization can
    // change the on-disk byte count without changing the Git blob identity.
    managed_file_refs: core.managed_file_refs.map(ref => ({
      logical_path: ref.logical_path,
      content_digest: ref.content_digest,
      file_kind: ref.file_kind,
      exists: ref.exists,
    })),
    // Capture provenance is historical metadata, not physical workspace identity.
    captured_by_attempt_id: null,
    captured_logical_sequence: 0,
  }
}

export function createWorkspaceStateRef(input: Readonly<{
  workspace_id: string
  repository_identity: string
  workspace_generation: number
  baseline_kind: WorkspaceStateRef['baseline_kind']
  git_head_ref?: string | null
  git_tree_ref?: string | null
  git_index_digest?: string | null
  tracked_state_digest: string
  untracked_inventory_digest: string
  untracked_paths?: readonly string[]
  managed_file_refs?: readonly ManagedFileRef[]
  captured_by_attempt_id?: string | null
  captured_logical_sequence: number
}>): WorkspaceStateRef {
  const core = workspaceStateCore({
    schema_version: WORKSPACE_SCHEMA_VERSION,
    workspace_id: text(input.workspace_id, 'workspace_id'),
    repository_identity: text(input.repository_identity, 'repository_identity'),
    workspace_generation: integer(input.workspace_generation, 'workspace_generation'),
    baseline_kind: enumValue(input.baseline_kind, ['GIT_COMMIT', 'NON_GIT_MANAGED'] as const, 'baseline_kind'),
    git_head_ref: optionalText(input.git_head_ref, 'git_head_ref'),
    git_tree_ref: optionalText(input.git_tree_ref, 'git_tree_ref'),
    git_index_digest: optionalDigest(input.git_index_digest, 'git_index_digest'),
    tracked_state_digest: digest(input.tracked_state_digest, 'tracked_state_digest'),
    untracked_inventory_digest: digest(input.untracked_inventory_digest, 'untracked_inventory_digest'),
    untracked_paths: input.untracked_paths ?? [],
    managed_file_refs: input.managed_file_refs ?? [],
    captured_by_attempt_id: optionalText(input.captured_by_attempt_id, 'captured_by_attempt_id'),
    captured_logical_sequence: integer(input.captured_logical_sequence, 'captured_logical_sequence'),
  })
  return freezeRecord({ ...core, state_digest: sha256Canonical(workspaceStateDigestCore(core)) })
}

export function parseWorkspaceStateRef(value: unknown): WorkspaceStateRef {
  const input = object(value)
  const core = workspaceStateCore({
    schema_version: input.schema_version as typeof WORKSPACE_SCHEMA_VERSION,
    workspace_id: text(input.workspace_id, 'workspace_id'),
    repository_identity: text(input.repository_identity, 'repository_identity'),
    workspace_generation: integer(input.workspace_generation, 'workspace_generation'),
    baseline_kind: enumValue(input.baseline_kind, ['GIT_COMMIT', 'NON_GIT_MANAGED'] as const, 'baseline_kind'),
    git_head_ref: optionalText(input.git_head_ref, 'git_head_ref'),
    git_tree_ref: optionalText(input.git_tree_ref, 'git_tree_ref'),
    git_index_digest: optionalDigest(input.git_index_digest, 'git_index_digest'),
    tracked_state_digest: digest(input.tracked_state_digest, 'tracked_state_digest'),
    untracked_inventory_digest: digest(input.untracked_inventory_digest, 'untracked_inventory_digest'),
    untracked_paths: Array.isArray(input.untracked_paths) ? input.untracked_paths.map(value => text(value, 'untracked_path')) : [],
    managed_file_refs: Array.isArray(input.managed_file_refs) ? input.managed_file_refs.map(value => createManagedFileRef(object(value) as ManagedFileRef)) : [],
    captured_by_attempt_id: optionalText(input.captured_by_attempt_id, 'captured_by_attempt_id'),
    captured_logical_sequence: integer(input.captured_logical_sequence, 'captured_logical_sequence'),
  })
  if (core.schema_version !== WORKSPACE_SCHEMA_VERSION) throw new WorkspaceRecoveryError('WORKSPACE_UNSUPPORTED_VERSION')
  const expected = sha256Canonical(workspaceStateDigestCore(core))
  if (input.state_digest !== expected) throw new WorkspaceRecoveryError('WORKSPACE_DIGEST_MISMATCH')
  return createWorkspaceStateRef(core)
}

export function workspaceStateReference(state: WorkspaceStateRef): DurableReference {
  const parsed = parseWorkspaceStateRef(state)
  return Object.freeze({
    ref: `workspace-state-${parsed.state_digest}`,
    digest: parsed.state_digest,
    generation: parsed.workspace_generation,
    durability: 'DURABLE',
  })
}

export class DurableWorkspaceStateStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = path.join(directory, 'workspace-states')
  }

  async write(state: WorkspaceStateRef): Promise<{ kind: 'ADMITTED' | 'DUPLICATE', record: WorkspaceStateRef }> {
    const normalized = parseWorkspaceStateRef(state)
    const file = recordPath(this.directory, 'workspace', normalized.state_digest)
    return withWriterGate(this.directory, async () => {
      if (await exists(file)) {
        const existing = await this.readFile(file)
        if (existing.state_digest !== normalized.state_digest) {
          throw new WorkspaceRecoveryError('WORKSPACE_IMMUTABILITY_CONFLICT')
        }
        return Object.freeze({ kind: 'DUPLICATE' as const, record: existing })
      }
      await mkdir(this.directory, { recursive: true })
      await atomicReplace(file, `${JSON.stringify(normalized)}\n`)
      return Object.freeze({ kind: 'ADMITTED' as const, record: normalized })
    })
  }

  async read(reference: DurableReference | string): Promise<WorkspaceStateRef> {
    const ref = typeof reference === 'string' ? reference : reference.ref
    const normalized = text(ref, 'workspace_state_ref')
    const stateId = normalized.startsWith('workspace-state-')
      ? normalized.slice('workspace-state-'.length)
      : normalized
    const file = recordPath(this.directory, 'workspace', stateId)
    const state = await this.readFile(file)
    if (normalized.startsWith('workspace-state-') && state.state_digest !== stateId) {
      throw new WorkspaceRecoveryError('WORKSPACE_DIGEST_MISMATCH')
    }
    if (typeof reference !== 'string'
      && (reference.digest !== state.state_digest
        || reference.generation !== state.workspace_generation
        || reference.durability !== 'DURABLE')) {
      throw new WorkspaceRecoveryError('WORKSPACE_DIGEST_MISMATCH')
    }
    return state
  }

  async list(): Promise<readonly WorkspaceStateRef[]> {
    let names: string[]
    try { names = await readdir(this.directory) } catch (error) {
      if (isIoCode(error, 'ENOENT')) return []
      throw new WorkspaceRecoveryError('WORKSPACE_RECORD_CORRUPT')
    }
    const records: WorkspaceStateRef[] = []
    for (const name of names.filter(item => item.startsWith('workspace-') && item.endsWith('.json'))) {
      records.push(await this.readFile(path.join(this.directory, name)))
    }
    return Object.freeze(records)
  }

  async isOrphan(record: WorkspaceStateRef, authoritative: DurableReference | null | undefined): Promise<boolean> {
    const reference = workspaceStateReference(record)
    return authoritative?.ref !== reference.ref || authoritative.digest !== reference.digest
  }

  private async readFile(file: string): Promise<WorkspaceStateRef> {
    return parseWorkspaceStateRef(await readJson(file, 'WORKSPACE_STATE_NOT_FOUND'))
  }
}

export type WorkspaceObservation = Readonly<{
  identity: WorkspaceIdentity
  state: WorkspaceStateRef
  workspace_root: string
  git_root: string | null
  git_common_dir: string | null
  is_git_backed: boolean
  tracked_status: readonly string[]
  untracked_paths: readonly string[]
}>

export type InspectWorkspaceInput = Readonly<{
  workspace_root: string
  workflow_id: string
  task_id: string
  workspace_id?: string
  execution_domain_id?: string | null
  execution_attempt_id?: string | null
  workspace_generation?: number
  managed_paths?: readonly string[]
  captured_logical_sequence?: number
  captured_by_attempt_id?: string | null
  baseline_ref?: string
}>

async function runGit(root: string, args: readonly string[]): Promise<string> {
  try {
    const result = await execFile('git', ['-C', root, ...args], { maxBuffer: 4 * 1024 * 1024 })
    return result.stdout.trimEnd()
  } catch {
    throw new WorkspaceRecoveryError('GIT_INSPECTION_FAILED')
  }
}

async function tryGit(root: string, args: readonly string[]): Promise<string | null> {
  try { return await runGit(root, args) } catch { return null }
}

function parseStatus(raw: string): { tracked: readonly string[], untracked: readonly string[] } {
  const tracked: string[] = []
  const untracked: string[] = []
  for (const rawEntry of raw.split('\0').filter(Boolean)) {
    const status = rawEntry.slice(0, 2)
    const rawPath = rawEntry.slice(3)
    const displayPath = rawPath.includes(' -> ') ? rawPath.slice(rawPath.lastIndexOf(' -> ') + 4) : rawPath
    const normalized = normalizeLogicalPath(displayPath)
    if (status === '??') untracked.push(normalized)
    else tracked.push(`${status}:${normalized}`)
  }
  return { tracked: sortedUnique(tracked, 'tracked_status'), untracked: sortedUnique(untracked, 'untracked_paths') }
}

async function managedFileAt(root: string, logicalPath: string, gitRoot: string | null): Promise<ManagedFileRef> {
  const normalized = normalizeLogicalPath(logicalPath)
  const target = path.resolve(root, normalized)
  await assertContainedPath(root, target)
  try {
    const information = await lstat(target)
    if (information.isSymbolicLink()) {
      const targetPath = await realpath(target)
      if (!withinRoot(root, targetPath)) throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
      return createManagedFileRef({ logical_path: normalized, content_digest: null, file_kind: 'SYMLINK', exists: true, size: information.size })
    }
    if (information.isDirectory()) return createManagedFileRef({ logical_path: normalized, content_digest: null, file_kind: 'DIRECTORY', exists: true, size: null })
    const contents = await readFile(target)
    const semanticDigest = gitRoot === null
      ? null
      : await tryGit(gitRoot, ['hash-object', `--path=${normalized}`, target])
    return createManagedFileRef({ logical_path: normalized, content_digest: semanticDigest === null
      ? fileDigest(contents)
      : sha256Canonical({ git_blob: semanticDigest }), file_kind: 'FILE', exists: true, size: information.size })
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error
    if (isIoCode(error, 'ENOENT')) return createManagedFileRef({ logical_path: normalized, content_digest: null, file_kind: 'MISSING', exists: false, size: null })
    throw new WorkspaceRecoveryError('WORKSPACE_INSPECTION_FAILED')
  }
}

export async function inspectWorkspace(input: InspectWorkspaceInput): Promise<WorkspaceObservation> {
  const workspaceRoot = path.resolve(text(input.workspace_root, 'workspace_root'))
  let information
  try { information = await stat(workspaceRoot) } catch { throw new WorkspaceRecoveryError('WORKSPACE_MISSING') }
  if (!information.isDirectory()) throw new WorkspaceRecoveryError('WORKSPACE_MISSING')

  const gitRootRaw = await tryGit(workspaceRoot, ['rev-parse', '--show-toplevel'])
  const isGitBacked = gitRootRaw !== null
  const gitRoot = gitRootRaw === null ? null : path.resolve(gitRootRaw)
  const commonDirRaw = gitRoot === null ? null : await runGit(gitRoot, ['rev-parse', '--git-common-dir'])
  const commonDir = commonDirRaw === null ? null : path.resolve(gitRoot!, commonDirRaw)
  const head = gitRoot === null ? null : await tryGit(gitRoot, ['rev-parse', 'HEAD'])
  const tree = gitRoot === null || head === null ? null : await tryGit(gitRoot, ['rev-parse', 'HEAD^{tree}'])
  const indexDigest = gitRoot === null
    ? null
    : sha256Canonical((await runGit(gitRoot, ['ls-files', '-s', '-z'])).split('\0').filter(Boolean).sort())
  const statusRaw = gitRoot === null ? '' : await runGit(gitRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const parsedStatus = parseStatus(statusRaw)
  const repositoryIdentity = commonDir === null
    ? `repo-${sha256Canonical({ kind: 'NON_GIT', workspace_id: input.workspace_id ?? null, task_id: input.task_id })}`
    : `repo-${sha256Canonical({ kind: 'GIT', common_dir: commonDir })}`
  const baselineRef = input.baseline_ref ?? head ?? `managed-${input.workspace_id ?? 'workspace'}`
  const identity = createWorkspaceIdentity({
    workspace_id: input.workspace_id,
    workflow_id: input.workflow_id,
    task_id: input.task_id,
    repository_identity: repositoryIdentity,
    workspace_root_locator: workspaceRoot,
    execution_domain_id: input.execution_domain_id ?? null,
    execution_attempt_id: input.execution_attempt_id ?? null,
    baseline_ref: baselineRef,
    workspace_generation: input.workspace_generation ?? 1,
  })
  const managed = []
  for (const managedPath of input.managed_paths ?? []) managed.push(await managedFileAt(workspaceRoot, managedPath, gitRoot))
  const trackedStateDigest = sha256Canonical({
    head,
    tree,
    index_digest: indexDigest,
    tracked_status: parsedStatus.tracked,
  })
  const untrackedInventoryDigest = sha256Canonical({ paths: parsedStatus.untracked })
  const state = createWorkspaceStateRef({
    workspace_id: identity.workspace_id,
    repository_identity: identity.repository_identity,
    workspace_generation: identity.workspace_generation,
    baseline_kind: isGitBacked ? 'GIT_COMMIT' : 'NON_GIT_MANAGED',
    git_head_ref: head,
    git_tree_ref: tree,
    git_index_digest: indexDigest,
    tracked_state_digest: trackedStateDigest,
    untracked_inventory_digest: untrackedInventoryDigest,
    untracked_paths: parsedStatus.untracked,
    managed_file_refs: managed,
    captured_by_attempt_id: input.captured_by_attempt_id ?? input.execution_attempt_id ?? null,
    captured_logical_sequence: input.captured_logical_sequence ?? 0,
  })
  return Object.freeze({
    identity,
    state,
    workspace_root: workspaceRoot,
    git_root: gitRoot,
    git_common_dir: commonDir,
    is_git_backed: isGitBacked,
    tracked_status: parsedStatus.tracked,
    untracked_paths: parsedStatus.untracked,
  })
}

export type WorkspaceRecoveryResult = Readonly<{
  status: WorkspaceRecoveryResultState
  trust: WorkspaceTrustState
  blocking: boolean
  reason_codes: readonly string[]
  affected_paths: readonly string[]
  expected_state: WorkspaceStateRef | null
  observed_state: WorkspaceStateRef | null
}>

export type RecoveryWorkspaceApprovedPostState = Readonly<{
  logical_path: string
  content_digest: string
  workspace_content_digest: string
}>

function stateMap(state: WorkspaceStateRef): Map<string, ManagedFileRef> {
  return new Map(state.managed_file_refs.map(ref => [ref.logical_path, ref]))
}

function sameManaged(left: ManagedFileRef | undefined, right: ManagedFileRef | undefined): boolean {
  return left?.logical_path === right?.logical_path
    && left?.content_digest === right?.content_digest
    && left?.file_kind === right?.file_kind
    && left?.exists === right?.exists
}

export function compareWorkspaceState(input: Readonly<{
  expected: WorkspaceStateRef
  observed: WorkspaceStateRef | null
  known_post_state?: Readonly<Record<string, string | null>>
}>): WorkspaceRecoveryResult {
  const expected = parseWorkspaceStateRef(input.expected)
  if (input.observed === null) {
    return Object.freeze({ status: 'MISSING', trust: 'MISSING', blocking: true, reason_codes: ['WORKSPACE_MISSING'], affected_paths: [], expected_state: expected, observed_state: null })
  }
  const observed = parseWorkspaceStateRef(input.observed)
  const reasons: string[] = []
  const affected = new Set<string>()
  if (expected.workspace_id !== observed.workspace_id || expected.repository_identity !== observed.repository_identity) {
    return Object.freeze({ status: 'RESTORE_REQUIRED', trust: 'BASELINE_MISMATCH', blocking: true, reason_codes: ['WORKSPACE_IDENTITY_MISMATCH'], affected_paths: [], expected_state: expected, observed_state: observed })
  }
  if (expected.git_head_ref !== observed.git_head_ref || expected.git_tree_ref !== observed.git_tree_ref) {
    reasons.push('WORKSPACE_BASELINE_MISMATCH')
  }
  if (expected.state_digest === observed.state_digest && reasons.length === 0) {
    return Object.freeze({ status: 'STABLE_MATCH', trust: 'STABLE_MATCH', blocking: false, reason_codes: [], affected_paths: [], expected_state: expected, observed_state: observed })
  }
  if (expected.git_index_digest !== observed.git_index_digest) reasons.push('GIT_STATE_DIVERGED')
  if (expected.tracked_state_digest !== observed.tracked_state_digest) reasons.push('WORKSPACE_DIRTY_AFTER_CRASH')
  const expectedUntracked = new Set(expected.untracked_paths)
  const unknownUntracked = observed.untracked_paths.filter(item => !expectedUntracked.has(item))
  if (unknownUntracked.length > 0) {
    unknownUntracked.forEach(item => affected.add(item))
    reasons.push('UNTRACKED_STATE_UNSAFE')
  }
  const expectedFiles = stateMap(expected)
  const observedFiles = stateMap(observed)
  for (const pathName of new Set([...expectedFiles.keys(), ...observedFiles.keys()])) {
    const before = expectedFiles.get(pathName)
    const after = observedFiles.get(pathName)
    if (!sameManaged(before, after)) affected.add(pathName)
  }
  const knownPost = input.known_post_state ?? {}
  const changedPaths = [...affected]
  const allExpectedPost = changedPaths.length > 0 && changedPaths.every(pathName => {
    const expectedPost = knownPost[pathName]
    if (expectedPost === undefined) return false
    return observedFiles.get(pathName)?.content_digest === expectedPost
  })
  const anyThirdState = changedPaths.some(pathName => {
    const expectedPost = knownPost[pathName]
    if (expectedPost === undefined) return false
    const observedDigest = observedFiles.get(pathName)?.content_digest ?? null
    const expectedDigest = expectedFiles.get(pathName)?.content_digest ?? null
    return observedDigest !== expectedDigest && observedDigest !== expectedPost
  })
  if (anyThirdState) {
    reasons.push('WORKSPACE_EXTERNAL_DIVERGENCE')
    return Object.freeze({ status: 'EXTERNAL_DIVERGENCE', trust: 'DIVERGED_EXTERNALLY', blocking: true, reason_codes: Object.freeze([...new Set(reasons)]), affected_paths: Object.freeze(changedPaths.sort()), expected_state: expected, observed_state: observed })
  }
  const missingManaged = [...expectedFiles.values()].filter(ref => ref.exists && !observedFiles.get(ref.logical_path)?.exists).map(ref => ref.logical_path)
  if (missingManaged.length > 0) {
    missingManaged.forEach(item => affected.add(item))
    reasons.push('WORKSPACE_MISSING')
    return Object.freeze({ status: 'MISSING', trust: 'MISSING', blocking: true, reason_codes: Object.freeze([...new Set(reasons)]), affected_paths: Object.freeze([...affected].sort()), expected_state: expected, observed_state: observed })
  }
  if (allExpectedPost) {
    reasons.push('SIDE_EFFECT_RECONCILIATION_REQUIRED')
    return Object.freeze({ status: 'SIDE_EFFECT_RECONCILIATION_REQUIRED', trust: 'PARTIAL_WRITE_SUSPECTED', blocking: true, reason_codes: Object.freeze([...new Set(reasons)]), affected_paths: Object.freeze(changedPaths.sort()), expected_state: expected, observed_state: observed })
  }
  if (unknownUntracked.length > 0) {
    return Object.freeze({ status: 'DIRTY_QUARANTINE_REQUIRED', trust: 'UNTRACKED_UNVERIFIED', blocking: true, reason_codes: Object.freeze([...new Set(reasons)]), affected_paths: Object.freeze(changedPaths.sort()), expected_state: expected, observed_state: observed })
  }
  return Object.freeze({ status: 'DIRTY_QUARANTINE_REQUIRED', trust: 'DIRTY_AFTER_STABLE_SNAPSHOT', blocking: true, reason_codes: Object.freeze([...new Set(reasons.length > 0 ? reasons : ['WORKSPACE_DIRTY_AFTER_CRASH'])]), affected_paths: Object.freeze(changedPaths.sort()), expected_state: expected, observed_state: observed })
}

function normalizeApprovedPostStates(values: readonly RecoveryWorkspaceApprovedPostState[]): readonly RecoveryWorkspaceApprovedPostState[] {
  const normalized = values.map((value, index) => Object.freeze({
    logical_path: normalizeLogicalPath(text(value.logical_path, `approved_post_states[${index}].logical_path`, 1024)),
    content_digest: digest(value.content_digest, `approved_post_states[${index}].content_digest`),
    workspace_content_digest: digest(value.workspace_content_digest, `approved_post_states[${index}].workspace_content_digest`),
  })).sort((left, right) => left.logical_path.localeCompare(right.logical_path))
  if (new Set(normalized.map(value => value.logical_path)).size !== normalized.length) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECORD_INVALID')
  }
  return Object.freeze(normalized)
}

function approvedPostMap(values: readonly RecoveryWorkspaceApprovedPostState[]): Readonly<Record<string, string | null>> {
  return Object.freeze(Object.fromEntries(values.map(value => [value.logical_path, value.workspace_content_digest])))
}

function acceptApprovedReconciledState(
  result: WorkspaceRecoveryResult,
  approvedPostStates: readonly RecoveryWorkspaceApprovedPostState[],
): WorkspaceRecoveryResult {
  if (result.status !== 'SIDE_EFFECT_RECONCILIATION_REQUIRED' || result.affected_paths.length === 0) return result
  const approved = new Map(approvedPostStates.map(value => [value.logical_path, value.workspace_content_digest]))
  if (!result.affected_paths.every(logicalPath => approved.get(logicalPath) === result.observed_state?.managed_file_refs.find(ref => ref.logical_path === logicalPath)?.content_digest)) {
    return result
  }
  return Object.freeze({
    ...result,
    status: 'APPROVED_RECONCILED_MATCH',
    trust: 'STABLE_MATCH',
    blocking: false,
    reason_codes: Object.freeze(['APPROVED_RECONCILED_STATE']),
  })
}

export type WorkspaceArtifactTrustImpact = Readonly<{
  artifact_id: string
  validation_status: ArtifactLineageRecord['validation_status']
  reason_code: 'WORKSPACE_SOURCE_DIGEST_CHANGED'
}>

/**
 * Reuse the existing artifact lineage registry when a recovery-critical file
 * no longer has the stable content identity used by validation.
 */
export function invalidateArtifactsForWorkspaceChange(input: Readonly<{
  expected: WorkspaceStateRef
  observed: WorkspaceStateRef
  lineage: Pick<ArtifactLineageRegistry, 'read' | 'invalidate'>
}>): readonly WorkspaceArtifactTrustImpact[] {
  const expectedFiles = stateMap(parseWorkspaceStateRef(input.expected))
  const observedFiles = stateMap(parseWorkspaceStateRef(input.observed))
  const changedPaths = new Set<string>()
  for (const logicalPath of new Set([...expectedFiles.keys(), ...observedFiles.keys()])) {
    if (!sameManaged(expectedFiles.get(logicalPath), observedFiles.get(logicalPath))) changedPaths.add(logicalPath)
  }
  if (changedPaths.size === 0) return Object.freeze([])
  const impacts: WorkspaceArtifactTrustImpact[] = []
  for (const record of input.lineage.read()) {
    const artifactPath = record.artifact_ref.relative_path.replaceAll('\\', '/')
    if (!changedPaths.has(artifactPath)) continue
    const changed = input.lineage.invalidate(record.artifact_id, 'STALE')
    for (const item of changed) {
      impacts.push(Object.freeze({
        artifact_id: item.artifact_id,
        validation_status: item.validation_status,
        reason_code: 'WORKSPACE_SOURCE_DIGEST_CHANGED',
      }))
    }
  }
  return Object.freeze(impacts)
}

export type WorkspaceQuarantineRecord = Readonly<{
  schema_version: typeof WORKSPACE_SCHEMA_VERSION
  quarantine_id: string
  workspace_id: string
  source_attempt_id: string | null
  observed_state_digest: string
  reason: string
  created_logical_sequence: number
  metadata_digest: string
  quarantine_root: string
}>

type QuarantineCore = Omit<WorkspaceQuarantineRecord, 'metadata_digest'>

export async function quarantineWorkspace(input: Readonly<{
  source_root: string
  destination_root: string
  workspace_id: string
  source_attempt_id?: string | null
  observed_state_digest: string
  reason: string
  created_logical_sequence: number
}>): Promise<WorkspaceQuarantineRecord> {
  const source = path.resolve(text(input.source_root, 'source_root'))
  const destination = path.resolve(text(input.destination_root, 'destination_root'))
  if (source === destination || withinRoot(source, destination)) throw new WorkspaceRecoveryError('WORKSPACE_QUARANTINE_INVALID')
  if (!(await exists(source))) throw new WorkspaceRecoveryError('WORKSPACE_MISSING')
  if (await exists(destination)) throw new WorkspaceRecoveryError('WORKSPACE_QUARANTINE_EXISTS')
  const coreWithoutDigest: QuarantineCore = {
    schema_version: WORKSPACE_SCHEMA_VERSION,
    quarantine_id: `quarantine-${randomUUID()}`,
    workspace_id: text(input.workspace_id, 'workspace_id'),
    source_attempt_id: optionalText(input.source_attempt_id, 'source_attempt_id'),
    observed_state_digest: digest(input.observed_state_digest, 'observed_state_digest'),
    reason: safeMetadata(input.reason, 'reason'),
    created_logical_sequence: integer(input.created_logical_sequence, 'created_logical_sequence'),
    quarantine_root: destination,
  }
  const record = freezeRecord({ ...coreWithoutDigest, metadata_digest: sha256Canonical(coreWithoutDigest) })
  await mkdir(path.dirname(destination), { recursive: true })
  await cp(source, destination, { recursive: true, errorOnExist: true, force: false })
  await atomicReplace(path.join(destination, '.workspace-quarantine.json'), `${JSON.stringify(record)}\n`)
  return record
}

export type RecoveryWorkspaceAdmission = Readonly<{
  schema_version: typeof WORKSPACE_SCHEMA_VERSION
  recovery_workspace_id: string
  workspace_id: string
  source_state_ref: DurableReference
  source_state_digest: string
  workspace_generation: number
  created_for_attempt_id: string | null
  fencing_epoch: number
  root_locator: string
  canonical_root: string
  verified_state_digest: string
  approved_post_states?: readonly RecoveryWorkspaceApprovedPostState[]
  status: 'VERIFIED'
}>

export async function prepareRecoveryWorkspace(input: Readonly<{
  source_root: string
  destination_root: string
  stable_state: WorkspaceStateRef
  workspace_id: string
  workflow_id: string
  task_id: string
  execution_domain_id?: string | null
  execution_attempt_id?: string | null
  fencing_epoch: number
  managed_paths?: readonly string[]
  approved_post_states?: readonly RecoveryWorkspaceApprovedPostState[]
}>): Promise<{ admission: RecoveryWorkspaceAdmission, observation: WorkspaceObservation }> {
  const stable = parseWorkspaceStateRef(input.stable_state)
  const source = path.resolve(text(input.source_root, 'source_root'))
  const destination = path.resolve(text(input.destination_root, 'destination_root'))
  if (!(await exists(source))) throw new WorkspaceRecoveryError('WORKSPACE_MISSING')
  if (await exists(destination)) throw new WorkspaceRecoveryError('RECOVERY_WORKSPACE_EXISTS')
  if (stable.git_head_ref === null) throw new WorkspaceRecoveryError('RECOVERY_WORKSPACE_UNAVAILABLE')
  await mkdir(path.dirname(destination), { recursive: true })
  try {
    await runGit(source, ['worktree', 'add', '--detach', destination, stable.git_head_ref])
    let observation = await inspectWorkspace({
      workspace_root: destination,
      workspace_id: input.workspace_id,
      workflow_id: input.workflow_id,
      task_id: input.task_id,
      execution_domain_id: input.execution_domain_id ?? null,
      execution_attempt_id: input.execution_attempt_id,
      workspace_generation: stable.workspace_generation,
      managed_paths: input.managed_paths ?? stable.managed_file_refs.map(ref => ref.logical_path),
      captured_by_attempt_id: input.execution_attempt_id,
      captured_logical_sequence: 0,
      baseline_ref: stable.git_head_ref,
    })
    const baselineComparison = compareWorkspaceState({ expected: stable, observed: observation.state })
    if (baselineComparison.status !== 'STABLE_MATCH') throw new WorkspaceRecoveryError('RECOVERY_WORKSPACE_VERIFY_FAILED')
    const approvedPostStates = normalizeApprovedPostStates(input.approved_post_states ?? [])
    for (const approved of approvedPostStates) {
      const sourceTarget = path.resolve(source, normalizeLogicalPath(approved.logical_path))
      const destinationTarget = path.resolve(destination, normalizeLogicalPath(approved.logical_path))
      await assertContainedPath(source, sourceTarget)
      await assertContainedPath(destination, destinationTarget)
      const bytes = await readFile(sourceTarget)
      if (fileDigest(bytes) !== approved.content_digest) throw new WorkspaceRecoveryError('RECOVERY_WORKSPACE_POST_STATE_MISMATCH')
      const content = bytes.toString('utf8')
      if (!Buffer.from(content, 'utf8').equals(bytes)) throw new WorkspaceRecoveryError('RECOVERY_WORKSPACE_POST_STATE_UNSUPPORTED')
      await mkdir(path.dirname(destinationTarget), { recursive: true })
      await assertContainedPath(destination, destinationTarget)
      await atomicReplace(destinationTarget, content)
    }
    if (approvedPostStates.length > 0) {
      observation = await inspectWorkspace({
        workspace_root: destination,
        workspace_id: input.workspace_id,
        workflow_id: input.workflow_id,
        task_id: input.task_id,
        execution_domain_id: input.execution_domain_id ?? null,
        execution_attempt_id: input.execution_attempt_id,
        workspace_generation: stable.workspace_generation,
        managed_paths: input.managed_paths ?? stable.managed_file_refs.map(ref => ref.logical_path),
        captured_by_attempt_id: input.execution_attempt_id,
        captured_logical_sequence: 0,
        baseline_ref: stable.git_head_ref,
      })
      const approvedComparison = acceptApprovedReconciledState(
        compareWorkspaceState({ expected: stable, observed: observation.state, known_post_state: approvedPostMap(approvedPostStates) }),
        approvedPostStates,
      )
      if (approvedComparison.blocking) throw new WorkspaceRecoveryError('RECOVERY_WORKSPACE_VERIFY_FAILED')
    }
    const admission: RecoveryWorkspaceAdmission = Object.freeze({
      schema_version: WORKSPACE_SCHEMA_VERSION,
      recovery_workspace_id: `recovery-workspace-${randomUUID()}`,
      workspace_id: stable.workspace_id,
      source_state_ref: workspaceStateReference(stable),
      source_state_digest: stable.state_digest,
      workspace_generation: stable.workspace_generation,
      created_for_attempt_id: input.execution_attempt_id === undefined || input.execution_attempt_id === null
        ? null
        : text(input.execution_attempt_id, 'execution_attempt_id'),
      fencing_epoch: integer(input.fencing_epoch, 'fencing_epoch'),
      root_locator: destination,
      canonical_root: await realpath(destination),
      verified_state_digest: observation.state.state_digest,
      approved_post_states: approvedPostStates,
      status: 'VERIFIED',
    })
    return Object.freeze({ admission, observation })
  } catch (error) {
    await runGit(source, ['worktree', 'remove', '--force', destination]).catch(() => undefined)
    await rm(destination, { recursive: true, force: true }).catch(() => undefined)
    if (error instanceof WorkspaceRecoveryError) throw error
    throw new WorkspaceRecoveryError('RECOVERY_WORKSPACE_CREATE_FAILED')
  }
}

export async function removeRecoveryWorkspace(admission: RecoveryWorkspaceAdmission): Promise<void> {
  const destination = path.resolve(admission.root_locator)
  const gitRoot = await tryGit(destination, ['rev-parse', '--show-toplevel'])
  if (gitRoot !== null) await runGit(path.resolve(gitRoot), ['worktree', 'remove', '--force', destination]).catch(() => undefined)
  await rm(destination, { recursive: true, force: true }).catch(() => undefined)
}

/** Reinspect the complete selected scope; callers cannot narrow managed paths. */
export async function revalidateRecoveryWorkspace(input: Readonly<{
  admission: RecoveryWorkspaceAdmission
  expected: WorkspaceStateRef
  workflow_id: string
  task_id: string
}>): Promise<WorkspaceRecoveryResult> {
  const expected = parseWorkspaceStateRef(input.expected)
  const receipt = input.admission
  const approvedPostStates = normalizeApprovedPostStates(receipt.approved_post_states ?? [])
  if (sha256Canonical(receipt.source_state_ref) !== sha256Canonical(workspaceStateReference(expected))
    || receipt.workspace_id !== expected.workspace_id
    || receipt.workspace_generation !== expected.workspace_generation
    || receipt.source_state_digest !== expected.state_digest) {
    throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_STATE_MISMATCH')
  }
  if (await realpath(receipt.root_locator) !== receipt.canonical_root) {
    throw new WorkspaceRecoveryError('TOCTOU_REVALIDATION_FAILED')
  }
  const observed = await inspectWorkspace({
    workspace_root: receipt.root_locator,
    workflow_id: input.workflow_id,
    task_id: input.task_id,
    workspace_id: expected.workspace_id,
    workspace_generation: expected.workspace_generation,
    managed_paths: expected.managed_file_refs.map(ref => ref.logical_path),
  })
  if (observed.state.state_digest !== receipt.verified_state_digest) {
    throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_REVALIDATION_FAILED')
  }
  const result = acceptApprovedReconciledState(
    compareWorkspaceState({ expected, observed: observed.state, known_post_state: approvedPostMap(approvedPostStates) }),
    approvedPostStates,
  )
  if (result.blocking) throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_REVALIDATION_FAILED')
  return result
}

export async function persistRecoveryWorkspaceMetadata(
  directory: string,
  admission: RecoveryWorkspaceAdmission,
): Promise<void> {
  const target = path.join(directory, 'recovery-workspaces')
  await mkdir(target, { recursive: true })
  const stage = admission.created_for_attempt_id === null ? 'prepared' : 'admitted'
  await atomicReplace(recordPath(target, stage, admission.recovery_workspace_id), `${JSON.stringify(admission)}\n`)
}

export type WorkspaceRecoveryPlan = Readonly<{
  source_root: string
  destination_root: string
  quarantine_root: string
  metadata_directory: string
  artifact_lineage?: ArtifactLineageRegistry
}>

/** Only exact writes and a controlled stable Git baseline are recoverable. */
export async function prepareWorkspaceRecovery(input: Readonly<{
  plan: WorkspaceRecoveryPlan
  state: DurableWorkflowState
  stable: WorkspaceStateRef
  workflow_id: string
  sideEffectStore: DurableSideEffectStore
  fencing_epoch: number
}>): Promise<Readonly<{
  workspace: WorkspaceRecoveryResult
  side_effect: SideEffectRecoveryResult | null
  prepared: RecoveryWorkspaceAdmission | null
  quarantine: WorkspaceQuarantineRecord | null
  artifact_impacts: readonly WorkspaceArtifactTrustImpact[]
}>> {
  const root = input.plan.source_root
  const observation = await inspectWorkspace({
    workspace_root: root,
    workflow_id: input.workflow_id,
    task_id: input.state.workflow.task_id,
    workspace_id: input.stable.workspace_id,
    workspace_generation: input.stable.workspace_generation,
    managed_paths: input.stable.managed_file_refs.map(ref => ref.logical_path),
  })
  const impacts = input.plan.artifact_lineage === undefined ? [] : invalidateArtifactsForWorkspaceChange({
    expected: input.stable, observed: observation.state, lineage: input.plan.artifact_lineage,
  })
  const attempts = new Set(input.state.execution_attempts.map(attempt => attempt.execution_attempt_id))
  const effects = (await input.sideEffectStore.list()).filter(effect => attempts.has(effect.execution_attempt_id))
  let sideEffect: SideEffectRecoveryResult | null = null
  const knownPost: Record<string, string | null> = {}
  const approvedPostStates = new Map<string, RecoveryWorkspaceApprovedPostState>()
  for (const effect of effects) {
    if (effect.effect_class === 'READ_ONLY' || effect.status === 'ABORTED_BEFORE_EXECUTION') continue
    const logicalPath = effect.expected_post_state_ref?.logical_path ?? effect.target_scope_ref
    const target = path.resolve(root, normalizeLogicalPath(logicalPath))
    await assertContainedPath(root, target)
    const result = await reconcileExactFileWrite({
      store: input.sideEffectStore, side_effect_id: effect.side_effect_id,
      target_path: target, execution_attempt_id: effect.execution_attempt_id, fencing_epoch: effect.fencing_epoch,
    })
    sideEffect = result
    if (result.blocking || result.state === 'SAFE_TO_RETRY') break
    // Reconciliation verified raw bytes. Workspace comparison uses the Git
    // clean-filter identity, so use this observation only after that proof.
    const workspacePostDigest = observation.state.managed_file_refs.find(ref => ref.logical_path === logicalPath)?.content_digest ?? null
    knownPost[logicalPath] = workspacePostDigest
    if (result.state === 'RECONCILED_ALREADY_APPLIED'
      && effect.expected_post_state_ref?.content_digest !== null
      && effect.expected_post_state_ref?.content_digest !== undefined
      && workspacePostDigest !== null) {
      approvedPostStates.set(logicalPath, Object.freeze({
        logical_path: logicalPath,
        content_digest: effect.expected_post_state_ref.content_digest,
        workspace_content_digest: workspacePostDigest,
      }))
    }
  }
  let workspace = compareWorkspaceState({ expected: input.stable, observed: observation.state, known_post_state: knownPost })
  if (sideEffect?.blocking || sideEffect?.state === 'SAFE_TO_RETRY') {
    if (sideEffect?.reason_code === 'THIRD_STATE_OBSERVED') {
      workspace = Object.freeze({ ...workspace, status: 'EXTERNAL_DIVERGENCE', trust: 'DIVERGED_EXTERNALLY', blocking: true,
        reason_codes: ['WORKSPACE_EXTERNAL_DIVERGENCE', 'SIDE_EFFECT_STATUS_AMBIGUOUS'] })
    }
    return Object.freeze({ workspace, side_effect: sideEffect, prepared: null, quarantine: null, artifact_impacts: impacts })
  }
  const knownChanges = sideEffect?.state === 'RECONCILED_ALREADY_APPLIED'
    || (workspace.status === 'SIDE_EFFECT_RECONCILIATION_REQUIRED'
      && workspace.affected_paths.every(item => Object.hasOwn(knownPost, item)))
  if (workspace.blocking && !knownChanges) {
    return Object.freeze({ workspace, side_effect: sideEffect, prepared: null, quarantine: null, artifact_impacts: impacts })
  }
  const quarantine = workspace.blocking ? await quarantineWorkspace({
    source_root: root, destination_root: input.plan.quarantine_root,
    workspace_id: input.stable.workspace_id, source_attempt_id: input.state.active_attempt_id,
    observed_state_digest: observation.state.state_digest, reason: 'WORKSPACE_DIRTY_AFTER_CRASH',
    created_logical_sequence: input.state.logical_sequence,
  }) : null
  const prepared = await prepareRecoveryWorkspace({
    source_root: root, destination_root: input.plan.destination_root, stable_state: input.stable,
    workspace_id: input.stable.workspace_id, workflow_id: input.workflow_id, task_id: input.state.workflow.task_id,
    fencing_epoch: input.fencing_epoch,
    approved_post_states: Object.freeze([...approvedPostStates.values()]),
  })
  await persistRecoveryWorkspaceMetadata(input.plan.metadata_directory, prepared.admission)
  workspace = await revalidateRecoveryWorkspace({ admission: prepared.admission, expected: input.stable,
    workflow_id: input.workflow_id, task_id: input.state.workflow.task_id })
  return Object.freeze({ workspace, side_effect: sideEffect, prepared: prepared.admission, quarantine, artifact_impacts: impacts })
}

export type SideEffectStateRef = Readonly<{
  logical_path: string
  exists: boolean
  content_digest: string | null
  file_kind: 'FILE' | 'MISSING'
}>

function stateRef(value: unknown, field: string): SideEffectStateRef {
  const input = object(value, 'SIDE_EFFECT_RECORD_CORRUPT')
  const result: SideEffectStateRef = {
    logical_path: normalizeLogicalPath(text(input.logical_path, `${field}.logical_path`, 1024)),
    exists: input.exists === true,
    content_digest: optionalDigest(input.content_digest, `${field}.content_digest`),
    file_kind: enumValue(input.file_kind, ['FILE', 'MISSING'] as const, `${field}.file_kind`),
  }
  if (result.exists !== (result.file_kind === 'FILE') || (result.exists && result.content_digest === null) || (!result.exists && result.content_digest !== null)) {
    throw new WorkspaceRecoveryError('SIDE_EFFECT_RECORD_CORRUPT')
  }
  return Object.freeze(result)
}

function safeMetadata(value: string, field: string): string {
  if (/api[_-]?key|authorization|secret|credential|private[_-]?reasoning|private[_-]?context|chain[_-]?of[_-]?thought|raw[_-]?command|raw[_-]?conversation|shell[_-]?arg/i.test(value)) {
    throw new WorkspaceRecoveryError('SIDE_EFFECT_POLICY_VIOLATION', `${field} contains sensitive material`)
  }
  return text(value, field, 1024)
}

export type SideEffectRecord = Readonly<{
  schema_version: typeof SIDE_EFFECT_SCHEMA_VERSION
  side_effect_id: string
  record_revision: number
  operation_id: string
  tool_call_id: string | null
  workflow_id: string
  execution_attempt_id: string
  fencing_epoch: number
  tool_name: string
  target_scope_ref: string
  effect_class: SideEffectClass
  replay_safety: ReplaySafetyClass
  intent_digest: string
  pre_state_ref: SideEffectStateRef | null
  expected_post_state_ref: SideEffectStateRef | null
  observed_post_state_ref: SideEffectStateRef | null
  status: SideEffectStatus
  started_logical_sequence: number
  completed_logical_sequence: number | null
  reconciliation_policy: string
  record_digest: string
}>

type SideEffectCore = Omit<SideEffectRecord, 'record_digest'>

function sideEffectCore(input: Omit<SideEffectRecord, 'record_digest'>): SideEffectCore {
  return {
    schema_version: SIDE_EFFECT_SCHEMA_VERSION,
    side_effect_id: safeMetadata(input.side_effect_id, 'side_effect_id'),
    record_revision: integer(input.record_revision, 'record_revision'),
    operation_id: safeMetadata(input.operation_id, 'operation_id'),
    tool_call_id: input.tool_call_id === null ? null : safeMetadata(input.tool_call_id, 'tool_call_id'),
    workflow_id: safeMetadata(input.workflow_id, 'workflow_id'),
    execution_attempt_id: safeMetadata(input.execution_attempt_id, 'execution_attempt_id'),
    fencing_epoch: integer(input.fencing_epoch, 'fencing_epoch'),
    tool_name: safeMetadata(input.tool_name, 'tool_name'),
    target_scope_ref: safeMetadata(input.target_scope_ref, 'target_scope_ref'),
    effect_class: enumValue(input.effect_class, SIDE_EFFECT_CLASSES, 'effect_class'),
    replay_safety: enumValue(input.replay_safety, REPLAY_SAFETY_CLASSES, 'replay_safety'),
    intent_digest: digest(input.intent_digest, 'intent_digest'),
    pre_state_ref: input.pre_state_ref === null ? null : stateRef(input.pre_state_ref, 'pre_state_ref'),
    expected_post_state_ref: input.expected_post_state_ref === null ? null : stateRef(input.expected_post_state_ref, 'expected_post_state_ref'),
    observed_post_state_ref: input.observed_post_state_ref === null ? null : stateRef(input.observed_post_state_ref, 'observed_post_state_ref'),
    status: enumValue(input.status, SIDE_EFFECT_STATUSES, 'status'),
    started_logical_sequence: integer(input.started_logical_sequence, 'started_logical_sequence'),
    completed_logical_sequence: input.completed_logical_sequence === null ? null : integer(input.completed_logical_sequence, 'completed_logical_sequence'),
    reconciliation_policy: safeMetadata(input.reconciliation_policy, 'reconciliation_policy'),
  }
}

export function createSideEffectRecord(input: Readonly<{
  side_effect_id?: string
  operation_id: string
  tool_call_id?: string | null
  workflow_id: string
  execution_attempt_id: string
  fencing_epoch: number
  tool_name: string
  target_scope_ref: string
  effect_class: SideEffectClass
  replay_safety?: ReplaySafetyClass
  pre_state_ref?: SideEffectStateRef | null
  expected_post_state_ref?: SideEffectStateRef | null
  status?: SideEffectStatus
  started_logical_sequence: number
  reconciliation_policy: string
}>): SideEffectRecord {
  const core = sideEffectCore({
    schema_version: SIDE_EFFECT_SCHEMA_VERSION,
    side_effect_id: input.side_effect_id ?? `side-effect-${randomUUID()}`,
    record_revision: 1,
    operation_id: input.operation_id,
    tool_call_id: input.tool_call_id ?? null,
    workflow_id: input.workflow_id,
    execution_attempt_id: input.execution_attempt_id,
    fencing_epoch: input.fencing_epoch,
    tool_name: input.tool_name,
    target_scope_ref: input.target_scope_ref,
    effect_class: input.effect_class,
    replay_safety: input.replay_safety ?? replaySafetyForEffect(input.effect_class),
    intent_digest: sha256Canonical({
      operation_id: input.operation_id,
      tool_name: input.tool_name,
      target_scope_ref: input.target_scope_ref,
      effect_class: input.effect_class,
      pre_state_ref: input.pre_state_ref ?? null,
      expected_post_state_ref: input.expected_post_state_ref ?? null,
    }),
    pre_state_ref: input.pre_state_ref ?? null,
    expected_post_state_ref: input.expected_post_state_ref ?? null,
    observed_post_state_ref: null,
    status: input.status ?? 'INTENT_DURABLE',
    started_logical_sequence: input.started_logical_sequence,
    completed_logical_sequence: null,
    reconciliation_policy: input.reconciliation_policy,
  })
  return freezeRecord({ ...core, record_digest: sha256Canonical(core) })
}

export function parseSideEffectRecord(value: unknown): SideEffectRecord {
  const input = object(value, 'SIDE_EFFECT_RECORD_CORRUPT')
  const core = sideEffectCore({
    schema_version: input.schema_version as typeof SIDE_EFFECT_SCHEMA_VERSION,
    side_effect_id: text(input.side_effect_id, 'side_effect_id'),
    record_revision: integer(input.record_revision, 'record_revision'),
    operation_id: text(input.operation_id, 'operation_id'),
    tool_call_id: input.tool_call_id === null ? null : text(input.tool_call_id, 'tool_call_id'),
    workflow_id: text(input.workflow_id, 'workflow_id'),
    execution_attempt_id: text(input.execution_attempt_id, 'execution_attempt_id'),
    fencing_epoch: integer(input.fencing_epoch, 'fencing_epoch'),
    tool_name: text(input.tool_name, 'tool_name'),
    target_scope_ref: text(input.target_scope_ref, 'target_scope_ref'),
    effect_class: input.effect_class as SideEffectClass,
    replay_safety: input.replay_safety as ReplaySafetyClass,
    intent_digest: text(input.intent_digest, 'intent_digest'),
    pre_state_ref: input.pre_state_ref === null ? null : stateRef(input.pre_state_ref, 'pre_state_ref'),
    expected_post_state_ref: input.expected_post_state_ref === null ? null : stateRef(input.expected_post_state_ref, 'expected_post_state_ref'),
    observed_post_state_ref: input.observed_post_state_ref === null ? null : stateRef(input.observed_post_state_ref, 'observed_post_state_ref'),
    status: input.status as SideEffectStatus,
    started_logical_sequence: integer(input.started_logical_sequence, 'started_logical_sequence'),
    completed_logical_sequence: input.completed_logical_sequence === null ? null : integer(input.completed_logical_sequence, 'completed_logical_sequence'),
    reconciliation_policy: text(input.reconciliation_policy, 'reconciliation_policy'),
  })
  if (core.schema_version !== SIDE_EFFECT_SCHEMA_VERSION || digest(input.record_digest, 'record_digest') !== sha256Canonical(core)) {
    throw new WorkspaceRecoveryError('SIDE_EFFECT_DIGEST_MISMATCH')
  }
  return freezeRecord({ ...core, record_digest: input.record_digest as string })
}

export function replaySafetyForEffect(effectClass: SideEffectClass): ReplaySafetyClass {
  switch (effectClass) {
    case 'READ_ONLY': return 'SAFE_TO_REPLAY'
    case 'EXACT_FILE_WRITE': return 'RECONCILIABLE_BEFORE_REPLAY'
    case 'EXTERNAL_IDEMPOTENT': return 'IDEMPOTENT_WITH_IDENTITY'
    case 'OPAQUE_MUTATION': return 'UNKNOWN'
    case 'DESTRUCTIVE_MUTATION': return 'NOT_SAFE_TO_REPLAY'
    case 'EXTERNAL_NON_IDEMPOTENT': return 'NOT_SAFE_TO_REPLAY'
  }
}

export class DurableSideEffectStore {
  readonly directory: string

  constructor(directory: string) {
    this.directory = path.join(directory, 'side-effects')
  }

  async writeIntent(record: SideEffectRecord): Promise<{ kind: 'ADMITTED' | 'DUPLICATE', record: SideEffectRecord }> {
    const normalized = parseSideEffectRecord(record)
    const file = recordPath(this.directory, 'side-effect', normalized.side_effect_id)
    return withWriterGate(this.directory, async () => {
      if (await exists(file)) {
        const existing = await this.readFile(file)
        if (existing.record_digest !== normalized.record_digest) throw new WorkspaceRecoveryError('SIDE_EFFECT_IDENTITY_CONFLICT')
        return Object.freeze({ kind: 'DUPLICATE' as const, record: existing })
      }
      await mkdir(this.directory, { recursive: true })
      await atomicReplace(file, `${JSON.stringify(normalized)}\n`)
      return Object.freeze({ kind: 'ADMITTED' as const, record: normalized })
    })
  }

  async update(
    sideEffectId: string,
    update: Readonly<{
      status: SideEffectStatus
      observed_post_state_ref?: SideEffectStateRef | null
      completed_logical_sequence?: number | null
    }>,
  ): Promise<SideEffectRecord> {
    const file = recordPath(this.directory, 'side-effect', text(sideEffectId, 'side_effect_id'))
    return withWriterGate(this.directory, async () => {
      const current = await this.readFile(file)
      const nextCore = sideEffectCore({
        ...current,
        record_revision: current.record_revision + 1,
        status: update.status,
        observed_post_state_ref: update.observed_post_state_ref === undefined
          ? current.observed_post_state_ref
          : update.observed_post_state_ref,
        completed_logical_sequence: update.completed_logical_sequence === undefined
          ? current.completed_logical_sequence
          : update.completed_logical_sequence,
      })
      const next = freezeRecord({ ...nextCore, record_digest: sha256Canonical(nextCore) })
      await atomicReplace(file, `${JSON.stringify(next)}\n`)
      return next
    })
  }

  async read(sideEffectId: string): Promise<SideEffectRecord> {
    return this.readFile(recordPath(this.directory, 'side-effect', text(sideEffectId, 'side_effect_id')))
  }

  async list(): Promise<readonly SideEffectRecord[]> {
    let names: string[]
    try { names = await readdir(this.directory) } catch (error) {
      if (isIoCode(error, 'ENOENT')) return []
      throw new WorkspaceRecoveryError('SIDE_EFFECT_RECORD_CORRUPT')
    }
    const records: SideEffectRecord[] = []
    for (const name of names.filter(item => item.startsWith('side-effect-') && item.endsWith('.json'))) {
      records.push(await this.readFile(path.join(this.directory, name)))
    }
    return Object.freeze(records)
  }

  async reference(sideEffectId: string): Promise<DurableReference> {
    const record = await this.read(sideEffectId)
    return sideEffectReference(record)
  }

  private async readFile(file: string): Promise<SideEffectRecord> {
    return parseSideEffectRecord(await readJson(file, 'SIDE_EFFECT_NOT_FOUND'))
  }
}

export function sideEffectReference(record: SideEffectRecord): DurableReference {
  const parsed = parseSideEffectRecord(record)
  return Object.freeze({ ref: parsed.side_effect_id, digest: parsed.record_digest, generation: parsed.record_revision, durability: 'DURABLE' })
}

export function createFileStateRef(logicalPath: string, exists: boolean, contentDigest: string | null): SideEffectStateRef {
  return Object.freeze({
    logical_path: normalizeLogicalPath(logicalPath),
    exists,
    content_digest: exists ? digest(contentDigest, 'content_digest') : null,
    file_kind: exists ? 'FILE' : 'MISSING',
  })
}

export async function readFileState(targetPath: string, logicalPath = path.basename(targetPath)): Promise<SideEffectStateRef> {
  try {
    const information = await lstat(targetPath)
    if (!information.isFile()) throw new WorkspaceRecoveryError('SIDE_EFFECT_TARGET_INVALID')
    return createFileStateRef(logicalPath, true, fileDigest(await readFile(targetPath)))
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error
    if (isIoCode(error, 'ENOENT')) return createFileStateRef(logicalPath, false, null)
    throw new WorkspaceRecoveryError('SIDE_EFFECT_TARGET_INVALID')
  }
}

export type ExactWriteMutationInput = Readonly<{
  store: DurableSideEffectStore
  target_path: string
  logical_path: string
  content: string
  workflow_id: string
  task_id?: string
  run_id?: string
  execution_attempt_id: string
  fencing_epoch: number
  operation_id?: string
  tool_call_id?: string | null
  tool_name?: string
  target_scope_ref?: string
  logical_sequence: number
  workspace_root: string
  workflow_store: DurableWorkflowStateStore
  lease: LeaseToken
  workload_guard?: WorkloadAdmissionGuard
  on_mutation_applied?: () => Promise<void>
}>

export async function executeExactFileWrite(input: ExactWriteMutationInput): Promise<SideEffectRecord> {
  if (input.workflow_store === undefined || input.lease === undefined) {
    throw new WorkspaceRecoveryError('STALE_ATTEMPT_MUTATION_FENCED')
  }
  const desiredDigest = fileDigest(Buffer.from(input.content, 'utf8'))
  const expected = createFileStateRef(input.logical_path, true, desiredDigest)
  const target = path.resolve(text(input.target_path, 'target_path'))
  const workspaceRoot = path.resolve(text(input.workspace_root, 'workspace_root'))
  if (path.resolve(workspaceRoot, normalizeLogicalPath(input.logical_path)) !== target) {
    throw new WorkspaceRecoveryError('WORKSPACE_SCOPE_ESCAPE')
  }
  return input.workflow_store.withMutationAuthority(
    input.lease,
    input.execution_attempt_id,
    input.fencing_epoch,
    async () => {
      if (input.workload_guard?.assertMutationWithinAuthority) {
        await input.workload_guard.assertMutationWithinAuthority()
      } else {
        await input.workload_guard?.assertMutation()
      }
      await assertContainedPath(workspaceRoot, target)
      const before = await readFileState(target, input.logical_path)
      const operationId = input.operation_id ?? `operation-${randomUUID()}`
      if (before.exists && before.content_digest === desiredDigest) {
        return createSideEffectRecord({
          operation_id: operationId,
          tool_call_id: input.tool_call_id ?? null,
          workflow_id: input.workflow_id,
          execution_attempt_id: input.execution_attempt_id,
          fencing_epoch: input.fencing_epoch,
          tool_name: input.tool_name ?? 'write_file',
          target_scope_ref: input.target_scope_ref ?? input.logical_path,
          effect_class: 'EXACT_FILE_WRITE',
          pre_state_ref: before,
          expected_post_state_ref: expected,
          status: 'RECONCILED',
          started_logical_sequence: input.logical_sequence,
          reconciliation_policy: 'EXACT_CONTENT_DIGEST',
        })
      }
      const intent = createSideEffectRecord({
        operation_id: operationId,
        tool_call_id: input.tool_call_id ?? null,
        workflow_id: input.workflow_id,
        execution_attempt_id: input.execution_attempt_id,
        fencing_epoch: input.fencing_epoch,
        tool_name: input.tool_name ?? 'write_file',
        target_scope_ref: input.target_scope_ref ?? input.logical_path,
        effect_class: 'EXACT_FILE_WRITE',
        pre_state_ref: before,
        expected_post_state_ref: expected,
        started_logical_sequence: input.logical_sequence,
        reconciliation_policy: 'EXACT_CONTENT_DIGEST',
      })
      const durable = (await input.store.writeIntent(intent)).record
      await input.store.update(durable.side_effect_id, { status: 'EXECUTION_STARTED' })
      await assertContainedPath(workspaceRoot, target)
      await mkdir(path.dirname(target), { recursive: true })
      await assertContainedPath(workspaceRoot, target)
      await atomicReplace(target, input.content, async () => {
        await assertContainedPath(workspaceRoot, target)
        if (!sameStateRef(before, await readFileState(target, input.logical_path))) {
          throw new WorkspaceRecoveryError('SIDE_EFFECT_STATUS_AMBIGUOUS')
        }
      })
      await input.on_mutation_applied?.()
      const observed = await readFileState(target, input.logical_path)
      return input.store.update(durable.side_effect_id, {
        status: 'COMMITTED_OBSERVED',
        observed_post_state_ref: observed,
        completed_logical_sequence: input.logical_sequence + 1,
      })
    },
  ).catch(error => {
    if (isIoCode(error, 'FENCED_WRITER')) throw new WorkspaceRecoveryError('STALE_ATTEMPT_MUTATION_FENCED')
    throw error
  })
}

export type SideEffectRecoveryResult = Readonly<{
  state: SideEffectRecoveryResultState
  blocking: boolean
  reason_code: string
  record: SideEffectRecord
  observed_post_state_ref: SideEffectStateRef | null
}>

function sameStateRef(left: SideEffectStateRef | null, right: SideEffectStateRef | null): boolean {
  return left?.logical_path === right?.logical_path
    && left?.exists === right?.exists
    && left?.content_digest === right?.content_digest
    && left?.file_kind === right?.file_kind
}

export function assertSideEffectFence(record: SideEffectRecord, executionAttemptId: string, fencingEpoch: number): void {
  if (record.execution_attempt_id !== executionAttemptId || record.fencing_epoch !== fencingEpoch) {
    throw new WorkspaceRecoveryError('STALE_ATTEMPT_MUTATION_FENCED')
  }
}

export async function reconcileExactFileWrite(input: Readonly<{
  store: DurableSideEffectStore
  side_effect_id: string
  target_path: string
  execution_attempt_id: string
  fencing_epoch: number
}>): Promise<SideEffectRecoveryResult> {
  const record = await input.store.read(input.side_effect_id)
  try { assertSideEffectFence(record, input.execution_attempt_id, input.fencing_epoch) } catch {
    return Object.freeze({ state: 'AMBIGUOUS_BLOCK', blocking: true, reason_code: 'STALE_ATTEMPT_MUTATION_FENCED', record, observed_post_state_ref: null })
  }
  if (record.effect_class !== 'EXACT_FILE_WRITE' || record.expected_post_state_ref === null) {
    const updated = await input.store.update(record.side_effect_id, { status: 'STATUS_AMBIGUOUS' })
    return Object.freeze({ state: 'MANUAL_INSPECTION_REQUIRED', blocking: true, reason_code: 'SIDE_EFFECT_REPLAY_UNSAFE', record: updated, observed_post_state_ref: null })
  }
  const observed = await readFileState(input.target_path, record.expected_post_state_ref.logical_path)
  if (sameStateRef(observed, record.expected_post_state_ref)) {
    const updated = await input.store.update(record.side_effect_id, { status: 'RECONCILED', observed_post_state_ref: observed })
    return Object.freeze({ state: 'RECONCILED_ALREADY_APPLIED', blocking: false, reason_code: 'EXPECTED_POST_STATE_OBSERVED', record: updated, observed_post_state_ref: observed })
  }
  if (sameStateRef(observed, record.pre_state_ref)) {
    const updated = await input.store.update(record.side_effect_id, { status: 'RECONCILED', observed_post_state_ref: observed })
    return Object.freeze({ state: 'SAFE_TO_RETRY', blocking: false, reason_code: 'PRE_STATE_UNCHANGED', record: updated, observed_post_state_ref: observed })
  }
  const updated = await input.store.update(record.side_effect_id, { status: 'STATUS_AMBIGUOUS', observed_post_state_ref: observed })
  return Object.freeze({ state: 'AMBIGUOUS_BLOCK', blocking: true, reason_code: 'THIRD_STATE_OBSERVED', record: updated, observed_post_state_ref: observed })
}

export function classifySideEffect(effectClass: SideEffectClass): Readonly<{ effect_class: SideEffectClass, replay_safety: ReplaySafetyClass, blocking: boolean }> {
  const replay_safety = replaySafetyForEffect(effectClass)
  return Object.freeze({ effect_class: effectClass, replay_safety, blocking: replay_safety === 'UNKNOWN' || replay_safety === 'NOT_SAFE_TO_REPLAY' })
}

export function classifyOperationReplay(operation: string): Readonly<{ effect_class: SideEffectClass, replay_safety: ReplaySafetyClass, automatic_replay: boolean }> {
  const normalized = operation.toLowerCase()
  if (['read_file', 'stat', 'list_files', 'git_status', 'git_diff', 'git_show', 'read_only_shell'].includes(normalized)) {
    return Object.freeze({ effect_class: 'READ_ONLY', replay_safety: 'SAFE_TO_REPLAY', automatic_replay: true })
  }
  if (normalized === 'write_file') {
    return Object.freeze({ effect_class: 'EXACT_FILE_WRITE', replay_safety: 'RECONCILIABLE_BEFORE_REPLAY', automatic_replay: false })
  }
  if (['external_idempotent'].includes(normalized)) {
    return Object.freeze({ effect_class: 'EXTERNAL_IDEMPOTENT', replay_safety: 'IDEMPOTENT_WITH_IDENTITY', automatic_replay: false })
  }
  if (['git_reset', 'git_clean', 'delete', 'rename', 'append', 'mutating_shell', 'external_non_idempotent'].includes(normalized)) {
    return Object.freeze({
      effect_class: normalized.startsWith('git_') || ['delete', 'rename', 'append'].includes(normalized) ? 'DESTRUCTIVE_MUTATION' : normalized === 'external_non_idempotent' ? 'EXTERNAL_NON_IDEMPOTENT' : 'OPAQUE_MUTATION',
      replay_safety: 'NOT_SAFE_TO_REPLAY',
      automatic_replay: false,
    })
  }
  return Object.freeze({ effect_class: 'OPAQUE_MUTATION', replay_safety: 'UNKNOWN', automatic_replay: false })
}

export function assertPreSideEffectAnchor(effectClass: SideEffectClass, anchorRef: DurableReference | null | undefined): void {
  if ((effectClass === 'DESTRUCTIVE_MUTATION' || effectClass === 'OPAQUE_MUTATION')
    && (anchorRef === null || anchorRef === undefined)) {
    throw new WorkspaceRecoveryError('PRE_SIDE_EFFECT_ANCHOR_REQUIRED')
  }
}

export type WorkspaceSideEffectReadiness = Readonly<{
  status: 'READY_TO_RESUME_EXECUTION' | 'WORKSPACE_INVALID' | 'WORKSPACE_DIRTY' | 'WORKSPACE_DIVERGED' | 'WORKSPACE_QUARANTINED' | 'SIDE_EFFECT_AMBIGUOUS' | 'SIDE_EFFECT_RECONCILIATION_REQUIRED' | 'CONTEXT_INVALID' | 'LEASE_CONFLICT'
  blocking: boolean
  safe_to_resume_execution: boolean
  reason_codes: readonly string[]
}>

export function evaluateWorkspaceSideEffectReadiness(input: Readonly<{
  components_safe: boolean
  context_safe: boolean
  lease_valid: boolean
  workspace: WorkspaceRecoveryResult
  side_effect: SideEffectRecoveryResult | null
  recovery_workspace?: RecoveryWorkspaceAdmission | null
}>): WorkspaceSideEffectReadiness {
  const reasons: string[] = []
  const workspaceReady = input.workspace.status === 'STABLE_MATCH' || input.workspace.status === 'APPROVED_RECONCILED_MATCH'
  if (!input.lease_valid) reasons.push('LEASE_CONFLICT')
  if (!input.components_safe) reasons.push('RECOVERY_COMPONENT_INVALID')
  if (!input.context_safe) reasons.push('CONTEXT_INVALID')
  if (!workspaceReady || input.workspace.blocking) {
    reasons.push(...input.workspace.reason_codes)
  }
  if (input.side_effect !== null) {
    if (input.side_effect.blocking) reasons.push(`SIDE_EFFECT_${input.side_effect.state}`)
    else if (input.side_effect.state === 'SAFE_TO_RETRY') reasons.push('SIDE_EFFECT_RECONCILIATION_REQUIRED')
  }
  if (input.recovery_workspace?.status !== 'VERIFIED') reasons.push('WORKSPACE_RECOVERY_REQUIRED')
  let status: WorkspaceSideEffectReadiness['status'] = 'READY_TO_RESUME_EXECUTION'
  if (!input.lease_valid) status = 'LEASE_CONFLICT'
  else if (!input.context_safe) status = 'CONTEXT_INVALID'
  else if (input.workspace.status === 'EXTERNAL_DIVERGENCE') status = 'WORKSPACE_DIVERGED'
  else if (input.workspace.status === 'DIRTY_QUARANTINE_REQUIRED') status = 'WORKSPACE_DIRTY'
  else if (input.workspace.status === 'SIDE_EFFECT_RECONCILIATION_REQUIRED') status = 'SIDE_EFFECT_RECONCILIATION_REQUIRED'
  else if (!workspaceReady) status = 'WORKSPACE_INVALID'
  else if (input.side_effect?.blocking === true) status = 'SIDE_EFFECT_AMBIGUOUS'
  else if (input.side_effect?.state === 'SAFE_TO_RETRY') status = 'SIDE_EFFECT_RECONCILIATION_REQUIRED'
  else if (input.recovery_workspace?.status !== 'VERIFIED') status = 'WORKSPACE_INVALID'
  else if (!input.components_safe) status = 'WORKSPACE_INVALID'
  const blocking = status !== 'READY_TO_RESUME_EXECUTION'
  return Object.freeze({
    status,
    blocking,
    safe_to_resume_execution: !blocking,
    reason_codes: Object.freeze([...new Set(reasons)]),
  })
}

export type WorkspaceAdmissionInput = Readonly<{
  readiness: Readonly<{ blocking: boolean, safe_to_resume_execution?: boolean }>
  workspace_result: WorkspaceRecoveryResult
  admission: RecoveryWorkspaceAdmission
  execution_attempt_id: string
  fencing_epoch: number
  expected_state?: WorkspaceStateRef
  workspace_root?: string
  workflow_id?: string
  task_id?: string
  execution_domain_id?: string | null
  managed_paths?: readonly string[]
  workflow_store: DurableWorkflowStateStore
  lease: LeaseToken
}>

export async function admitRecoveryWorkspace(input: WorkspaceAdmissionInput): Promise<RecoveryWorkspaceAdmission> {
  if (input.readiness.blocking || input.readiness.safe_to_resume_execution !== true) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECOVERY_NOT_READY')
  }
  const workspaceReady = input.workspace_result.status === 'STABLE_MATCH' || input.workspace_result.status === 'APPROVED_RECONCILED_MATCH'
  if (!workspaceReady || input.workspace_result.blocking) {
    throw new WorkspaceRecoveryError('WORKSPACE_RECOVERY_NOT_READY')
  }
  if (input.admission.status !== 'VERIFIED'
    || (input.admission.created_for_attempt_id !== null
      && input.admission.created_for_attempt_id !== input.execution_attempt_id)
    || input.admission.fencing_epoch !== input.fencing_epoch) {
    throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_FENCE_MISMATCH')
  }
  const expected = input.expected_state ?? input.workspace_result.expected_state
  if (expected === null) throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_STATE_REQUIRED')
  const normalizedExpected = parseWorkspaceStateRef(expected)
  const expectedReference = workspaceStateReference(normalizedExpected)
  if (input.workspace_result.expected_state === null
    || input.workspace_result.expected_state.state_digest !== normalizedExpected.state_digest
    || input.workspace_result.observed_state === null
    || input.workspace_result.observed_state.state_digest !== input.admission.verified_state_digest
    || input.admission.source_state_ref.ref !== expectedReference.ref
    || input.admission.source_state_ref.digest !== expectedReference.digest
    || input.admission.source_state_ref.generation !== expectedReference.generation
    || input.admission.workspace_id !== normalizedExpected.workspace_id
    || input.admission.source_state_digest !== normalizedExpected.state_digest
    || input.admission.workspace_generation !== normalizedExpected.workspace_generation) {
    throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_STATE_MISMATCH')
  }
  const workspaceRoot = path.resolve(input.admission.root_locator)
  if (input.workspace_root !== undefined && path.resolve(input.workspace_root) !== workspaceRoot) {
    throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_ROOT_MISMATCH')
  }
  if (input.workflow_id === undefined || input.task_id === undefined) {
    throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_CONTEXT_REQUIRED')
  }
  try {
    return await input.workflow_store.withMutationAuthority(
      input.lease,
      input.execution_attempt_id,
      input.fencing_epoch,
      async current => {
        if (current.workspace_state_ref === null || current.workspace_state_ref === undefined
          || sha256Canonical(current.workspace_state_ref) !== sha256Canonical(expectedReference)) {
          throw new WorkspaceRecoveryError('WORKSPACE_ADMISSION_STATE_MISMATCH')
        }
        const stable = normalizedExpected
        const immediate = await revalidateRecoveryWorkspace({
          admission: input.admission,
          expected: stable,
          workflow_id: input.workflow_id!,
          task_id: input.task_id!,
        })
        if (!immediate.blocking) return Object.freeze({ ...input.admission, created_for_attempt_id: input.execution_attempt_id })
        throw new WorkspaceRecoveryError('WORKSPACE_RECOVERY_NOT_READY')
      },
    )
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error
    throw new WorkspaceRecoveryError('STALE_ATTEMPT_MUTATION_FENCED')
  }
}
