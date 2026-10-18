import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'

/** Injected by the trusted owner. readCurrent must synchronously read its authoritative
 * state in this process. generation changes on every revoke/replace/reissue, including
 * replacing with equal content. Async-only / remote cached sources cannot auto-commit.
 * This read must be pure: no side effects, callbacks, yields, scheduled revocations, or Promises. No approval state is stored here. */
export type TrustedAuthorizationLookup<T> = ((ref: string) => Promise<T | undefined>) & {
  readCurrent?: (ref: string) => Readonly<{ generation: string; value: T }> | undefined
  /** Optional synchronous coordination before an authorization boundary. May advance
   * expiry and notify subscribers; callers must finish all preparation before pure checks. */
  prepareCurrent?: (ref: string) => void
}
export class AuthorizationConsistencyError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'AuthorizationConsistencyError' }
}
export function prepareTrustedAuthorization(lookup: Pick<TrustedAuthorizationLookup<unknown>, 'prepareCurrent'>, ref: string): void {
  const prepare = lookup.prepareCurrent
  if (prepare === undefined) return
  if (typeof prepare !== 'function') throw new AuthorizationConsistencyError('AUTHORIZATION_PREPARATION_UNSUPPORTED')
  const result: unknown = prepare.call(lookup, ref)
  if (result !== undefined) {
    // Reject async adapters synchronously and observe any late rejection.
    void Promise.resolve(result).catch(() => undefined)
    throw new AuthorizationConsistencyError('AUTHORIZATION_PREPARATION_NOT_SYNCHRONOUS')
  }
}
export function captureTrustedAuthorization<T>(lookup: TrustedAuthorizationLookup<T>, ref: string) {
  if (typeof lookup.readCurrent !== 'function') throw new AuthorizationConsistencyError('AUTHORIZATION_COMMIT_CONSISTENCY_UNSUPPORTED')
  const read = lookup.readCurrent.bind(lookup)
  const preparedLookup = { prepareCurrent: typeof lookup.prepareCurrent === 'function'
    ? lookup.prepareCurrent.bind(lookup) : lookup.prepareCurrent }
  const prepareCurrent = () => prepareTrustedAuthorization(preparedLookup, ref)
  prepareCurrent()
  const initial = read(ref)
  if (!initial || typeof initial.generation !== 'string' || !initial.generation)
    throw new AuthorizationConsistencyError('AUTHORIZATION_UNAVAILABLE_OR_REVOKED')
  const generation = initial.generation
  const digest = sha256Canonical(initial.value)
  return Object.freeze({ value: initial.value, prepareCurrent,
    assertCurrent: (queried?: T): void => {
      const current = read(ref)
      if (!current || current.generation !== generation || sha256Canonical(current.value) !== digest
        || (queried !== undefined && sha256Canonical(queried) !== digest))
        throw new AuthorizationConsistencyError('AUTHORIZATION_CHANGED_OR_REVOKED')
    },
  })
}
