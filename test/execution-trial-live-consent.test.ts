import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { assertLiveTrialConsent, bindLiveTrialConsent, readLiveTrialAuthorization,
  createTestOnlyTrialConsent, confirmLiveTrialInTerminal } from '../src/multi-agent/trial-live-consent.js'
import { createTrialProviders, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { createProviderModelRequest, RuntimeContextFactory, runtimeInvocationIdentityFromAgentContext } from '../src/runtime/index.js'

const task: TrialTask = { taskId: 'TEST_ONLY-consent-task', runId: 'TEST_ONLY-consent-run', objective: 'TTLCache',
  requirements: [], initialSource: '', sourcePath: 'TEST_ONLY/source.ts', runnerPath: 'TEST_ONLY/check.mjs', runnerSha256: '0'.repeat(64) }

for (const forged of [undefined, true, { kind: 'TERMINAL_LIVE_CONSENT' }, { LIVE: true },
  { kind: 'REAL_MODEL_CODING_TRIAL_V1_USER_AUTHORIZATION', confirmedBy: 'executor' }]) {
  it('unissued LIVE consent rejected: ' + JSON.stringify(forged), () => {
    assert.throws(() => assertLiveTrialConsent(forged), /READINESS_BLOCKED/)
    assert.throws(() => readLiveTrialAuthorization(forged, 'TEST_ONLY', task), /READINESS_BLOCKED/)
    assert.throws(() => bindLiveTrialConsent(forged, task), /READINESS_BLOCKED/)
  })
}

it('TEST_ONLY, JSON copies and altered marker cannot become LIVE', () => {
  const control = createTestOnlyTrialConsent(task)
  assert.ok(Object.isFrozen(control.token))
  for (const value of [control.token, structuredClone(control.token), { ...control.token, kind: 'TERMINAL_LIVE_CONSENT' }]) {
    assert.throws(() => assertLiveTrialConsent(value), /READINESS_BLOCKED/)
  }
})

it('shared consent budget permits exactly Supervisor then Executor and no third physical attempt', () => {
  const control = createTestOnlyTrialConsent(task)
  const guard = control.bind()
  guard.assertRequest(task.taskId, task.runId)
  assert.throws(() => guard.claim('EXECUTOR'), /PHYSICAL_BUDGET/)
  guard.claim('SUPERVISOR')
  assert.throws(() => guard.claim('SUPERVISOR'), /PHYSICAL_BUDGET/)
  guard.claim('EXECUTOR')
  assert.throws(() => guard.claim('EXECUTOR'), /PHYSICAL_BUDGET/)
  assert.throws(() => control.bind(), /ALREADY_BOUND/)
})

it('wrong task/run, stopped session and reused owner remain denied', () => {
  const control = createTestOnlyTrialConsent(task), guard = control.bind()
  assert.throws(() => guard.assertRequest('other-task', task.runId), /BINDING_MISMATCH/)
  assert.throws(() => guard.assertRequest(task.taskId, 'other-run'), /BINDING_MISMATCH/)
  guard.stop()
  assert.throws(() => guard.claim('SUPERVISOR'), /READINESS_BLOCKED/)
  assert.throws(() => guard.assertRequest(task.taskId, task.runId), /READINESS_BLOCKED/)
})

it('expired shared consent cannot dispatch', () => {
  const control = createTestOnlyTrialConsent(task), guard = control.bind(), original = Date.now
  try {
    Date.now = () => original() + 31 * 60 * 1000
    assert.throws(() => guard.claim('SUPERVISOR'), /READINESS_BLOCKED/)
  } finally { Date.now = original }
})

it('no trusted terminal cannot issue consent; no prompt default or environment fallback', async () => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) await assert.rejects(confirmLiveTrialInTerminal('TEST_ONLY'), /TRUSTED_TERMINAL_REQUIRED/)
})

for (const authorization of [{ kind: 'TERMINAL_LIVE_CONSENT' }, createTestOnlyTrialConsent(task).token]) {
  it('Provider request gate rejects untrusted consent before credential resolution or physical dispatch', async test => {
    let credentialReads = 0, claims = 0
    const providers = createTrialProviders({ mode: 'EXPLICITLY_AUTHORIZED_LIVE', configuration: CONFIRMED_TRIAL_PROVIDERS,
      transports: { SUPERVISOR: globalThis.fetch, EXECUTOR: globalThis.fetch }, liveTask: task, liveConsent: authorization,
      readCredential: () => { credentialReads++; return 'TEST_ONLY'; }, claimRequest: () => { claims++ } })
    test.after(() => providers.dispose())
    const model = providers.modelFor('SUPERVISOR')
    const context = new RuntimeContextFactory({ namespace: 'consent-negative' }).create({ task_id: task.taskId, run_id: task.runId,
      session_id: 'TEST_ONLY-session', agent_id: 'TEST_ONLY-controller', agent_role: 'supervisor' })
    await assert.rejects(providers.routerFor('SUPERVISOR').select(model).provider.request(createProviderModelRequest({ model,
      messages: [{ role: 'user', content: 'TEST_ONLY' }], tools: [], invocation_identity: runtimeInvocationIdentityFromAgentContext(context) })), /READINESS_BLOCKED/)
    assert.equal(credentialReads, 0)
    assert.equal(claims, 0)
    assert.equal(providers.snapshot().usage.SUPERVISOR.physicalSends, 0)
  })
}
