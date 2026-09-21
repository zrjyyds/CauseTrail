import {
  DEFAULT_SINGLE_AGENT_CAPABILITIES,
  DEFAULT_SINGLE_AGENT_MODEL_IDENTITY,
  RUNTIME_AGENT_ROLES,
  createAgentIdentity,
  createDeterministicRuntimeId,
  createRunIdentity,
  type AgentCapability,
  type AgentIdentity,
  type ModelIdentity,
  type RunIdentity,
  type RuntimeAgentRole,
} from './identity.js'

export type JsonPrimitive = string | number | boolean | null
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | Readonly<{ [key: string]: JsonValue }>

export type AgentContextMetadata = Readonly<Record<string, JsonValue>>

export type AgentContext = Readonly<{
  identity: AgentIdentity
  run: RunIdentity
  /** Serializable extension data only; no mutable Runtime services or secrets. */
  metadata: AgentContextMetadata
}>

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeJsonValue(
  value: unknown,
  path: string,
  ancestors: ReadonlySet<object>,
): JsonValue {
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'boolean'
  ) {
    return value
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path} must contain only finite JSON numbers`)
    }
    return value
  }

  if (typeof value !== 'object') {
    throw new TypeError(`${path} must contain only JSON-serializable values`)
  }

  if (ancestors.has(value)) {
    throw new TypeError(`${path} must not contain circular references`)
  }
  const nextAncestors = new Set(ancestors)
  nextAncestors.add(value)

  if (Array.isArray(value)) {
    return Object.freeze(
      value.map((entry, index) => normalizeJsonValue(
        entry,
        `${path}[${index}]`,
        nextAncestors,
      )),
    )
  }

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path} must contain only plain JSON objects`)
  }

  const result: Record<string, JsonValue> = {}
  for (const key of Object.keys(value).sort()) {
    Object.defineProperty(result, key, {
      value: normalizeJsonValue(
        (value as UnknownRecord)[key],
        `${path}.${key}`,
        nextAncestors,
      ),
      enumerable: true,
      configurable: false,
      writable: false,
    })
  }
  return Object.freeze(result)
}

function normalizeMetadata(value: unknown): AgentContextMetadata {
  if (!isRecord(value)) {
    throw new TypeError('metadata must be a plain JSON object')
  }
  const normalized = normalizeJsonValue(value, 'metadata', new Set())
  if (Array.isArray(normalized) || normalized === null || typeof normalized !== 'object') {
    throw new TypeError('metadata must be a plain JSON object')
  }
  return normalized as AgentContextMetadata
}

export function createAgentContext(input: {
  identity: AgentIdentity
  run: RunIdentity
  metadata?: AgentContextMetadata
}): AgentContext {
  const identity = createAgentIdentity(input.identity)
  const run = createRunIdentity(input.run)
  const metadata = normalizeMetadata(input.metadata ?? {})

  return Object.freeze({ identity, run, metadata })
}

function requireRecord(value: unknown, path: string): UnknownRecord {
  if (!isRecord(value)) {
    throw new TypeError(`${path} must be an object`)
  }
  return value
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${path} must be a string`)
  }
  return value
}

export function parseAgentContext(value: unknown): AgentContext {
  const context = requireRecord(value, 'AgentContext')
  const identity = requireRecord(context.identity, 'AgentContext.identity')
  const modelIdentity = requireRecord(
    identity.model_identity,
    'AgentContext.identity.model_identity',
  )
  const run = requireRecord(context.run, 'AgentContext.run')

  if (!Array.isArray(identity.capabilities)) {
    throw new TypeError('AgentContext.identity.capabilities must be an array')
  }

  const agentRole = requireString(
    identity.agent_role,
    'AgentContext.identity.agent_role',
  )
  if (!(RUNTIME_AGENT_ROLES as readonly string[]).includes(agentRole)) {
    throw new TypeError(
      `AgentContext.identity.agent_role must be one of ${RUNTIME_AGENT_ROLES.join(', ')}`,
    )
  }

  return createAgentContext({
    identity: {
      agent_id: requireString(identity.agent_id, 'AgentContext.identity.agent_id'),
      agent_role: agentRole as RuntimeAgentRole,
      model_identity: {
        routing_profile: requireString(
          modelIdentity.routing_profile,
          'AgentContext.identity.model_identity.routing_profile',
        ),
        ...(modelIdentity.preferred_target_id === undefined
          ? {}
          : {
              preferred_target_id: requireString(
                modelIdentity.preferred_target_id,
                'AgentContext.identity.model_identity.preferred_target_id',
              ),
            }),
      },
      capabilities: identity.capabilities as AgentCapability[],
    },
    run: {
      task_id: requireString(run.task_id, 'AgentContext.run.task_id'),
      run_id: requireString(run.run_id, 'AgentContext.run.run_id'),
      session_id: requireString(run.session_id, 'AgentContext.run.session_id'),
      ...(run.parent_run_id === undefined
        ? {}
        : {
            parent_run_id: requireString(
              run.parent_run_id,
              'AgentContext.run.parent_run_id',
            ),
          }),
    },
    metadata: normalizeMetadata(context.metadata),
  })
}

export function serializeAgentContext(context: AgentContext): string {
  return JSON.stringify(createAgentContext(context))
}

export function deserializeAgentContext(serialized: string): AgentContext {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `AgentContext is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return parseAgentContext(value)
}

