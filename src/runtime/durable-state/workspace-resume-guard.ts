import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { sha256Canonical } from '../../integration/supervisor-contract-v1/semantics.js'
import {
  DurableReferenceSchema,
  type DurableReference,
} from './state.js'
import { atomicReplace, isIoCode } from './local-io.js'
import {
  assertContainedPath,
  readFileState,
  revalidateRecoveryWorkspace,
  WorkspaceRecoveryError,
  type RecoveryWorkspaceAdmission,
  type WorkspaceStateRef,
} from './workspace-side-effects.js'
import type { WorkloadAdmissionGuard } from './process-lifecycle.js'
import type { DurableWorkflowStateStore, LeaseToken } from './workflow-state-store.js'

export const WORKSPACE_RESUME_SCHEMA_VERSION = 1 as const

export type WorkspaceExecutionBinding = Readonly<{
  schema_version: typeof WORKSPACE_RESUME_SCHEMA_VERSION
  binding_id: string
  admission_id: string
  workspace_id: string
  workspace_state_ref: DurableReference
  canonical_root: string
  execution_attempt_id: string
  process_instance_id: string
  fencing_epoch: number
  readiness_generation: number
  binding_digest: string
}>

export type ResumeExecutionEvidence = Readonly<{
  schema_version: typeof WORKSPACE_RESUME_SCHEMA_VERSION
  evidence_id: string
  binding_id: string
  admission_id: string
  workspace_id: string
  workspace_state_ref: DurableReference
  canonical_root: string
  execution_attempt_id: string
  process_instance_id: string
  fencing_epoch: number
  logical_path: string
  result_code: 'RESUME_OK'
  observed_digest: string
  produced_logical_sequence: number
  evidence_digest: string
}>

function nonEmpty(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID', `${field} is invalid`)
  }
  return value
}

function digest(value: unknown, field: string): string {
  const result = nonEmpty(value, field, 64)
  if (!/^[a-f0-9]{64}$/.test(result)) throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID', `${field} is not a digest`)
  return result
}

function sequence(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID', `${field} is invalid`)
  }
  return value as number
}

function reference(value: unknown): DurableReference {
  const parsed = DurableReferenceSchema.safeParse(value)
  if (!parsed.success) throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
  return parsed.data
}

function logicalPath(value: string): string {
  const normalized = nonEmpty(value, 'logical_path', 1024).replaceAll('\\', '/')
  if (normalized.startsWith('/') || normalized.includes(':') || normalized.split('/').includes('..')) {
    throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
  }
  return normalized.replace(/^\.\//, '')
}

function bindingCore(input: Omit<WorkspaceExecutionBinding, 'binding_digest'>): Omit<WorkspaceExecutionBinding, 'binding_digest'> {
  return {
    schema_version: WORKSPACE_RESUME_SCHEMA_VERSION,
    binding_id: nonEmpty(input.binding_id, 'binding_id'),
    admission_id: nonEmpty(input.admission_id, 'admission_id'),
    workspace_id: nonEmpty(input.workspace_id, 'workspace_id'),
    workspace_state_ref: reference(input.workspace_state_ref),
    canonical_root: path.resolve(nonEmpty(input.canonical_root, 'canonical_root')),
    execution_attempt_id: nonEmpty(input.execution_attempt_id, 'execution_attempt_id'),
    process_instance_id: nonEmpty(input.process_instance_id, 'process_instance_id'),
    fencing_epoch: sequence(input.fencing_epoch, 'fencing_epoch'),
    readiness_generation: sequence(input.readiness_generation, 'readiness_generation'),
  }
}

export function createWorkspaceExecutionBinding(input: Readonly<{
  admission: RecoveryWorkspaceAdmission
  workspace_state_ref: DurableReference
  execution_attempt_id: string
  process_instance_id: string
  fencing_epoch: number
  readiness_generation: number
}>): WorkspaceExecutionBinding {
  const core = bindingCore({
    schema_version: WORKSPACE_RESUME_SCHEMA_VERSION,
    binding_id: `workspace-binding-${randomUUID()}`,
    admission_id: input.admission.recovery_workspace_id,
    workspace_id: input.admission.workspace_id,
    workspace_state_ref: input.workspace_state_ref,
    canonical_root: input.admission.canonical_root,
    execution_attempt_id: input.execution_attempt_id,
    process_instance_id: input.process_instance_id,
    fencing_epoch: input.fencing_epoch,
    readiness_generation: input.readiness_generation,
  })
  return Object.freeze({ ...core, binding_digest: sha256Canonical(core) })
}

export function parseWorkspaceExecutionBinding(value: unknown): WorkspaceExecutionBinding {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
  }
  const input = value as Record<string, unknown>
  const core = bindingCore({
    schema_version: input.schema_version as typeof WORKSPACE_RESUME_SCHEMA_VERSION,
    binding_id: nonEmpty(input.binding_id, 'binding_id'),
    admission_id: nonEmpty(input.admission_id, 'admission_id'),
    workspace_id: nonEmpty(input.workspace_id, 'workspace_id'),
    workspace_state_ref: reference(input.workspace_state_ref),
    canonical_root: nonEmpty(input.canonical_root, 'canonical_root'),
    execution_attempt_id: nonEmpty(input.execution_attempt_id, 'execution_attempt_id'),
    process_instance_id: nonEmpty(input.process_instance_id, 'process_instance_id'),
    fencing_epoch: sequence(input.fencing_epoch, 'fencing_epoch'),
    readiness_generation: sequence(input.readiness_generation, 'readiness_generation'),
  })
  if (core.schema_version !== WORKSPACE_RESUME_SCHEMA_VERSION || digest(input.binding_digest, 'binding_digest') !== sha256Canonical(core)) {
    throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
  }
  return Object.freeze({ ...core, binding_digest: input.binding_digest as string })
}

