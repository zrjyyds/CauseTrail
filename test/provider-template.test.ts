import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AuthenticationError,
  ContextLengthError,
  createModelCapability,
  createModelChunk,
  createProviderConfiguration,
  createProviderModelRequest,
  createProviderModelResponse,
  createProviderModelIdentity,
  createRuntimeInvocationIdentity,
  deserializeModelChunk,
  deserializeProviderModelResponse,
  InvalidRequestError,
  mapProviderError,
  ModelCapabilityRegistry,
  NetworkError,
  ProviderConfigurationRegistry,
  ProviderError,
  RateLimitError,
  serializeModelChunk,
  serializeProviderModelResponse,
  TimeoutError,
  UnknownModelError,
  UnknownProviderError,
  providerResponseFromAgentStep,
} from '../src/runtime/index.js'

const model = createProviderModelIdentity({
  provider_id: 'template-provider',
  model_id: 'template-model',
  model_version: '1',
})

const invocationIdentity = createRuntimeInvocationIdentity({
  task_id: 'task-template',
  run_id: 'run-template',
  session_id: 'session-template',
  agent_id: 'agent-template',
})

const capabilities = createModelCapability({
  chat: true,
  stream: true,
  streaming: true,
  tool_calling: true,
  vision: false,
  context_window: 128000,
  reasoning: true,
  json_mode: true,
  structured_output: true,
})

function legacyRequest() {
  return createProviderModelRequest({
    model,
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    invocation_identity: invocationIdentity,
  })
}

function configuredProvider(provider_id = model.provider_id) {
  return createProviderConfiguration({
    provider_id,
    type: 'openai-compatible',
    base_url: 'https://provider.example/v1',
    auth_reference: 'env:TEMPLATE_PROVIDER_KEY',
    models: [{
      identity: { ...model, provider_id },
      capabilities,
    }],
  })
}

describe('Universal Provider request extension', () => {
  it('keeps legacy requests backward compatible', () => {
    const request = legacyRequest()
    assert.equal(request.model.model_id, 'template-model')
    assert.equal('options' in request, false)
    assert.equal('metadata' in request, false)
  })

  it('preserves stream and protocol options', () => {
    const request = createProviderModelRequest({
      ...legacyRequest(),
      stream: true,
      options: {
        temperature: 0.2,
        max_tokens: 256,
        response_format: { type: 'json_object' },
        json_mode: true,
        reasoning: { effort: 'low' },
      },
      metadata: { route: 'template', trace: 'trace-1' },
    })
    assert.equal(request.stream, true)
    assert.deepEqual(request.options?.response_format, { type: 'json_object' })
    assert.equal(request.options?.max_tokens, 256)
    assert.equal(request.options?.json_mode, true)
  })

  it('supports json schema response formats', () => {
    const request = createProviderModelRequest({
      ...legacyRequest(),
      options: {
        response_format: { type: 'json_schema', json_schema: { name: 'Answer' } },
      },
    })
    assert.deepEqual(request.options?.response_format, {
      type: 'json_schema',
      json_schema: { name: 'Answer' },
    })
  })

  it('serializes the extended request fields', () => {
    const request = createProviderModelRequest({
      ...legacyRequest(),
      stream: false,
      options: { temperature: 0 },
      metadata: { source: 'test' },
    })
    assert.deepEqual(JSON.parse(JSON.stringify(request)).metadata, { source: 'test' })
  })

  it('freezes request options and metadata', () => {
    const request = createProviderModelRequest({
      ...legacyRequest(),
      options: { reasoning: { effort: 'medium' } },
      metadata: { source: 'test' },
    })
    assert.equal(Object.isFrozen(request.options), true)
    assert.equal(Object.isFrozen(request.metadata), true)
    assert.equal(Object.isFrozen(request.options?.reasoning), true)
  })

  it('rejects invalid protocol options', () => {
    assert.throws(() => createProviderModelRequest({
      ...legacyRequest(),
      options: { max_tokens: 0 },
    } as never), /max_tokens/)
  })
})