export type CreateRuntimeContextInput = Readonly<{
  task_id: string
  session_id: string
  run_id?: string
  parent_run_id?: string
  agent_id?: string
  agent_role?: RuntimeAgentRole
  model_identity?: ModelIdentity
  capabilities?: readonly AgentCapability[]
  metadata?: AgentContextMetadata
}>

export type RuntimeContextFactoryOptions = Readonly<{
  /** Explicit stable namespace; never derived from cwd, hostname, clock, or randomness. */
  namespace: string
  initial_run_sequence?: number
  initial_agent_sequence?: number
}>

function assertInitialSequence(field: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative safe integer`)
  }
}

/**
 * The only Phase 9.2.1 boundary that fills missing run_id/agent_id values.
 * task_id and session_id remain owned by task admission and Session respectively.
 */
export class RuntimeContextFactory {
  readonly namespace: string
  private nextRunSequence: number
  private nextAgentSequence: number

  constructor(options: RuntimeContextFactoryOptions) {
    const initialRunSequence = options.initial_run_sequence ?? 0
    const initialAgentSequence = options.initial_agent_sequence ?? 0
    assertInitialSequence('initial_run_sequence', initialRunSequence)
    assertInitialSequence('initial_agent_sequence', initialAgentSequence)

    // The ID helper validates the namespace without consuming a sequence.
    createDeterministicRuntimeId({
      kind: 'run',
      namespace: options.namespace,
      sequence: initialRunSequence,
      components: ['namespace-validation'],
    })

    this.namespace = options.namespace
    this.nextRunSequence = initialRunSequence
    this.nextAgentSequence = initialAgentSequence
  }

  create(input: CreateRuntimeContextInput): AgentContext {
    const agentRole = input.agent_role ?? 'assistant'
    const runWasGenerated = input.run_id === undefined
    const agentWasGenerated = input.agent_id === undefined

    const runId = input.run_id ?? createDeterministicRuntimeId({
      kind: 'run',
      namespace: this.namespace,
      sequence: this.nextRunSequence,
      components: [
        input.task_id,
        input.session_id,
        input.parent_run_id ?? '',
      ],
    })
    const agentId = input.agent_id ?? createDeterministicRuntimeId({
      kind: 'agent',
      namespace: this.namespace,
      sequence: this.nextAgentSequence,
      components: [runId, agentRole],
    })

    const context = createAgentContext({
      identity: createAgentIdentity({
        agent_id: agentId,
        agent_role: agentRole,
        model_identity: input.model_identity ?? DEFAULT_SINGLE_AGENT_MODEL_IDENTITY,
        capabilities: input.capabilities ?? DEFAULT_SINGLE_AGENT_CAPABILITIES,
      }),
      run: createRunIdentity({
        task_id: input.task_id,
        run_id: runId,
        session_id: input.session_id,
        ...(input.parent_run_id === undefined
          ? {}
          : { parent_run_id: input.parent_run_id }),
      }),
      metadata: input.metadata,
    })

    // Failed validation must not consume a sequence.
    if (runWasGenerated) this.nextRunSequence += 1
    if (agentWasGenerated) this.nextAgentSequence += 1
    return context
  }
}
