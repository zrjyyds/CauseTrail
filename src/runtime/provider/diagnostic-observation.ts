import { AsyncLocalStorage } from 'node:async_hooks'
import type { ProviderDiagnosticObservation } from '../../web/capture-records.js'

export type RunDiagnosticObserver = {
  provider: (event: ProviderDiagnosticObservation) => void
  control?: (identity: { taskId: string; runId: string }, event: { kind: string; detail?: unknown }) => void
}
const scope = new AsyncLocalStorage<RunDiagnosticObserver>()
let entry: RunDiagnosticObserver | undefined
export function currentRunDiagnostics() { return scope.getStore() ?? entry }
export function withRunDiagnostics<Value>(observer: RunDiagnosticObserver, operation: () => Value): Value { return scope.run(observer, operation) }
export function installEntryDiagnostics(observer: RunDiagnosticObserver) {
  if (entry) throw new Error('DIAGNOSTIC_ENTRY_ALREADY_REGISTERED')
  entry = observer
  return () => { if (entry === observer) entry = undefined }
}
export function observeTrialControl(identity: { taskId: string; runId: string } | undefined, event: { kind: string; detail?: unknown }) {
  if (!identity) return
  try { currentRunDiagnostics()?.control?.(identity, event) } catch {}
}
