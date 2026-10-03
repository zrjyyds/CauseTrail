import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  createExecutionAttempt,
  transitionExecutionAttempt,
  ExecutionAttemptIdSchema,
  type ExecutionAttemptIdentity,
} from '../execution-attempt.js'
import {
  atomicReplace,
  isIoCode,
  withWriterGate,
  type WriterGateRecoveryAuthority,
} from './local-io.js'
import {
  assertStateProgression,
  createManifest,
  DurableStateError,
  DurableWorkflowIdentity,
  DurableWorkflowState,
  DurableReferenceSchema,
  parseManifest,
  parseJsonRecord,
  validateDurableState,
  WorkflowIdentitySchema,
} from './state.js'
import {
  readResumeExecutionEvidence,
  readWorkspaceExecutionBinding,
  resumeExecutionEvidenceReference,
  workspaceExecutionBindingReference,
  type ResumeExecutionEvidence,
  type WorkspaceExecutionBinding,
} from './workspace-resume-guard.js'

const LeaseSchema = z.object({
  schema_version: z.literal(1),
  lease_owner_id: z.string().uuid(),
  workflow: WorkflowIdentitySchema,
  fencing_epoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  state: z.enum(['HELD', 'RELEASED']),
  process_id: z.number().int().positive().nullable(),
  acquired_at: z.string().min(1).max(64),
}).strict()
type LeaseFile = z.infer<typeof LeaseSchema>

const JOURNAL_OPERATIONS = [
  'STATE_WRITE_INTENT', 'STATE_WRITE_COMMITTED', 'ATTEMPT_STARTED', 'ATTEMPT_INTERRUPTED',
] as const
const JournalEntrySchema = z.object({
  schema_version: z.literal(1),
  journal_entry_id: z.string().uuid(),
  workflow: WorkflowIdentitySchema,
  generation: z.number().int().nonnegative(),
  operation: z.enum(JOURNAL_OPERATIONS),
  attempt_id: ExecutionAttemptIdSchema.nullable(),
  logical_sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  payload_digest: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(['INTENT', 'COMMITTED']),
  previous_generation: z.number().int().nonnegative(),
}).strict()
export type RecoveryJournalEntry = z.infer<typeof JournalEntrySchema>

export type LeaseToken = Readonly<{
  lease_owner_id: string
  fencing_epoch: number
  workflow: DurableWorkflowIdentity
}>

export type DurableStateStoreOptions = Readonly<{
  directory: string
  workflow: DurableWorkflowIdentity
  journal_limit_bytes?: number
  manifest_replace_fault?: 'BEFORE' | 'AFTER'
  writer_gate_recovery_authority?: WriterGateRecoveryAuthority
}>

export type AcquireLeaseOptions = Readonly<{
  takeover?: boolean
  lease_owner_id?: string
}>

export type CreateAttemptInput = Readonly<{
  execution_domain_id: string
  task_id: string
  run_id: string
  handoff_id: string
  handoff_revision: number
  parent_attempt_id?: string | null
  recovery_from_attempt_id?: string | null
}>

export type DurableStateStoreFiles = Readonly<{
  manifest: string
  journal: string
  lease: string
  writer_gate: string
}>

function now(): string { return new Date().toISOString() }

function sameWorkflow(left: DurableWorkflowIdentity, right: DurableWorkflowIdentity): boolean {
  return left.task_id === right.task_id && left.run_id === right.run_id
}

function isMissing(error: unknown): boolean { return isIoCode(error, 'ENOENT') }

export class DurableWorkflowStateStore {
  readonly files: DurableStateStoreFiles
  private readonly workflow: DurableWorkflowIdentity
  private readonly journalLimitBytes: number
  private manifestReplaceFault: 'BEFORE' | 'AFTER' | undefined
  private writerGateRecoveryAuthority: WriterGateRecoveryAuthority | undefined

