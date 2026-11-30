// Bundled into the independently reviewed ordinary operation package. No
// Controller import, network, startup marker, budget, or credential output.
import { preflightTrialProviderCredentials } from '../src/multi-agent/real-model-coding-trial-v1.js'

try {
  await preflightTrialProviderCredentials()
  process.stdout.write('TRIAL_CREDENTIAL_PREFLIGHT_OK_BOTH_ROLES_NO_NETWORK\n')
} catch {
  process.stderr.write('TRIAL_CREDENTIAL_PREFLIGHT_FAILED\n')
  process.exitCode = 1
}
