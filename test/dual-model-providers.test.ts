import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createOfflineDualModelProviders, type DualModelRole, type OfflineDualModelProviderOptions } from '../src/multi-agent/dual-model-providers.js'
import { createOpenAIResponsesProvider } from '../src/runtime/provider/openai-responses-provider.js'
import { createProviderModelRequest } from '../src/runtime/provider/base-model-provider.js'

const usage = { input_tokens: 4, output_tokens: 3, total_tokens: 7 }
const tool = { name: 'write_file', description: 'Write one approved file', input_schema: { type: 'object' } }
const identity = { task_id: 'dual-provider-task', run_id: 'dual-provider-run', session_id: 'dual-provider-session', agent_id: 'dual-provider-agent' }
function response(output: unknown = [{ type: 'message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'done' }] }], overrides: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ status: 'completed', output, usage, ...overrides }), { headers: { 'content-type': 'application/json' } })
}
function setup(options: Partial<OfflineDualModelProviderOptions> = {}) {
  const requests: { url: string; body: Record<string, unknown> }[] = []
  const mock: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return response()
  }
  const providers = createOfflineDualModelProviders({ transports: { SUPERVISOR: mock, EXECUTOR: mock },
    maxLogicalRequests: 20, maxPhysicalRequests: 20, ...options })
  const request = (role: DualModelRole, tools = false) => createProviderModelRequest({
    model: providers.modelFor(role), messages: [{ role: 'user', content: 'work' }], tools: tools ? [tool] : [],
    invocation_identity: identity,
  })
  const send = (role: DualModelRole, tools = false) => providers.registryFor(role)
    .getProvider(providers.modelFor(role).provider_id).request(request(role, tools))
  return { providers, requests, request, send }
}

describe('Dual-model offline provider protocol composition', () => {
  it('routes planning, diagnosis and review through the existing tool-free Responses contract', async () => {
    const app = setup({ maxOutputTokens: 333 })
    for (const role of ['SUPERVISOR', 'DIAGNOSIS', 'REVIEW'] as const) await app.send(role)
    assert.equal(app.requests.length, 3)
    for (const request of app.requests) {
      assert.equal(request.url, 'https://supervisor.invalid/v1/responses')
      assert.equal(request.body.model, 'gpt-6.1-sol')
      assert.equal(request.body.stream, false)
      assert.equal(request.body.max_output_tokens, 333)
      assert.deepEqual(request.body.tools, [])
    }
    const snapshot = app.providers.snapshot()
    assert.equal(snapshot.physicalAttempts, 3)
    assert.equal(snapshot.logicalRequests, 3)
    for (const role of ['SUPERVISOR', 'DIAGNOSIS', 'REVIEW'] as const) {
      assert.equal(snapshot.roles[role].inputTokens, 4)
      assert.equal(snapshot.roles[role].outputTokens, 3)
      assert.equal(snapshot.roles[role].totalTokens, 7)
    }
    assert.ok(!JSON.stringify(snapshot).includes('SENTINEL'))
    await app.providers.dispose()
  })

  it('maps DeepSeek Chat Completions tool definitions, calls and usage through the existing Provider', async () => {
    let body: Record<string, unknown> | undefined
    const app = setup({ transports: { SUPERVISOR: async () => response(), EXECUTOR: async (url, init) => {
      assert.equal(String(url), 'https://executor.invalid/v1/chat/completions')
      body = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'coding-call', type: 'function', function: { name: tool.name, arguments: '{"path":"add.mjs"}' } }] },
      finish_reason: 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } }))
    } } })
    const step = await app.send('EXECUTOR', true)
    assert.equal(body?.model, 'deepseek-v4-1-flash-260910')
    assert.deepEqual((body?.tools as { type: string; function: { name: string } }[]).map(item => [item.type, item.function.name]), [['function', tool.name]])
    assert.equal(step.type, 'tool_calls')
    if (step.type === 'tool_calls') assert.deepEqual(step.calls, [{ id: 'coding-call', toolName: tool.name, input: { path: 'add.mjs' } }])
    assert.equal(app.providers.snapshot().roles.EXECUTOR.totalTokens, 10)
  })

  it('binds restricted takeover to an explicit tool-capable Responses provider, separate from the planner', async () => {
    let sent: Record<string, unknown> | undefined
    const app = setup({ transports: { SUPERVISOR: async () => response(), EXECUTOR: async () => response(),
      TAKEOVER: async (url, init) => {
        assert.equal(String(url), 'https://supervisor.invalid/v1/responses')
        sent = JSON.parse(String(init?.body))
        return response([{ type: 'function_call', status: 'completed', call_id: 'takeover-call', name: tool.name, arguments: '{"path":"add.mjs"}' }])
      } } })
    const step = await app.send('TAKEOVER', true)
    assert.equal(step.type, 'tool_calls')
    assert.equal(sent?.model, 'gpt-6.1-sol')
    assert.deepEqual((sent?.tools as { type: string; name: string }[]).map(item => [item.type, item.name]), [['function', tool.name]])
    assert.notEqual(app.providers.modelFor('SUPERVISOR').provider_id, app.providers.modelFor('TAKEOVER').provider_id)
    assert.equal(app.providers.registryFor('SUPERVISOR').resolveModel(app.providers.modelFor('SUPERVISOR')).capabilities.tool_calling, false)
    assert.equal(app.providers.snapshot().roles.SUPERVISOR.physicalAttempts, 0)
    assert.equal(app.providers.snapshot().roles.TAKEOVER.physicalAttempts, 1)
  })

  it('maps prior Responses tool proposal and tool result into function_call and function_call_output', async () => {
    let input: unknown
    const app = setup({ transports: { SUPERVISOR: async () => response(), EXECUTOR: async () => response(),
      TAKEOVER: async (_url, init) => { input = JSON.parse(String(init?.body)).input; return response() } } })
    const provider = app.providers.registryFor('TAKEOVER').getProvider(app.providers.modelFor('TAKEOVER').provider_id)
    await provider.request({ ...app.request('TAKEOVER', true), messages: [
      { role: 'assistant_tool_call', toolUseId: 'call-old', toolName: tool.name, input: { path: 'add.mjs' } },
      { role: 'tool_result', toolUseId: 'call-old', toolName: tool.name, content: 'written', isError: false },
    ] })
    assert.deepEqual(input, [{ type: 'function_call', call_id: 'call-old', name: tool.name, arguments: '{"path":"add.mjs"}' },
      { type: 'function_call_output', call_id: 'call-old', output: 'written' }])
  })

  const validCall = { type: 'function_call', status: 'completed', call_id: 'call-one', name: tool.name, arguments: '{}' }
  for (const [name, output, extra] of [
    ['incomplete status', [validCall], { status: 'incomplete' }],
    ['requires_action status', [validCall], { status: 'requires_action' }],
    ['provider error', [validCall], { error: { code: 'failed' } }],
    ['missing output', undefined, { output: null }],
    ['unknown tool', [{ ...validCall, name: 'shell' }], {}],
    ['duplicate call identity', [validCall, validCall], {}],
    ['invalid argument JSON', [{ ...validCall, arguments: '{bad' }], {}],
    ['array arguments', [{ ...validCall, arguments: '[]' }], {}],
    ['missing call identity', [{ ...validCall, call_id: '' }], {}],
    ['unfinished tool proposal', [{ ...validCall, status: 'in_progress' }], {}],
    ['unexpected output item', [{ type: 'unknown' }], {}],
    ['empty response', [], {}],
  ] as const) {
    it(`rejects ${name} before a takeover tool proposal reaches Runtime`, async () => {
      const app = setup({ transports: { SUPERVISOR: async () => response(), EXECUTOR: async () => response(),
        TAKEOVER: async () => response(output, extra) } })
      await assert.rejects(app.send('TAKEOVER', true))
      assert.equal(app.providers.snapshot().roles.TAKEOVER.failedRequests, 1)
      assert.equal(app.providers.snapshot().physicalAttempts, 1)
    })
  }

  it('keeps the default Responses provider tool-free even when a tool-capable configuration is supplied', () => {
    assert.throws(() => createOpenAIResponsesProvider({ provider_id: 'default-supervisor', type: 'openai-responses',
      base_url: 'https://supervisor.invalid', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY', models: [{
        identity: { provider_id: 'default-supervisor', model_id: 'gpt-6.1-sol', model_version: 'fixture' },
        capabilities: { chat: true, stream: false, tool_calling: true, vision: false, context_window: null },
      }] }))
  })

  it('shares a logical request stop cap across roles and admits no extra physical send', async () => {
    const app = setup({ maxLogicalRequests: 1 })
    await app.send('SUPERVISOR')
    await assert.rejects(app.send('REVIEW'), /DUAL_MODEL_LOGICAL_OR_OUTPUT_LIMIT/)
    assert.equal(app.requests.length, 1)
    assert.equal(app.providers.snapshot().logicalRequests, 1)
    assert.equal(app.providers.snapshot().roles.REVIEW.logicalRequests, 0)
  })

  it('shares a physical send stop cap across roles independently of logical admission', async () => {
    const app = setup({ maxPhysicalRequests: 1 })
    await app.send('SUPERVISOR')
    await assert.rejects(app.send('DIAGNOSIS'))
    assert.equal(app.requests.length, 1)
    const summary = app.providers.snapshot()
    assert.equal(summary.logicalRequests, 2)
    assert.equal(summary.physicalAttempts, 1)
    assert.equal(summary.roles.DIAGNOSIS.failedRequests, 1)
    assert.equal(summary.roles.DIAGNOSIS.physicalAttempts, 0)
  })

  it('retains missing usage as an explicit gap instead of treating it as known zero usage', async () => {
    const app = setup({ transports: { SUPERVISOR: async () => response(undefined, { usage: undefined }), EXECUTOR: async () => response() } })
    await app.send('REVIEW')
    assert.equal(app.providers.snapshot().roles.REVIEW.missingUsage, 1)
    assert.equal(app.providers.snapshot().tokenAccounting, 'PROVIDER_USAGE_ONLY_RUNTIME_BUDGET_REQUIRED')
  })

  it('rejects output option overrides exceeding the configured cap before dispatch', async () => {
    const app = setup({ maxOutputTokens: 10 })
    const provider = app.providers.registryFor('EXECUTOR').getProvider(app.providers.modelFor('EXECUTOR').provider_id)
    await assert.rejects(provider.request({ ...app.request('EXECUTOR'), options: { max_tokens: 11 } }))
    assert.equal(app.providers.snapshot().physicalAttempts, 0)
    assert.equal(app.providers.snapshot().logicalRequests, 0)
  })

  it('uses configured request timeout and preserves one attempted send without automatic replay', async () => {
    const app = setup({ requestTimeoutMs: 5, transports: { EXECUTOR: async () => response(), SUPERVISOR: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('mock timeout', 'AbortError')), { once: true })) } })
    await assert.rejects(app.send('DIAGNOSIS'))
    assert.equal(app.providers.snapshot().physicalAttempts, 1)
    assert.equal(app.providers.snapshot().roles.DIAGNOSIS.failedRequests, 1)
  })

  it('does not automatically repeat an ambiguous transport failure', async () => {
    const app = setup({ transports: { SUPERVISOR: async () => { throw new TypeError('offline transport lost') }, EXECUTOR: async () => response() } })
    await assert.rejects(async () => app.send('SUPERVISOR'))
    assert.equal(app.providers.snapshot().physicalAttempts, 1)
    assert.equal(app.providers.snapshot().roles.SUPERVISOR.responses, 0)
    assert.equal(app.providers.snapshot().roles.SUPERVISOR.missingUsage, 1)
  })

  it('refuses native fetch and non-positive request limits rather than defaulting to a live binding', () => {
    assert.throws(() => setup({ transports: { SUPERVISOR: fetch, EXECUTOR: fetch } }), /mock transport/)
    assert.throws(() => setup({ maxLogicalRequests: 0 }), /positive safe integer/)
    assert.throws(() => setup({ maxPhysicalRequests: 0 }), /positive safe integer/)
  })

  it('returns immutable role snapshots and prevents sends after disposal', async () => {
    const app = setup()
    const before = app.providers.snapshot()
    assert.ok(Object.isFrozen(before.roles.EXECUTOR))
    await app.providers.dispose()
    await assert.rejects(async () => app.send('SUPERVISOR'))
    assert.equal(app.requests.length, 0)
  })
})
