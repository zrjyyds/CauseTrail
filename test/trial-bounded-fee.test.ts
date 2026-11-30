import assert from 'node:assert/strict'
import { it } from 'node:test'
import { bindBoundedTrialConsent, createTestOnlyBoundedTrialConsent, readBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { createTrialProviders, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { offlineFeeGrant } from './trial-bounded-fee-fixture.js'

const task: TrialTask = { taskId: 'fee-task', runId: 'fee-run', objective: 'offline', requirements: [], initialSource: '',
  sourcePath: 'C:\\offline\\source.ts', runnerPath: 'C:\\offline\\check.mjs', runnerSha256: 'a'.repeat(64) }
const body = (model: string = CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.model) => JSON.stringify({ model, stream: false, max_output_tokens: 4096, input: [] })
const endpoint = CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.allowedEndpoint

it('finite fee OFFLINE: atomic reservation, shared Run limits, settlement and replay', async () => {
  const token = createTestOnlyBoundedTrialConsent(task, offlineFeeGrant(task))
  assert.throws(() => readBoundedTrialConsent(token, task, 'LIVE'), /CAPABILITY_REQUIRED/)
  const budget = bindBoundedTrialConsent(token, task, 'OFFLINE')
  assert.throws(() => bindBoundedTrialConsent(token, task, 'OFFLINE'), /ALREADY_BOUND/)
  budget.assertRequest(task.taskId, task.runId)
  assert.throws(() => budget.assertRequest(task.taskId, 'other-run'), /CROSS_RUN/)
  const attempts = await Promise.allSettled([0, 1].map(async () => budget.reserve('SUPERVISOR', endpoint, body())))
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1)
  const reservation = (attempts.find(item => item.status === 'fulfilled') as PromiseFulfilledResult<ReturnType<typeof budget.reserve>>).value
  reservation.settle(CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.model, { input_tokens: 100, output_tokens: 50, total_tokens: 150 }, 'b'.repeat(64))
  assert.equal(budget.snapshot().costNanos, '210')
  assert.throws(() => reservation.settle('', {}, ''), /REPLAY/)
  const executor = budget.reserve('EXECUTOR', CONFIRMED_TRIAL_PROVIDERS.EXECUTOR.allowedEndpoint, body(CONFIRMED_TRIAL_PROVIDERS.EXECUTOR.model))
  executor.uncertain()
  assert.equal(budget.snapshot().costNanos, '24412')
  assert.equal(budget.snapshot().stopped, true)
  assert.throws(() => budget.reserve('SUPERVISOR', endpoint, body()), /CAPABILITY_REQUIRED/)
})

for (const attack of ['unknown amount', 'wrong model', 'expired', 'cross run', 'wrong currency', 'wrong quote model', 'request quota', 'shared cost', 'wire size', 'wrong endpoint'] as const) {
  it(`finite fee OFFLINE rejects before send: ${attack}`, () => {
    const grant = offlineFeeGrant(task)
    if (attack === 'unknown amount') grant.maxCostNanos = Infinity
    if (attack === 'wrong model') grant.roles.SUPERVISOR.model = 'other-model'
    if (attack === 'expired') grant.expiresAt = '2020-01-01T00:00:00.000Z'
    if (attack === 'cross run') grant.runId = 'other-run'
    if (attack === 'wrong currency') grant.roles.SUPERVISOR.billing.currency = 'CNY'
    if (attack === 'wrong quote model') grant.roles.SUPERVISOR.billing.model = 'another-model'
    if (['unknown amount', 'wrong model', 'expired', 'cross run', 'wrong currency', 'wrong quote model'].includes(attack)) {
      assert.throws(() => createTestOnlyBoundedTrialConsent(task, grant)); return
    }
    if (attack === 'shared cost') grant.maxCostNanos = 1
    if (attack === 'request quota') grant.maxRequests = 1
    if (attack === 'shared cost' || attack === 'request quota') {
      assert.throws(() => createTestOnlyBoundedTrialConsent(task, grant), /JOINT_BUDGET_INSUFFICIENT/); return
    }
    const budget = bindBoundedTrialConsent(createTestOnlyBoundedTrialConsent(task, grant), task, 'OFFLINE')
    assert.throws(() => budget.reserve('SUPERVISOR', attack === 'wrong endpoint' ? endpoint + '/wrong' : endpoint,
      attack === 'wire size' ? JSON.stringify({ ...JSON.parse(body()), input: 'x'.repeat(33000) }) : body()))
  })
}

it('finite fee OFFLINE: absent formal budget never reaches either Provider transport', () => {
  let sends = 0, credentials = 0
  const transport = async () => { sends++; return new Response('{}') }
  assert.throws(() => createTrialProviders({ mode: 'MOCK_PREFLIGHT', feePolicy: 'FORMAL_FINITE', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: transport, EXECUTOR: transport }, readCredential: () => { credentials++; return 'offline' }, claimRequest() {} }), /FINITE_FEE_AUTHORIZATION_REQUIRED/)
  assert.equal(sends, 0); assert.equal(credentials, 0)
})

for (const scenario of ['normal', 'transport timeout', 'missing Usage', 'HTTP failure', 'wrong response model', 'invalid Usage'] as const) {
  it(`finite fee real Provider send boundary OFFLINE: ${scenario}`, async () => {
    let sends = 0
    const transport: typeof fetch = async () => {
      sends++
      if (scenario === 'transport timeout') throw new DOMException('OFFLINE_TIMEOUT', 'TimeoutError')
      if (scenario === 'HTTP failure') return new Response('{}', { status: 503 })
      return new Response(JSON.stringify({ id: 'OFFLINE_RESPONSE', model: scenario === 'wrong response model' ? 'wrong' : CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.model,
        status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'offline' }] }],
        ...(scenario === 'missing Usage' ? {} : { usage: { input_tokens: 100, output_tokens: 50, total_tokens: scenario === 'invalid Usage' ? 200 : 150 } }) }))
    }
    const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', feePolicy: 'FORMAL_FINITE', configuration: CONFIRMED_TRIAL_PROVIDERS,
      boundedConsent: createTestOnlyBoundedTrialConsent(task, offlineFeeGrant(task)), liveTask: task,
      transports: { SUPERVISOR: transport, EXECUTOR: transport }, readCredential: () => 'OFFLINE_TEST_NOT_A_KEY', claimRequest() {} })
    try {
      const model = providers.modelFor('SUPERVISOR'), provider = providers.routerFor('SUPERVISOR').select(model).provider
      const request = { model, messages: [{ role: 'user' as const, content: 'OFFLINE_NO_EXTERNAL_REQUEST' }], tools: [],
        invocation_identity: { task_id: task.taskId, run_id: task.runId, session_id: `${task.runId}-planning`, agent_id: 'trial-supervisor' } }
      if (scenario === 'normal') await provider.request(request)
      else await assert.rejects(provider.request(request), (error: Error) => {
        if (scenario === 'wrong response model') assert.equal((error.cause as Error).message, 'TRIAL_RESPONSE_MODEL_MISMATCH')
        if (scenario === 'missing Usage' || scenario === 'invalid Usage') assert.equal((error.cause as Error).message, 'TRIAL_RAW_USAGE_INCOMPLETE')
        return true
      })
      assert.equal(sends, 1)
      const budget = providers.snapshot().finiteBudget!
      assert.equal(budget.costNanos, scenario === 'normal' ? '210' : '24202')
      assert.equal(budget.stopped, scenario !== 'normal')
      await assert.rejects(provider.request(request))
      assert.equal(sends, 1)
    } finally { await providers.dispose() }
  })
}