  constructor(options: DurableStateStoreOptions) {
    const parsedWorkflow = WorkflowIdentitySchema.safeParse(options.workflow)
    if (!parsedWorkflow.success) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
    this.workflow = parsedWorkflow.data
    this.journalLimitBytes = options.journal_limit_bytes ?? 1024 * 1024
    this.manifestReplaceFault = options.manifest_replace_fault
    this.writerGateRecoveryAuthority = options.writer_gate_recovery_authority
    this.files = {
      manifest: path.join(options.directory, 'manifest.json'),
      journal: path.join(options.directory, 'recovery.journal'),
      lease: path.join(options.directory, 'lease.json'),
      writer_gate: path.join(options.directory, 'writer.lock'),
    }
  }

  get workflowIdentity(): DurableWorkflowIdentity { return this.workflow }

  setWriterGateRecoveryAuthority(authority: WriterGateRecoveryAuthority | undefined): void {
    this.writerGateRecoveryAuthority = authority
  }

  private withWorkflowWriterGate<T>(action: () => Promise<T>, allowStaleReclaim = false): Promise<T> {
    const authority = this.writerGateRecoveryAuthority
    return withWriterGate(path.dirname(this.files.manifest), action, {
      scope_ref: `workflow:${this.workflow.task_id}:${this.workflow.run_id}`,
      owner: authority ? {
        process_instance_id: authority.process_instance_id,
        process_epoch: authority.process_epoch,
        pid: authority.pid,
        owner_token_ref: authority.owner_token_ref,
      } : undefined,
      recovery: allowStaleReclaim ? authority : undefined,
    })
  }

  async acquireLease(options: AcquireLeaseOptions = {}): Promise<LeaseToken> {
    return this.withWorkflowWriterGate(async () => {
      const existing = await this.readLeaseFile()
      const manifestExists = await this.exists(this.files.manifest)
      const journalExists = await this.existsWithBytes(this.files.journal)
      if (existing === null && (manifestExists || journalExists)) {
        throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      }
      if (existing?.state === 'HELD' && options.takeover !== true) {
        throw new DurableStateError('LEASE_ALREADY_HELD')
      }
      const owner = options.lease_owner_id ?? randomUUID()
      if (!z.string().uuid().safeParse(owner).success) {
        throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      }
      const epoch = existing === null ? 1 : existing.fencing_epoch + 1
      const lease: LeaseFile = {
        schema_version: 1,
        lease_owner_id: owner,
        workflow: this.workflow,
        fencing_epoch: epoch,
        state: 'HELD',
        process_id: typeof process.pid === 'number' ? process.pid : null,
        acquired_at: now(),
      }
      await this.writeLeaseFile(lease)
      return { lease_owner_id: owner, fencing_epoch: epoch, workflow: this.workflow }
    }, options.takeover === true)
  }

  async releaseLease(token: LeaseToken): Promise<void> {
    await this.withWorkflowWriterGate(async () => {
      const lease = await this.assertLeaseUnderGate(token)
      await this.writeLeaseFile({ ...lease, state: 'RELEASED' })
    })
  }

