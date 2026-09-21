import { z } from 'zod'

import {
  RUNTIME_AGENT_ROLES,
  assertRuntimeIdentifier,
  type AgentIdentity,
  type RuntimeAgentRole,
} from '../identity.js'

export const RUNTIME_PERMISSION_SCHEMA_VERSION = 1 as const

export type PermissionContext = Readonly<{
  schema_version: typeof RUNTIME_PERMISSION_SCHEMA_VERSION
  agent_id: string
  agent_role: RuntimeAgentRole
  allowed_tools: readonly string[]
  denied_tools: readonly string[]
  policy_version: string
}>

export type CreatePermissionContextInput = Readonly<{
  agent_id: string
  agent_role: RuntimeAgentRole
  allowed_tools: readonly string[]
  denied_tools?: readonly string[]
  policy_version: string
}>

const TOOL_NAME_MAX_LENGTH = 128
const POLICY_VERSION_MAX_LENGTH = 128

const ToolNameSchema = z
  .string()
  .min(1)
  .max(TOOL_NAME_MAX_LENGTH)
  .refine(value => !/[\u0000-\u001f\u007f]/.test(value), {
    message: 'tool name must not contain control characters',
  })

export const PermissionContextSchema = z.object({
  schema_version: z.literal(RUNTIME_PERMISSION_SCHEMA_VERSION),
  agent_id: z.string(),
  agent_role: z.enum(RUNTIME_AGENT_ROLES),
  allowed_tools: z.array(ToolNameSchema),
  denied_tools: z.array(ToolNameSchema),
  policy_version: z
    .string()
    .min(1)
    .max(POLICY_VERSION_MAX_LENGTH)
    .refine(value => !/[\u0000-\u001f\u007f]/.test(value), {
      message: 'policy_version must not contain control characters',
    }),
}).strict()

export function normalizeToolNames(
  values: readonly string[],
  field = 'tool names',
): readonly string[] {
  if (!Array.isArray(values)) {
    throw new TypeError(`${field} must be an array`)
  }
  const normalized = values.map((value, index) => {
    const parsed = ToolNameSchema.safeParse(value)
    if (!parsed.success) {
      throw new TypeError(`${field}[${index}] is not a valid tool name`)
    }
    return parsed.data
  })
  return Object.freeze([...new Set(normalized)].sort())
}

export function createPermissionContext(
  input: CreatePermissionContextInput,
): PermissionContext {
  assertRuntimeIdentifier('PermissionContext.agent_id', input.agent_id)
  if (!(RUNTIME_AGENT_ROLES as readonly string[]).includes(input.agent_role)) {
    throw new TypeError(
      `PermissionContext.agent_role must be one of ${RUNTIME_AGENT_ROLES.join(', ')}`,
    )
  }

  const parsedPolicyVersion = PermissionContextSchema.shape.policy_version.safeParse(
    input.policy_version,
  )
  if (!parsedPolicyVersion.success) {
    throw new TypeError('PermissionContext.policy_version is invalid')
  }

  return Object.freeze({
    schema_version: RUNTIME_PERMISSION_SCHEMA_VERSION,
    agent_id: input.agent_id,
    agent_role: input.agent_role,
    allowed_tools: normalizeToolNames(
      input.allowed_tools,
      'PermissionContext.allowed_tools',
    ),
    denied_tools: normalizeToolNames(
      input.denied_tools ?? [],
      'PermissionContext.denied_tools',
    ),
    policy_version: parsedPolicyVersion.data,
  })
}

export function parsePermissionContext(value: unknown): PermissionContext {
  const parsed = PermissionContextSchema.parse(value)
  return createPermissionContext(parsed)
}

export function serializePermissionContext(context: PermissionContext): string {
  return JSON.stringify(createPermissionContext(context))
}

export function deserializePermissionContext(serialized: string): PermissionContext {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `PermissionContext is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return parsePermissionContext(value)
}

export function assertPermissionContextIdentity(
  permission: PermissionContext,
  identity: AgentIdentity,
): void {
  if (
    permission.agent_id !== identity.agent_id
    || permission.agent_role !== identity.agent_role
  ) {
    throw new TypeError(
      'PermissionContext agent_id/agent_role must match AgentContext identity',
    )
  }
}
