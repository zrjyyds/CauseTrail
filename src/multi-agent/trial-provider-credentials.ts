/** Read only the two established role references, preserving the exact input. */
export function readTrialCredential(reference: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  if (reference !== 'env:MINICODE_SUPERVISOR_API_KEY' && reference !== 'env:MINICODE_EXECUTOR_API_KEY') return undefined
  return environment[reference.slice(4)]
}

/** A credential must survive the Authorization header without normalization. */
export function requireTrialCredentialFormat(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || /[^\x21-\x7e]/.test(value)) throw new Error('TRIAL_CREDENTIAL_UNAVAILABLE')
}

/** Shared by the actual Responses resolver and pre-Claim checks. Never trim,
 * strip quotes/prefixes, or turn unreadable configuration into a new secret. */
export function requireTrialCredentialHeader(value: unknown): asserts value is string {
  requireTrialCredentialFormat(value)
  try {
    if (new Headers({ Authorization: `Bearer ${value}` }).get('authorization') !== `Bearer ${value}`) {
      throw new Error('TRIAL_CREDENTIAL_UNAVAILABLE')
    }
  } catch { throw new Error('TRIAL_CREDENTIAL_UNAVAILABLE') }
}
