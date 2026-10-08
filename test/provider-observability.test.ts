import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ToolRegistry } from '../src/tool.js'
import {
  createOpenAICompatibleProvider, createProviderConfiguration, createModelCapability,
  createProviderModelRequest, createRuntimeInvocationIdentity, RuntimeInvocationPreDispatchError,
  RuntimeContextFactory, TraceCollector, BudgetManager, createBudgetGrant, AgentRuntime,
  ProviderRegistry, ExplicitModelRouter,
} from '../src/runtime/index.js'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import { injectedChatResponse, injectedSseResponse } from '../src/real-agent/e2e-fixtures.js'
import { ProviderError } from '../src/runtime/provider/provider-errors.js'

const identity = createRuntimeInvocationIdentity({ run_id: 'observe-run', task_id: 'observe-task', session_id: 'observe-session', agent_id: 'observe-agent' })
const model = { provider_id: 'observe-provider', model_id: 'observe-model', model_version: '1' }
function provider(fetchImpl: typeof fetch, beforePhysicalAttempt?: () => void, maxRetries = 0) {
  return createOpenAICompatibleProvider(createProviderConfiguration({
    provider_id: model.provider_id, type: 'openai-compatible', base_url: 'https://observe.invalid',
    auth_reference: 'env:OFFLINE_CREDENTIAL', models: [{ identity: model,
      capabilities: createModelCapability({ chat: true, stream: true, streaming: true, tool_calling: true,
        vision: false, context_window: 32768, reasoning: false, json_mode: false, structured_output: false }) }],
    options: { max_retries: maxRetries, request_timeout_ms: 30, max_output_tokens: 256 },
  }), { credentialResolver: () => 'MINICODE_TEST_SECRET_SENTINEL', fetchImpl, beforePhysicalAttempt, sleep: async () => {} })
}
function request() {
  return createProviderModelRequest({ model, invocation_identity: identity, request_identity: { logical_request_id: 'logical-observe' },
    messages: [{ role: 'user', content: 'MINICODE_OK' }], tools: [] })
}

describe('Provider observability and conservative failure boundary', () => {
  it('does not turn a retry pre-dispatch failure into release of an earlier HTTP attempt', async () => {
    let guards = 0
    let fetches = 0
    const p = provider(async () => { fetches++; return new Response('{}', { status: 503 }) }, () => {
      if (++guards === 2) throw new RuntimeInvocationPreDispatchError(identity, 'retry unavailable')
    }, 1)
    await assert.rejects(p.request(request()), (error: unknown) => error instanceof ProviderError
      && error.classification === 'AMBIGUOUS_PROVIDER_FAILURE'
      && error.telemetry?.physical_attempts.length === 1)
    assert.equal(fetches, 1)
  })
  it('keeps invocation and logical IDs out of the HTTP prompt', async () => {
    const p = provider(async (_url, init) => {
      const body = String(init?.body)
      for (const value of Object.values(identity)) assert.ok(!body.includes(value))
      assert.ok(!body.includes('logical-observe'))
      assert.equal(init?.redirect, 'error')
      return injectedChatResponse()
    })
    const step = await p.request(request())
    assert.equal(step.provider_telemetry?.logical_request_id, 'logical-observe')
    assert.equal(step.provider_telemetry?.physical_attempts.length, 1)
    assert.equal(step.provider_telemetry?.finish_reason, 'stop')
    assert.equal(step.provider_telemetry?.tool_call_count, 0)
  })
  it('assembles streamed tool argument chunks before exposing a completed tool call', async () => {
    const p = provider(async () => injectedSseResponse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"input.txt"}' } }] }, finish_reason: 'tool_calls' }] },
    ]))
    const events = []
    for await (const event of p.stream(request())) events.push(event)
    assert.equal(events.length, 1)
    const event = events[0]
    assert.equal(event.type, 'COMPLETED')
    if (event.type === 'COMPLETED') {
      assert.equal(event.step.type, 'tool_calls')
      if (event.step.type === 'tool_calls') assert.deepEqual(event.step.calls[0], { id: 'call-1', toolName: 'read_file', input: { path: 'input.txt' } })
      assert.equal(event.step.provider_telemetry?.physical_attempts.length, 1)
      assert.equal(event.step.provider_telemetry?.tool_call_count, 1)
      assert.equal(event.step.provider_telemetry?.usage, undefined)
    }
  })
  it('rejects DONE without a terminal finish event', async () => {
    const p = provider(async () => injectedSseResponse([{ choices: [{ delta: { content: 'partial' } }] }]))
    await assert.rejects(async () => { for await (const event of p.stream(request())) { assert.notEqual(event.type, 'COMPLETED') } },
      (e: unknown) => e instanceof ProviderError && e.code === 'STREAM_INTERRUPTED')
  })
  it('distinguishes transport cancellation from the adapter deadline', async () => {
    const p = provider(async () => new Response(new ReadableStream({ start(controller) {
      controller.error(new DOMException('cancelled', 'AbortError'))
    } }), { headers: { 'content-type': 'text/event-stream' } }))
    await assert.rejects(async () => { for await (const event of p.stream(request())) { assert.notEqual(event.type, 'COMPLETED') } },
      (e: unknown) => e instanceof ProviderError && e.code === 'STREAM_INTERRUPTED')
  })
  it('maps remote unknown-model evidence without disclosing response text', async () => {
    const p = provider(async () => new Response(JSON.stringify({ error: { message: 'unknown model MINICODE_TEST_SECRET_SENTINEL' } }), { status: 404 }))
    await assert.rejects(p.request(request()), (e: unknown) => e instanceof ProviderError
      && e.code === 'UNKNOWN_MODEL' && !JSON.stringify(e).includes('MINICODE_TEST_SECRET_SENTINEL'))
  })
  it('releases Budget for a proven pre-dispatch failure through the current Provider binding', async () => {
    let fetched = 0
    const context = new RuntimeContextFactory({ namespace: 'observe' }).create({ ...identity })
    const trace = new TraceCollector(context.run)
    const limits = { max_turns: 1, max_tool_calls: 1, max_input_tokens: 2000, max_output_tokens: 256, max_provider_attempts: 2 }
    const budget = await BudgetManager.create({ context, trace, budget_grant: createBudgetGrant({
      schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: 'observe-grant', root_grant_id: 'observe-root', allocation_sequence: 0,
      task_id: identity.task_id, run_id: identity.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
      issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: new Date().toISOString(),
      allocated_before: { turns: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0, cost_amount_micros: 0, provider_attempts: 0, agent_attempts: 0, revisions: 0 },
      root_limits: limits, limits,
    }) })
    const p = provider(async () => { fetched++; return injectedChatResponse() }, () => {
      throw new RuntimeInvocationPreDispatchError(identity, 'Injected definitive dispatch failure')
    })
    const registry = new ProviderRegistry()
    registry.registerProvider(p)
    const runtime = new AgentRuntime(context, undefined, trace, budget, new ExplicitModelRouter(registry, { assistant: model }))
    await assert.rejects(runtime.runRoutedTurn({ tools: new ToolRegistry([]), cwd: '.', messages: [{ role: 'user', content: 'hi' }] }), RuntimeInvocationPreDispatchError)
    assert.equal(fetched, 0)
    const ledger = await budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.provider_attempts, 0)
    assert.equal(ledger.reservations.find(r => r.operation.kind === 'MODEL_REQUEST')?.state, 'RELEASED')
  })
})
