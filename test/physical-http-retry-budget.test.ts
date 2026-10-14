import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry, RuntimeContextFactory,
  ScopedToolRegistry, TraceCollector, createBudgetGrant, createBudgetUsage, createModelCapability, createOpenAICompatibleProvider,
  createOpenAIResponsesProvider, createPermissionContext, createProviderConfiguration, type AgentRuntimeTurnOptions } from '../src/runtime/index.js'
import { setup as executorSetup } from './executor-single-step-fixture.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { createScopedModelSession, ProviderError } from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'

function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done }); return { promise, resolve } }
function success(protocol: 'responses' | 'chat', usage = true) {
  return new Response(JSON.stringify(protocol === 'responses' ? { status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'offline response' }] }],
    ...(usage ? { usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } : {}) }
    : { choices: [{ message: { role: 'assistant', content: 'offline response' }, finish_reason: 'stop' }],
      ...(usage ? { usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } } : {}) }), { status: 200 })
}
async function fixture(protocol: 'responses' | 'chat', attempts = 1, options: {
  status?: number; retries?: number; noUsage?: boolean; sleep?: () => Promise<void>; beforeAttempt?: () => void;
  fetch?: (n: number) => Promise<Response>
} = {}) {
  const context = new RuntimeContextFactory({ namespace: 'physical-retry-test' }).create({ task_id: 'task-retry', run_id: 'run-retry', session_id: 'session-retry', agent_id: 'agent-retry', agent_role: 'supervisor' })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: 4, max_tool_calls: 0, max_input_tokens: 10000, max_output_tokens: 256, max_provider_attempts: attempts, max_agent_attempts: 1, max_revisions: 0 }
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
    grant_id: 'grant-retry', root_grant_id: 'root-retry', allocation_sequence: 0, task_id: context.run.task_id, run_id: context.run.run_id,
    scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: '2026-10-14T00:00:00Z',
    allocated_before: createBudgetUsage(), root_limits: limits, limits }) })
  const model = { provider_id: protocol === 'responses' ? 'offline-responses' : 'volcengine-ark', model_id: 'offline-model', model_version: 'offline' }
  const config = createProviderConfiguration({ provider_id: model.provider_id, type: protocol === 'responses' ? 'openai-responses' : 'openai-compatible',
    base_url: 'https://offline.invalid/v1', auth_reference: protocol === 'responses' ? 'env:MINICODE_SUPERVISOR_API_KEY' : 'env:OFFLINE_RETRY_SENTINEL',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
    options: { max_retries: options.retries ?? 1, max_output_tokens: 64 } })
  let fetches = 0
  const providerOptions = { credentialResolver: () => 'OFFLINE_RETRY_SENTINEL', sleep: options.sleep ?? (async () => {}), beforePhysicalAttempt: options.beforeAttempt,
    fetchImpl: async () => { const n = ++fetches; return options.fetch ? options.fetch(n) : n === 1 && (options.status ?? 503) !== 200
      ? new Response(JSON.stringify({ error: { message: 'offline HTTP error' } }), { status: options.status ?? 503 }) : success(protocol, !options.noUsage) } }
  const provider = protocol === 'responses' ? createOpenAIResponsesProvider(config, providerOptions) : createOpenAICompatibleProvider(config, providerOptions)
  const registry = new ProviderRegistry(); registry.registerProvider(provider)
  const router = new ExplicitModelRouter(registry, { supervisor: model })
  const runtime = new AgentRuntime(context, undefined, trace, budget, router)
  const tools = new ScopedToolRegistry({ base: new ToolRegistry([]), context, trace, permission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor', allowed_tools: [], policy_version: 'offline-retry' }) })
  const run = (opts: AgentRuntimeTurnOptions = {}) => runtime.runRoutedTurn({ tools, cwd: '.', maxSteps: 1, messages: [{ role: 'user', content: 'offline physical retry' }] }, opts)
  return { context, trace, budget, runtime, tools, provider, router, run, fetches: () => fetches }
}

describe('Physical HTTP retry budget admission', () => {
  for (const protocol of ['responses', 'chat'] as const) {
    it(protocol + ': Attempt=1 blocks the second fetch by default without manual guard', async () => {
      const app = await fixture(protocol, 1)
      let error: unknown
      try { await app.run() } catch (caught) { error = caught }
      assert.equal(app.fetches(), 1, 'second physical fetch must not escape Attempt=1')
      assert.ok(error)
      const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.consumed.provider_attempts, 1)
      assert.equal(ledger.reserved.provider_attempts, 0)
      assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!.state, 'COMMITTED')
    })
  }
})

