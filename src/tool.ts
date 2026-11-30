import { z } from 'zod'
import { preserveToolExecutionObservation } from './runtime/permission/tool-execution-facts.js'
import type { PermissionManager } from './permissions.js'
import type { SkillSummary } from './skills.js'
import type { McpServerSummary } from './mcp.js'
import type { AgentLoopObserver } from './debug/harness-trace.js'
import type { LeaseToken } from './runtime/durable-state/workflow-state-store.js'
import type { DurableSideEffectStore } from './runtime/durable-state/workspace-side-effects.js'
import type { DurableWorkflowStateStore } from './runtime/durable-state/workflow-state-store.js'
import type { WorkloadAdmissionGuard } from './runtime/durable-state/process-lifecycle.js'
import type { CommandExecutionResult, CommandExecutor, DockerSandboxConfig } from './execution/types.js'
import type { CodingArtifact } from './multi-agent/coding-execution-evidence.js'

export type ExactWriteMutationContext = Readonly<{
  store: DurableSideEffectStore
  workflow_id: string
  execution_attempt_id: string
  fencing_epoch: number
  logical_sequence: number
  operation_id?: string
  tool_call_id?: string | null
  target_scope_ref?: string
  workspace_root: string
  workflow_store: DurableWorkflowStateStore
  lease: LeaseToken
  workload_guard?: WorkloadAdmissionGuard
}>

export type ToolContext = {
  cwd: string
  permissions?: Pick<PermissionManager, 'ensurePathAccess' | 'ensureEdit' | 'ensureCommand'>
  observer?: AgentLoopObserver
  turnIndex?: number
  side_effects?: ExactWriteMutationContext
  /** Trusted host configuration; never exposed in a model tool schema. */
  command_options?: Readonly<{
    backend: 'host' | 'docker'
    linuxProfile?: DockerSandboxConfig['linuxProfile']
    runtimeRoot?: string
    taskId?: string
    runId?: string
    signal?: AbortSignal
    timeoutMs: number
    maxOutputBytes: number
    environment: Readonly<Record<string, string>>
    beforeDispatch?: () => void
    requireStrictWorkspaceWrite?: boolean
    executor?: CommandExecutor
  }>
  observe_command_result?: (result: Readonly<CommandExecutionResult>) => void
}

export type BackgroundTaskResult = {
  taskId: string
  type: 'local_bash'
  command: string
  pid: number
  status: 'running' | 'completed' | 'failed'
  startedAt: number
}

export type ToolResult = {
  ok: boolean
  output: string
  backgroundTask?: BackgroundTaskResult
  awaitUser?: boolean
  codingEvidence?: readonly CodingArtifact[]
}

export type ToolResourcePolicy = 'read_existing_file'

export type ToolDefinition<TInput> = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  schema: z.ZodType<TInput>
  resource_policy?: ToolResourcePolicy
  run(input: TInput, context: ToolContext): Promise<ToolResult>
}

type ToolRegistryMetadata = {
  skills?: SkillSummary[]
  mcpServers?: McpServerSummary[]
}

export class ToolRegistry {
  private readonly toolsStore: ToolDefinition<unknown>[]
  private metadataStore: ToolRegistryMetadata
  private readonly disposers: Array<() => Promise<void>> = []

  constructor(
    tools: ToolDefinition<unknown>[],
    metadata: ToolRegistryMetadata = {},
    disposer?: () => Promise<void>,
  ) {
    this.toolsStore = [...tools]
    this.metadataStore = metadata
    if (disposer) {
      this.disposers.push(disposer)
    }
  }

  list(): ToolDefinition<unknown>[] {
    return this.toolsStore
  }

  getSkills(): SkillSummary[] {
    return this.metadataStore.skills ?? []
  }

  getMcpServers(): McpServerSummary[] {
    return this.metadataStore.mcpServers ?? []
  }

  setMcpServers(servers: McpServerSummary[]): void {
    this.metadataStore = {
      ...this.metadataStore,
      mcpServers: [...servers],
    }
  }

  addTools(nextTools: ToolDefinition<unknown>[]): void {
    const existingNames = new Set(this.toolsStore.map(tool => tool.name))
    for (const tool of nextTools) {
      if (existingNames.has(tool.name)) {
        continue
      }
      this.toolsStore.push(tool)
      existingNames.add(tool.name)
    }
  }

  addDisposer(disposer: () => Promise<void>): void {
    this.disposers.push(disposer)
  }

  find(name: string): ToolDefinition<unknown> | undefined {
    return this.toolsStore.find(tool => tool.name === name)
  }

  async execute(
    toolName: string,
    input: unknown,
    context: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.find(toolName)
    if (!tool) {
      return {
        ok: false,
        output: `Unknown tool: ${toolName}`,
      }
    }

    const parsed = tool.schema.safeParse(input)
    if (!parsed.success) {
      return {
        ok: false,
        output: parsed.error.message,
      }
    }

    try {
      return await tool.run(parsed.data, context)
    } catch (error) {
      const result = {
        ok: false,
        output: error instanceof Error ? error.message : String(error),
      }
      preserveToolExecutionObservation(error, result)
      return result
    }
  }

  async dispose(): Promise<void> {
    await Promise.all(this.disposers.map(disposer => disposer()))
  }
}
