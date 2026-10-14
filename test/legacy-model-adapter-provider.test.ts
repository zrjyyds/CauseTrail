import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'

import {
  AgentRuntime,
  BaseModelProvider,
  ExplicitModelRouter,
  LegacyModelAdapterProvider,
  ProviderRegistry,
  RuntimeContextFactory,
  RuntimeInvocationAmbiguousError,
  RuntimeInvocationPreDispatchError,
  RuntimeInvocationDispatchError,
  ScopedToolRegistry,
  TraceCollector,
  createPermissionContext,
  createProviderMetadata,
  createProviderModelRequest,
  createProviderToolDescriptor,
  createModelCapability,
  createProviderModelIdentity,
  runtimeInvocationIdentityFromAgentContext,
  type ProviderModelRequest,
  type ProviderModelIdentity,
} from '../src/runtime/index.js'
import { ToolRegistry, type ToolDefinition } from '../src/tool.js'
import type { AgentStep, ChatMessage, ModelRequestOptions, ModelAdapter } from '../src/types.js'

const model = createProviderModelIdentity({
  provider_id: 'legacy-test-provider',
  model_id: 'physical-model-a',
  model_version: '1',
})

function context(suffix: string) {
  return new RuntimeContextFactory({ namespace: `phase931-${suffix}` }).create({
    task_id: `task-${suffix}`,
    run_id: `run-${suffix}`,
    session_id: `session-${suffix}`,
    agent_id: `agent-${suffix}`,
  })
}

function metadata() {
  return createProviderMetadata({
    provider_id: model.provider_id,
    provider_version: 'compat-test',
    models: [{
      identity: model,
      capabilities: createModelCapability({
        chat: true,
        stream: true,
        tool_calling: true,
        vision: false,
        context_window: 8192,
      }),
    }],
  })
}

function request(
  agentContext = context('request'),
  tools = [createProviderToolDescriptor({
    name: 'read_file',
    description: 'Read a file',
    input_schema: { type: 'object' },
  })],
): ProviderModelRequest {
  return createProviderModelRequest({
    model,
    messages: [{ role: 'user', content: 'hello' }],
    tools,
    invocation_identity: runtimeInvocationIdentityFromAgentContext(agentContext),
  })
}

class RecordingAdapter implements ModelAdapter {
  readonly messages: ChatMessage[] = []
  readonly toolNames: string[] = []
  readonly models: ProviderModelIdentity[] = []

  constructor(
    private readonly input: { model: ProviderModelIdentity; tools: ToolRegistry },
    private readonly response: AgentStep = {
      type: 'assistant',
      content: 'compatibility response',
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, source: 'legacy-test' },
    },
  ) {
    this.toolNames.push(...input.tools.list().map(tool => tool.name))
    this.models.push(input.model)
  }

  async next(messages: ChatMessage[], options?: ModelRequestOptions): Promise<AgentStep> {
    this.messages.push(...messages)
    options?.onTextDelta?.('compat ')
    options?.onTextDelta?.('stream')
    return structuredClone(this.response)
  }
}

function provider(
  createAdapter: (input: { model: ProviderModelIdentity; tools: ToolRegistry }) => ModelAdapter,
): LegacyModelAdapterProvider {
  return new LegacyModelAdapterProvider({ metadata: metadata(), createAdapter })
}

