import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { readTrialCredential, requireTrialCredentialHeader } from '../src/multi-agent/trial-provider-credentials.js'
import { assertCurrentUserCredentialReadiness } from '../src/multi-agent/current-user-controller-entry.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { createTrialProviders, preflightTrialProviderCredentials } from '../src/multi-agent/real-model-coding-trial-v1.js'

const environment = { MINICODE_SUPERVISOR_API_KEY: 'SYNTHETIC_SUPERVISOR_ONLY', MINICODE_EXECUTOR_API_KEY: 'SYNTHETIC_EXECUTOR_ONLY' }
test('shared Header gate preserves raw input and rejects control-only configuration without repairing it', () => {
  for (const value of [undefined, '', '\u0001\u0002', '\u0001VISIBLE\u0002', ' VALUE', 'VALUE ', 'VALUE\r\n', 'Bearer VALUE', '\u4e2d']) {
    assert.throws(() => requireTrialCredentialHeader(value), error => error instanceof Error
      && error.message === 'TRIAL_CREDENTIAL_UNAVAILABLE' && error.cause === undefined)
  }
  const frozen = Object.freeze({ ...environment })
  assert.doesNotThrow(() => assertCurrentUserCredentialReadiness(frozen))
  assert.deepEqual(frozen, environment)
})
for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
  test(`${role} exact Provider preflight uses its own reference and exposes no value with zero requests`, async () => {
    const references: string[] = []
    let requests = 0, claims = 0
    const deny: typeof fetch = async () => { requests++; throw new Error('NO_NETWORK') }
    const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
      transports: { SUPERVISOR: deny, EXECUTOR: deny }, claimRequest: () => { claims++ },
      readCredential: reference => { references.push(reference); return readTrialCredential(reference, environment) } })
    try {
      assert.equal(providers.preflightCredentials().networkRequests, 0)
      assert.ok(references.includes(CONFIRMED_TRIAL_PROVIDERS[role].credentialRef))
      assert.equal(providers.snapshot().usage[role].requests, 0)
      assert.deepEqual([requests, claims], [0, 0])
      for (const value of Object.values(environment)) assert.ok(!JSON.stringify(providers.snapshot()).includes(value))
    } finally { await providers.dispose() }
  })
  test(`${role} pre-Claim guard and Provider preflight reject the same control-only raw input`, async () => {
    const raw = Object.freeze({ ...environment, [`MINICODE_${role}_API_KEY`]: '\u0001\u0002' })
    assert.throws(() => assertCurrentUserCredentialReadiness(raw), new RegExp(`^Error: USER_${role}_CREDENTIAL_FORMAT_REJECTED$`))
    await assert.rejects(preflightTrialProviderCredentials(reference => readTrialCredential(reference, raw)),
      error => error instanceof Error && error.message === `TRIAL_CREDENTIAL_PREFLIGHT_FAILED_${role}` && error.cause === undefined)
    assert.equal(raw[`MINICODE_${role}_API_KEY`], '\u0001\u0002')
  })
}
