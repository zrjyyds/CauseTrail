import { AsyncLocalStorage } from 'node:async_hooks'
import { assertRuntimeExecutionDispatch } from '../context/runtime-invocation-lifecycle.js'
import type { McpServerSummary } from '../../mcp.js'
import type { SkillSummary } from '../../skills.js'
import {
  ToolRegistry,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from '../../tool.js'
import type { AgentContext } from '../agent-context.js'
import {
  createRuntimeErrorMetadata,
  traceCorrelationFromAgentContext,
  type TraceCollector,
  type TraceEmitter,
} from '../trace/index.js'
import {
  assertPermissionContextIdentity,
  type PermissionContext,
} from './permission-context.js'
import {
  FileResourceScope,
  isReadExistingFileTool,
  sanitizeFileToolResult,
  validateReadFilePath,
  type FileResourceAuthorization,
} from './file-resource-scope.js'
import {
  PermissionDenied,
  ScopedToolRegistryImmutable,
  ToolArgumentInvalid,
  ToolNotFound,
  type PermissionDenialReason,
} from './permission-errors.js'
import { isToolWithinRoleCeiling } from './role-permissions.js'
import { ToolScope } from './tool-scope.js'
import { issueToolExecutionObservation, observeToolDispatchResult,
  type ToolExecutionObservation } from './tool-execution-facts.js'
export { getToolExecutionObservation, type ToolExecutionFact, type ToolExecutionObservation } from './tool-execution-facts.js'

export type ToolPermissionDecision = Readonly<
  | { allowed: true; code: 'ALLOWED'; reason: 'ALLOWED' }
  | {
      allowed: false
      code: 'PERMISSION_DENIED'
      reason: PermissionDenialReason
    }
  | { allowed: false; code: 'TOOL_NOT_FOUND'; reason: 'TOOL_NOT_FOUND' }
>

export type ScopedToolRegistryOptions = Readonly<{
  base: ToolRegistry
  context: AgentContext
  permission: PermissionContext
  trace: TraceCollector
  file_resource_scope?: FileResourceScope
  execution_guard?: (operation: string) => void
  /** Explicit trusted underlying body source for budget nonexecution receipts. */
  execution_fact_source?: ScopedToolRegistry
}>

type CatalogSnapshot = Readonly<{
  definitions: readonly ToolDefinition<unknown>[]
  skills: readonly SkillSummary[]
  mcpServers: readonly McpServerSummary[]
}>

export type ObservedToolExecution =
  | Readonly<{ returned: true; result: ToolResult; execution: ToolExecutionObservation }>
  | Readonly<{ returned: false; error: unknown; execution: ToolExecutionObservation }>

type ToolObservationFrame = {
  owner: object
  toolName: string
  delegated: boolean
  entered: boolean
  outcome: ToolExecutionObservation['outcome']
  rejectionCode?: string
}
const catalogOwners = new WeakMap<CatalogSnapshot, object>()
const registryOwners = new WeakMap<ScopedToolRegistry, object>()
const toolObservations = new AsyncLocalStorage<ToolObservationFrame>()
const rejectionCodes = new Set([
  'PERMISSION_DENIED', 'TOOL_ARGUMENT_INVALID', 'TOOL_NOT_FOUND',
  'APPROVAL_UNAVAILABLE_OR_REVOKED', 'APPROVAL_EXPIRED_OR_NOT_EFFECTIVE', 'APPROVAL_BINDING_MISMATCH',
  'AUTHORIZATION_NOT_PREPARED', 'AUTHORIZATION_UNAVAILABLE_OR_REVOKED', 'AUTHORIZATION_CHANGED_OR_REVOKED',
  'AUTHORIZATION_PREPARATION_UNSUPPORTED', 'AUTHORIZATION_PREPARATION_NOT_SYNCHRONOUS',
  'AUTHORIZATION_COMMIT_CONSISTENCY_UNSUPPORTED', 'BUDGET_AUTHORITY_EXPIRED',
  'EXECUTION_ADMISSION_BINDING_MISMATCH', 'EXECUTION_DOMAIN_TERMINATED', 'EXECUTION_DOMAIN_STATE_FAILURE',
  'EXECUTION_DOMAIN_BUDGET_FAILURE', 'EXECUTION_DOMAIN_SCOPE_FAILURE', 'CHECKPOINT_BARRIER_ACTIVE',
])

export function observeScopedToolDispatchResult(source: ScopedToolRegistry, toolName: string,
  dispatch: () => Promise<ToolResult>): Promise<{ result: ToolResult; execution?: ToolExecutionObservation }> {
  const owner = registryOwners.get(source)
  return owner ? observeToolDispatchResult(owner, toolName, dispatch) : dispatch().then(result => ({ result }))
}

function currentObservation(owner: object, toolName: string): ToolObservationFrame | undefined {
  const frame = toolObservations.getStore()
  return frame?.owner === owner && frame.toolName === toolName ? frame : undefined
}

function recordPreBodyRejection(frame: ToolObservationFrame | undefined, error: unknown): void {
  if (!frame || frame.entered) return
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  frame.rejectionCode = typeof code === 'string' && rejectionCodes.has(code)
    ? code : 'TOOL_DISPATCH_GUARD_REJECTED'
}

function cloneFailure(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return error
  return Object.defineProperties(Object.create(Object.getPrototypeOf(error)), Object.getOwnPropertyDescriptors(error))
}

function cloneAndFreezeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return Object.freeze(value.map(cloneAndFreezeJson))
  }
  if (typeof value === 'object' && value !== null) {
    const prototype = Object.getPrototypeOf(value)
    if (prototype === Object.prototype || prototype === null) {
      const result: Record<string, unknown> = {}
      for (const key of Object.keys(value).sort()) {
        result[key] = cloneAndFreezeJson((value as Record<string, unknown>)[key])
      }
      return Object.freeze(result)
    }
  }
  return value
}