function evidenceCore(input: Omit<ResumeExecutionEvidence, 'evidence_digest'>): Omit<ResumeExecutionEvidence, 'evidence_digest'> {
  return {
    schema_version: WORKSPACE_RESUME_SCHEMA_VERSION,
    evidence_id: nonEmpty(input.evidence_id, 'evidence_id'),
    binding_id: nonEmpty(input.binding_id, 'binding_id'),
    admission_id: nonEmpty(input.admission_id, 'admission_id'),
    workspace_id: nonEmpty(input.workspace_id, 'workspace_id'),
    workspace_state_ref: reference(input.workspace_state_ref),
    canonical_root: path.resolve(nonEmpty(input.canonical_root, 'canonical_root')),
    execution_attempt_id: nonEmpty(input.execution_attempt_id, 'execution_attempt_id'),
    process_instance_id: nonEmpty(input.process_instance_id, 'process_instance_id'),
    fencing_epoch: sequence(input.fencing_epoch, 'fencing_epoch'),
    logical_path: logicalPath(input.logical_path),
    result_code: input.result_code === 'RESUME_OK' ? 'RESUME_OK' : (() => { throw new WorkspaceRecoveryError('RESUME_EVIDENCE_INVALID') })(),
    observed_digest: digest(input.observed_digest, 'observed_digest'),
    produced_logical_sequence: sequence(input.produced_logical_sequence, 'produced_logical_sequence'),
  }
}

export function createResumeExecutionEvidence(input: Readonly<{
  binding: WorkspaceExecutionBinding
  logical_path: string
  observed_digest: string
  produced_logical_sequence: number
}>): ResumeExecutionEvidence {
  const core = evidenceCore({
    schema_version: WORKSPACE_RESUME_SCHEMA_VERSION,
    evidence_id: `resume-evidence-${randomUUID()}`,
    binding_id: input.binding.binding_id,
    admission_id: input.binding.admission_id,
    workspace_id: input.binding.workspace_id,
    workspace_state_ref: input.binding.workspace_state_ref,
    canonical_root: input.binding.canonical_root,
    execution_attempt_id: input.binding.execution_attempt_id,
    process_instance_id: input.binding.process_instance_id,
    fencing_epoch: input.binding.fencing_epoch,
    logical_path: input.logical_path,
    result_code: 'RESUME_OK',
    observed_digest: input.observed_digest,
    produced_logical_sequence: input.produced_logical_sequence,
  })
  return Object.freeze({ ...core, evidence_digest: sha256Canonical(core) })
}

