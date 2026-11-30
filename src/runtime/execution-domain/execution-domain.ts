import {
  canonicalJson,
  sha256Canonical,
  validateDerivedBudgetGrant,
} from '../../integration/supervisor-contract-v1/semantics.js'
import {
  AgentRuntime,
} from '../agent-runtime.js'
import { createAgentContext, type AgentContext } from '../agent-context.js'
import {
  DEFAULT_SINGLE_AGENT_MODEL_IDENTITY,
  createAgentIdentity,
  createDeterministicRuntimeId,
  type AgentCapability,
  type ModelIdentity,
} from '../identity.js'
import {
  BudgetManager,
  createBudgetGrant,
  type BudgetGrant,
  type BudgetLedgerStore,
} from '../budget/index.js'
import {
  FileResourceScope,
  isCanonicalPathWithin,
} from '../permission/file-resource-scope.js'
import {
  createPermissionContext,
  assertPermissionContextIdentity,
  type PermissionContext,
} from '../permission/permission-context.js'
import { ScopedToolRegistry } from '../permission/scoped-tool-registry.js'
import {
  TraceCollector,
  traceCorrelationFromAgentContext,
  type AgentRuntimeEventInput,
  type TraceEmitter,
} from '../trace/index.js'
import { ToolRegistry } from '../../tool.js'
import {
  createHandoffContract,
  parseHandoffContract,
  type HandoffContract,
} from './handoff.js'
import { createExecutionAttemptId } from '../execution-attempt.js'

export const EXECUTION_DOMAIN_STATUSES = [
  'ADMITTED',
  'RUNNING',
  'WAITING_FOR_CHECKPOINT',
  'COMPLETED',
  'FAILED',
  'BLOCKED',
  'CANCELLED',
] as const

export type ExecutionDomainStatus = (typeof EXECUTION_DOMAIN_STATUSES)[number]

export type ExecutionDomainResourceScopeRequest = Readonly<{
  ref: string
  allowed_roots?: readonly string[]
  allowed_files?: readonly string[]
}>

export type ExecutionDomainRecord = Readonly<{
  schema_version: 'minicode-execution-domain/v1'
  execution_domain_id: string
  task_id: string
  run_id: string
  agent_id: string
  executor_id: string
  context_id: string
  handoff_id: string
  handoff_revision: number
  contract_digest: string
  permission_scope_ref: string
  resource_scope_ref: string
  budget_scope_ref: string
  trace_scope_ref: string
  execution_attempt_id: string
  status: ExecutionDomainStatus
}>

export type ExecutionDomainAdmissionOptions = Readonly<{
  handoff: HandoffContract | unknown
  supervisor_context: AgentContext
  parent_permission: PermissionContext
  parent_resource_scope?: FileResourceScope
  resource_scope?: ExecutionDomainResourceScopeRequest
  parent_budget_grant: BudgetGrant
  child_budget_grant: BudgetGrant
  /** Trusted composition may reuse a role ledger across Domain initialization. */
  budget_store?: BudgetLedgerStore
  base_tools: ToolRegistry
  trace?: TraceCollector
  model_identity?: ModelIdentity
}>

export type ExecutionDomainCheckpointGuard = Readonly<{
  assert: (operation: string) => void
  active: () => boolean
  approved?: () => boolean
  assertCompletionCurrent?: () => void
  requiredForCompletion?: boolean
}>

export class ExecutionDomainError extends Error {
  readonly code: string = 'EXECUTION_DOMAIN_FAILURE'

  constructor(message: string) {
    super(message)
    this.name = 'ExecutionDomainError'
  }
}

export class HandoffConflictError extends ExecutionDomainError {
  readonly code = 'HANDOFF_CONFLICT' as const

  constructor(message: string) {
    super(message)
    this.name = 'HandoffConflictError'
  }
}

export class HandoffStaleRevisionError extends ExecutionDomainError {
  readonly code = 'HANDOFF_STALE_REVISION' as const