describe('Physical retry permission and accounting boundaries', () => {
  for (const protocol of ['responses', 'chat'] as const) {
    it(protocol + ': Attempt=2 authorizes a successful retry with distinct reservations and physical identities', async () => {
      const app = await fixture(protocol, 2); await app.run()
      assert.equal(app.fetches(), 2)
      const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.consumed.provider_attempts, 2); assert.equal(ledger.reserved.provider_attempts, 0)
      const model = ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!
      const retry = ledger.reservations.find(item => item.operation.kind === 'PROVIDER_RETRY')!
      assert.equal(model.actual!.provider_attempts, 1); assert.equal(retry.actual!.provider_attempts, 1)
      assert.equal(model.state, 'COMMITTED'); assert.equal(retry.state, 'COMMITTED')
      assert.equal(model.accounting_quality, 'ESTIMATED') // final usage is not the failed request's usage
      assert.ok(model.actual!.input_tokens > 3); assert.ok(model.actual!.output_tokens > 4)
      const event = app.trace.read().find(event => event.event_type === 'MODEL_RESPONDED')!
      const telemetry = event.provider_metadata!
      assert.deepEqual(telemetry.physical_attempts.map(attempt => attempt.status), [503, 200])
      assert.equal(new Set(telemetry.physical_attempts.map(attempt => attempt.physical_attempt_id)).size, 2)
      assert.deepEqual(telemetry.physical_attempts.map(attempt => attempt.budget_reservation_id), [model.reservation_id, retry.reservation_id])
      assert.ok(telemetry.logical_request_id); assert.equal(telemetry.usage!.inputTokens, 3)
    })
    it(protocol + ': initial Attempt=0 refuses fetch without a reservation', async () => {
      const app = await fixture(protocol, 0); await assert.rejects(app.run())
      assert.equal(app.fetches(), 0); const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.consumed.provider_attempts, 0); assert.equal(ledger.reservations.length, 0)
    })
    it(protocol + ': success on first attempt sends once and retains ACTUAL usage', async () => {
      const app = await fixture(protocol, 1, { status: 200 }); await app.run()
      assert.equal(app.fetches(), 1); const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.consumed.provider_attempts, 1); assert.equal(ledger.consumed.input_tokens, 3)
      assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!.accounting_quality, 'ACTUAL')
      assert.equal(ledger.reservations.filter(item => item.operation.kind === 'PROVIDER_RETRY').length, 0)
    })
    for (const status of [400, 401, 403]) {
      it(protocol + ': nonretryable HTTP ' + status + ' does not replay', async () => {
        const app = await fixture(protocol, 3, { status }); await assert.rejects(app.run())
        assert.equal(app.fetches(), 1); const ledger = await app.budget.getLedgerSnapshot()
        assert.equal(ledger.consumed.provider_attempts, 1)
        assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!.accounting_quality, 'ESTIMATED')
      })
    }
    it(protocol + ': absent usage after retry stays ESTIMATED with both Attempts retained', async () => {
      const app = await fixture(protocol, 2, { noUsage: true }); await app.run()
      const ledger = await app.budget.getLedgerSnapshot(); assert.equal(app.fetches(), 2)
      assert.equal(ledger.consumed.provider_attempts, 2)
      assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!.accounting_quality, 'ESTIMATED')
      assert.ok(ledger.consumed.input_tokens > 0); assert.ok(ledger.consumed.output_tokens > 0)
    })
    it(protocol + ': unbudgeted Runtime fails closed on retry even with a manual notification hook', async () => {
      let notices = 0
      const app = await fixture(protocol, 2, { beforeAttempt: () => { notices++ } })
      const runtime = new AgentRuntime(app.context, undefined, app.trace, undefined, app.router)
      await assert.rejects(runtime.runRoutedTurn({ tools: app.tools, cwd: '.', maxSteps: 1, messages: [{ role: 'user', content: 'offline no budget' }] }),
        (error: unknown) => error instanceof ProviderError && error.code === 'PHYSICAL_ATTEMPT_BUDGET_UNAVAILABLE' && error.telemetry?.physical_attempts.length === 1)
      assert.equal(app.fetches(), 1); assert.equal(notices, 1)
    })
    it(protocol + ': retry backoff observes competing reserved Attempt capacity', async () => {
      let held: string | undefined
      const app = await fixture(protocol, 2, { sleep: async () => { held = (await app.budget.reserve({ operation_id: 'other-request', kind: 'PROVIDER_ATTEMPT' }, { provider_attempts: 1 })).reservation.reservation_id } })
      await assert.rejects(app.run(), (error: unknown) => error instanceof ProviderError && error.code === 'REQUEST_BUDGET_EXCEEDED')
      assert.equal(app.fetches(), 1); await app.budget.release(held!, 'test competing reservation ended')
      const ledger = await app.budget.getLedgerSnapshot(); assert.equal(ledger.consumed.provider_attempts, 1)
      assert.equal(ledger.reserved.provider_attempts, 0)
    })
    it(protocol + ': retry cap preserves all prior 503 statuses and never records a denied attempt as sent', async () => {
      const app = await fixture(protocol, 2, { retries: 4, fetch: async () => new Response('{}', { status: 503 }) })
      await assert.rejects(app.run(), (error: unknown) => error instanceof ProviderError && error.code === 'REQUEST_BUDGET_EXCEEDED'
        && error.status === 503 && error.telemetry?.physical_attempts.length === 2)
      const ledger = await app.budget.getLedgerSnapshot(); assert.equal(app.fetches(), 2)
      assert.equal(ledger.consumed.provider_attempts, 2); assert.ok(ledger.reservations.every(item => item.state === 'COMMITTED'))
    })
    for (const failure of ['network', 'timeout'] as const) {
      it(protocol + ': ambiguous ' + failure + ' retains one sent Attempt without blind retry', async () => {
        const app = await fixture(protocol, 2, { fetch: async () => { if (failure === 'timeout') throw new DOMException('offline timeout', 'AbortError'); throw new TypeError('offline connection failure') } })
        await assert.rejects(app.run()); assert.equal(app.fetches(), 1)
        const ledger = await app.budget.getLedgerSnapshot(); assert.equal(ledger.consumed.provider_attempts, 1)
        assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!.accounting_quality, 'ESTIMATED')
      })
    }
  }
})