function snapshotDefinition(
  definition: ToolDefinition<unknown>,
  owner: object,
  guard?: (operation: string) => void,
): ToolDefinition<unknown> {
  return Object.freeze({
    ...definition,
    inputSchema: cloneAndFreezeJson(definition.inputSchema) as Record<string, unknown>,
    run: async (input: unknown, context: ToolContext) => {
      const observation = currentObservation(owner, definition.name)
      if (guard !== undefined) {
        try {
          assertRuntimeExecutionDispatch()
          guard('tool body')
        } catch (error) {
          recordPreBodyRejection(observation, error)
          throw error
        }
      }
      if (observation) observation.entered = true
      try {
        const result = await definition.run(input, context)
        if (observation) observation.outcome = 'RETURNED'
        return result
      } catch (error) {
        if (observation) observation.outcome = 'UNKNOWN'
        throw error
      }
    },
  })
}

function snapshotCatalog(base: ToolRegistry, guard?: (operation: string) => void): CatalogSnapshot {
  const owner = Object.freeze({})
  const definitions = base.list().map(definition => snapshotDefinition(definition, owner, guard))
  const names = new Set<string>()
  for (const definition of definitions) {
    if (names.has(definition.name)) {
      throw new TypeError(`Scoped catalog contains duplicate tool: ${definition.name}`)
    }
    names.add(definition.name)
  }
  const catalog = Object.freeze({
    definitions: Object.freeze(definitions),
    skills: Object.freeze(
      base.getSkills().map(skill => Object.freeze({ ...skill })),
    ),
    mcpServers: Object.freeze(
      base.getMcpServers().map(server => Object.freeze({ ...server })),
    ),
  })
  catalogOwners.set(catalog, owner)
  return catalog
}

function createSnapshotExecutor(catalog: CatalogSnapshot): ToolRegistry {
  return new ToolRegistry([...catalog.definitions], {
    skills: [...catalog.skills],
    mcpServers: [...catalog.mcpServers],
  })
}

function sameContext(left: AgentContext, right: AgentContext): boolean {
  return (
    left.identity.agent_id === right.identity.agent_id
    && left.identity.agent_role === right.identity.agent_role
    && left.run.task_id === right.run.task_id
    && left.run.run_id === right.run.run_id
    && left.run.session_id === right.run.session_id
    && left.run.parent_run_id === right.run.parent_run_id
  )
}

/**
 * Detached visibility snapshot plus an execution-time gate. Provider and
 * Agent Loop must receive a registry derived from this same snapshot.
 */