export function parseResumeExecutionEvidence(value: unknown): ResumeExecutionEvidence {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkspaceRecoveryError('RESUME_EVIDENCE_INVALID')
  }
  const input = value as Record<string, unknown>
  const core = evidenceCore({
    schema_version: input.schema_version as typeof WORKSPACE_RESUME_SCHEMA_VERSION,
    evidence_id: nonEmpty(input.evidence_id, 'evidence_id'),
    binding_id: nonEmpty(input.binding_id, 'binding_id'),
    admission_id: nonEmpty(input.admission_id, 'admission_id'),
    workspace_id: nonEmpty(input.workspace_id, 'workspace_id'),
    workspace_state_ref: reference(input.workspace_state_ref),
    canonical_root: nonEmpty(input.canonical_root, 'canonical_root'),
    execution_attempt_id: nonEmpty(input.execution_attempt_id, 'execution_attempt_id'),
    process_instance_id: nonEmpty(input.process_instance_id, 'process_instance_id'),
    fencing_epoch: sequence(input.fencing_epoch, 'fencing_epoch'),
    logical_path: nonEmpty(input.logical_path, 'logical_path'),
    result_code: input.result_code as 'RESUME_OK',
    observed_digest: digest(input.observed_digest, 'observed_digest'),
    produced_logical_sequence: sequence(input.produced_logical_sequence, 'produced_logical_sequence'),
  })
  if (core.schema_version !== WORKSPACE_RESUME_SCHEMA_VERSION || digest(input.evidence_digest, 'evidence_digest') !== sha256Canonical(core)) {
    throw new WorkspaceRecoveryError('RESUME_EVIDENCE_INVALID')
  }
  return Object.freeze({ ...core, evidence_digest: input.evidence_digest as string })
}

function recordFile(directory: string, kind: 'binding' | 'evidence', id: string): string {
  return path.join(directory, kind === 'binding' ? 'workspace-execution-bindings' : 'resume-execution-evidence', `${sha256Canonical(id)}.json`)
}

async function persistImmutable(directory: string, kind: 'binding' | 'evidence', id: string, value: object, digestValue: string): Promise<void> {
  const file = recordFile(directory, kind, id)
  try {
    const existing = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    const existingDigest = kind === 'binding' ? existing.binding_digest : existing.evidence_digest
    if (existingDigest !== digestValue) throw new WorkspaceRecoveryError('WORKSPACE_IMMUTABILITY_CONFLICT')
    return
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error
    if (!isIoCode(error, 'ENOENT')) throw new WorkspaceRecoveryError('WORKSPACE_RECORD_CORRUPT')
  }
  await mkdir(path.dirname(file), { recursive: true })
  await atomicReplace(file, `${JSON.stringify(value)}\n`)
}

export async function persistWorkspaceExecutionBinding(directory: string, binding: WorkspaceExecutionBinding): Promise<void> {
  const normalized = parseWorkspaceExecutionBinding(binding)
  await persistImmutable(directory, 'binding', normalized.binding_id, normalized, normalized.binding_digest)
}

export async function readWorkspaceExecutionBinding(directory: string, bindingId: string): Promise<WorkspaceExecutionBinding> {
  try {
    return parseWorkspaceExecutionBinding(JSON.parse(await readFile(recordFile(directory, 'binding', nonEmpty(bindingId, 'binding_id')), 'utf8')))
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error
    if (isIoCode(error, 'ENOENT')) throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
    throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
  }
}

export async function persistResumeExecutionEvidence(directory: string, evidence: ResumeExecutionEvidence): Promise<void> {
  const normalized = parseResumeExecutionEvidence(evidence)
  await persistImmutable(directory, 'evidence', normalized.evidence_id, normalized, normalized.evidence_digest)
}

export async function readResumeExecutionEvidence(directory: string, evidenceId: string): Promise<ResumeExecutionEvidence> {
  try {
    return parseResumeExecutionEvidence(JSON.parse(await readFile(recordFile(directory, 'evidence', nonEmpty(evidenceId, 'evidence_id')), 'utf8')))
  } catch (error) {
    if (error instanceof WorkspaceRecoveryError) throw error
    if (isIoCode(error, 'ENOENT')) throw new WorkspaceRecoveryError('RESUME_EVIDENCE_INVALID')
    throw new WorkspaceRecoveryError('RESUME_EVIDENCE_INVALID')
  }
}

export function workspaceExecutionBindingReference(binding: WorkspaceExecutionBinding): DurableReference {
  const normalized = parseWorkspaceExecutionBinding(binding)
  return Object.freeze({ ref: normalized.binding_id, digest: normalized.binding_digest, generation: normalized.readiness_generation, durability: 'DURABLE' })
}

