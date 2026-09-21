import type { AgentContext } from '../agent-context.js'
import { createAgentContext } from '../agent-context.js'
import { assertRuntimeIdentifier } from '../identity.js'

export type RuntimeInvocationIdentity = Readonly<{
  task_id: string
  run_id: string
  session_id: string
  agent_id: string
}>

const IDENTITY_FIELDS = Object.freeze([
  'task_id',
  'run_id',
  'session_id',
  'agent_id',
] as const)

function requireRecord(value: unknown): Record<string, unknown> {
  if (
    typeof value !== 'object'
    || value === null
    || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new TypeError('RuntimeInvocationIdentity must be a plain object')
  }
  return value as Record<string, unknown>
}

export function createRuntimeInvocationIdentity(
  value: unknown,
): RuntimeInvocationIdentity {
  const record = requireRecord(value)
  const keys = Object.keys(record).sort()
  const expectedKeys = [...IDENTITY_FIELDS].sort()
  if (
    keys.length !== expectedKeys.length
    || keys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new TypeError(
      `RuntimeInvocationIdentity must contain only ${IDENTITY_FIELDS.join(', ')}`,
    )
  }

  for (const field of IDENTITY_FIELDS) {
    assertRuntimeIdentifier(`invocation_identity.${field}`, record[field])
  }

  return Object.freeze({
    task_id: record.task_id as string,
    run_id: record.run_id as string,
    session_id: record.session_id as string,
    agent_id: record.agent_id as string,
  })
}

export function runtimeInvocationIdentityFromAgentContext(
  context: AgentContext,
): RuntimeInvocationIdentity {
  const normalized = createAgentContext(context)
  return createRuntimeInvocationIdentity({
    task_id: normalized.run.task_id,
    run_id: normalized.run.run_id,
    session_id: normalized.run.session_id,
    agent_id: normalized.identity.agent_id,
  })
}

export function assertRuntimeInvocationIdentityMatchesAgentContext(
  identity: RuntimeInvocationIdentity,
  context: AgentContext,
): void {
  const actual = createRuntimeInvocationIdentity(identity)
  const expected = runtimeInvocationIdentityFromAgentContext(context)
  for (const field of IDENTITY_FIELDS) {
    if (actual[field] !== expected[field]) {
      throw new TypeError(
        `Runtime invocation ${field} does not match AgentContext`,
      )
    }
  }
}

export function serializeRuntimeInvocationIdentity(
  identity: RuntimeInvocationIdentity,
): string {
  return JSON.stringify(createRuntimeInvocationIdentity(identity))
}

export function deserializeRuntimeInvocationIdentity(
  serialized: string,
): RuntimeInvocationIdentity {
  let value: unknown
  try {
    value = JSON.parse(serialized) as unknown
  } catch (error) {
    throw new TypeError(
      `RuntimeInvocationIdentity is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return createRuntimeInvocationIdentity(value)
}