async function domainRetry(change: 'cancel' | 'block' | 'revoke', pause: 'backoff' | 'reservation') {
  const app = await executorSetup({ noCheckpoint: true }); await app.domain.start()
  const entered = deferred(); const release = deferred(); let sent = 0
  if (pause === 'reservation') {
    const original = app.domain.budget.reserve.bind(app.domain.budget)
    app.domain.budget.reserve = async (...args) => { const receipt = await original(...args); if (args[0].kind === 'PROVIDER_RETRY') { entered.resolve(); await release.promise }; return receipt }
  }
  const metadata = app.provider.metadata()
  const provider = createOpenAICompatibleProvider(createProviderConfiguration({ provider_id: metadata.provider_id, type: 'openai-compatible',
    base_url: 'https://offline.invalid/v1', auth_reference: 'env:OFFLINE_RETRY_SENTINEL', models: [...metadata.models], options: { max_retries: 1 } }), {
    credentialResolver: () => 'OFFLINE_RETRY_SENTINEL', sleep: async () => { if (pause === 'backoff') { entered.resolve(); await release.promise } },
    fetchImpl: async () => ++sent === 1 ? new Response('{}', { status: 503 }) : success('chat'),
  })
  const registry = new ProviderRegistry(); registry.registerProvider(provider); const router = new ExplicitModelRouter(registry, { executor: metadata.models[0].identity })
  const session = createScopedModelSession(app.domain.tools, tools => router.createModelAdapter(router.routeForAgent('executor'), app.domain.runtime.invocationIdentity, tools))
  const guard = app.handoffBridge.createExecutionAuthorizationGuard(app.candidate, app.request.approvalRef, app.domain)
  const run = app.domain.runtime.runTurn({ model: session.model, tools: session.tools, cwd: process.cwd(), maxSteps: 1,
    messages: [{ role: 'user', content: 'offline domain retry' }] }, { execution_authorization: guard })
  const expectedCode = change === 'revoke' ? 'PHYSICAL_ATTEMPT_AUTHORIZATION_REVOKED' : change === 'cancel' ? 'PHYSICAL_ATTEMPT_DOMAIN_CANCELLED' : 'PHYSICAL_ATTEMPT_DOMAIN_BLOCKED'
  const rejected = assert.rejects(run, (error: unknown) => error instanceof ProviderError && error.code === expectedCode && error.status === 503 && error.telemetry?.physical_attempts.length === 1)
  await entered.promise
  if (change === 'revoke') app.approvals.clear(); else await app.domain[change]()
  release.resolve(); await rejected
  assert.equal(sent, 1); assert.equal(app.calls.read, 0); assert.equal(app.calls.list, 0)
  assert.equal(app.domain.status, change === 'revoke' ? 'RUNNING' : change === 'cancel' ? 'CANCELLED' : 'BLOCKED')
  const ledger = await app.domain.budget.getLedgerSnapshot()
  assert.equal(ledger.consumed.provider_attempts, 1); assert.equal(ledger.reserved.provider_attempts, 0)
  assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!.state, 'COMMITTED')
  if (pause === 'reservation') assert.equal(ledger.reservations.find(item => item.operation.kind === 'PROVIDER_RETRY')!.state, 'RELEASED')
}
describe('Physical retry lifecycle and authorization races', () => {
  for (const pause of ['backoff', 'reservation'] as const) for (const change of ['cancel', 'block', 'revoke'] as const) {
    it(change + ' during ' + pause + ' prevents retry and retains the first sent request', async () => { await domainRetry(change, pause) })
  }
  for (const protocol of ['responses', 'chat'] as const) {
    it(protocol + ': final synchronous Hook rejection releases the retry Reservation without sending', async () => {
      let hooks = 0
      const app = await fixture(protocol, 2, { beforeAttempt: () => { if (++hooks === 2) throw new Error('OFFLINE_FINAL_GUARD_REJECTED') } })
      await assert.rejects(app.run()); assert.equal(app.fetches(), 1)
      const ledger = await app.budget.getLedgerSnapshot(); assert.equal(ledger.consumed.provider_attempts, 1)
      assert.equal(ledger.reservations.find(item => item.operation.kind === 'PROVIDER_RETRY')!.state, 'RELEASED')
    })
  }
  it('raw Responses Adapter under Runtime uses the same physical cap without Telemetry double charging', async () => {
    const app = await fixture('responses', 1); let sent = 0
    const session = createScopedModelSession(app.tools, tools => new OpenAIResponsesRealAdapter({ config: { protocol: 'openai-responses', baseUrl: 'https://offline.invalid/v1', apiKey: 'OFFLINE_RETRY_SENTINEL', model: 'offline-model', requestTimeoutMs: 1000,
      maxOutputTokens: 64, maxRetries: 1, stream: false, streamIncludeUsage: false, mcpServers: {}, sourcePath: 'offline-retry-test' }, tools,
      sleep: async () => {}, fetchImpl: async () => ++sent === 1 ? new Response('{}', { status: 503 }) : success('responses') }))
    await assert.rejects(app.runtime.runTurn({ model: session.model, tools: session.tools, cwd: '.', maxSteps: 1, messages: [{ role: 'user', content: 'raw offline retry' }] }))
    assert.equal(sent, 1); assert.equal((await app.budget.getLedgerSnapshot()).consumed.provider_attempts, 1)
  })
})