describe('Universal Provider response abstraction', () => {
  it('normalizes an assistant response', () => {
    const response = providerResponseFromAgentStep({
      type: 'assistant',
      content: 'hello',
      diagnostics: { stopReason: 'stop' },
    }, model)
    assert.equal(response.content, 'hello')
    assert.deepEqual(response.tool_calls, [])
    assert.equal(response.finish_reason, 'stop')
  })

  it('normalizes tool calls and usage', () => {
    const response = providerResponseFromAgentStep({
      type: 'tool_calls',
      calls: [{ id: 'call-1', toolName: 'read_file', input: { path: 'x' } }],
      usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5, source: 'provider' },
    }, model)
    assert.equal(response.tool_calls[0]?.toolName, 'read_file')
    assert.equal(response.usage?.totalTokens, 5)
  })

  it('preserves model identity and freezes metadata', () => {
    const response = createProviderModelResponse({
      content: 'ok',
      tool_calls: [],
      model_identity: model,
      metadata: { provider_request_id: 'req-1' },
    })
    assert.deepEqual(response.model_identity, model)
    assert.equal(Object.isFrozen(response.metadata), true)
  })

  it('round trips normalized responses', () => {
    const original = createProviderModelResponse({
      content: 'ok',
      tool_calls: [],
      finish_reason: 'stop',
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, source: 'provider' },
      model_identity: model,
    })
    assert.deepEqual(deserializeProviderModelResponse(serializeProviderModelResponse(original)), original)
  })

  it('rejects malformed response usage', () => {
    assert.throws(() => createProviderModelResponse({
      content: 'bad',
      tool_calls: [],
      usage: { inputTokens: -1, outputTokens: 0, totalTokens: 0, source: 'provider' },
      model_identity: model,
    }), /usage/)
  })

  it('clones tool call input values', () => {
    const input = { path: 'file.txt' }
    const response = createProviderModelResponse({
      content: '',
      tool_calls: [{ id: 'call-1', toolName: 'read_file', input }],
      model_identity: model,
    })
    input.path = 'changed'
    assert.equal(response.tool_calls[0]?.input && (response.tool_calls[0].input as { path: string }).path, 'file.txt')
  })
})

describe('Model capability registry', () => {
  it('registers and resolves extended capabilities', () => {
    const registry = new ModelCapabilityRegistry()
    registry.register(model, capabilities)
    assert.equal(registry.resolve(model).tool_calling, true)
    assert.equal(registry.resolve(model).structured_output, true)
  })

  it('queries a known model', () => {
    const registry = new ModelCapabilityRegistry()
    registry.register(model, capabilities)
    assert.equal(registry.query(model)?.vision, false)
  })

  it('fails closed for an unknown model', () => {
    const registry = new ModelCapabilityRegistry()
    assert.throws(() => registry.resolve(model), UnknownModelError)
    assert.equal(registry.query(model), undefined)
  })

  it('rejects duplicate capability registration', () => {
    const registry = new ModelCapabilityRegistry()
    registry.register(model, capabilities)
    assert.throws(() => registry.register(model, capabilities), /already registered/)
  })

  it('reports model presence explicitly', () => {
    const registry = new ModelCapabilityRegistry()
    assert.equal(registry.has(model), false)
    registry.register(model, capabilities)
    assert.equal(registry.has(model), true)
  })

  it('lists registrations deterministically', () => {
    const registry = new ModelCapabilityRegistry()
    registry.register(model, capabilities)
    assert.equal(registry.list()[0]?.identity.model_id, 'template-model')
  })
})