  async createWorkflow(input: {
    current_handoff_ref: DurableWorkflowState['current_handoff_ref']
    current_execution_domain_ref: DurableWorkflowState['current_execution_domain_ref']
    permission_scope_ref: DurableWorkflowState['permission_scope_ref']
    resource_scope_ref: DurableWorkflowState['resource_scope_ref']
    checkpoint_refs?: DurableWorkflowState['checkpoint_refs']
    latest_stable_snapshot_ref?: DurableWorkflowState['latest_stable_snapshot_ref']
    budget_state_ref?: DurableWorkflowState['budget_state_ref']
    workspace_state_ref?: DurableWorkflowState['workspace_state_ref']
    side_effect_state_ref?: DurableWorkflowState['side_effect_state_ref']
    trace_ref?: DurableWorkflowState['trace_ref']
    context_ref?: DurableWorkflowState['context_ref']
  }, token: LeaseToken): Promise<DurableWorkflowState> {
    return this.withWorkflowWriterGate(async () => {
      await this.assertLeaseUnderGate(token)
      if (await this.exists(this.files.manifest) || await this.existsWithBytes(this.files.journal)) {
        throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      }
      const state: DurableWorkflowState = {
        schema_version: 1,
        workflow: this.workflow,
        state_generation: 1,
        fencing_epoch: token.fencing_epoch,
        lease_owner_id: token.lease_owner_id,
        logical_sequence: 0,
        current_handoff_ref: input.current_handoff_ref,
        current_execution_domain_ref: input.current_execution_domain_ref,
        execution_attempts: [],
        active_attempt_id: null,
        checkpoint_refs: input.checkpoint_refs ?? [],
        latest_stable_snapshot_ref: input.latest_stable_snapshot_ref ?? null,
        failure_refs: [],
        recovery_decision_refs: [],
        budget_state_ref: input.budget_state_ref ?? null,
        budget_recovery_ref: null,
        workspace_state_ref: input.workspace_state_ref ?? null,
        side_effect_state_ref: input.side_effect_state_ref ?? null,
        workspace_admission_ref: null,
        workspace_execution_binding_ref: null,
        resume_execution_evidence_ref: null,
        trace_ref: input.trace_ref ?? null,
        artifact_lineage_head_ref: null,
        context_ref: input.context_ref ?? null,
        permission_scope_ref: input.permission_scope_ref,
        resource_scope_ref: input.resource_scope_ref,
      }
      validateDurableState(state, this.workflow)
      await this.persistManifestUnderGate(state, 0, token, null)
      return state
    })
  }

  async load(): Promise<DurableWorkflowState> {
    let text: string
    try { text = await readFile(this.files.manifest, 'utf8') }
    catch (error) {
      if (isMissing(error)) throw new DurableStateError('DURABLE_STATE_NOT_FOUND')
      throw new DurableStateError('DURABLE_STATE_IO_FAILED')
    }
    return parseManifest(text, this.workflow).payload
  }

  async loadManifest(): Promise<ReturnType<typeof createManifest>> {
    let text: string
    try { text = await readFile(this.files.manifest, 'utf8') }
    catch (error) {
      if (isMissing(error)) throw new DurableStateError('DURABLE_STATE_NOT_FOUND')
      throw new DurableStateError('DURABLE_STATE_IO_FAILED')
    }
    return parseManifest(text, this.workflow)
  }