export function resumeExecutionEvidenceReference(evidence: ResumeExecutionEvidence): DurableReference {
  const normalized = parseResumeExecutionEvidence(evidence)
  return Object.freeze({ ref: normalized.evidence_id, digest: normalized.evidence_digest, generation: normalized.produced_logical_sequence, durability: 'DURABLE' })
}

function assertBindingMatches(input: Readonly<{
  binding: WorkspaceExecutionBinding
  admission: RecoveryWorkspaceAdmission
  expected_state: WorkspaceStateRef
  execution_attempt_id: string
  process_instance_id: string
  fencing_epoch: number
}>): void {
  const binding = parseWorkspaceExecutionBinding(input.binding)
  if (binding.admission_id !== input.admission.recovery_workspace_id
    || binding.workspace_id !== input.admission.workspace_id
    || binding.execution_attempt_id !== input.execution_attempt_id
    || binding.process_instance_id !== input.process_instance_id
    || binding.fencing_epoch !== input.fencing_epoch
    || binding.canonical_root !== path.resolve(input.admission.canonical_root)
    || sha256Canonical(binding.workspace_state_ref) !== sha256Canonical(input.admission.source_state_ref)
    || binding.workspace_state_ref.ref !== `workspace-state-${input.expected_state.state_digest}`) {
    throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
  }
}

export type AdmittedWorkspaceReadResult = Readonly<{
  evidence: ResumeExecutionEvidence
  actual_workspace_root: string
  actual_target_path: string
  state_generation: number
}>

export async function executeAdmittedWorkspaceRead(input: Readonly<{
  admission: RecoveryWorkspaceAdmission
  binding: WorkspaceExecutionBinding
  expected_state: WorkspaceStateRef
  workflow_id: string
  task_id: string
  execution_attempt_id: string
  process_instance_id: string
  fencing_epoch: number
  logical_path: string
  expected_digest: string
  workflow_store: DurableWorkflowStateStore
  lease: LeaseToken
  workload_guard: WorkloadAdmissionGuard
}>): Promise<AdmittedWorkspaceReadResult> {
  const expectedState = input.expected_state
  assertBindingMatches(input)
  const normalizedLogicalPath = logicalPath(input.logical_path)
  const target = path.resolve(input.admission.canonical_root, normalizedLogicalPath)
  await assertContainedPath(input.admission.canonical_root, target)
  const read = await input.workflow_store.withMutationAuthority(
    input.lease,
    input.execution_attempt_id,
    input.fencing_epoch,
    async current => {
      if (current.active_attempt_id !== input.execution_attempt_id
        || current.fencing_epoch !== input.fencing_epoch
        || current.workspace_admission_ref?.ref !== input.admission.recovery_workspace_id
        || current.workspace_execution_binding_ref?.ref !== input.binding.binding_id
        || current.workspace_execution_binding_ref.digest !== input.binding.binding_digest) {
        throw new WorkspaceRecoveryError('WORKSPACE_EXECUTION_BINDING_INVALID')
      }
      if (input.workload_guard.assertMutationWithinAuthority) await input.workload_guard.assertMutationWithinAuthority()
      else await input.workload_guard.assertMutation()
      await revalidateRecoveryWorkspace({
        admission: input.admission,
        expected: expectedState,
        workflow_id: input.workflow_id,
        task_id: input.task_id,
      })
      if (await stat(target).catch(() => null) === null) throw new WorkspaceRecoveryError('RESUME_EVIDENCE_INVALID')
      const observed = await readFileState(target, normalizedLogicalPath)
      if (!observed.exists || observed.content_digest !== digest(input.expected_digest, 'expected_digest')) {
        throw new WorkspaceRecoveryError('RESUME_WORKSPACE_DIGEST_MISMATCH')
      }
      return Object.freeze({ observed_digest: observed.content_digest, state_generation: current.state_generation, logical_sequence: current.logical_sequence })
    },
  )
  const evidence = createResumeExecutionEvidence({
    binding: input.binding,
    logical_path: normalizedLogicalPath,
    observed_digest: read.observed_digest!,
    produced_logical_sequence: read.logical_sequence + 1,
  })
  await persistResumeExecutionEvidence(path.dirname(input.workflow_store.files.manifest), evidence)
  await input.workflow_store.recordResumeExecutionEvidence(
    input.lease,
    read.state_generation,
    input.binding,
    evidence,
  )
  return Object.freeze({
    evidence,
    actual_workspace_root: input.admission.canonical_root,
    actual_target_path: target,
    state_generation: read.state_generation + 1,
  })
}