  constructor(
    readonly assignment_id: string,
    readonly received_revision: number,
    readonly current_revision: number,
  ) {
    super(
      `handoff ${assignment_id} revision ${received_revision} is stale; current revision is ${current_revision}`,
    )
    this.name = 'HandoffStaleRevisionError'
  }
}

export class ExecutionDomainStateError extends ExecutionDomainError {
  readonly code = 'EXECUTION_DOMAIN_STATE_FAILURE' as const

  constructor(message: string) {
    super(message)
    this.name = 'ExecutionDomainStateError'
  }
}

export class ExecutionDomainBudgetError extends ExecutionDomainError {
  readonly code = 'EXECUTION_DOMAIN_BUDGET_FAILURE' as const

  constructor(message: string) {
    super(message)
    this.name = 'ExecutionDomainBudgetError'
  }
}

export class ExecutionDomainScopeError extends ExecutionDomainError {
  readonly code = 'EXECUTION_DOMAIN_SCOPE_FAILURE' as const

  constructor(message: string) {
    super(message)
    this.name = 'ExecutionDomainScopeError'
  }
}

type DomainTransition = Readonly<{
  from: ExecutionDomainStatus
  to: ExecutionDomainStatus
}>

const ALLOWED_TRANSITIONS: readonly DomainTransition[] = [
  { from: 'ADMITTED', to: 'RUNNING' },
  { from: 'ADMITTED', to: 'WAITING_FOR_CHECKPOINT' },
  { from: 'ADMITTED', to: 'FAILED' },
  { from: 'ADMITTED', to: 'BLOCKED' },
  { from: 'ADMITTED', to: 'CANCELLED' },
  { from: 'RUNNING', to: 'COMPLETED' },
  { from: 'RUNNING', to: 'WAITING_FOR_CHECKPOINT' },
  { from: 'RUNNING', to: 'FAILED' },
  { from: 'RUNNING', to: 'BLOCKED' },
  { from: 'RUNNING', to: 'CANCELLED' },
  { from: 'WAITING_FOR_CHECKPOINT', to: 'RUNNING' },
  { from: 'WAITING_FOR_CHECKPOINT', to: 'FAILED' },
  { from: 'WAITING_FOR_CHECKPOINT', to: 'BLOCKED' },
  { from: 'WAITING_FOR_CHECKPOINT', to: 'CANCELLED' },
]

function transitionAllowed(
  from: ExecutionDomainStatus,
  to: ExecutionDomainStatus,
): boolean {
  return ALLOWED_TRANSITIONS.some(item => item.from === from && item.to === to)
}

function traceStatus(status: ExecutionDomainStatus):
  AgentRuntimeEventInput['status'] {
  switch (status) {
    case 'ADMITTED': return 'OBSERVED'
    case 'RUNNING': return 'STARTED'
    case 'WAITING_FOR_CHECKPOINT': return 'OBSERVED'
    case 'COMPLETED': return 'SUCCEEDED'
    case 'FAILED': return 'FAILED'
    case 'BLOCKED': return 'BLOCKED'
    case 'CANCELLED': return 'CANCELLED'
  }
}

function capabilitiesForTools(toolNames: readonly string[]): readonly AgentCapability[] {
  const capabilities = new Set<AgentCapability>()
  for (const toolName of toolNames) {
    if (['read_file', 'grep_files', 'list_files'].includes(toolName)) {
      capabilities.add('workspace.read')
    }
    if (['write_file', 'modify_file', 'edit_file', 'patch_file'].includes(toolName)) {
      capabilities.add('workspace.write')
    }
    if (toolName === 'run_command') capabilities.add('command.execute')
    if (toolName === 'web_fetch' || toolName === 'web_search') {
      capabilities.add('network.access')
    }
  }
  return Object.freeze([...capabilities].sort())
}

function permissionScopeRef(handoff: HandoffContract): string {
  return `permission-${handoff.contract_digest.slice(0, 24)}`
}

