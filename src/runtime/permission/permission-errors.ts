export type PermissionDenialReason =
  | 'EXPLICITLY_DENIED'
  | 'NOT_ALLOWED'
  | 'ROLE_CEILING'
  | 'RESOURCE_SCOPE_MISSING'
  | 'RESOURCE_OUTSIDE_SCOPE'
  | 'RESOURCE_TYPE_NOT_ALLOWED'

export type PermissionDimension = 'CAPABILITY' | 'RESOURCE'

export type PermissionDeniedMetadata = Readonly<{
  dimension?: PermissionDimension
  scope_id?: string
  resource_id?: string
  tool_execution_started?: boolean
}>

export class PermissionDenied extends Error {
  readonly code = 'PERMISSION_DENIED' as const
  readonly execution_state = 'BLOCKED' as const
  readonly retryable = false as const

  constructor(
    readonly tool_name: string,
    readonly policy_version: string,
    readonly reason: PermissionDenialReason,
    metadata: PermissionDeniedMetadata = {},
  ) {
    super(
      `Permission denied for tool ${tool_name} by policy ${policy_version}: ${reason}`,
    )
    this.name = 'PermissionDenied'
    this.dimension = metadata.dimension
    this.scope_id = metadata.scope_id
    this.resource_id = metadata.resource_id
    this.tool_execution_started = metadata.tool_execution_started
  }

  readonly dimension?: PermissionDimension
  readonly scope_id?: string
  readonly resource_id?: string
  readonly tool_execution_started?: boolean
}

export class ToolArgumentInvalid extends Error {
  readonly code = 'TOOL_ARGUMENT_INVALID' as const
  readonly execution_state = 'FAILED' as const
  readonly retryable = false as const

  constructor(readonly tool_name: string) {
    super(`Invalid arguments for tool ${tool_name}`)
    this.name = 'ToolArgumentInvalid'
  }
}

export class ToolNotFound extends Error {
  readonly code = 'TOOL_NOT_FOUND' as const
  readonly execution_state = 'FAILED' as const
  readonly retryable = false as const

  constructor(readonly tool_name: string) {
    super(`Tool not found in scoped catalog: ${tool_name}`)
    this.name = 'ToolNotFound'
  }
}

export class ScopedToolRegistryImmutable extends Error {
  readonly code = 'SCOPED_TOOL_REGISTRY_IMMUTABLE' as const

  constructor(operation: string) {
    super(`ScopedToolRegistry is an immutable snapshot; ${operation} is not allowed`)
    this.name = 'ScopedToolRegistryImmutable'
  }
}

export class ScopedModelBindingRequired extends Error {
  readonly code = 'SCOPED_MODEL_BINDING_REQUIRED' as const

  constructor() {
    super(
      'Scoped AgentRuntime requires a model created by createScopedModelSession with the same ScopedToolRegistry',
    )
    this.name = 'ScopedModelBindingRequired'
  }
}
