// Standalone ordinary-user check; no Controller, installation, Claim or Run.
import '../test/coding-v2-network-guard.mjs'
import { preflightTrialProviderCredentials } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { readTrialCredential, requireTrialCredentialHeader } from '../src/multi-agent/trial-provider-credentials.js'

const roles = ['SUPERVISOR', 'EXECUTOR'] as const
const results: Record<string, 'PASS' | 'REJECTED'> = {}
for (const role of roles) {
  try {
    // Exercise the real guarded resolver and its preflight consumer, not a
    // duplicate regex. Other role receives an explicitly synthetic local value.
    await preflightTrialProviderCredentials(reference => reference === CONFIRMED_TRIAL_PROVIDERS[role].credentialRef
      ? readTrialCredential(reference) : 'SYNTHETIC_OTHER_ROLE_NO_REQUEST')
    results[role] = 'PASS'
  } catch { results[role] = 'REJECTED' }
}
let bothActual = false
if (roles.every(role => results[role] === 'PASS')) {
  try {
    await preflightTrialProviderCredentials()
    for (const role of roles) requireTrialCredentialHeader(readTrialCredential(CONFIRMED_TRIAL_PROVIDERS[role].credentialRef))
    bothActual = true
  } catch {}
}
for (const role of roles) console.log(`${role}_CREDENTIAL_FORMAT = ${results[role]}`)
console.log(JSON.stringify({ scope: 'CURRENT_USER_OFFLINE_EXACT_PROVIDER_HEADER_CONTRACT',
  bothActualRolesAcceptedTogether: bothActual, networkRequests: 0, productionClaims: 0, modelCalls: 0,
  installationChanged: false, persistentEnvironmentChanged: false, keysPrinted: false,
  endpointAuthentication: 'NOT_VERIFIED_NO_HTTP' }))
if (!bothActual) process.exitCode = 1
