import {
  MissingProviderCredentialError,
} from './provider-errors.js'

export type ProviderCredentialResolver = (
  reference: string,
) => string | undefined

function environmentName(reference: string): string | undefined {
  if (reference.startsWith('env:')) return reference.slice('env:'.length)
  if (/^[A-Z][A-Z0-9_]{0,127}$/.test(reference)) return reference
  return undefined
}

export function createEnvironmentCredentialResolver(
  environment: NodeJS.ProcessEnv = process.env,
): ProviderCredentialResolver {
  return (reference: string): string | undefined => {
    const name = environmentName(reference)
    if (name === undefined) return undefined
    const value = environment[name]
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : undefined
  }
}

export function requireProviderCredential(
  providerId: string,
  reference: string,
  resolver: ProviderCredentialResolver = createEnvironmentCredentialResolver(),
): string {
  const value = resolver(reference)
  if (value === undefined) {
    throw new MissingProviderCredentialError(providerId)
  }
  return value
}
