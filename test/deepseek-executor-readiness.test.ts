import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setup, NOW } from './executor-single-step-fixture.js'
import { StaticTaskBudgetAllocation } from '../src/multi-agent/static-task-budget-allocation.js'
import { strictUsage } from '../src/multi-agent/response-body-guard.js'
import { ExecutorSingleStepBridge } from '../src/multi-agent/executor-single-step-bridge.js'
import { OpenAICompatibleProvider, ProviderRegistry, ExplicitModelRouter, createProviderConfiguration,
  createModelCapability, createBudgetUsage, addBudgetUsage, RuntimeContextFactory } from '../src/runtime/index.js'

// Exercise the actual Chat Completions parser and Runtime. This test has no
// native transport and grants no authority to a future real execution.
const model = { provider_id: 'volcengine-ark', model_id: 'deepseek-v4-1-flash-260910', model_version: 'offline-only' }
const target = 'test/fixtures/supervisor-contract-v1/valid_identity.json'
const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
const call = { id: 'memory-call', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: target }) } }
function response(calls: unknown[] | null = [call], finish = calls ? 'tool_calls' : 'stop', tokens: unknown = usage) {
  return { choices: [{ message: { role: 'assistant', content: calls ? null : 'MEMORY_VALUE_42',
    ...(calls ? { tool_calls: calls } : {}) }, finish_reason: finish }], usage: tokens }
}
type AppOptions = Parameters<typeof setup>[0]
async function connect(options: AppOptions = {}, raw: (ordinal: number) => unknown = n => response(n === 1 ? [call] : null),
  credential = true) {
  const app = await setup({ planningMode: 'single-step', ...options })
  const bodies: Record<string, unknown>[] = []
  let physical = 0
  const provider = new OpenAICompatibleProvider(createProviderConfiguration({ provider_id: model.provider_id,
    type: 'openai-compatible', base_url: 'https://executor.offline.invalid', auth_reference: 'env:OFFLINE_ONLY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: true, vision: false, context_window: null }) }],
    options: { max_retries: 0, max_output_tokens: 128, stream: false, request_timeout_ms: 1000 } }), {
    credentialResolver: () => credential ? 'SIMULATED_ONLY' : undefined,
    beforePhysicalAttempt: () => { assert.ok(physical < 2, 'OFFLINE_PHYSICAL_LIMIT'); physical++ },
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const data = raw(physical)
      if (data instanceof Error) throw data
      if (data instanceof Response) return data
      return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const providers = new ProviderRegistry()
  providers.registerProvider(provider)
  const router = new ExplicitModelRouter(providers, { executor: model })
  const bridge = new ExecutorSingleStepBridge(app.handoffBridge, router, { maxModelRounds: 2, maxToolCalls: 1 })
  return { app, bridge, bodies, physical: () => physical }
}

describe('DeepSeek Executor readiness through the real Chat Completions adapter, offline only', () => {
  it('roundtrips one real wire tool call and result through the authorized Runtime', async () => {
    const x = await connect()
    const result = await x.bridge.execute(x.app.request)
    assert.equal(result.ok, true)
    assert.equal(x.physical(), 2)
    assert.equal(x.app.calls.read, 1)
    assert.equal(x.app.provider.calls().length, 0) // The scripted ModelProvider was not used.
    assert.equal(x.bodies[0].model, model.model_id)
    assert.equal(x.bodies[0].max_tokens, 128)
    assert.deepEqual((x.bodies[0].tools as { function: { name: string } }[]).map(t => t.function.name), ['read_file'])
    const messages = x.bodies[1].messages as { role: string; tool_call_id?: string; content?: string; tool_calls?: { id: string }[] }[]
    assert.equal(messages.find(m => m.role === 'assistant' && m.tool_calls)?.tool_calls?.[0].id, call.id)
    const tool = messages.filter(m => m.role === 'tool')
    assert.equal(tool.length, 1)
    assert.equal(tool[0].tool_call_id, call.id)
    assert.equal(tool[0].content, 'MEMORY_VALUE_42')
    assert.equal((await x.app.trustedMemoryObservation(result)).output, 'MEMORY_VALUE_42')
    const ledger = await x.app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.equal(ledger.consumed.tool_calls, 1)
    assert.equal(ledger.consumed.input_tokens, 40)
    assert.equal(ledger.consumed.output_tokens, 20)
    assert.deepEqual(ledger.reserved, createBudgetUsage())
    assert.strictEqual(await x.bridge.execute(x.app.request), result)
    assert.equal(x.physical(), 2)
    assert.equal(result.checkpointApproved, false)
    assert.equal(result.supervisorApproval, 'NOT_PERFORMED')
    await assert.rejects(x.app.domain.complete())
  })

  const invalid = [
    ['invalid JSON', () => new Response('not-json', { status: 200 })],
    ['missing message', () => ({ choices: [{}], usage })],
    ['unsupported Responses shape', () => ({ status: 'completed', output: [], usage })],
    ['missing call ID', () => response([{ ...call, id: undefined }])],
    ['invalid argument JSON', () => response([{ ...call, function: { ...call.function, arguments: '{' } }])],
    ['argument schema mismatch', () => response([{ ...call, function: { ...call.function, arguments: '{"path":7}' } }])],
    ['unknown tool', () => response([{ ...call, function: { ...call.function, name: 'shell' } }])],
    ['outside resource', () => response([{ ...call, function: { ...call.function, arguments: '{"path":"package.json"}' } }])],
    ['duplicate calls', () => response([call, call])],
    ['two distinct calls', () => response([call, { ...call, id: 'second-call' }])],
    ['claim without tool', () => response(null)],
    ['empty content', () => ({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage })],
    ['HTTP failure', () => new Response('{}', { status: 503 })],
    ['timeout', () => new DOMException('Simulated provider timeout', 'TimeoutError')],
  ] as const
  for (const [name, raw] of invalid) {
    it(`does not execute a tool for ${name}; no automatic retry`, async () => {
      const x = await connect({}, raw)
      const result = await x.bridge.execute(x.app.request)
      assert.equal(result.ok, false)
      assert.equal(x.app.calls.read, 0)
      const expectedRequests = name === 'empty content' ? 2 : 1
      assert.equal(x.physical(), expectedRequests)
      assert.strictEqual(await x.bridge.execute(x.app.request), result)
      assert.equal(x.physical(), expectedRequests)
      assert.deepEqual((await x.app.domain.budget.getLedgerSnapshot()).reserved, createBudgetUsage())
    })
  }

  it('does not send without current independent approval', async () => {
    const x = await connect(); x.app.approvals.clear()
    assert.equal((await x.bridge.execute(x.app.request)).ok, false)
    assert.equal(x.physical(), 0)
  })
  it('does not send with an incorrect Grant', async () => {
    const x = await connect()
    assert.equal((await x.bridge.execute({ ...x.app.request, budgetGrantId: 'wrong-grant' })).ok, false)
    assert.equal(x.physical(), 0)
  })
  it('does not upgrade the ACK zero Executor budget', async () => {
    const x = await connect({ planningMode: 'ack', zeroBudget: true })
    assert.equal((await x.bridge.execute(x.app.request)).ok, false)
    assert.equal(x.physical(), 0)
  })
  it('fails closed when credential resolution returns no credential', async () => {
    const x = await connect({}, undefined, false)
    assert.equal((await x.bridge.execute(x.app.request)).ok, false)
    assert.equal(x.physical(), 0)
    assert.equal(x.app.calls.read, 0)
  })
  it('settles one actual tool call when the second model round fails, without replay', async () => {
    const x = await connect({}, n => n === 1 ? response() : new Response('{}', { status: 503 }))
    const result = await x.bridge.execute(x.app.request)
    assert.equal(result.ok, false)
    assert.equal(x.physical(), 2)
    assert.equal(x.app.calls.read, 1)
    assert.strictEqual(await x.bridge.execute(x.app.request), result)
    assert.equal(x.physical(), 2)
    const ledger = await x.app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.equal(ledger.consumed.tool_calls, 1)
    assert.deepEqual(ledger.reserved, createBudgetUsage())
  })
  it('blocks a second tool round before any second tool side effect or third send', async () => {
    const x = await connect({}, () => response())
    const result = await x.bridge.execute(x.app.request)
    assert.equal(result.code, 'STEP_TOOL_CALL_LIMIT_EXCEEDED')
    assert.equal(x.physical(), 2)
    assert.equal(x.app.calls.read, 1)
  })
  it('captures wrong actual bytes independently of the Executor success claim', async () => {
    const x = await connect({ toolOutput: 'WRONG_ACTUAL_CONTENT' })
    const result = await x.bridge.execute(x.app.request)
    assert.equal(result.ok, true) // Existing tool_called acceptance is not content acceptance.
    assert.equal((await x.app.trustedMemoryObservation(result)).output, 'WRONG_ACTUAL_CONTENT')
    assert.equal(result.checkpointApproved, false)
  })
  it('keeps mixed tool/text responses as tool calls without treating text as evidence', async () => {
    const x = await connect({}, n => {
      const data = response(n === 1 ? [call] : null)
      data.choices[0].message.content = 'Model claims correct content'
      return data
    })
    const result = await x.bridge.execute(x.app.request)
    assert.equal(result.ok, true)
    assert.equal(x.app.calls.read, 1)
    assert.equal((await x.app.trustedMemoryObservation(result)).output, 'MEMORY_VALUE_42')
  })

  for (const attempts of [1, 2]) {
    it(`enforces the authoritative ${attempts}-attempt Grant independently of the physical-send guard`, async () => {
      const id = `readiness-budget-${attempts}`
      const supervisorContext = new RuntimeContextFactory({ namespace: id }).create({ task_id: `task-${id}`,
        run_id: `run-${id}`, session_id: `session-${id}`, agent_id: `supervisor-${id}`, agent_role: 'supervisor' })
      const supervisorAllocation = createBudgetUsage({ turns: 1, provider_attempts: 1, input_tokens: 8000, output_tokens: 512 })
      const executorAllocation = createBudgetUsage({ turns: 1, tool_calls: 1, provider_attempts: attempts, input_tokens: 8000, output_tokens: 512 })
      const taskBudget = StaticTaskBudgetAllocation.create({ supervisorContext, executorId: `executor-${id}`,
        authorizationId: `authorization-${id}`, issuedAt: NOW, supervisorAllocation, executorAllocation,
        taskCap: addBudgetUsage(supervisorAllocation, executorAllocation) })
      const x = await connect({ taskBudget })
      const result = await x.bridge.execute(x.app.request)
      assert.equal(result.ok, attempts === 2)
      assert.equal(x.physical(), attempts)
      assert.equal(x.app.calls.read, 1)
      assert.deepEqual((await x.app.domain.budget.getLedgerSnapshot()).reserved, createBudgetUsage())
    })
  }

  for (const finish of ['length', 'unrecognized_finish']) {
    it(`records a readiness gap: generic Adapter does not enforce the first-round finish reason ${finish}`, async () => {
      const x = await connect({}, n => response(n === 1 ? [call] : null, n === 1 ? finish : 'stop'))
      const result = await x.bridge.execute(x.app.request)
      assert.equal(result.ok, true)
      assert.equal(x.app.calls.read, 1)
      assert.equal(result.checkpointApproved, false)
      // This describes the generic API, not approval to use it as a strict live experiment runner.
    })
  }
  for (const [name, tokens] of [
    ['missing', undefined], ['partial', { completion_tokens: 10 }],
    ['inconsistent', { prompt_tokens: 20, completion_tokens: 10, total_tokens: 99 }],
    ['negative', { prompt_tokens: -1, completion_tokens: 10, total_tokens: 9 }],
  ] as const) {
    it(`requires a strict trial response gate for ${name} Usage; generic normalization alone is insufficient`, async () => {
      const x = await connect({}, n => {
        const data = response(n === 1 ? [call] : null)
        data.usage = tokens
        return data
      })
      const result = await x.bridge.execute(x.app.request)
      assert.equal(result.ok, true)
      assert.throws(() => strictUsage({ usage: tokens }, 'executor'), /RAW_USAGE_INVALID_OR_PARTIAL/)
      assert.equal(result.checkpointApproved, false)
      assert.deepEqual((await x.app.domain.budget.getLedgerSnapshot()).reserved, createBudgetUsage())
    })
  }
  it('cancellation before model dispatch prevents any send or tool work', async () => {
    const x = await connect()
    await x.app.domain.cancel()
    assert.equal((await x.bridge.execute(x.app.request)).ok, false)
    assert.equal(x.physical(), 0)
    assert.equal(x.app.calls.read, 0)
  })
  it('retains an actual tool failure despite a later assistant success claim', async () => {
    const x = await connect({ mode: 'tool-failure' })
    const result = await x.bridge.execute(x.app.request)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'STEP_TOOL_FAILED')
    assert.equal(x.physical(), 2)
    assert.equal(x.app.calls.read, 1)
    const messages = x.bodies[1].messages as { role: string; content?: string; tool_call_id?: string }[]
    const tool = messages.find(m => m.role === 'tool')
    assert.equal(tool?.tool_call_id, call.id)
    // Scoped file-policy tools expose a stable failure code, not the underlying error bytes.
    assert.equal(tool?.content, 'FILE_RESOURCE_EXECUTION_FAILED')
    await assert.rejects(x.app.trustedMemoryObservation(result))
    assert.equal(result.checkpointApproved, false)
    assert.deepEqual((await x.app.domain.budget.getLedgerSnapshot()).reserved, createBudgetUsage())
  })
})
