import type { AgentIdentity, RuntimeAgentRole } from '../identity.js'
import {
  createPermissionContext,
  normalizeToolNames,
  type PermissionContext,
} from './permission-context.js'

export const READ_ONLY_TOOL_NAMES = Object.freeze([
  'grep_files',
  'list_files',
  'read_file',
] as const)

const SUPERVISOR_CEILING = new Set<string>([
  ...READ_ONLY_TOOL_NAMES,
  'ask_user',
  'load_skill',
])

const EXECUTOR_LOCAL_CEILING = new Set<string>([
  ...READ_ONLY_TOOL_NAMES,
  'write_file',
  'modify_file',
  'edit_file',
  'patch_file',
  'run_command',
  'web_fetch',
  'web_search',
])

const MCP_CONTROL_TOOL_NAMES = new Set<string>([
  'list_mcp_resources',
  'read_mcp_resource',
  'list_mcp_prompts',
  'get_mcp_prompt',
])

export type CreateRolePermissionContextInput = Readonly<{
  identity: AgentIdentity
  registered_tools: readonly string[]
  policy_version: string
  additional_allowed_tools?: readonly string[]
  denied_tools?: readonly string[]
}>

function isMcpTool(toolName: string): boolean {
  return toolName.startsWith('mcp__') || MCP_CONTROL_TOOL_NAMES.has(toolName)
}

/**
 * A role ceiling is an upper bound. PermissionContext and assignments may
 * narrow it, but can never grant a tool outside it.
 */
export function isToolWithinRoleCeiling(
  role: RuntimeAgentRole,
  toolName: string,
): boolean {
  switch (role) {
    case 'assistant':
      // Compatibility role: its catalog snapshot is the ceiling.
      return true
    case 'supervisor':
      return SUPERVISOR_CEILING.has(toolName)
    case 'executor':
      // Network and MCP remain denied by default, but a trusted policy may
      // explicitly grant an exact registered name.
      return EXECUTOR_LOCAL_CEILING.has(toolName) || isMcpTool(toolName)
    case 'reviewer':
      return (READ_ONLY_TOOL_NAMES as readonly string[]).includes(toolName)
  }
}

export function defaultRoleToolNames(
  role: RuntimeAgentRole,
  registeredTools: readonly string[],
): readonly string[] {
  const registered = normalizeToolNames(registeredTools, 'registered_tools')
  if (role === 'assistant') return registered
  return Object.freeze(
    registered.filter(toolName =>
      (READ_ONLY_TOOL_NAMES as readonly string[]).includes(toolName),
    ),
  )
}

/** Build the default role profile from the real, already-hydrated catalog. */
export function createRolePermissionContext(
  input: CreateRolePermissionContextInput,
): PermissionContext {
  const registered = normalizeToolNames(
    input.registered_tools,
    'registered_tools',
  )
  const registeredSet = new Set(registered)
  const additions = normalizeToolNames(
    input.additional_allowed_tools ?? [],
    'additional_allowed_tools',
  )

  for (const toolName of additions) {
    if (!registeredSet.has(toolName)) {
      throw new TypeError(
        `additional allowed tool is not in the registered catalog: ${toolName}`,
      )
    }
    if (!isToolWithinRoleCeiling(input.identity.agent_role, toolName)) {
      throw new TypeError(
        `tool ${toolName} exceeds the ${input.identity.agent_role} role ceiling`,
      )
    }
  }

  return createPermissionContext({
    agent_id: input.identity.agent_id,
    agent_role: input.identity.agent_role,
    allowed_tools: [
      ...defaultRoleToolNames(input.identity.agent_role, registered),
      ...additions,
    ],
    denied_tools: input.denied_tools,
    policy_version: input.policy_version,
  })
}
