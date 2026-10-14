import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime,
  AuthenticationError,
  BudgetManager,
  ExplicitModelRouter,
  InMemoryBudgetLedgerStore,
  InvalidRequestError,
  MissingProviderCredentialError,
  NetworkError,
  OpenAICompatibleProvider,
  ProviderConfigurationRegistry,
  ProviderRegistry,
  RuntimeContextFactory,
  ScopedToolRegistry,
  TimeoutError,
  TraceCollector,
  UnknownModelError,
  UnknownProviderError,
  createBudgetGrant,
  createModelCapability,
  createOpenAICompatibleProvider,
  createPermissionContext,
  createProviderConfiguration,
  createProviderModelIdentity,
  createProviderModelRequest,
  createRuntimeInvocationIdentity,
  runtimeInvocationIdentityFromAgentContext,
  type ProviderConfiguration,
} from '../src/runtime/index.js'
import { ToolRegistry } from '../src/tool.js'

const providerId = 'offline-openai-compatible'
const model = createProviderModelIdentity({
  provider_id: providerId,
  model_id: 'catalog-model',
  model_version: '2026-09',
})

const capabilities = createModelCapability({
  chat: true,
  stream: true,
  streaming: true,
  tool_calling: true,
  vision: false,
  context_window: 100000,
  reasoning: false,
  json_mode: true,
  structured_output: false,
})

function configuration(overrides: Partial<ProviderConfiguration> = {}): ProviderConfiguration {
  return createProviderConfiguration({
    provider_id: providerId,
    type: 'openai-compatible',
    base_url: 'https://provider.example.invalid',
    auth_reference: 'env:OFFLINE_PROVIDER_CREDENTIAL',
    models: [{ identity: model, capabilities }],
    options: {
      chat_completions_path: '/chat/completions',
      max_output_tokens: 64,
      max_retries: 0,
    },
    ...overrides,
  })
}

function identity(suffix: string) {
  return createRuntimeInvocationIdentity({
    task_id: `task-provider-${suffix}`,
    run_id: `run-provider-${suffix}`,
    session_id: `session-provider-${suffix}`,
    agent_id: `agent-provider-${suffix}`,
  })
}

function request(suffix = 'request', options?: Parameters<typeof createProviderModelRequest>[0]['options']) {
  return createProviderModelRequest({
    model,
    messages: [{ role: 'user', content: 'Return exactly MINICODE_OK' }],
    tools: [],
    invocation_identity: identity(suffix),
    ...(options === undefined ? {} : { options }),
  })
}

type FetchCall = Readonly<{
  url: string
  init?: RequestInit
}>

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function chatResponse(content = 'MINICODE_OK', usage = true): unknown {
  return {
    id: 'offline-response-id',
    object: 'chat.completion',
    model: model.model_id,
    choices: [{
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: 'stop',
    }],
    ...(usage
      ? { usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }
      : {}),
  }
}

function fakeFetch(
  response: Response | ((call: FetchCall) => Response | Promise<Response>),
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = Object.freeze({ url: String(input), init })
    calls.push(call)
    return typeof response === 'function' ? response(call) : response.clone()
  }) as typeof fetch
  return { fetchImpl, calls }
}

function offlineCredential(): string {
  return ['offline', 'test', 'credential'].join('-')
}

function providerWithResponse(
  response: Response | ((call: FetchCall) => Response | Promise<Response>),
  config = configuration(),
) {
  const fake = fakeFetch(response)
  const provider = createOpenAICompatibleProvider(config, {
    credentialResolver: () => offlineCredential(),
    fetchImpl: fake.fetchImpl,
  })
  return { provider, calls: fake.calls }
}

function managedContext(suffix: string) {
  return new RuntimeContextFactory({ namespace: `provider-${suffix}` }).create({
    task_id: `task-managed-${suffix}`,
    run_id: `run-managed-${suffix}`,
    session_id: `session-managed-${suffix}`,
    agent_id: `agent-managed-${suffix}`,
  })
}

function budgetLimits() {
  return {
    max_turns: 3,
    max_tool_calls: 3,
    max_input_tokens: 10000,
    max_output_tokens: 100,
    max_provider_attempts: 3,
    max_agent_attempts: 1,
    max_revisions: 0,
  }
}