  async readJournal(): Promise<readonly RecoveryJournalEntry[]> {
    let text: string
    try { text = await readFile(this.files.journal, 'utf8') }
    catch (error) { if (isMissing(error)) return []; throw new DurableStateError('DURABLE_STATE_IO_FAILED') }
    const entries: RecoveryJournalEntry[] = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      const parsed = JournalEntrySchema.safeParse(parseJsonRecord(line))
      if (!parsed.success || !sameWorkflow(parsed.data.workflow, this.workflow)) {
        throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      }
      entries.push(parsed.data)
    }
    return entries
  }

  async commit(
    token: LeaseToken,
    expectedGeneration: number,
    nextState: DurableWorkflowState,
  ): Promise<DurableWorkflowState> {
    return this.withWorkflowWriterGate(async () => {
      const lease = await this.assertLeaseUnderGate(token)
      const current = await this.loadManifestUnderGate()
      return this.commitUnderGate(lease, current.payload, expectedGeneration, nextState)
    })
  }

  async update(
    token: LeaseToken,
    expectedGeneration: number,
    update: (current: DurableWorkflowState) => DurableWorkflowState,
  ): Promise<DurableWorkflowState> {
    return this.withWorkflowWriterGate(async () => {
      const lease = await this.assertLeaseUnderGate(token)
      const current = await this.loadManifestUnderGate()
      if (current.generation !== expectedGeneration) throw new DurableStateError('STALE_STATE_WRITE')
      const updated = update(current.payload)
      return this.commitUnderGate(lease, current.payload, expectedGeneration, {
        ...updated,
        lease_owner_id: lease.lease_owner_id,
        fencing_epoch: lease.fencing_epoch,
      })
    })
  }

  async createAttempt(token: LeaseToken, expectedGeneration: number, input: CreateAttemptInput): Promise<{
    state: DurableWorkflowState
    attempt: ExecutionAttemptIdentity
  }> {
    let created!: ExecutionAttemptIdentity
    const state = await this.update(token, expectedGeneration, current => {
      if (current.active_attempt_id !== null) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      if (input.task_id !== this.workflow.task_id || input.run_id !== this.workflow.run_id
        || input.handoff_id !== current.current_handoff_ref.handoff_id
        || input.handoff_revision !== current.current_handoff_ref.handoff_revision
        || input.execution_domain_id !== current.current_execution_domain_ref.execution_domain_id) {
        throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      }
      created = createExecutionAttempt({
        execution_domain_id: input.execution_domain_id,
        task_id: input.task_id,
        run_id: input.run_id,
        handoff_id: input.handoff_id,
        handoff_revision: input.handoff_revision,
        parent_attempt_id: input.parent_attempt_id ?? null,
        recovery_from_attempt_id: input.recovery_from_attempt_id ?? null,
        attempt_index: current.execution_attempts.length + 1,
        started_logical_sequence: current.logical_sequence + 1,
      })
      return {
        ...current,
        state_generation: current.state_generation + 1,
        logical_sequence: current.logical_sequence + 1,
        execution_attempts: [...current.execution_attempts, created],
        active_attempt_id: created.execution_attempt_id,
      }
    })
    return { state, attempt: created }
  }

  async transitionAttempt(
    token: LeaseToken,
    expectedGeneration: number,
    attemptId: string,
    status: ExecutionAttemptIdentity['status'],
    failureRef: string | null = null,
  ): Promise<DurableWorkflowState> {
    return this.update(token, expectedGeneration, current => {
      if (current.active_attempt_id !== attemptId) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      if (status === 'COMPLETED' && current.workspace_admission_ref !== null && current.workspace_admission_ref !== undefined) {
        throw new DurableStateError('RESUME_EVIDENCE_REQUIRED')
      }
      const index = current.execution_attempts.findIndex(attempt => attempt.execution_attempt_id === attemptId)
      if (index < 0) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
      const nextAttempt = transitionExecutionAttempt(
        current.execution_attempts[index]!, status, current.logical_sequence + 1, failureRef,
      )
      return {
        ...current,
        state_generation: current.state_generation + 1,
        logical_sequence: current.logical_sequence + 1,
        execution_attempts: current.execution_attempts.map((attempt, i) => i === index ? nextAttempt : attempt),
        active_attempt_id: nextAttempt.status === 'CREATED' || nextAttempt.status === 'RUNNING'
          ? nextAttempt.execution_attempt_id : null,
      }
    })
  }

  async recordResumeExecutionEvidence(
    token: LeaseToken,
    expectedGeneration: number,
    binding: WorkspaceExecutionBinding,
    evidence: ResumeExecutionEvidence,
  ): Promise<DurableWorkflowState> {
    const bindingRef = workspaceExecutionBindingReference(binding)
    const evidenceRef = resumeExecutionEvidenceReference(evidence)
    return this.update(token, expectedGeneration, current => {
      if (current.active_attempt_id !== evidence.execution_attempt_id
        || current.fencing_epoch !== token.fencing_epoch
        || current.workspace_admission_ref?.ref !== binding.admission_id
        || current.workspace_execution_binding_ref?.ref !== binding.binding_id
        || current.workspace_execution_binding_ref.digest !== bindingRef.digest
        || evidence.binding_id !== binding.binding_id
        || evidence.admission_id !== binding.admission_id
        || evidence.execution_attempt_id !== binding.execution_attempt_id
        || evidence.process_instance_id !== binding.process_instance_id
        || evidence.fencing_epoch !== binding.fencing_epoch
        || evidence.workspace_id !== binding.workspace_id
        || evidence.canonical_root !== binding.canonical_root
        || evidence.workspace_state_ref.digest !== binding.workspace_state_ref.digest) {
        throw new DurableStateError('RESUME_EVIDENCE_INVALID')
      }
      return {
        ...current,
        state_generation: current.state_generation + 1,
        logical_sequence: current.logical_sequence + 1,
        resume_execution_evidence_ref: evidenceRef,
      }
    })
  }

  async completeResumedAttempt(
    token: LeaseToken,
    expectedGeneration: number,
    attemptId: string,
    processInstanceId: string,
  ): Promise<DurableWorkflowState> {
    return this.withWorkflowWriterGate(async () => {
      const lease = await this.assertLeaseUnderGate(token)
      const current = await this.loadManifestUnderGate()
      if (current.generation !== expectedGeneration) throw new DurableStateError('STALE_STATE_WRITE')
      const state = current.payload
      if (state.active_attempt_id !== attemptId
        || state.workspace_admission_ref === null || state.workspace_admission_ref === undefined
        || state.workspace_execution_binding_ref === null || state.workspace_execution_binding_ref === undefined
        || state.resume_execution_evidence_ref === null || state.resume_execution_evidence_ref === undefined) {
        throw new DurableStateError('RESUME_EVIDENCE_REQUIRED')
      }
      const attempt = state.execution_attempts.find(item => item.execution_attempt_id === attemptId)
      if (attempt === undefined || attempt.status !== 'RUNNING') throw new DurableStateError('RESUME_EVIDENCE_INVALID')
      let binding: WorkspaceExecutionBinding
      let evidence: ResumeExecutionEvidence
      try {
        binding = await readWorkspaceExecutionBinding(path.dirname(this.files.manifest), state.workspace_execution_binding_ref.ref)
        evidence = await readResumeExecutionEvidence(path.dirname(this.files.manifest), state.resume_execution_evidence_ref.ref)
      } catch {
        throw new DurableStateError('RESUME_EVIDENCE_INVALID')
      }
      const bindingRef = workspaceExecutionBindingReference(binding)
      const evidenceRef = resumeExecutionEvidenceReference(evidence)
      if (state.workspace_execution_binding_ref.ref !== binding.binding_id
        || state.workspace_execution_binding_ref.digest !== bindingRef.digest
        || state.resume_execution_evidence_ref.ref !== evidence.evidence_id
        || state.resume_execution_evidence_ref.digest !== evidenceRef.digest
        || state.workspace_admission_ref.ref !== binding.admission_id
        || binding.execution_attempt_id !== attemptId
        || binding.process_instance_id !== processInstanceId
        || binding.fencing_epoch !== lease.fencing_epoch
        || binding.workspace_state_ref.digest !== state.workspace_state_ref?.digest
        || evidence.result_code !== 'RESUME_OK'
        || evidence.binding_id !== binding.binding_id
        || evidence.admission_id !== binding.admission_id
        || evidence.execution_attempt_id !== attemptId
        || evidence.process_instance_id !== processInstanceId
        || evidence.fencing_epoch !== lease.fencing_epoch
        || evidence.workspace_state_ref.digest !== binding.workspace_state_ref.digest
        || evidence.canonical_root !== binding.canonical_root
        || evidence.produced_logical_sequence > state.logical_sequence) {
        throw new DurableStateError('RESUME_EVIDENCE_INVALID')
      }
      const index = state.execution_attempts.findIndex(item => item.execution_attempt_id === attemptId)
      if (index < 0) throw new DurableStateError('RESUME_EVIDENCE_INVALID')
      const completed = transitionExecutionAttempt(
        state.execution_attempts[index]!, 'COMPLETED', state.logical_sequence + 1, null,
      )
      return this.commitUnderGate(lease, state, expectedGeneration, {
        ...state,
        state_generation: state.state_generation + 1,
        logical_sequence: state.logical_sequence + 1,
        execution_attempts: state.execution_attempts.map((item, itemIndex) => itemIndex === index ? completed : item),
        active_attempt_id: null,
      })
    })
  }

  async inspectLease(): Promise<LeaseFile | null> { return this.readLeaseFile() }

  /**
   * Validate mutation authority at the operation boundary.
   *
   * A fencing epoch recorded on an operation is only evidence of what the
   * caller believed when the operation was created.  The lease and the
   * authoritative manifest must still name the same live attempt when the
   * mutation is about to start.
   */
  async assertMutationAuthority(
    token: LeaseToken,
    executionAttemptId: string,
    fencingEpoch: number,
  ): Promise<DurableWorkflowState> {
    if (token.fencing_epoch !== fencingEpoch) throw new DurableStateError('FENCED_WRITER')
    return this.withWorkflowWriterGate(async () => {
      return this.assertMutationAuthorityUnderGate(token, executionAttemptId, fencingEpoch)
    })
  }

  /**
   * Hold the workflow writer gate across the caller's mutation boundary.  A
   * check followed by a later filesystem write is insufficient: a takeover
   * can otherwise advance the lease between those two operations.  Recovery
   * mutations use this method so the authority check and the mutation are one
   * local fenced interval.
   */
  async withMutationAuthority<T>(
    token: LeaseToken,
    executionAttemptId: string,
    fencingEpoch: number,
    mutation: (state: DurableWorkflowState) => Promise<T>,
  ): Promise<T> {
    if (token.fencing_epoch !== fencingEpoch) throw new DurableStateError('FENCED_WRITER')
    return this.withWorkflowWriterGate(async () => {
      const current = await this.assertMutationAuthorityUnderGate(token, executionAttemptId, fencingEpoch)
      return mutation(current)
    })
  }

  private async assertMutationAuthorityUnderGate(
    token: LeaseToken,
    executionAttemptId: string,
    fencingEpoch: number,
  ): Promise<DurableWorkflowState> {
    const lease = await this.assertLeaseUnderGate(token)
    const current = (await this.loadManifestUnderGate()).payload
    const active = current.execution_attempts.find(
      attempt => attempt.execution_attempt_id === executionAttemptId,
    )
    if (lease.fencing_epoch !== fencingEpoch
      || current.fencing_epoch !== fencingEpoch
      || current.active_attempt_id !== executionAttemptId
      || active === undefined
      || (active.status !== 'CREATED' && active.status !== 'RUNNING')) {
      throw new DurableStateError('FENCED_WRITER')
    }
    return current
  }

  private async commitUnderGate(
    lease: LeaseFile,
    current: DurableWorkflowState,
    expectedGeneration: number,
    nextState: DurableWorkflowState,
  ): Promise<DurableWorkflowState> {
    if (current.state_generation !== expectedGeneration) throw new DurableStateError('STALE_STATE_WRITE')
    if (nextState.state_generation !== current.state_generation + 1
      || nextState.fencing_epoch !== lease.fencing_epoch
      || nextState.lease_owner_id !== lease.lease_owner_id
      || !sameWorkflow(nextState.workflow, this.workflow)) {
      throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
    }
    validateDurableState(nextState, this.workflow)
    assertStateProgression(current, nextState)
    await this.persistManifestUnderGate(nextState, current.state_generation, lease, current)
    return nextState
  }

  private async persistManifestUnderGate(
    state: DurableWorkflowState,
    previousGeneration: number,
    lease: LeaseFile | LeaseToken,
    previous: DurableWorkflowState | null,
  ): Promise<void> {
    const manifest = createManifest(state)
    await this.appendJournal({
      generation: manifest.generation,
      operation: 'STATE_WRITE_INTENT',
      attempt_id: state.active_attempt_id,
      logical_sequence: state.logical_sequence,
      payload_digest: manifest.payload_digest,
      status: 'INTENT',
      previous_generation: previousGeneration,
    })
    try {
      await atomicReplace(this.files.manifest, `${JSON.stringify(manifest)}\n`, async () => {
        if (this.manifestReplaceFault === 'BEFORE') {
          this.manifestReplaceFault = undefined
          throw new DurableStateError('DURABLE_STATE_IO_FAILED')
        }
      })
    } catch (error) {
      if (error instanceof DurableStateError) throw error
      throw new DurableStateError('DURABLE_STATE_IO_FAILED')
    }
    if (this.manifestReplaceFault === 'AFTER') {
      this.manifestReplaceFault = undefined
      throw new DurableStateError('COMMIT_OUTCOME_UNKNOWN')
    }
    try {
      await this.appendJournal({
        generation: manifest.generation,
        operation: 'STATE_WRITE_COMMITTED',
        attempt_id: state.active_attempt_id,
        logical_sequence: state.logical_sequence,
        payload_digest: manifest.payload_digest,
        status: 'COMMITTED',
        previous_generation: previousGeneration,
      })
    } catch { throw new DurableStateError('COMMIT_OUTCOME_UNKNOWN') }
    void lease
    void previous
  }

  private async appendJournal(input: Omit<RecoveryJournalEntry, 'schema_version' | 'journal_entry_id' | 'workflow'>): Promise<void> {
    const entry: RecoveryJournalEntry = {
      schema_version: 1, journal_entry_id: randomUUID(), workflow: this.workflow, ...input,
    }
    const line = `${JSON.stringify(entry)}\n`
    let currentBytes = 0
    try { currentBytes = (await stat(this.files.journal)).size }
    catch (error) { if (!isMissing(error)) throw new DurableStateError('DURABLE_STATE_IO_FAILED') }
    if (currentBytes + Buffer.byteLength(line, 'utf8') > this.journalLimitBytes) {
      throw new DurableStateError('JOURNAL_LIMIT_REACHED')
    }
    await mkdir(path.dirname(this.files.journal), { recursive: true })
    const handle = await open(this.files.journal, 'a', 0o600)
    try { await handle.write(line, null, 'utf8'); await handle.sync() }
    finally { await handle.close() }
  }

  private async assertLeaseUnderGate(token: LeaseToken): Promise<LeaseFile> {
    const lease = await this.readLeaseFile()
    if (lease === null || lease.state !== 'HELD') throw new DurableStateError('FENCED_WRITER')
    if (lease.lease_owner_id !== token.lease_owner_id || lease.fencing_epoch !== token.fencing_epoch
      || !sameWorkflow(lease.workflow, this.workflow)) throw new DurableStateError('FENCED_WRITER')
    return lease
  }

  private async loadManifestUnderGate(): Promise<ReturnType<typeof createManifest>> {
    let text: string
    try { text = await readFile(this.files.manifest, 'utf8') }
    catch (error) {
      if (isMissing(error)) throw new DurableStateError('DURABLE_STATE_NOT_FOUND')
      throw new DurableStateError('DURABLE_STATE_IO_FAILED')
    }
    return parseManifest(text, this.workflow)
  }

  private async readLeaseFile(): Promise<LeaseFile | null> {
    let text: string
    try { text = await readFile(this.files.lease, 'utf8') }
    catch (error) { if (isMissing(error)) return null; throw new DurableStateError('DURABLE_STATE_IO_FAILED') }
    const parsed = LeaseSchema.safeParse(parseJsonRecord(text))
    if (!parsed.success || !sameWorkflow(parsed.data.workflow, this.workflow)) {
      throw new DurableStateError('DURABLE_STATE_CORRUPT')
    }
    return parsed.data
  }

  private async writeLeaseFile(lease: LeaseFile): Promise<void> {
    await mkdir(path.dirname(this.files.lease), { recursive: true })
    await atomicReplace(this.files.lease, `${JSON.stringify(lease)}\n`)
  }

  private async exists(file: string): Promise<boolean> {
    try { await stat(file); return true } catch (error) { if (isMissing(error)) return false; throw new DurableStateError('DURABLE_STATE_IO_FAILED') }
  }

  private async existsWithBytes(file: string): Promise<boolean> {
    try { return (await stat(file)).size > 0 } catch (error) { if (isMissing(error)) return false; throw new DurableStateError('DURABLE_STATE_IO_FAILED') }
  }
}

export function durableReference(
  ref: string,
  digest: string | null = null,
  durability: 'REFERENCE_ONLY' | 'DURABLE' = 'REFERENCE_ONLY',
  generation?: number,
) {
  const parsed = DurableReferenceSchema.safeParse({
    ref,
    digest,
    ...(generation === undefined ? {} : { generation }),
    durability,
  })
  if (!parsed.success) throw new DurableStateError('RECOVERY_STATE_AMBIGUOUS')
  return parsed.data
}