describe('Provider configuration registry', () => {
  it('parses an environment credential reference', () => {
    const config = configuredProvider()
    assert.equal(config.auth_reference, 'env:TEMPLATE_PROVIDER_KEY')
    assert.equal(config.models.length, 1)
  })

  it('accepts a secret manager reference', () => {
    const config = createProviderConfiguration({
      ...configuredProvider(),
      auth_reference: 'secret:providers/template',
    })
    assert.equal(config.auth_reference, 'secret:providers/template')
  })

  it('accepts a legacy environment-variable name reference', () => {
    const config = createProviderConfiguration({
      ...configuredProvider(),
      auth_reference: 'TEMPLATE_PROVIDER_KEY',
    })
    assert.equal(config.auth_reference, 'TEMPLATE_PROVIDER_KEY')
  })

  it('normalizes a compact model configuration shape', () => {
    const config = createProviderConfiguration({
      provider_id: model.provider_id,
      type: 'openai-compatible',
      base_url: 'https://provider.example/v1',
      auth_reference: 'env:TEMPLATE_PROVIDER_KEY',
      models: [{
        model_id: model.model_id,
        model_version: model.model_version,
        capabilities,
      }],
    })
    assert.equal(config.models[0]?.identity.model_id, model.model_id)
  })

  it('rejects missing credential references', () => {
    assert.throws(() => createProviderConfiguration({
      ...configuredProvider(),
      auth_reference: '',
    }), /credential reference/)
  })

  it('rejects raw credential values', () => {
    assert.throws(() => createProviderConfiguration({
      ...configuredProvider(),
      auth_reference: 'sk-live-secret-value',
    }), /credential reference/)
  })

  it('fails closed for an unknown provider', () => {
    const registry = new ProviderConfigurationRegistry()
    assert.throws(() => registry.resolve('missing-provider'), UnknownProviderError)
  })

  it('rejects duplicate providers and lists configurations', () => {
    const registry = new ProviderConfigurationRegistry()
    registry.register(configuredProvider())
    assert.throws(() => registry.register(configuredProvider()), /already registered/)
    assert.equal(registry.list().length, 1)
  })
})

describe('Model stream chunks', () => {
  it('serializes text deltas', () => {
    const chunk = createModelChunk({ type: 'TEXT_DELTA', delta: 'hello', sequence: 0 })
    assert.deepEqual(deserializeModelChunk(serializeModelChunk(chunk)), chunk)
  })

  it('serializes tool deltas', () => {
    const chunk = createModelChunk({ type: 'TOOL_DELTA', tool_delta: { id: 'call-1' }, sequence: 1 })
    assert.equal(chunk.tool_delta?.id, 'call-1')
  })

  it('serializes usage chunks', () => {
    const chunk = createModelChunk({
      type: 'USAGE',
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, source: 'provider' },
    })
    assert.equal(chunk.usage?.totalTokens, 3)
  })

  it('serializes finish chunks', () => {
    assert.equal(createModelChunk({ type: 'FINISH', finish: 'stop' }).finish, 'stop')
  })

  it('serializes error chunks', () => {
    const chunk = createModelChunk({ type: 'ERROR', error: { code: 'NETWORK_ERROR', message: 'offline' } })
    assert.equal(chunk.error?.code, 'NETWORK_ERROR')
  })

  it('preserves explicit chunk ordering', () => {
    const chunks = [
      createModelChunk({ type: 'TEXT_DELTA', delta: 'a', sequence: 0 }),
      createModelChunk({ type: 'TEXT_DELTA', delta: 'b', sequence: 1 }),
      createModelChunk({ type: 'FINISH', finish: 'stop', sequence: 2 }),
    ]
    assert.deepEqual(chunks.map(chunk => chunk.sequence), [0, 1, 2])
  })
})

describe('Provider error taxonomy', () => {
  it('maps authentication failures', () => {
    const error = mapProviderError(Object.assign(new Error('unauthorized'), { status: 401 }))
    assert.equal(error instanceof AuthenticationError, true)
    assert.equal(error.classification, 'AUTHENTICATION')
  })

  it('maps rate limits as retryable', () => {
    const error = mapProviderError(Object.assign(new Error('rate limit'), { status: 429 }))
    assert.equal(error instanceof RateLimitError, true)
    assert.equal(error.retryable, true)
  })

  it('maps invalid requests', () => {
    const error = mapProviderError(Object.assign(new Error('bad request'), { status: 400 }))
    assert.equal(error instanceof InvalidRequestError, true)
  })

  it('maps network failures', () => {
    const error = mapProviderError(new TypeError('fetch failed'))
    assert.equal(error instanceof NetworkError, true)
  })

  it('maps timeouts', () => {
    const error = mapProviderError(new Error('request timed out'))
    assert.equal(error instanceof TimeoutError, true)
  })

  it('maps context length failures', () => {
    const error = mapProviderError(Object.assign(new Error('context length exceeded'), { status: 413 }))
    assert.equal(error.classification, 'CONTEXT_LENGTH')
  })

  it('preserves the original cause', () => {
    const original = new Error('network')
    assert.equal(mapProviderError(original).cause, original)
  })

  it('does not remap an existing ProviderError', () => {
    const original = new ProviderError('unknown')
    assert.equal(mapProviderError(original), original)
  })
})
