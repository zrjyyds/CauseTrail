import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { INTEGRATION_SCHEMA_VERSION } from '../src/integration/supervisor-contract-v1/index.js'
import {
  AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore,
  ModelRouteNotConfiguredError, ProviderConfigurationError, ProviderRegistry,
  RuntimeContextFactory, RuntimeInvocationDispatchError, RuntimeInvocationPreDispatchError,
  ScopedToolRegistry, TraceCollector, ProviderError,
  createBudgetGrant, createBudgetUsage, createEnvironmentCredentialResolver,
  createModelCapability, createOpenAICompatibleProvider, createOpenAIResponsesProvider,
  createPermissionContext, createProviderConfiguration, createProviderModelRequest,
  createRuntimeInvocationIdentity, type ProviderConfiguration, type OpenAIResponsesProviderOptions,
} from '../src/runtime/index.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { ToolRegistry } from '../src/tool.js'

const supervisorModel = { provider_id: 'supervisor-responses', model_id: 'gpt-6.1-sol', model_version: 'offline' }
const executorModel = { provider_id: 'volcengine-ark', model_id: 'deepseek-v4-1-flash-260910', model_version: 'offline' }
const supervisorKey = 'SUPERVISOR_OFFLINE_SENTINEL'
const executorKey = 'EXECUTOR_OFFLINE_SENTINEL'

function configuration(overrides: Partial<ProviderConfiguration> = {}) {
  return createProviderConfiguration({
    provider_id: supervisorModel.provider_id, type: 'openai-responses', base_url: 'https://yunbay.xyz/v1',
    auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: supervisorModel, capabilities: createModelCapability({
      chat: true, stream: false, tool_calling: false, vision: false, context_window: null,
      json_mode: false, structured_output: false,
    }) }],
    options: { max_output_tokens: 64, max_retries: 0 }, ...overrides,
  })
}

function completed(text = 'MINICODE_OK', usage: unknown = { input_tokens: 3, output_tokens: 4, total_tokens: 7 }) {
  return { status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text }] }], usage }
}
function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-request-id': 'offline-request-id' } })
}
const invocation = createRuntimeInvocationIdentity({ task_id: 'task-response', run_id: 'run-response', session_id: 'session-response', agent_id: 'supervisor-response' })
function request() {
  return createProviderModelRequest({ model: supervisorModel, messages: [{ role: 'user', content: 'Return an answer' }],
    tools: [], invocation_identity: invocation, request_identity: { logical_request_id: 'logical-offline' } })
}
function setup(body: unknown = completed(), options: OpenAIResponsesProviderOptions = {}, config = configuration()) {
  const calls: { url: string; body: Record<string, unknown> }[] = []
  const provider = createOpenAIResponsesProvider(config, {
    credentialResolver: createEnvironmentCredentialResolver({ MINICODE_SUPERVISOR_API_KEY: supervisorKey }),
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      // Compare in memory; never retain or print an Authorization header.
      assert.ok(new Headers(init?.headers).get('authorization') === `Bearer ${supervisorKey}`)
      return jsonResponse(body)
    }, ...options,
  })
  return { provider, calls }
}

async function managed(provider: ReturnType<typeof createOpenAIResponsesProvider>, suffix = 'managed') {
  const context = new RuntimeContextFactory({ namespace: suffix }).create({
    task_id: `task-${suffix}`, run_id: `run-${suffix}`, session_id: `session-${suffix}`,
    agent_id: `supervisor-${suffix}`, agent_role: 'supervisor',
  })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: 4, max_tool_calls: 0, max_input_tokens: 10000, max_output_tokens: 256,
    max_provider_attempts: 5, max_agent_attempts: 1, max_revisions: 0 }
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(),
    budget_grant: createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: `grant-${suffix}`, root_grant_id: `root-${suffix}`, allocation_sequence: 0,
      task_id: context.run.task_id, run_id: context.run.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
      issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: '2026-10-14T00:00:00Z',
      allocated_before: createBudgetUsage(), root_limits: limits, limits,
    }),
  })
  const tools = new ScopedToolRegistry({ base: new ToolRegistry([]), context, trace,
    permission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor',
      allowed_tools: [], policy_version: 'responses-offline' }),
  })
  const registry = new ProviderRegistry()
  registry.registerProvider(provider)
  const router = new ExplicitModelRouter(registry, { supervisor: supervisorModel })
  const runtime = new AgentRuntime(context, undefined, trace, budget, router)
  const run = () => runtime.runRoutedTurn({ tools, cwd: '.', maxSteps: 1,
    messages: [{ role: 'user', content: 'Respond once' }] })
  return { context, trace, budget, tools, registry, router, runtime, run }
}

