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
  type TraceCollector,
  type TraceEmitter,
} from '../trace/index.js'
import {
  assertPermissionContextIdentity,
  type PermissionContext,
} from './permission-context.js'
import {
  PermissionDenied,
  ScopedToolRegistryImmutable,
  ToolNotFound,
  type PermissionDenialReason,
} from './permission-errors.js'
import { isToolWithinRoleCeiling } from './role-permissions.js'
import { ToolScope } from './tool-scope.js'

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
}>

type CatalogSnapshot = Readonly<{
  definitions: readonly ToolDefinition<unknown>[]
  skills: readonly SkillSummary[]
  mcpServers: readonly McpServerSummary[]
}>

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
): ToolDefinition<unknown> {
  return Object.freeze({
    ...definition,
    inputSchema: cloneAndFreezeJson(definition.inputSchema) as Record<string, unknown>,
  })
}

function snapshotCatalog(base: ToolRegistry): CatalogSnapshot {
  const definitions = base.list().map(snapshotDefinition)
  const names = new Set<string>()
  for (const definition of definitions) {
    if (names.has(definition.name)) {
      throw new TypeError(`Scoped catalog contains duplicate tool: ${definition.name}`)
    }
    names.add(definition.name)
  }
  return Object.freeze({
    definitions: Object.freeze(definitions),
    skills: Object.freeze(
      base.getSkills().map(skill => Object.freeze({ ...skill })),
    ),
    mcpServers: Object.freeze(
      base.getMcpServers().map(server => Object.freeze({ ...server })),
    ),
  })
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

  private readonly catalog: CatalogSnapshot
  private readonly executionDelegate: ToolRegistry
  private readonly emitter: TraceEmitter

  constructor(options: ScopedToolRegistryOptions, catalog?: CatalogSnapshot) {
    assertPermissionContextIdentity(options.permission, options.context.identity)
    options.trace.assertRun(options.context.run)

    const snapshot = catalog ?? snapshotCatalog(options.base)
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
    this.catalog = snapshot
    // Initial scopes execute the same captured definitions exposed to the
    // Provider. Derived scopes (for example the Budget wrapper) preserve that
    // executor and may only wrap it.
    this.executionDelegate = catalog === undefined
      ? createSnapshotExecutor(snapshot)
      : options.base
    this.emitter = options.trace.bind(options.context.identity)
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
    return this.executionDelegate.execute(toolName, input, context)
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

  private async recordRejection(error: PermissionDenied | ToolNotFound): Promise<void> {
    try {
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
