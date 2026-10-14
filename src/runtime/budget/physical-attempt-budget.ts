import { ProviderError } from '../provider/provider-errors.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { assertRuntimeExecutionDispatch, RuntimeInvocationDispatchError } from '../context/runtime-invocation-lifecycle.js'

export type PhysicalAttemptPermit = Readonly<{ reservationId: string; start: () => void; finish: (definitelyUnsent: boolean) => Promise<void> }>
type AttemptAdmission = () => Promise<PhysicalAttemptPermit>
const admission = new AsyncLocalStorage<AttemptAdmission>()
const tracked = new WeakSet<typeof fetch>()
// Read-only correlation at the actual dispatch call; this issues no budget permits.
const dispatchReservation = new AsyncLocalStorage<string>()
export function currentPhysicalAttemptReservation(): string | undefined { return dispatchReservation.getStore() }
export class PhysicalAttemptAdmissionError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'PhysicalAttemptAdmissionError' }
}
/** Carries the existing BudgetManager's permit authority, never a second ledger. */
export function withPhysicalAttemptBudget<T>(admit: AttemptAdmission, invoke: () => T): T { return admission.run(admit, invoke) }
export function hasPhysicalAttemptBudget(): boolean { return admission.getStore() !== undefined }
export function markBudgetedPhysicalFetch(fetchImpl: typeof fetch): typeof fetch { tracked.add(fetchImpl); return fetchImpl }
/** The last synchronous guard/start is immediately adjacent to calling fetch. */
export async function dispatchPhysicalFetch(fetchImpl: typeof fetch, input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1], before?: (reservationId?: string) => void): Promise<Response> {
  if (tracked.has(fetchImpl)) return fetchImpl(input, init)
  assertRuntimeExecutionDispatch()
  const permit = await admission.getStore()?.()
  let unsent = true
  try {
    before?.(permit?.reservationId)
    assertRuntimeExecutionDispatch()
    permit?.start()
    unsent = false
    return await (permit ? dispatchReservation.run(permit.reservationId, () => fetchImpl(input, init)) : fetchImpl(input, init))
  } catch (error) {
    if (error instanceof RuntimeInvocationDispatchError) unsent = true
    if (unsent && !(error instanceof RuntimeInvocationDispatchError) && !(error instanceof PhysicalAttemptAdmissionError) && !(error instanceof ProviderError))
      throw new PhysicalAttemptAdmissionError('PHYSICAL_ATTEMPT_PRE_DISPATCH_REJECTED')
    throw error
  } finally { await permit?.finish(unsent) }
}
