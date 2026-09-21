import {
  INTEGRATION_SCHEMA_VERSION,
  type AgentIdentity as ContractAgentIdentity,
  type AgentRole as ContractAgentRole,
  type RunIdentity as ContractRunIdentity,
  type RuntimeEventEnvelope as ContractRuntimeEventEnvelope,
  type RuntimeEventType as ContractRuntimeEventType,
} from '../integration/supervisor-contract-v1/index.js'
import type { AgentContext } from './agent-context.js'
import type {
  AgentIdentity,
  RuntimeAgentRole,
} from './identity.js'
import type { RuntimeEvent } from './trace/runtime-event.js'

const CONTRACT_ROLE_BY_RUNTIME_ROLE = Object.freeze({
  assistant: 'SINGLE',
  supervisor: 'SUPERVISOR',
  executor: 'EXECUTOR',
  reviewer: 'REVIEWER',
} as const satisfies Readonly<Record<RuntimeAgentRole, ContractAgentRole>>)

export function toContractAgentRole(role: RuntimeAgentRole): ContractAgentRole {
  const contractRole = CONTRACT_ROLE_BY_RUNTIME_ROLE[role]
  if (contractRole === undefined) {
    throw new TypeError(`Unsupported Runtime agent_role: ${String(role)}`)
  }
  return contractRole
}

export function toContractAgentIdentity(
  identity: AgentIdentity,
): Readonly<ContractAgentIdentity> {
  // model_identity and capabilities remain Runtime-owned and are not V1 wire fields.
  return Object.freeze({
    agent_id: identity.agent_id,
    agent_role: toContractAgentRole(identity.agent_role),
  })
}

/**
 * Projects only Contract V1 facts that are lossless without inventing failure
 * classification or Evidence semantics. Unsupported internal events stay local.
 */
export function toContractRuntimeEvent(
  event: RuntimeEvent,
): Readonly<ContractRuntimeEventEnvelope> | null {
  let eventType: ContractRuntimeEventType
  let executionState: ContractRuntimeEventEnvelope['execution_state']

  if (event.event_type === 'RUN_STARTED' && event.status === 'STARTED') {
    eventType = 'run.started'
    executionState = 'RUNNING'
  } else if (
    event.event_type === 'RUN_COMPLETED'
    && event.status === 'SUCCEEDED'
  ) {
    eventType = 'run.completed'
    executionState = 'COMPLETED'
  } else if (
    event.event_type === 'TOOL_COMPLETED'
    && event.status === 'SUCCEEDED'
  ) {
    eventType = 'tool.completed'
    executionState = undefined
  } else {
    return null
  }

  const agent = event.agent_id === null || event.agent_role === null
    ? undefined
    : {
        agent_id: event.agent_id,
        agent_role: toContractAgentRole(event.agent_role),
      }

  return Object.freeze({
    schema_version: INTEGRATION_SCHEMA_VERSION,
    event_id: event.event_id,
    task_id: event.task_id,
    run_id: event.run_id,
    producer: 'MINICODE',
    event_type: eventType,
    sequence: event.sequence,
    occurred_at: event.timestamp,
    ...(agent === undefined ? {} : { agent }),
    ...(executionState === undefined ? {} : { execution_state: executionState }),
    evidence_candidate: false,
    artifact_refs: event.artifact_refs.map(artifact => ({ ...artifact })),
  })
}

export function toContractRunIdentity(
  context: AgentContext,
): Readonly<ContractRunIdentity> {
  return Object.freeze({
    schema_version: INTEGRATION_SCHEMA_VERSION,
    task_id: context.run.task_id,
    run_id: context.run.run_id,
    session_id: context.run.session_id,
    agent: toContractAgentIdentity(context.identity),
    ...(context.run.parent_run_id === undefined
      ? {}
      : { parent_run_id: context.run.parent_run_id }),
  })
}