export class ScopedToolRegistry extends ToolRegistry {
  readonly context: AgentContext
  readonly permission: PermissionContext
  readonly trace: TraceCollector
  readonly scope: ToolScope
  readonly file_resource_scope?: FileResourceScope
  readonly executionFactSource?: ScopedToolRegistry

  private readonly catalog: CatalogSnapshot
  private readonly executionDelegate: ToolRegistry
  private readonly emitter: TraceEmitter
  private readonly executionGuard?: (operation: string) => void
  private readonly directCatalogExecutor: boolean

  constructor(options: ScopedToolRegistryOptions, catalog?: CatalogSnapshot) {
    assertPermissionContextIdentity(options.permission, options.context.identity)
    options.trace.assertRun(options.context.run)

    const snapshot = catalog ?? snapshotCatalog(options.base, options.execution_guard)
    const registeredNames = snapshot.definitions.map(tool => tool.name)
    const roleAllowed = options.permission.allowed_tools.filter(toolName =>
      isToolWithinRoleCeiling(options.permission.agent_role, toolName),
    )
    const scope = new ToolScope({
      registered_tools: registeredNames,
      allowed_tools: roleAllowed,
      denied_tools: options.permission.denied_tools,
    })
    const visible = snapshot.definitions.filter(tool => scope.canExecute(tool.name))

    super([...visible], {
      skills: [...snapshot.skills],
      mcpServers: [...snapshot.mcpServers],
    })
    this.context = options.context
    this.permission = options.permission
    this.trace = options.trace
    this.scope = scope
    this.file_resource_scope = options.file_resource_scope
    if (options.execution_fact_source && (!registryOwners.has(options.execution_fact_source)
      || !sameContext(options.execution_fact_source.context, options.context)
      || options.execution_fact_source.trace !== options.trace)) throw new TypeError('Tool execution fact source does not match this scope')
    this.executionFactSource = options.execution_fact_source
    options.file_resource_scope?.assertOwner(options.context)
    this.catalog = snapshot
    registryOwners.set(this, catalogOwners.get(snapshot)!)
    // Initial scopes execute the same captured definitions exposed to the
    // Provider. Derived scopes (for example the Budget wrapper) preserve that
    // executor and may only wrap it.
    this.executionDelegate = catalog === undefined
      ? createSnapshotExecutor(snapshot)
      : options.base
    this.emitter = options.trace.bind(
      options.context.identity,
      traceCorrelationFromAgentContext(options.context),
    )
    this.executionGuard = options.execution_guard
    this.directCatalogExecutor = catalog === undefined
    Object.freeze(this)
  }

  listAvailableTools(): readonly ToolDefinition<unknown>[] {
    return Object.freeze(
      this.catalog.definitions.filter(tool => this.scope.canExecute(tool.name)),
    )
  }

  override list(): ToolDefinition<unknown>[] {
    return [...this.listAvailableTools()]
  }

  resolveTool(toolName: string): ToolDefinition<unknown> | undefined {
    if (!this.scope.canExecute(toolName)) return undefined
    return this.catalog.definitions.find(tool => tool.name === toolName)
  }

  override find(toolName: string): ToolDefinition<unknown> | undefined {
    return this.resolveTool(toolName)
  }

  checkPermission(toolName: string): ToolPermissionDecision {
    const registered = this.catalog.definitions.some(tool => tool.name === toolName)
    if (!registered) {
      return Object.freeze({
        allowed: false,
        code: 'TOOL_NOT_FOUND',
        reason: 'TOOL_NOT_FOUND',
      })
    }
    if (!isToolWithinRoleCeiling(this.permission.agent_role, toolName)) {
      return Object.freeze({
        allowed: false,
        code: 'PERMISSION_DENIED',
        reason: 'ROLE_CEILING',
      })
    }
    if (this.permission.denied_tools.includes(toolName)) {
      return Object.freeze({
        allowed: false,
        code: 'PERMISSION_DENIED',
        reason: 'EXPLICITLY_DENIED',
      })
    }
    if (!this.scope.canExecute(toolName)) {
      return Object.freeze({
        allowed: false,
        code: 'PERMISSION_DENIED',
        reason: 'NOT_ALLOWED',
      })
    }
    return Object.freeze({ allowed: true, code: 'ALLOWED', reason: 'ALLOWED' })
  }