function traceScopeRef(runId: string, agentId: string): string {
  return `trace-${sha256Canonical([runId, agentId]).slice(0, 24)}`
}

function domainIds(input: {
  handoff: HandoffContract
  run_id: string
  agent_id: string
}): Pick<
  ExecutionDomainRecord,
  'execution_domain_id' | 'context_id' | 'execution_attempt_id'
> {
  const digest = sha256Canonical([
    input.handoff.contract_digest,
    input.run_id,
    input.agent_id,
  ])
  return {
    execution_domain_id: `domain-${digest.slice(0, 32)}`,
    context_id: `context-${digest.slice(0, 32)}`,
    execution_attempt_id: createExecutionAttemptId(),
  }
}

function assertBudgetBinding(
  options: ExecutionDomainAdmissionOptions,
  handoff: HandoffContract,
  childGrant: BudgetGrant,
): void {
  const parentGrant = options.parent_budget_grant
  if (
    parentGrant.task_id !== options.supervisor_context.run.task_id
    || parentGrant.run_id !== options.supervisor_context.run.run_id
  ) {
    throw new ExecutionDomainBudgetError(
      'parent BudgetGrant must match the Supervisor Runtime identity',
    )
  }
  if (childGrant.task_id !== handoff.task_id) {
    throw new ExecutionDomainBudgetError(
      'child BudgetGrant task_id must match the Handoff task_id',
    )
  }
  if (childGrant.grant_id !== handoff.budget_ref) {
    throw new ExecutionDomainBudgetError(
      'child BudgetGrant grant_id must match Handoff budget_ref',
    )
  }
  if (canonicalJson(childGrant.limits) !== canonicalJson(handoff.budget_limit)) {
    throw new ExecutionDomainBudgetError(
      'child BudgetGrant limits must match Handoff budget_limit',
    )
  }

  const lineageErrors = validateDerivedBudgetGrant(parentGrant, childGrant)
  if (lineageErrors.length > 0) {
    throw new ExecutionDomainBudgetError(
      `child BudgetGrant lineage is invalid: ${lineageErrors.join(', ')}`,
    )
  }
}

async function createChildResourceScope(
  context: AgentContext,
  handoff: HandoffContract,
  parent: FileResourceScope | undefined,
  request: ExecutionDomainResourceScopeRequest | undefined,
): Promise<FileResourceScope | undefined> {
  if (parent === undefined) {
    if (
      request !== undefined
      && ((request.allowed_roots?.length ?? 0) > 0 || (request.allowed_files?.length ?? 0) > 0)
    ) {
      throw new ExecutionDomainScopeError(
        'a child resource scope cannot grant resources without a parent scope',
      )
    }
    return undefined
  }

  if (request !== undefined && request.ref !== handoff.resource_scope_ref) {
    throw new ExecutionDomainScopeError(
      'resource scope request ref must match Handoff resource_scope_ref',
    )
  }

  const candidate = await FileResourceScope.create({
    context,
    policy_version: parent.policy_version,
    resolution_base: parent.resolution_base,
    allowed_roots: request?.allowed_roots ?? parent.allowed_roots,
    allowed_files: request?.allowed_files ?? parent.allowed_files,
    scope_id: handoff.resource_scope_ref,
  })

  const requestedRoots = request?.allowed_roots === undefined
    ? parent.allowed_roots
    : candidate.allowed_roots
  const requestedFiles = request?.allowed_files === undefined
    ? parent.allowed_files
    : candidate.allowed_files

  for (const root of requestedRoots) {
    if (!parent.allowed_roots.some(parentRoot => isCanonicalPathWithin(parentRoot, root))) {
      throw new ExecutionDomainScopeError(
        `child resource root exceeds parent scope: ${root}`,
      )
    }
  }
  for (const file of requestedFiles) {
    const insideParent = parent.allowed_files.some(parentFile =>
      isCanonicalPathWithin(parentFile, file) && isCanonicalPathWithin(file, parentFile),
    ) || parent.allowed_roots.some(parentRoot => isCanonicalPathWithin(parentRoot, file))
    if (!insideParent) {
      throw new ExecutionDomainScopeError(
        `child resource file exceeds parent scope: ${file}`,
      )
    }
  }

  const inheritedFiles = request?.allowed_files === undefined
    ? request?.allowed_roots === undefined
      ? requestedFiles
      : requestedFiles.filter(file => requestedRoots.some(root =>
          isCanonicalPathWithin(root, file),
        ))
    : requestedFiles

  return FileResourceScope.create({
    context,
    policy_version: parent.policy_version,
    resolution_base: parent.resolution_base,
    allowed_roots: requestedRoots,
    allowed_files: inheritedFiles,
    scope_id: handoff.resource_scope_ref,
  })
}

