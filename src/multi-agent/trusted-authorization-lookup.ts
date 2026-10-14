import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'

/** Injected by the trusted owner. readCurrent must synchronously read its authoritative
 * state in this process. generation changes on every revoke/replace/reissue, including
 * replacing with equal content. Async-only / remote cached sources cannot auto-commit.
 * This read must be pure: no side effects, callbacks, yields, scheduled revocations, or Promises. No approval state is stored here. */
export type TrustedAuthorizationLookup<T> = ((ref: string) => Promise<T | undefined>) & {
  readCurrent?: (ref: string) => Readonly<{ generation: string; value: T }> | undefined
}
export class AuthorizationConsistencyError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'AuthorizationConsistencyError' }
}
export function captureTrustedAuthorization<T>(lookup: TrustedAuthorizationLookup<T>, ref: string) {
  if (!lookup.readCurrent) throw new AuthorizationConsistencyError('AUTHORIZATION_COMMIT_CONSISTENCY_UNSUPPORTED')
  const read = lookup.readCurrent.bind(lookup)
  const initial = read(ref)
  if (!initial || typeof initial.generation !== 'string' || !initial.generation)
    throw new AuthorizationConsistencyError('AUTHORIZATION_UNAVAILABLE_OR_REVOKED')
  const generation = initial.generation
  const digest = sha256Canonical(initial.value)
  return Object.freeze({ value: initial.value,
    assertCurrent: (queried?: T): void => {
      const current = read(ref)
      if (!current || current.generation !== generation || sha256Canonical(current.value) !== digest
        || (queried !== undefined && sha256Canonical(queried) !== digest))
        throw new AuthorizationConsistencyError('AUTHORIZATION_CHANGED_OR_REVOKED')
    },
  })
}