  override async execute(
    toolName: string,
    input: unknown,
    context: ToolContext,
  ): Promise<ToolResult> {
    this.executionGuard?.('tool execution')
    const decision = this.checkPermission(toolName)
    if (!decision.allowed) {
      const error = decision.code === 'TOOL_NOT_FOUND'
        ? new ToolNotFound(toolName)
        : new PermissionDenied(
            toolName,
            this.permission.policy_version,
            decision.reason,
          )
      await this.recordRejection(error)
      throw error
    }
    const definition = this.catalog.definitions.find(tool => tool.name === toolName)
    if (definition !== undefined && isReadExistingFileTool(definition)) {
      return this.executeReadExistingFile(definition, input, context)
    }
    const observation = currentObservation(catalogOwners.get(this.catalog)!, toolName)
    if (observation) observation.delegated = true
    return this.executionDelegate.execute(toolName, input, context)
  }

  /** Observe this catalog's original body boundary, rather than model output or
   * a surrounding wrapper. Unknown delegates cannot prove non-execution. */
  async executeWithFacts(toolName: string, input: unknown, context: ToolContext): Promise<ObservedToolExecution> {
    const frame: ToolObservationFrame = { owner: catalogOwners.get(this.catalog)!, toolName,
      delegated: false, entered: false, outcome: 'NOT_STARTED' }
    return toolObservations.run(frame, async () => {
      const finish = (): ToolExecutionObservation => Object.freeze({ toolName,
        fact: frame.entered ? 'EXECUTED' : !frame.delegated || this.directCatalogExecutor ? 'NOT_EXECUTED' : 'UNKNOWN',
        outcome: frame.entered ? frame.outcome : !frame.delegated || this.directCatalogExecutor ? 'NOT_STARTED' : 'UNKNOWN',
        ...(frame.rejectionCode ? { rejectionCode: frame.rejectionCode } : {}) })
      try {
        const value = await this.execute(toolName, input, context)
        const execution = finish()
        const result = { ...value }
        issueToolExecutionObservation(result, execution, frame.owner)
        return Object.freeze({ returned: true as const, result, execution })
      } catch (failure) {
        recordPreBodyRejection(frame, failure)
        const execution = finish()
        const error = cloneFailure(failure)
        if (typeof error === 'object' && error !== null) issueToolExecutionObservation(error, execution, frame.owner)
        return Object.freeze({ returned: false as const, error, execution })
      }
    })
  }

  /** Keep this gate outside wrappers such as BudgetedToolRegistry. */
  withExecutionDelegate(
    transform: (base: ToolRegistry) => ToolRegistry,
  ): ScopedToolRegistry {
    return new ScopedToolRegistry({
      base: transform(this.executionDelegate),
      context: this.context,
      permission: this.permission,
      trace: this.trace,
      execution_guard: this.executionGuard,
      execution_fact_source: this.executionFactSource,
      ...(this.file_resource_scope === undefined
        ? {}
        : { file_resource_scope: this.file_resource_scope }),
    }, this.catalog)
  }

  assertRuntime(context: AgentContext, trace: TraceCollector): void {
    if (!sameContext(this.context, context)) {
      throw new TypeError('ScopedToolRegistry context does not match AgentRuntime')
    }
    if (this.trace !== trace) {
      throw new TypeError('ScopedToolRegistry must use the AgentRuntime TraceCollector')
    }
  }

  override getSkills(): SkillSummary[] {
    return [...this.catalog.skills]
  }

  override getMcpServers(): McpServerSummary[] {
    return [...this.catalog.mcpServers]
  }

  override addTools(_nextTools: ToolDefinition<unknown>[]): void {
    throw new ScopedToolRegistryImmutable('addTools')
  }

  override setMcpServers(_servers: McpServerSummary[]): void {
    throw new ScopedToolRegistryImmutable('setMcpServers')
  }

  override addDisposer(_disposer: () => Promise<void>): void {
    throw new ScopedToolRegistryImmutable('addDisposer')
  }

  /** The root registry alone owns MCP and other resource disposal. */
  override async dispose(): Promise<void> {}