async function createExecutionDomain(
  options: ExecutionDomainAdmissionOptions,
  handoff: HandoffContract,
): Promise<ExecutionDomain> {
  assertPermissionContextIdentity(
    options.parent_permission,
    options.supervisor_context.identity,
  )
  options.parent_resource_scope?.assertOwner(options.supervisor_context)

  if (handoff.task_id !== options.supervisor_context.run.task_id) {
    throw new ExecutionDomainError(
      'Handoff task_id must match the Supervisor Runtime task_id',
    )
  }
  if (handoff.parent_task_id !== options.supervisor_context.run.task_id) {
    throw new ExecutionDomainError(
      'Handoff parent_task_id must match the Supervisor Runtime task_id',
    )
  }
  if (handoff.source_agent_id !== options.supervisor_context.identity.agent_id) {
    throw new ExecutionDomainError(
      'Handoff source_agent_id must match the Supervisor Runtime identity',
    )
  }
  if (handoff.target_role !== undefined && handoff.target_role !== 'executor') {
    throw new ExecutionDomainError('Execution Domain target_role must be executor')
  }

  const parentGrant = createBudgetGrant(options.parent_budget_grant)
  const childGrant = createBudgetGrant(options.child_budget_grant)
  assertBudgetBinding({ ...options, parent_budget_grant: parentGrant }, handoff, childGrant)

  const agentId = handoff.target_agent_id ?? createDeterministicRuntimeId({
    kind: 'agent',
    namespace: 'minicode-execution-domain',
    sequence: handoff.handoff_revision,
    components: [handoff.task_id, handoff.assignment_id, handoff.contract_digest],
  })
  if (agentId === options.supervisor_context.identity.agent_id) {
    throw new ExecutionDomainError('Executor agent_id must differ from Supervisor agent_id')
  }

  const ids = domainIds({
    handoff,
    run_id: childGrant.run_id,
    agent_id: agentId,
  })
  const parentRunId = childGrant.run_id === options.supervisor_context.run.run_id
    ? undefined
    : options.supervisor_context.run.run_id
  const context = createAgentContext({
    identity: createAgentIdentity({
      agent_id: agentId,
      agent_role: 'executor',
      model_identity: options.model_identity ?? {
        ...DEFAULT_SINGLE_AGENT_MODEL_IDENTITY,
        routing_profile: 'executor-default',
      },
      capabilities: capabilitiesForTools(handoff.allowed_tools),
    }),
    run: {
      task_id: handoff.task_id,
      run_id: childGrant.run_id,
      session_id: options.supervisor_context.run.session_id,
      ...(parentRunId === undefined ? {} : { parent_run_id: parentRunId }),
    },
    metadata: {
      execution_domain_id: ids.execution_domain_id,
      context_id: ids.context_id,
      handoff_id: handoff.handoff_id,
      handoff_revision: handoff.handoff_revision,
      contract_digest: handoff.contract_digest,
      assignment_id: handoff.assignment_id,
      execution_attempt_id: ids.execution_attempt_id,
      budget_ref: handoff.budget_ref,
      resource_scope_ref: handoff.resource_scope_ref,
    },
  })

  const childPermission = createPermissionContext({
    agent_id: context.identity.agent_id,
    agent_role: context.identity.agent_role,
    allowed_tools: options.parent_permission.allowed_tools.filter(toolName =>
      handoff.allowed_tools.includes(toolName),
    ),
    denied_tools: options.parent_permission.denied_tools,
    policy_version: `execution-domain-${handoff.contract_digest.slice(0, 16)}`,
  })
  const childResourceScope = await createChildResourceScope(
    context,
    handoff,
    options.parent_resource_scope,
    options.resource_scope,
  )
  const trace = options.trace ?? new TraceCollector(context.run)
  trace.assertRun(context.run)
  const checkpointGuards = new Map<string, ExecutionDomainCheckpointGuard>()
  const executionGuard = (operation: string): void => {
    domain.assertExecutionAllowed(operation)
  }
  const scopedTools = new ScopedToolRegistry({
    base: options.base_tools,
    context,
    permission: childPermission,
    trace,
    execution_guard: executionGuard,
    ...(childResourceScope === undefined
      ? {}
      : { file_resource_scope: childResourceScope }),
  })
  const budget = await BudgetManager.create({
    context,
    budget_grant: childGrant,
    store: options.budget_store,
    trace,
  })
  const runtime = new AgentRuntime(context, undefined, trace, budget, undefined, executionGuard)
  const record: ExecutionDomainRecord = Object.freeze({
    schema_version: 'minicode-execution-domain/v1',
    execution_domain_id: ids.execution_domain_id,
    task_id: context.run.task_id,
    run_id: context.run.run_id,
    agent_id: context.identity.agent_id,
    executor_id: context.identity.agent_id,
    context_id: ids.context_id,
    handoff_id: handoff.handoff_id,
    handoff_revision: handoff.handoff_revision,
    contract_digest: handoff.contract_digest,
    permission_scope_ref: permissionScopeRef(handoff),
    resource_scope_ref: handoff.resource_scope_ref,
    budget_scope_ref: childGrant.grant_id,
    trace_scope_ref: traceScopeRef(context.run.run_id, context.identity.agent_id),
    execution_attempt_id: ids.execution_attempt_id,
    status: 'ADMITTED',
  })

  const domain = new ExecutionDomain({
    record,
    handoff,
    context,
    permission: childPermission,
    resource_scope: childResourceScope,
    tools: scopedTools,
    budget,
    runtime,
    trace,
    checkpoint_guards: checkpointGuards,
  })
  return domain
}