describe('Physical retry shared scope isolation', () => {
  it('concurrent logical requests cannot share the prepaid Attempt or exceed the same ledger cap', async () => {
    const firstWaiting = deferred(); const waiting = deferred(); const release = deferred(); let sleepers = 0
    const app = await fixture('responses', 3, { fetch: async n => n <= 2 ? new Response('{}', { status: 503 }) : success('responses'),
      sleep: async () => { if (++sleepers === 1) firstWaiting.resolve(); if (sleepers === 2) waiting.resolve(); await release.promise } })
    const observe = (run: ReturnType<typeof app.run>) => run.then(() => ({ status: 'fulfilled' }), () => ({ status: 'rejected' }))
    const first = observe(app.run())
    // The existing adapter reserves the entire output remainder; start the second
    // logical request after the first has reserved, so it reads the current remainder.
    await firstWaiting.promise
    const results = Promise.all([first, observe(app.run())])
    await waiting.promise; release.resolve()
    const settled = await results
    assert.equal(settled.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal(app.fetches(), 3)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.provider_attempts, 3); assert.equal(ledger.reserved.provider_attempts, 0)
    const events = app.trace.read().filter(event => event.event_type === 'MODEL_RESPONDED')
    assert.equal(new Set(events.map(event => event.provider_metadata!.logical_request_id)).size, 2)
    const physical = events.flatMap(event => event.provider_metadata!.physical_attempts)
    assert.equal(physical.length, 3); assert.equal(new Set(physical.map(attempt => attempt.physical_attempt_id)).size, 3)
    assert.equal(new Set(physical.map(attempt => attempt.budget_reservation_id)).size, 3)
  })
  it('unmanaged raw Adapter cannot bypass the fail-closed retry requirement', async () => {
    let sent = 0
    const adapter = new OpenAIResponsesRealAdapter({ config: { protocol: 'openai-responses', baseUrl: 'https://offline.invalid/v1', apiKey: 'OFFLINE_RETRY_SENTINEL', model: 'offline-model', requestTimeoutMs: 1000,
      maxOutputTokens: 64, maxRetries: 1, stream: false, streamIncludeUsage: false, mcpServers: {}, sourcePath: 'offline-retry-test' }, tools: new ToolRegistry([]),
      sleep: async () => {}, fetchImpl: async () => { sent++; return new Response('{}', { status: 503 }) } })
    await assert.rejects(adapter.next([{ role: 'user', content: 'offline raw standalone' }]), /PHYSICAL_ATTEMPT_BUDGET_UNAVAILABLE/)
    assert.equal(sent, 1)
  })
})