  private async executeReadExistingFile(
    definition: ToolDefinition<unknown>,
    input: unknown,
    context: ToolContext,
  ): Promise<ToolResult> {
    const parsed = definition.schema.safeParse(input)
    if (!parsed.success) {
      throw new ToolArgumentInvalid(definition.name)
    }

    const parsedInput = parsed.data as Record<string, unknown>
    let requestedPath: string
    try {
      requestedPath = validateReadFilePath(parsedInput.path)
    } catch {
      throw new ToolArgumentInvalid(definition.name)
    }

    const fileScope = this.file_resource_scope
    if (fileScope === undefined) {
      const error = new PermissionDenied(
        definition.name,
        this.permission.policy_version,
        'RESOURCE_SCOPE_MISSING',
        {
          dimension: 'RESOURCE',
          tool_execution_started: false,
        },
      )
      await this.recordRejection(error)
      throw error
    }

    let authorization: FileResourceAuthorization
    try {
      const decision = await fileScope.authorize(requestedPath)
      if (!decision.allowed) {
        const error = new PermissionDenied(
          definition.name,
          fileScope.policy_version,
          decision.reason,
          {
            dimension: 'RESOURCE',
            scope_id: decision.scope_id,
            resource_id: decision.resource_id,
            tool_execution_started: false,
          },
        )
        await this.recordRejection(error)
        throw error
      }
      authorization = decision
    } catch (error) {
      if (error instanceof TypeError) {
        throw new ToolArgumentInvalid(definition.name)
      }
      throw error
    }

    await this.recordResourceAuthorization(authorization)
    const delegatedInput = {
      ...parsedInput,
      path: authorization.execution_path,
    }
    const delegatedContext: ToolContext = {
      ...context,
      cwd: authorization.execution_cwd,
    }
    const observation = currentObservation(catalogOwners.get(this.catalog)!, definition.name)
    if (observation) observation.delegated = true
    const result = await this.executionDelegate.execute(
      definition.name,
      delegatedInput,
      delegatedContext,
    )
    return sanitizeFileToolResult(result)
  }

  private async recordResourceAuthorization(
    authorization: FileResourceAuthorization,
  ): Promise<void> {
    try {
      await this.emitter.append({
        event_type: 'STATE_CHANGED',
        status: 'OBSERVED',
        tool_name: 'read_file',
        permission_metadata: {
          action: 'TOOL_PERMISSION_ALLOWED',
          policy_version: this.file_resource_scope?.policy_version
            ?? this.permission.policy_version,
          reason: 'ALLOWED',
          dimension: 'RESOURCE',
          scope_id: authorization.scope_id,
          resource_id: authorization.resource_id,
          tool_execution_started: false,
        },
      })
    } catch {
      // Authorization remains valid; a missing best-effort fact makes Trace
      // incomplete rather than granting a denied request.
    }
  }

  private async recordRejection(error: PermissionDenied | ToolNotFound): Promise<void> {
    try {
      const resourceReason = error instanceof PermissionDenied
        && (
          error.reason === 'RESOURCE_SCOPE_MISSING'
          || error.reason === 'RESOURCE_OUTSIDE_SCOPE'
          || error.reason === 'RESOURCE_TYPE_NOT_ALLOWED'
        )
      await this.emitter.append({
        event_type: 'STATE_CHANGED',
        status: error instanceof PermissionDenied ? 'BLOCKED' : 'FAILED',
        tool_name: error.tool_name,
        error_metadata: createRuntimeErrorMetadata(error),
        permission_metadata: error instanceof PermissionDenied
          ? {
            action: 'TOOL_PERMISSION_DENIED',
              policy_version: error.policy_version,
              reason: error.reason,
              ...(resourceReason
                ? {
                    dimension: 'RESOURCE' as const,
                    ...(error.scope_id === undefined
                      ? {}
                      : { scope_id: error.scope_id }),
                    ...(error.resource_id === undefined
                      ? {}
                      : { resource_id: error.resource_id }),
                    tool_execution_started: false,
                  }
                : {}),
            }
          : {
              action: 'TOOL_NOT_FOUND',
              policy_version: this.permission.policy_version,
              reason: 'TOOL_NOT_FOUND',
            },
      })
    } catch {
      // Authorization is fail-closed even when best-effort telemetry fails.
    }
  }
}
