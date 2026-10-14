import { AsyncLocalStorage } from 'node:async_hooks'
import {
  createRuntimeInvocationIdentity,
  type RuntimeInvocationIdentity,
} from './runtime-invocation-identity.js'
import { assertRuntimeIdentifier } from '../identity.js'

// Carry the existing synchronous lifecycle gate through budget awaits to transport entry.
// This stores no lifecycle state and is isolated per asynchronous invocation.
const dispatchGuard = new AsyncLocalStorage<() => void>()
export function withRuntimeExecutionDispatchGuard<T>(guard: (() => void) | undefined, invoke: () => T): T {
  return guard ? dispatchGuard.run(guard, invoke) : invoke()
}
export function assertRuntimeExecutionDispatch(): void { dispatchGuard.getStore()?.() }

export const RUNTIME_INVOCATION_LIFECYCLE_STATES = [
  'CREATED',
  'RESERVED',
  'DISPATCHING',
  'DISPATCH_FAILED',
  'COMMITTED',
  'RELEASED',
] as const

export type RuntimeInvocationLifecycleState =
  (typeof RUNTIME_INVOCATION_LIFECYCLE_STATES)[number]

export type RuntimeInvocationLifecycleSnapshot = Readonly<{
  invocation_identity: RuntimeInvocationIdentity
  state: RuntimeInvocationLifecycleState
  operation_id?: string
  reservation_id?: string
}>

export type RuntimeInvocationDispatchFailureKind =
  | 'DEFINITIVE_PRE_DISPATCH_FAILURE'
  | 'EXPLICIT_DISPATCH_FAILURE'

/**
 * Provider signal that no accepted/billable model result exists. Budget may
 * release only this definitive failure; ambiguous failures stay conservative.
 */
export class RuntimeInvocationDispatchError extends Error {
  readonly code = 'RUNTIME_INVOCATION_DISPATCH_FAILED'
  readonly budget_disposition = 'RELEASE' as const
  readonly invocation_identity: RuntimeInvocationIdentity
  readonly failure_kind: RuntimeInvocationDispatchFailureKind

  constructor(
    identity: RuntimeInvocationIdentity,
    message = 'Runtime model invocation dispatch failed',
    failureKind: RuntimeInvocationDispatchFailureKind = 'EXPLICIT_DISPATCH_FAILURE',
  ) {
    super(message)
    this.name = 'RuntimeInvocationDispatchError'
    this.invocation_identity = createRuntimeInvocationIdentity(identity)
    this.failure_kind = failureKind
  }
}

/** Adapter construction failed before any provider request could be sent. */
export class RuntimeInvocationPreDispatchError extends RuntimeInvocationDispatchError {
  constructor(
    identity: RuntimeInvocationIdentity,
    message = 'Runtime model invocation failed before dispatch',
  ) {
    super(identity, message, 'DEFINITIVE_PRE_DISPATCH_FAILURE')
    this.name = 'RuntimeInvocationPreDispatchError'
  }
}

/** The provider boundary was entered, but acceptance or billing is unknown. */
export class RuntimeInvocationAmbiguousError extends Error {
  readonly code = 'RUNTIME_INVOCATION_AMBIGUOUS_FAILURE'
  readonly budget_disposition = 'COMMIT_ESTIMATED' as const
  readonly invocation_identity: RuntimeInvocationIdentity

  constructor(
    identity: RuntimeInvocationIdentity,
    message = 'Runtime model invocation outcome is ambiguous',
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'RuntimeInvocationAmbiguousError'
    this.invocation_identity = createRuntimeInvocationIdentity(identity)
  }
}

/**
 * In-memory model invocation state machine. Durable accounting remains in the
 * Budget ledger, whose terminal reservation states are COMMITTED or RELEASED.
 */
export class RuntimeInvocationLifecycle {
  readonly invocationIdentity: RuntimeInvocationIdentity
  private stateValue: RuntimeInvocationLifecycleState = 'CREATED'
  private operationId?: string
  private reservationId?: string

  constructor(identity: RuntimeInvocationIdentity) {
    this.invocationIdentity = createRuntimeInvocationIdentity(identity)
  }

  state(): RuntimeInvocationLifecycleState {
    return this.stateValue
  }

  snapshot(): RuntimeInvocationLifecycleSnapshot {
    return Object.freeze({
      invocation_identity: this.invocationIdentity,
      state: this.stateValue,
      ...(this.operationId === undefined
        ? {}
        : { operation_id: this.operationId }),
      ...(this.reservationId === undefined
        ? {}
        : { reservation_id: this.reservationId }),
    })
  }

  markReserved(operationId: string, reservationId: string): void {
    assertRuntimeIdentifier('operation_id', operationId)
    assertRuntimeIdentifier('reservation_id', reservationId)
    this.transition('CREATED', 'RESERVED')
    this.operationId = operationId
    this.reservationId = reservationId
  }

  markDispatching(): void {
    this.transition('RESERVED', 'DISPATCHING')
  }

  markDispatchFailed(): void {
    this.transition('DISPATCHING', 'DISPATCH_FAILED')
  }

  markCommitted(): void {
    this.transition('DISPATCHING', 'COMMITTED')
  }

  markReleased(): void {
    this.transition('DISPATCH_FAILED', 'RELEASED')
  }

  private transition(
    expected: RuntimeInvocationLifecycleState,
    next: RuntimeInvocationLifecycleState,
  ): void {
    if (this.stateValue !== expected) {
      throw new TypeError(
        `Runtime invocation cannot transition from ${this.stateValue} to ${next}`,
      )
    }
    this.stateValue = next
  }
}