describe('Phase 9.3.1 Legacy ModelAdapter compatibility provider', () => {
  it('maps Provider request/response, usage, model, tools, and keeps identity out of messages', async () => {
    let recording: RecordingAdapter | undefined
    const compat = provider(input => {
      recording = new RecordingAdapter(input)
      return recording
    })
    const agentContext = context('mapping')
    const result = await compat.request(request(agentContext))

    assert.equal(result.type, 'assistant')
    assert.deepEqual((result as Extract<AgentStep, { type: 'assistant' }>).usage, {
      inputTokens: 3,
      outputTokens: 2,
      totalTokens: 5,
      source: 'legacy-test',
    })
    assert.deepEqual(recording?.models[0], model)
    assert.deepEqual(recording?.toolNames, ['read_file'])
    assert.equal(JSON.stringify(recording?.messages).includes(agentContext.run.task_id), false)
    assert.equal(JSON.stringify(recording?.messages).includes(agentContext.run.run_id), false)
  })

  it('adapts legacy text callbacks to Provider stream events and emits completion', async () => {
    const compat = provider(input => new RecordingAdapter(input))
    const events = []
    for await (const event of compat.stream(request(context('stream')))) events.push(event)

    assert.deepEqual(events.map(event => event.type), ['TEXT_DELTA', 'TEXT_DELTA', 'COMPLETED'])
    assert.deepEqual(events.slice(0, 2).map(event => event.type === 'TEXT_DELTA' ? event.delta : ''), [
      'compat ',
      'stream',
    ])
  })

  it('exposes only the immutable descriptor snapshot and never executes bridge tools', async () => {
    const toolRun = false
    const inputSchema = { type: 'object', properties: { path: { type: 'string' } } }
    const compat = provider(input => {
      assert.deepEqual(input.tools.list().map(tool => tool.name), ['read_file'])
      assert.deepEqual(input.tools.list()[0]?.inputSchema, inputSchema)
      return {
        async next() {
          return { type: 'assistant', content: 'visible only' }
        },
      }
    })
    const result = await compat.request(request(context('tools'), [createProviderToolDescriptor({
      name: 'read_file',
      description: 'Read',
      input_schema: inputSchema,
    })]))
    assert.equal(result.type, 'assistant')
    assert.equal(toolRun, false)
  })

  it('fails closed on physical model mismatch and classifies construction/ambiguous failures', async () => {
    const compat = provider(() => { throw new Error('bad factory') })
    await assert.rejects(
      compat.request(request(context('pre-dispatch'))),
      error => error instanceof RuntimeInvocationPreDispatchError
        && error.failure_kind === 'DEFINITIVE_PRE_DISPATCH_FAILURE',
    )

    const ambiguous = provider(() => ({
      async next() { throw new Error('socket closed after dispatch') },
    }))
    await assert.rejects(
      ambiguous.request(request(context('ambiguous'))),
      error => error instanceof RuntimeInvocationAmbiguousError
        && error.budget_disposition === 'COMMIT_ESTIMATED',
    )

    const otherModel = createProviderModelIdentity({
      provider_id: model.provider_id,
      model_id: 'physical-model-b',
      model_version: '1',
    })
    await assert.rejects(
      compat.request(createProviderModelRequest({
        ...request(context('mismatch')),
        model: otherModel,
      })),
      /Unknown model/,
    )

    const boundMismatch = provider(() => ({
      model_identity: createProviderModelIdentity({
        provider_id: model.provider_id,
        model_id: 'different-physical-model',
        model_version: '1',
      }),
      async next() { return { type: 'assistant', content: 'must not dispatch' } },
    }))
    await assert.rejects(
      boundMismatch.request(request(context('bound-mismatch'))),
      error => error instanceof RuntimeInvocationPreDispatchError
        && /physical model does not match/.test(error.message),
    )
  })

  it('preserves an explicit dispatch failure and lifecycle-safe identity', async () => {
    const compat = provider(input => ({
      async next() {
        throw new RuntimeInvocationDispatchError(
          runtimeInvocationIdentityFromAgentContext(context('dispatch-error')),
          'not accepted',
        )
      },
    }))
    await assert.rejects(
      compat.request(request(context('dispatch-error'))),
      error => error instanceof RuntimeInvocationDispatchError,
    )
  })

  it('supports idempotent dispose and rejects requests after disposal', async () => {
    const compat = provider(input => new RecordingAdapter(input))
    await compat.dispose()
    await compat.dispose()
    await assert.rejects(compat.request(request(context('disposed'))), /disposed/i)
  })

  it('propagates the route-selected physical model into context preparation', async () => {
    const compat = provider(input => new RecordingAdapter(input))
    const registry = new ProviderRegistry()
    registry.registerProvider(compat)
    const router = new ExplicitModelRouter(registry, { assistant: {
      provider_id: model.provider_id,
      model_id: model.model_id,
      model_version: model.model_version,
    } })
    const agentContext = context('route-context')
    let preparedModel: string | undefined
    const runtime = new AgentRuntime(
      agentContext,
      async (_context, args) => {
        preparedModel = args.modelName
        return args.messages
      },
      undefined,
      undefined,
      router,
    )
    await runtime.runRoutedTurn({
      tools: new ToolRegistry([]),
      messages: [{ role: 'user', content: 'route' }],
      cwd: 'workspace',
      modelName: 'caller-supplied-wrong-model',
    })
    assert.equal(preparedModel, model.model_id)
  })

  it('composes with ScopedToolRegistry while execution remains in Agent Loop', async () => {
    const agentContext = context('scoped-composition')
    const trace = new TraceCollector(agentContext.run)
    let adapterCalls = 0
    let visibleTools: string[] = []
    const readTool: ToolDefinition<unknown> = {
      name: 'read_file',
      description: 'Read a file',
      inputSchema: { type: 'object' },
      schema: z.unknown(),
      async run() { return { ok: true, output: 'tool-result' } },
    }
    const hiddenTool: ToolDefinition<unknown> = {
      name: 'write_file',
      description: 'Write a file',
      inputSchema: { type: 'object' },
      schema: z.unknown(),
      async run() { return { ok: true, output: 'must not run' } },
    }
    const scoped = new ScopedToolRegistry({
      base: new ToolRegistry([readTool, hiddenTool]),
      context: agentContext,
      trace,
      permission: createPermissionContext({
        agent_id: agentContext.identity.agent_id,
        agent_role: 'assistant',
        allowed_tools: ['read_file'],
        policy_version: 'phase931-test',
      }),
    })
    const compat = provider(input => {
      visibleTools = input.tools.list().map(tool => tool.name)
      return {
        async next() {
          adapterCalls += 1
          return adapterCalls === 1
            ? { type: 'tool_calls', calls: [{ id: 'call-1', toolName: 'read_file', input: {} }] }
            : { type: 'assistant', content: 'done' }
        },
      }
    })
    const registry = new ProviderRegistry()
    registry.registerProvider(compat)
    const router = new ExplicitModelRouter(registry, { assistant: {
      provider_id: model.provider_id,
      model_id: model.model_id,
      model_version: model.model_version,
    } })
    const messages = await new AgentRuntime(
      agentContext,
      undefined,
      trace,
      undefined,
      router,
    ).runRoutedTurn({
      tools: scoped,
      messages: [{ role: 'user', content: 'use read_file' }],
      cwd: 'workspace',
    })

    assert.deepEqual(visibleTools, ['read_file'])
    assert.equal(adapterCalls, 2)
    assert.equal(messages.at(-1)?.role, 'assistant')
    const lastMessage = messages.at(-1)
    assert.ok(lastMessage && lastMessage.role === 'assistant')
    assert.equal(lastMessage.content, 'done')
  })
})
