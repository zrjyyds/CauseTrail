import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it } from 'node:test'
import { createTrialProviders, preflightTrialProviderCredentials, type TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { readTrialCredential, requireTrialCredentialFormat } from '../src/multi-agent/trial-provider-credentials.js'

const roles = ['SUPERVISOR', 'EXECUTOR'] as const
const credentialEnvironment = () => Object.fromEntries(roles.map(role => [`MINICODE_${role}_API_KEY`, `OFFLINE_${role}_${randomUUID()}`]))

it('role environment reader preserves exact inputs and accepts only the existing two references', () => {
  const env = credentialEnvironment()
  for (const role of roles) assert.equal(readTrialCredential(CONFIRMED_TRIAL_PROVIDERS[role].credentialRef, env), env[`MINICODE_${role}_API_KEY`])
  assert.equal(readTrialCredential('MINICODE_SUPERVISOR_API_KEY', env), undefined)
  assert.equal(readTrialCredential('env:OPENAI_API_KEY', env), undefined)
  env.MINICODE_SUPERVISOR_API_KEY = ' leading-space'
  assert.equal(readTrialCredential('env:MINICODE_SUPERVISOR_API_KEY', env), ' leading-space')
})

it('format rejects missing, empty, whitespace, controls and non-ASCII without exposing input', () => {
  requireTrialCredentialFormat('Visible-ASCII_123!~')
  for (const value of [undefined, '', ' ', '\t', '\n', 'v\n', 'v\r\n', ' v', 'v ', 'v\0', 'v\x1f', 'v\x7f', 'v\x80', 'v\u00a0', 'v\u2028', 'v\u2029', 'v\u4e2d']) {
    assert.throws(() => requireTrialCredentialFormat(value), error => error instanceof Error && error.message === 'TRIAL_CREDENTIAL_UNAVAILABLE')
  }
})

it('both actual resolver consumers receive their own role reference with no network or budget claim', async () => {
  const env = credentialEnvironment(), references: string[] = []
  let sends = 0, claims = 0, observations = 0
  const transport: typeof fetch = async () => { sends++; throw new Error('UNEXPECTED_TRANSPORT') }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: transport, EXECUTOR: transport },
    readCredential: reference => { references.push(reference); return readTrialCredential(reference, env) },
    claimRequest: () => { claims++ }, observeBudget: () => { observations++ } })
  try {
    assert.deepEqual(providers.preflightCredentials(), { status: 'TRIAL_CREDENTIAL_PREFLIGHT_OK', roles, networkRequests: 0 })
    assert.deepEqual(references, roles.map(role => CONFIRMED_TRIAL_PROVIDERS[role].credentialRef))
    assert.deepEqual([sends, claims, observations], [0, 0, 0])
    assert.equal(providers.runBudget, undefined)
    for (const role of roles) assert.deepEqual(providers.snapshot().usage[role], { requests: 0, physicalSends: 0, inputTokens: 0, outputTokens: 0, missingUsage: 0 })
    assert.ok(!JSON.stringify(providers.snapshot()).includes(env.MINICODE_SUPERVISOR_API_KEY))
    assert.ok(!JSON.stringify(providers.snapshot()).includes(env.MINICODE_EXECUTOR_API_KEY))
  } finally { await providers.dispose() }
  assert.throws(() => providers.preflightCredentials(), /TRIAL_CREDENTIAL_PREFLIGHT_SCOPE_DENIED/)
})

for (const role of roles) {
  it(`preflight rejects ${role} missing and invalid inputs with only a fixed role error`, async () => {
    for (const invalid of [undefined, '', ' ', 'prefix\t', 'prefix\n', 'prefix\r\n', 'prefix\x7f', 'prefix\u00e9', 'prefix\u4e2d']) {
      const env: NodeJS.ProcessEnv = credentialEnvironment()
      env[`MINICODE_${role}_API_KEY`] = invalid
      await assert.rejects(preflightTrialProviderCredentials(reference => readTrialCredential(reference, env)),
        error => error instanceof Error && error.message === `TRIAL_CREDENTIAL_PREFLIGHT_FAILED_${role}` && error.cause === undefined)
    }
  })
  it(`preflight strips arbitrary ${role} reader exceptions instead of recording credential-bearing text`, async () => {
    const env = credentialEnvironment(), sensitive = randomUUID()
    await assert.rejects(preflightTrialProviderCredentials(reference => {
      if (reference === CONFIRMED_TRIAL_PROVIDERS[role].credentialRef) throw new TypeError(sensitive)
      return readTrialCredential(reference, env)
    }), error => error instanceof Error && error.message === `TRIAL_CREDENTIAL_PREFLIGHT_FAILED_${role}` && !String(error.stack).includes(sensitive) && error.cause === undefined)
  })
}

it('successful preflight leaves both actual Provider requests available and preserves role header binding', async () => {
  const env = credentialEnvironment(), seen: TrialRole[] = []
  let claims = 0
  const transport: typeof fetch = async (_target, init) => {
    const body = JSON.parse(String(init?.body))
    const role = body.model === CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.model ? 'SUPERVISOR' : 'EXECUTOR'
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${env[`MINICODE_${role}_API_KEY`]}`)
    seen.push(role)
    return new Response(JSON.stringify({ id: 'offline-response', model: body.model, status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'offline' }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: transport, EXECUTOR: transport }, readCredential: reference => readTrialCredential(reference, env),
    claimRequest: () => { claims++ } })
  try {
    providers.preflightCredentials()
    assert.equal(claims, 0)
    for (const role of roles) {
      const model = providers.modelFor(role)
      await providers.routerFor(role).select(model).provider.request({ model, messages: [{ role: 'user', content: 'offline' }], tools: [],
        invocation_identity: { task_id: 'OFFLINE_TASK', run_id: 'OFFLINE_RUN', session_id: 'offline', agent_id: role } })
    }
    assert.deepEqual(seen, roles)
    assert.equal(claims, 2)
  } finally { await providers.dispose() }
})

it('a failed preflight releases resolver state so corrected inputs can be checked without a request', async () => {
  const env: NodeJS.ProcessEnv = credentialEnvironment()
  const supervisor = env.MINICODE_SUPERVISOR_API_KEY
  delete env.MINICODE_SUPERVISOR_API_KEY
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: async () => { throw new Error('NO_NETWORK') }, EXECUTOR: async () => { throw new Error('NO_NETWORK') } },
    readCredential: reference => readTrialCredential(reference, env), claimRequest: () => { throw new Error('NO_CLAIM') } })
  try {
    assert.throws(() => providers.preflightCredentials(), /TRIAL_CREDENTIAL_PREFLIGHT_FAILED_SUPERVISOR/)
    env.MINICODE_SUPERVISOR_API_KEY = supervisor
    assert.equal(providers.preflightCredentials().status, 'TRIAL_CREDENTIAL_PREFLIGHT_OK')
    assert.equal(providers.snapshot().usage.SUPERVISOR.requests, 0)
  } finally { await providers.dispose() }
})