describe('Responses Supervisor Runtime offline integration', () => {
  for (const [base, expected] of [
    ['https://yunbay.xyz/v1', 'https://yunbay.xyz/v1/responses'],
    ['https://yunbay.xyz', 'https://yunbay.xyz/v1/responses'],
    ['https://yunbay.xyz/v1/', 'https://yunbay.xyz/v1/responses'],
    ['https://provider.invalid/prefix', 'https://provider.invalid/prefix/v1/responses'],
    ['https://provider.invalid/prefix/v1', 'https://provider.invalid/prefix/v1/responses'],
  ]) {
    it(`normalizes the Responses endpoint for ${base}`, async () => {
      const { provider, calls } = setup(completed(), {}, configuration({ base_url: base }))
      await provider.request(request())
      assert.equal(calls[0].url, expected)
      assert.equal(calls[0].body.model, supervisorModel.model_id)
      assert.deepEqual(calls[0].body.tools, [])
    })
  }

  it('registers both protocols and routes distinct roles without credential crossover', async () => {
    const { provider, calls } = setup()
    const app = await managed(provider, 'two-roles')
    let executorCalls = 0
    const executor = createOpenAICompatibleProvider(createProviderConfiguration({
      provider_id: executorModel.provider_id, type: 'openai-compatible', base_url: 'https://ark.cn-beijing.volces.com/api/v3',
      auth_reference: 'env:MINICODE_SECOND_PROVIDER_API_KEY',
      models: [{ identity: executorModel, capabilities: createModelCapability({
        chat: true, stream: false, tool_calling: true, vision: false, context_window: null,
      }) }], options: { chat_completions_path: '/chat/completions', max_retries: 0 },
    }), {
      credentialResolver: createEnvironmentCredentialResolver({ MINICODE_SECOND_PROVIDER_API_KEY: executorKey }),
      fetchImpl: async (input, init) => {
        executorCalls++
        assert.equal(String(input), 'https://ark.cn-beijing.volces.com/api/v3/chat/completions')
        assert.ok(new Headers(init?.headers).get('authorization') === `Bearer ${executorKey}`)
        const body = JSON.parse(String(init?.body))
        assert.equal(body.model, executorModel.model_id)
        return jsonResponse({ choices: [{ message: { content: 'EXECUTOR_OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })
      },
    })
    app.registry.registerProvider(executor)
    const router = new ExplicitModelRouter(app.registry, { supervisor: supervisorModel, executor: executorModel })
    assert.deepEqual(router.routeForAgent('supervisor'), supervisorModel)
    assert.deepEqual(router.routeForAgent('executor'), executorModel)
    assert.throws(() => router.routeForAgent('reviewer'), ModelRouteNotConfiguredError)
    await app.run()
    const executorContext = new RuntimeContextFactory({ namespace: 'executor-role' }).create({
      task_id: 'task-executor-offline', session_id: 'session-executor-offline', agent_role: 'executor',
    })
    const executorTrace = new TraceCollector(executorContext.run)
    const executorTools = new ScopedToolRegistry({ base: new ToolRegistry([]), context: executorContext, trace: executorTrace,
      permission: createPermissionContext({ agent_id: executorContext.identity.agent_id, agent_role: 'executor',
        allowed_tools: [], policy_version: 'executor-offline' }),
    })
    const messages = await new AgentRuntime(executorContext, undefined, executorTrace, undefined, router).runRoutedTurn({
      tools: executorTools, cwd: '.', maxSteps: 1, messages: [{ role: 'user', content: 'Execute' }],
    })
    const lastMessage = messages.at(-1)
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.equal(lastMessage.content, 'EXECUTOR_OK')
    assert.equal(calls.length, 1)
    assert.equal(executorCalls, 1)
  })

  it('preserves actual usage, completed status, invocation identity and settled Runtime accounting', async () => {
    const { provider } = setup()
    const app = await managed(provider)
    const messages = await app.run()
    const lastMessage = messages.at(-1)
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.equal(lastMessage.content, 'MINICODE_OK')
    const response = app.trace.read().find(event => event.event_type === 'MODEL_RESPONDED')!
    assert.equal(response.agent_role, 'supervisor')
    assert.equal(response.agent_id, app.context.identity.agent_id)
    assert.equal(response.task_id, app.context.run.task_id)
    assert.equal(response.run_id, app.context.run.run_id)
    assert.equal(response.session_id, app.context.run.session_id)
    assert.deepEqual(response.provider_model_identity, supervisorModel)
    assert.equal(response.provider_metadata?.finish_reason, 'completed')
    assert.match(response.provider_metadata!.logical_request_id, /^logical-/)
    assert.match(response.provider_metadata!.physical_attempts[0].physical_attempt_id, /^physical-/)
    assert.equal(response.provider_metadata?.request_id, 'offline-request-id')
    assert.deepEqual(response.provider_metadata?.usage, { inputTokens: 3, outputTokens: 4, totalTokens: 7, source: 'openai-responses' })
    assert.equal(app.trace.health().incomplete, false)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.agent_role, 'supervisor')
    assert.equal(ledger.reservations.length, 1)
    assert.equal(ledger.reservations[0].state, 'COMMITTED')
    assert.equal(ledger.reservations[0].accounting_quality, 'ACTUAL')
    assert.equal(ledger.consumed.input_tokens, 3)
    assert.equal(ledger.consumed.output_tokens, 4)
    assert.equal(ledger.consumed.provider_attempts, 1)
    assert.deepEqual(ledger.reserved, createBudgetUsage())
    assert.ok(!app.trace.export().includes(supervisorKey))
  })

  it('retains caller-generated logical request identity on direct Provider requests', async () => {
    const { provider } = setup()
    const step = await provider.request(request())
    assert.equal(step.provider_telemetry?.logical_request_id, 'logical-offline')
  })

  it('locally validates business JSON and sends no assumed relay structured-output parameters', async () => {
    const outputSchema = z.object({ answer: z.literal(42) }).strict()
    const { provider, calls } = setup(completed('{"answer":42}'), { outputSchema })
    const app = await managed(provider, 'json')
    const messages = await app.run()
    const lastMessage = messages.at(-1)
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.deepEqual(JSON.parse(lastMessage.content), { answer: 42 })
    assert.equal(calls[0].body.text, undefined)
    assert.equal(calls[0].body.response_format, undefined)
  })

  it('preserves split JSON content exactly after local validation', async () => {
    const body = { status: 'completed', output: [{ type: 'message', content: [
      { type: 'output_text', text: '{"answer":"hel' }, { type: 'output_text', text: 'lo"}' },
    ] }] }
    const { provider } = setup(body, { outputSchema: z.object({ answer: z.literal('hello') }).strict() })
    const app = await managed(provider, 'split-json')
    const messages = await app.run()
    const lastMessage = messages.at(-1)
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.deepEqual(JSON.parse(lastMessage.content), { answer: 'hello' })
  })

  it('treats completed progress markers as literal text without additional model requests', async () => {
    const text = '<progress>planning</progress>'
    const { provider, calls } = setup(completed(text))
    const app = await managed(provider, 'literal-markers')
    const messages = await app.run()
    const lastMessage = messages.at(-1)
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.equal(lastMessage.content, text)
    assert.equal(calls.length, 1)
  })

  for (const text of ['{"answer":0}', '{"answer":42,"extra":true}', 'not-json']) {
    it(`rejects invalid business JSON: ${text}`, async () => {
      const { provider } = setup(completed(text), { outputSchema: z.object({ answer: z.literal(42) }).strict() })
      await assert.rejects(provider.request(request()), (error: unknown) => error instanceof ProviderError && error.code === 'RESPONSES_SCHEMA_INVALID')
    })
  }

  for (const [label, body] of [
    ['incomplete', { ...completed(), status: 'incomplete' }],
    ['failed', { ...completed(), status: 'failed', error: { message: supervisorKey } }],
    ['missing-status', { output: completed().output }],
    ['null', null], ['array', []], ['missing-output', { status: 'completed' }],
    ['bad-output', { status: 'completed', output: [null] }],
    ['bad-content', { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 42 }] }] }],
    ['empty', completed('')],
    ['refusal', { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No' }] }] }],
    ['unexpected-tool', { status: 'completed', output: [{ type: 'function_call', call_id: 'call-1', name: 'write_file', arguments: '{}' }] }],
  ] as const) {
    it(`rejects ${label} without execution or implicit continuation`, async () => {
      const { provider, calls } = setup(body)
      const app = await managed(provider, label)
      await assert.rejects(app.run(), ProviderError)
      assert.equal(calls.length, 1)
      assert.equal(app.trace.read().filter(event => event.event_type === 'MODEL_REQUESTED').length, 1)
      assert.equal(app.trace.read().filter(event => event.event_type === 'TOOL_CALLED').length, 0)
      assert.ok(!app.trace.export().includes(supervisorKey))
      const ledger = await app.budget.getLedgerSnapshot()
      assert.equal(ledger.reservations[0].state, 'COMMITTED')
      assert.equal(ledger.reservations[0].accounting_quality, 'ESTIMATED')
      assert.equal(ledger.consumed.provider_attempts, 1)
      assert.deepEqual(ledger.reserved, createBudgetUsage())
    })
  }

  for (const usage of [undefined, {}, { input_tokens: 3 }, { output_tokens: 4 }, { input_tokens: -1, output_tokens: 4 },
    { input_tokens: 3, output_tokens: 4, total_tokens: 99 }, { input_tokens: 3, output_tokens: 4, total_tokens: null }]) {
    it(`does not invent actual tokens for absent/partial/invalid usage ${JSON.stringify(usage)}`, async () => {
      const body = { ...completed(), usage }
      const { provider } = setup(body)
      const app = await managed(provider, 'unknown-usage')
      await app.run()
      const response = app.trace.read().find(event => event.event_type === 'MODEL_RESPONDED')!
      assert.equal(response.provider_metadata?.usage, undefined)
      assert.equal((await app.budget.getLedgerSnapshot()).reservations[0].accounting_quality, 'ESTIMATED')
    })
  }

  it('derives total from complete token counts and preserves an explicit actual zero', async () => {
    for (const [usage, total] of [[{ input_tokens: 3, output_tokens: 4 }, 7], [{ input_tokens: 0, output_tokens: 0, total_tokens: 0 }, 0]] as const) {
      const { provider } = setup(completed('OK', usage))
      assert.equal((await provider.request(request())).usage?.totalTokens, total)
    }
  })

  it('fails missing Supervisor credentials before dispatch without other-key fallback and releases reservation', async () => {
    const { provider, calls } = setup(completed(), { credentialResolver: createEnvironmentCredentialResolver({
      MINICODE_SECOND_PROVIDER_API_KEY: executorKey, OPENAI_API_KEY: 'OTHER_OFFLINE_SENTINEL',
    }) })
    const app = await managed(provider, 'missing-key')
    await assert.rejects(app.run(), RuntimeInvocationDispatchError)
    assert.equal(calls.length, 0)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations[0].state, 'RELEASED')
    assert.equal(ledger.consumed.provider_attempts, 0)
    assert.deepEqual(ledger.reserved, createBudgetUsage())
  })

  it('rejects foreign credential references and unsupported capability declarations', () => {
    for (const auth_reference of ['env:MINICODE_SECOND_PROVIDER_API_KEY', 'env:OPENAI_API_KEY', 'secret:supervisor']) {
      assert.throws(() => createOpenAIResponsesProvider(configuration({ auth_reference })), ProviderConfigurationError)
    }
    const toolConfig = configuration({ models: [{ identity: supervisorModel, capabilities: createModelCapability({
      chat: true, stream: false, tool_calling: true, vision: false, context_window: null,
    }) }] })
    assert.throws(() => createOpenAIResponsesProvider(toolConfig), ProviderConfigurationError)
    assert.throws(() => createOpenAIResponsesProvider(configuration({ options: { stream: true } })), ProviderConfigurationError)
    assert.throws(() => createOpenAIResponsesProvider(configuration({ options: { response_format: { type: 'json_object' } } })), ProviderConfigurationError)
  })

  it('keeps Supervisor tools empty and rejects descriptors/options before dispatch', async () => {
    const { provider, calls } = setup()
    const app = await managed(provider, 'tools')
    await assert.rejects(app.tools.execute('write_file', {}, { cwd: '.' }))
    assert.deepEqual(app.tools.list(), [])
    await assert.rejects(provider.request({ ...request(), tools: [{ name: 'read_file', description: 'read', input_schema: {} }] }), RuntimeInvocationDispatchError)
    await assert.rejects(provider.request({ ...request(), options: { json_mode: true } }), RuntimeInvocationDispatchError)
    await assert.rejects(provider.request({ ...request(), messages: [{ role: 'tool_result', toolUseId: 'call-1', toolName: 'read_file', content: 'tool', isError: false }] }), RuntimeInvocationDispatchError)
    assert.throws(() => provider.stream(request()), RuntimeInvocationDispatchError)
    assert.equal(calls.length, 0)
  })

  it('checks the pre-dispatch guard and releases an unsent reservation', async () => {
    let contextIdentity = invocation
    const { provider, calls } = setup(completed(), { beforePhysicalAttempt: () => {
      throw new RuntimeInvocationPreDispatchError(contextIdentity, 'Offline request guard closed')
    } })
    const app = await managed(provider, 'guard')
    contextIdentity = app.runtime.invocationIdentity
    await assert.rejects(app.run(), RuntimeInvocationDispatchError)
    assert.equal(calls.length, 0)
    assert.equal((await app.budget.getLedgerSnapshot()).reservations[0].state, 'RELEASED')
  })

  it('counts bounded HTTP retries and retains final actual usage with estimated aggregate usage', async () => {
    let attempts = 0
    let guards = 0
    const { provider } = setup(completed(), {
      beforePhysicalAttempt: () => { guards++ }, sleep: async () => {},
      fetchImpl: async () => ++attempts === 1 ? jsonResponse({ error: { message: 'rate limited' } }, 429) : jsonResponse(completed()),
    }, configuration({ options: { max_retries: 1 } }))
    const app = await managed(provider, 'retry')
    await app.run()
    assert.equal(guards, 2)
    const response = app.trace.read().find(event => event.event_type === 'MODEL_RESPONDED')!
    assert.deepEqual(response.provider_metadata?.physical_attempts.map(a => a.status), [429, 200])
    assert.equal(new Set(response.provider_metadata!.physical_attempts.map(a => a.physical_attempt_id)).size, 2)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.equal(ledger.reservations[0].accounting_quality, 'ESTIMATED')
    assert.equal(response.provider_metadata?.usage?.inputTokens, 3)
  })

  it('blocks a retry before dispatch and retains the earlier billable attempt', async () => {
    let sent = 0
    let identity = invocation
    const { provider } = setup(completed(), {
      beforePhysicalAttempt: () => {
        if (sent >= 1) throw new RuntimeInvocationPreDispatchError(identity, 'Offline physical request cap')
      },
      sleep: async () => {}, fetchImpl: async () => {
        sent++
        return jsonResponse({ error: { message: 'rate limited' } }, 429)
      },
    }, configuration({ options: { max_retries: 2 } }))
    const app = await managed(provider, 'retry-cap')
    identity = app.runtime.invocationIdentity
    await assert.rejects(app.run(), (error: unknown) => error instanceof ProviderError
      && error.classification === 'AMBIGUOUS_PROVIDER_FAILURE' && error.telemetry?.physical_attempts.length === 1)
    assert.equal(sent, 1)
    const ledger = await app.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations[0].state, 'COMMITTED')
    assert.equal(ledger.reservations[0].accounting_quality, 'ESTIMATED')
    assert.equal(ledger.consumed.provider_attempts, 1)
  })

  for (const status of [401, 403, 429, 500]) {
    it(`records HTTP ${status} without response body leakage or retries when disabled`, async () => {
      let attempts = 0
      const { provider } = setup(completed(), { fetchImpl: async () => {
        attempts++
        return jsonResponse({ error: { message: supervisorKey } }, status)
      } })
      const app = await managed(provider, `http-${status}`)
      await assert.rejects(app.run(), (error: unknown) => {
        assert.ok(error instanceof ProviderError)
        assert.equal(error.telemetry?.physical_attempts[0].status, status)
        assert.ok(!error.message.includes(supervisorKey))
        return true
      })
      assert.equal(attempts, 1)
      assert.ok(!app.trace.export().includes(supervisorKey))
      assert.equal((await app.budget.getLedgerSnapshot()).reservations[0].accounting_quality, 'ESTIMATED')
    })
  }

  it('preserves legacy Responses function-call parsing while using the normalized endpoint', async () => {
    let url = ''
    const adapter = new OpenAIResponsesRealAdapter({
      config: { protocol: 'openai-responses', baseUrl: 'https://provider.invalid', apiKey: supervisorKey,
        model: 'legacy', requestTimeoutMs: 1000, maxOutputTokens: 64, maxRetries: 0,
        stream: false, streamIncludeUsage: false, mcpServers: {}, sourcePath: 'offline' },
      tools: new ToolRegistry([]), fetchImpl: async input => {
        url = String(input)
        return jsonResponse({ status: 'requires_action', output: [{ type: 'function_call', call_id: 'legacy-call', name: 'read_file', arguments: '{}' }] })
      },
    })
    const step = await adapter.next([{ role: 'user', content: 'legacy' }])
    assert.equal(step.type, 'tool_calls')
    assert.equal(url, 'https://provider.invalid/v1/responses')
  })
})