describe('Definitely unsent physical requests', () => {
  for (const protocol of ['responses', 'chat'] as const) {
    it(protocol + ': initial final-Hook rejection releases all unsent model budget', async () => {
      const app = await fixture(protocol, 2, { beforeAttempt: () => { throw new Error('offline initial dispatch denied') } })
      await assert.rejects(app.run(), (error: unknown) => error instanceof ProviderError && error.code === 'PHYSICAL_ATTEMPT_PRE_DISPATCH_REJECTED'
        && error.telemetry?.physical_attempts.length === 0)
      assert.equal(app.fetches(), 0); const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.consumed.provider_attempts, 0); assert.equal(ledger.consumed.input_tokens, 0)
      assert.equal(ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST')!.state, 'RELEASED')
    })
  }
})

describe('Existing typed runner rejection compatibility', () => {
  it('preserves REQUEST_BUDGET_EXCEEDED from a trusted final Hook while releasing its unsent retry', async () => {
    let hooks = 0
    const app = await fixture('chat', 3, { beforeAttempt: () => { if (++hooks === 2) throw new ProviderError('offline trusted request cap', { classification: 'INVALID_REQUEST' }, 'REQUEST_BUDGET_EXCEEDED') } })
    await assert.rejects(app.run(), (error: unknown) => error instanceof ProviderError && error.code === 'REQUEST_BUDGET_EXCEEDED'
      && error.telemetry?.physical_attempts.length === 1)
    assert.equal(app.fetches(), 1)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.provider_attempts, 1)
    assert.equal(ledger.reservations.find(item => item.operation.kind === 'PROVIDER_RETRY')!.state, 'RELEASED')
  })
})