async function managedBudget(
  context: ReturnType<typeof managedContext>,
  trace: TraceCollector,
): Promise<BudgetManager> {
  const limits = budgetLimits()
  return BudgetManager.create({
    context,
    trace,
    store: new InMemoryBudgetLedgerStore(),
    budget_grant: createBudgetGrant({
      schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: `grant-${context.run.run_id}`,
      root_grant_id: `root-${context.run.run_id}`,
      allocation_sequence: 0,
      task_id: context.run.task_id,
      run_id: context.run.run_id,
      scope: 'INITIAL_EXECUTION',
      revision_no: 0,
      issued_by: 'SUPERVISOR',
      accounting_owner: 'MINICODE_RUNTIME',
      issued_at: '2026-09-22T00:00:00.000Z',
      allocated_before: {
        turns: 0,
        tool_calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cost_amount_micros: 0,
        provider_attempts: 0,
        agent_attempts: 0,
        revisions: 0,
      },
      root_limits: limits,
      limits,
    }),
  })
}

describe('Generic OpenAI-compatible Provider binding', () => {
  it('registers configuration and resolves a generic provider', () => {
    const configs = new ProviderConfigurationRegistry()
    configs.register(configuration())
    const provider = createOpenAICompatibleProvider(configs.resolve(providerId), {
      credentialResolver: () => offlineCredential(),
      fetchImpl: fakeFetch(jsonResponse(chatResponse())).fetchImpl,
    })
    const providers = new ProviderRegistry()
    providers.registerProvider(provider)
    assert.equal(providers.getProvider(providerId), provider)
    assert.equal(providers.resolveModel({ provider_id: providerId, model_id: model.model_id }).identity.model_id, model.model_id)
  })

  it('uses the same binding class for different provider configuration IDs', () => {
    const first = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => offlineCredential(),
      fetchImpl: fakeFetch(jsonResponse(chatResponse())).fetchImpl,
    })
    const second = createOpenAICompatibleProvider(configuration({
      provider_id: 'another-openai-compatible',
      models: [{ identity: { ...model, provider_id: 'another-openai-compatible' }, capabilities }],
    }), {
      credentialResolver: () => offlineCredential(),
      fetchImpl: fakeFetch(jsonResponse(chatResponse())).fetchImpl,
    })
    assert.equal(first.constructor, OpenAICompatibleProvider)
    assert.equal(second.constructor, OpenAICompatibleProvider)
    assert.notEqual(first.metadata().provider_id, second.metadata().provider_id)
  })

  it('maps the configured base URL and Chat Completions path', async () => {
    const { provider, calls } = providerWithResponse(jsonResponse(chatResponse()))
    await provider.request(request('mapping'))
    assert.equal(calls[0]?.url, 'https://provider.example.invalid/chat/completions')
  })

  it('maps request model, options, and messages without Runtime identity leakage', async () => {
    const { provider, calls } = providerWithResponse(jsonResponse(chatResponse()))
    await provider.request(request('payload', {
      temperature: 0,
      max_tokens: 32,
      response_format: { type: 'json_object' },
    }))
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>
    assert.equal(body.model, model.model_id)
    assert.deepEqual(body.messages, [{ role: 'user', content: 'Return exactly MINICODE_OK' }])
    assert.equal(body.max_tokens, 32)
    assert.equal(body.temperature, 0)
    assert.deepEqual(body.response_format, { type: 'json_object' })
    assert.equal(JSON.stringify(body).includes('task-provider-payload'), false)
    assert.equal(String(calls[0]?.init?.headers && (calls[0]?.init?.headers as Record<string, string>).Authorization).startsWith('Bearer '), true)
  })

  it('normalizes response content, finish reason, model identity, and usage', async () => {
    const { provider } = providerWithResponse(jsonResponse(chatResponse('normalized')))
    const response = await provider.requestResponse(request('response'))
    assert.equal(response.content, 'normalized')
    assert.equal(response.finish_reason, 'stop')
    assert.deepEqual(response.model_identity, model)
    assert.deepEqual(response.usage, {
      inputTokens: 4,
      outputTokens: 2,
      totalTokens: 6,
      source: 'openai-chat-completions',
    })
  })

  it('normalizes OpenAI tool calls without executing tools', async () => {
    const { provider } = providerWithResponse(jsonResponse({
      ...chatResponse('', false) as Record<string, unknown>,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"x"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    }))
    const response = await provider.requestResponse(request('tool'))
    assert.equal(response.tool_calls[0]?.toolName, 'read_file')
    assert.deepEqual(response.tool_calls[0]?.input, { path: 'x' })
  })

  it('fails closed when the configured credential is missing', async () => {
    const fake = fakeFetch(jsonResponse(chatResponse()))
    const provider = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => undefined,
      fetchImpl: fake.fetchImpl,
    })
    await assert.rejects(provider.request(request('missing-credential')), MissingProviderCredentialError)
    assert.equal(fake.calls.length, 0)
  })

  it('exposes credential presence without exposing the credential value', () => {
    const provider = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => offlineCredential(),
    })
    assert.equal(provider.credentialPresent(), true)
    const missing = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => undefined,
    })
    assert.equal(missing.credentialPresent(), false)
  })

  it('fails closed for unknown Provider and model selections', () => {
    const configs = new ProviderConfigurationRegistry()
    assert.throws(() => configs.resolve('unknown-provider'), UnknownProviderError)
    const registry = new ProviderRegistry()
    const provider = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => offlineCredential(),
    })
    registry.registerProvider(provider)
    assert.throws(() => registry.resolveModel({
      provider_id: providerId,
      model_id: 'unknown-model',
    }), UnknownModelError)
  })

  it('binds declared capabilities without inferring unsupported features', () => {
    const provider = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => offlineCredential(),
    })
    const bound = provider.capabilities(model)
    assert.equal(bound.chat, true)
    assert.equal(bound.tool_calling, true)
    assert.equal(bound.vision, false)
    assert.equal(bound.context_window, 100000)
  })

  it('preserves RuntimeInvocationIdentity through the routed request boundary', async () => {
    const { provider, calls } = providerWithResponse(jsonResponse(chatResponse()))
    const registry = new ProviderRegistry()
    registry.registerProvider(provider)
    const router = new ExplicitModelRouter(registry, { assistant: {
      provider_id: providerId,
      model_id: model.model_id,
      model_version: model.model_version,
    } })
    const invocation = identity('router')
    await router.request({
      route: { provider_id: providerId, model_id: model.model_id },
      messages: [{ role: 'user', content: 'router' }],
      tools: [],
      invocation_identity: invocation,
    })
    const body = JSON.stringify(calls[0]?.init?.body)
    assert.equal(body.includes(invocation.task_id), false)
    assert.deepEqual(createRuntimeInvocationIdentity(invocation), invocation)
  })

  it('passes a successful managed Runtime turn through Trace and Budget', async () => {
    const { provider } = providerWithResponse(jsonResponse(chatResponse('managed')))
    const registry = new ProviderRegistry()
    registry.registerProvider(provider)
    const router = new ExplicitModelRouter(registry, { assistant: {
      provider_id: providerId,
      model_id: model.model_id,
      model_version: model.model_version,
    } })
    const context = managedContext('composition')
    const trace = new TraceCollector(context.run)
    const manager = await managedBudget(context, trace)
    const scopedTools = new ScopedToolRegistry({
      base: new ToolRegistry([]),
      context,
      trace,
      permission: createPermissionContext({
        agent_id: context.identity.agent_id,
        agent_role: context.identity.agent_role,
        allowed_tools: [],
        policy_version: 'phase933-offline',
      }),
    })
    const messages = await new AgentRuntime(
      context,
      undefined,
      trace,
      manager,
      router,
    ).runRoutedTurn({
      tools: scopedTools,
      messages: [{ role: 'user', content: 'managed' }],
      cwd: 'workspace',
    }, { operation_id: 'turn-provider-composition' })
    const lastMessage = messages.at(-1)
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.equal(lastMessage.content, 'managed')
    const events = trace.read()
    const modelEvents = events.filter(event => event.event_type === 'MODEL_REQUESTED' || event.event_type === 'MODEL_RESPONDED')
    assert.equal(modelEvents.length, 2)
    assert.ok(modelEvents.every(event => event.provider_model_identity?.provider_id === providerId))
    assert.ok(modelEvents.every(event => event.provider_model_identity?.model_id === model.model_id))
    const ledger = await manager.getLedgerSnapshot()
    const reservation = ledger.reservations.find(record => record.operation.kind === 'MODEL_REQUEST')
    assert.equal(reservation?.state, 'COMMITTED')
    assert.equal(reservation?.accounting_quality, 'ACTUAL')
    assert.equal(ledger.consumed.input_tokens, 4)
    assert.equal(ledger.consumed.output_tokens, 2)
    assert.deepEqual(runtimeInvocationIdentityFromAgentContext(context), identityFromEvents(modelEvents))
  })

  it('keeps missing usage unknown rather than fabricating cost', async () => {
    const { provider } = providerWithResponse(jsonResponse(chatResponse('no usage', false)))
    const response = await provider.requestResponse(request('unknown-usage'))
    assert.equal(response.usage, undefined)
  })

  it('maps HTTP authentication failures to AuthenticationError', async () => {
    const { provider } = providerWithResponse(jsonResponse({ error: { message: 'invalid api key' } }, 401))
    await assert.rejects(provider.request(request('auth-error')), AuthenticationError)
  })

  it('maps HTTP invalid-parameter failures to InvalidRequestError', async () => {
    const { provider } = providerWithResponse(jsonResponse({ error: { message: 'invalid parameters' } }, 422))
    await assert.rejects(provider.request(request('invalid-error')), InvalidRequestError)
  })

  it('maps timeout failures to TimeoutError', async () => {
    const fake = fakeFetch(async () => {
      throw new DOMException('The operation was aborted', 'AbortError')
    })
    const provider = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => offlineCredential(),
      fetchImpl: fake.fetchImpl,
    })
    await assert.rejects(provider.request(request('timeout-error')), TimeoutError)
  })

  it('maps network failures to NetworkError', async () => {
    const fake = fakeFetch(async () => {
      throw new TypeError('fetch failed')
    })
    const provider = createOpenAICompatibleProvider(configuration(), {
      credentialResolver: () => offlineCredential(),
      fetchImpl: fake.fetchImpl,
    })
    await assert.rejects(provider.request(request('network-error')), NetworkError)
  })

  it('maps OpenAI SSE deltas into ModelChunk events', async () => {
    const streamBody = [
      'data: {"choices":[{"delta":{"content":"MINICODE_"},"finish_reason":null}]}',
      'data: {"choices":[{"delta":{"content":"STREAM_OK"},"finish_reason":null}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":2,"total_tokens":4}}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    const { provider } = providerWithResponse(new Response(streamBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }))
    const chunks = []
    for await (const chunk of provider.streamChunks(request('stream'))) chunks.push(chunk)
    assert.deepEqual(chunks.map(chunk => chunk.type), ['TEXT_DELTA', 'TEXT_DELTA', 'USAGE', 'FINISH'])
    assert.equal(chunks[0]?.delta, 'MINICODE_')
    assert.equal(chunks[3]?.finish, 'stop')
  })

  it('uses configured model metadata rather than vendor-specific Runtime logic', () => {
    const provider = createOpenAICompatibleProvider(configuration({
      provider_id: 'provider-instance-a',
      models: [{ identity: { ...model, provider_id: 'provider-instance-a' }, capabilities }],
    }), { credentialResolver: () => offlineCredential() })
    assert.equal(provider.metadata().models[0]?.identity.provider_id, 'provider-instance-a')
    assert.equal(provider.metadata().models[0]?.identity.model_id, model.model_id)
  })
})

function identityFromEvents(events: readonly { task_id: string; run_id: string; session_id: string; agent_id: string | null }[]) {
  const first = events[0]
  if (!first) throw new Error('No Runtime events')
  assert.equal(typeof first.agent_id, 'string')
  assert.ok(first.agent_id !== null)
  return createRuntimeInvocationIdentity({
    task_id: first.task_id,
    run_id: first.run_id,
    session_id: first.session_id,
    agent_id: first.agent_id,
  })
}