type ExecutionDomainOptions = Readonly<{
  record: ExecutionDomainRecord
  handoff: HandoffContract
  context: AgentContext
  permission: PermissionContext
  resource_scope?: FileResourceScope
  tools: ScopedToolRegistry
  budget: BudgetManager
  runtime: AgentRuntime
  trace: TraceCollector
  checkpoint_guards?: Map<string, ExecutionDomainCheckpointGuard>
}>

export class ExecutionDomain {
  readonly handoff: HandoffContract
  readonly context: AgentContext
  readonly permission: PermissionContext
  readonly resource_scope?: FileResourceScope
  readonly tools: ScopedToolRegistry
  readonly budget: BudgetManager
  readonly runtime: AgentRuntime
  readonly trace: TraceCollector

  private readonly baseRecord: Omit<ExecutionDomainRecord, 'status'>
  private readonly emitter: TraceEmitter
  private readonly checkpointGuards: Map<string, ExecutionDomainCheckpointGuard>
  private statusValue: ExecutionDomainStatus

  constructor(options: ExecutionDomainOptions) {
    const { status: _status, ...baseRecord } = options.record
    this.baseRecord = Object.freeze(baseRecord)
    this.statusValue = options.record.status
    this.handoff = options.handoff
    this.context = options.context
    this.permission = options.permission
    this.resource_scope = options.resource_scope
    this.tools = options.tools
    this.budget = options.budget
    this.runtime = options.runtime
    this.trace = options.trace
    this.emitter = options.trace.bind(
      options.context.identity,
      traceCorrelationFromAgentContext(options.context),
    )
    this.checkpointGuards = options.checkpoint_guards ?? new Map()
  }

