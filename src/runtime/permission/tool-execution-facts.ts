import { AsyncLocalStorage } from 'node:async_hooks'
import type { ToolResult } from '../../tool.js'

export type ToolExecutionFact = 'NOT_EXECUTED' | 'EXECUTED' | 'UNKNOWN'
export type ToolExecutionObservation = Readonly<{
  toolName: string
  fact: ToolExecutionFact
  outcome: 'NOT_STARTED' | 'RETURNED' | 'UNKNOWN'
  /** Bounded host rejection code only; never a tool output or error message. */
  rejectionCode?: string
}>
type IssuedObservation = Readonly<{ execution: ToolExecutionObservation; owner: object; scope?: object }>
const receiptScopes = new AsyncLocalStorage<object>()
const issuedObservations = new WeakMap<object, IssuedObservation>()

/** Internal host boundary only; model/tool JSON never carries this provenance. */
export function issueToolExecutionObservation(value: object, execution: ToolExecutionObservation, owner: object): void {
  issuedObservations.set(value, { execution, owner, scope: receiptScopes.getStore() })
}

export function getToolExecutionObservation(value: unknown, toolName: string): ToolExecutionObservation | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const execution = issuedObservations.get(value)?.execution
  return execution?.toolName === toolName ? execution : undefined
}

/** Preserve a trusted failure through the legacy Registry's error-to-result
 * conversion without changing its public ToolResult shape. */
export function preserveToolExecutionObservation(failure: unknown, result: ToolResult): void {
  if (typeof failure !== 'object' || failure === null) return
  const issued = issuedObservations.get(failure)
  if (issued) issuedObservations.set(result, issued)
}

export async function observeToolDispatchResult(owner: object, toolName: string, dispatch: () => Promise<ToolResult>): Promise<{
  result: ToolResult; execution?: ToolExecutionObservation
}> {
  const scope = Object.freeze({})
  return receiptScopes.run(scope, async () => {
    const result = await dispatch()
    const issued = issuedObservations.get(result)
    return { result, ...(issued?.scope === scope && issued.owner === owner && issued.execution.toolName === toolName
      ? { execution: issued.execution } : {}) }
  })
}