  get status(): ExecutionDomainStatus {
    return this.statusValue
  }

  get record(): ExecutionDomainRecord {
    return Object.freeze({
      ...this.baseRecord,
      status: this.statusValue,
    })
  }

  get hasActiveCheckpoints(): boolean {
    for (const guard of this.checkpointGuards.values()) {
      if (guard.active()) return true
    }
    return false
  }

  registerCheckpoint(
    checkpointId: string,
    guard: ExecutionDomainCheckpointGuard,
  ): void {
    const existing = this.checkpointGuards.get(checkpointId)
    if (existing !== undefined && existing !== guard) {
      throw new ExecutionDomainStateError(
        `Checkpoint ${checkpointId} is already registered in this ExecutionDomain`,
      )
    }
    this.checkpointGuards.set(checkpointId, guard)
  }

  unregisterCheckpoint(checkpointId: string): void {
    this.checkpointGuards.delete(checkpointId)
  }

  assertExecutionAllowed(operation = 'protected execution', allowAdmission = false): void {
    for (const guard of this.checkpointGuards.values()) {
      if (guard.active()) guard.assert(operation)
    }
    if (this.statusValue !== 'RUNNING' && !(allowAdmission && this.statusValue === 'ADMITTED')) {
      throw new ExecutionDomainStateError(`Cannot start ${operation} while ExecutionDomain is ${this.statusValue}`)
    }
  }

  async appendTrace(input: AgentRuntimeEventInput): Promise<void> {
    await this.emitter.append({
      ...input,
      execution_domain_id: this.record.execution_domain_id,
      handoff_id: this.handoff.handoff_id,
      handoff_revision: this.handoff.handoff_revision,
      execution_attempt_id: this.record.execution_attempt_id,
    })
  }

  async start(): Promise<void> {
    this.assertCurrentHandoff()
    await this.transition('RUNNING')
  }

  async waitForCheckpoint(): Promise<void> {
    this.assertCurrentHandoff()
    if (this.statusValue === 'WAITING_FOR_CHECKPOINT') return
    await this.transition('WAITING_FOR_CHECKPOINT')
  }

  async resumeAfterCheckpoint(): Promise<void> {
    this.assertCurrentHandoff()
    if (this.statusValue === 'RUNNING') return
    await this.transition('RUNNING')
  }

  async complete(): Promise<void> {
    this.assertCurrentHandoff()
    this.assertExecutionAllowed('execution domain completion')
    for (const checkpointId of this.handoff.mandatory_checkpoints) {
      if (this.checkpointGuards.get(checkpointId)?.approved?.() !== true) {
        throw new ExecutionDomainStateError(
          `Mandatory Checkpoint ${checkpointId} must be approved before completion`,
        )
      }
    }
    // Check after every approval predicate; transition writes status before its first await.
    for (const checkpointId of this.handoff.mandatory_checkpoints) {
      this.checkpointGuards.get(checkpointId)?.assertCompletionCurrent?.()
    }
    for (const [checkpointId, guard] of this.checkpointGuards) {
      if (guard.requiredForCompletion === true && !this.handoff.mandatory_checkpoints.includes(checkpointId)) guard.assertCompletionCurrent?.()
    }
    await this.transition('COMPLETED')
  }

  async fail(): Promise<void> {
    await this.transition('FAILED')
  }

  async block(): Promise<void> {
    await this.transition('BLOCKED')
  }

  async cancel(): Promise<void> {
    await this.transition('CANCELLED')
  }

  assertCurrentHandoff(): void {
    const record = this.record
    if (
      record.handoff_id !== this.handoff.handoff_id
      || record.handoff_revision !== this.handoff.handoff_revision
      || record.contract_digest !== this.handoff.contract_digest
    ) {
      throw new ExecutionDomainStateError(
        `Execution Domain ${record.execution_domain_id} is not bound to its admitted Handoff`,
      )
    }
  }

  private async transition(next: ExecutionDomainStatus): Promise<void> {
    if (!transitionAllowed(this.statusValue, next)) {
      throw new ExecutionDomainStateError(
        `cannot transition Execution Domain ${this.record.execution_domain_id} from ${this.statusValue} to ${next}`,
      )
    }
    this.statusValue = next
    await this.appendTrace({
      event_type: 'STATE_CHANGED',
      status: traceStatus(next),
    })
  }
}

export type ExecutionDomainAdmissionResult = Readonly<{
  kind: 'ADMITTED' | 'DUPLICATE'
  domain: ExecutionDomain
}>

type CurrentHandoff = Readonly<{
  handoff_id: string
  revision: number
  contract_digest: string
}>

/** In-process admission authority for immutable handoffs and domain identity. */
export class ExecutionDomainRegistry {
  private readonly domainsByHandoff = new Map<string, ExecutionDomain>()
  private readonly currentByAssignment = new Map<string, CurrentHandoff>()
  private readonly domainsByAgent = new Map<string, string>()
  private readonly lineageLocks = new Map<string, Promise<void>>()

  async admit(options: ExecutionDomainAdmissionOptions): Promise<ExecutionDomainAdmissionResult> {
    const handoff = typeof options.handoff === 'object'
      && options.handoff !== null
      && 'contract_digest' in options.handoff
      ? parseHandoffContract(options.handoff)
      : createHandoffContract(options.handoff as HandoffContract)
    const assignmentKey = `${handoff.task_id}:${handoff.assignment_id}`

    return this.withLineageLock(assignmentKey, async () => {
      const existing = this.domainsByHandoff.get(handoff.handoff_id)
      if (existing) {
        if (existing.handoff.contract_digest === handoff.contract_digest) {
          return { kind: 'DUPLICATE', domain: existing }
        }
        throw new HandoffConflictError(
          `handoff_id ${handoff.handoff_id} was already admitted with a different contract digest`,
        )
      }

      const current = this.currentByAssignment.get(assignmentKey)
      if (current && handoff.handoff_revision < current.revision) {
        throw new HandoffStaleRevisionError(
          handoff.assignment_id,
          handoff.handoff_revision,
          current.revision,
        )
      }
      if (current && handoff.handoff_revision === current.revision) {
        throw new HandoffConflictError(
          `assignment ${handoff.assignment_id} already has revision ${current.revision}`,
        )
      }

      const domain = await createExecutionDomain(options, handoff)
      const previousAgentDomain = this.domainsByAgent.get(domain.context.identity.agent_id)
      if (previousAgentDomain !== undefined) {
        throw new HandoffConflictError(
          `agent_id ${domain.context.identity.agent_id} is already bound to ${previousAgentDomain}`,
        )
      }

      this.domainsByHandoff.set(handoff.handoff_id, domain)
      this.currentByAssignment.set(assignmentKey, {
        handoff_id: handoff.handoff_id,
        revision: handoff.handoff_revision,
        contract_digest: handoff.contract_digest,
      })
      this.domainsByAgent.set(
        domain.context.identity.agent_id,
        domain.record.execution_domain_id,
      )
      await domain.appendTrace({
        event_type: 'STATE_CHANGED',
        status: 'OBSERVED',
      })
      return { kind: 'ADMITTED', domain }
    })
  }

  getByHandoffId(handoffId: string): ExecutionDomain | undefined {
    return this.domainsByHandoff.get(handoffId)
  }

  getCurrent(assignmentId: string, taskId: string): CurrentHandoff | undefined {
    const current = this.currentByAssignment.get(`${taskId}:${assignmentId}`)
    return current === undefined ? undefined : Object.freeze({ ...current })
  }

  private async withLineageLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.lineageLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    this.lineageLocks.set(key, current)
    await previous
    try {
      return await action()
    } finally {
      release()
      if (this.lineageLocks.get(key) === current) this.lineageLocks.delete(key)
    }
  }
}
