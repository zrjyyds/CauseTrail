import { dispatchPhysicalFetch, hasPhysicalAttemptBudget, PhysicalAttemptAdmissionError } from '../runtime/budget/physical-attempt-budget.js'
import type { ToolRegistry } from '../tool.js'
import type {
  AgentStep,
  ChatMessage,
  ModelAdapter,
  ModelRequestOptions,
  ProviderUsage,
  StepDiagnostics,
  ToolCall,
} from '../types.js'
import type { ResolvedRealAgentConfig, RealAgentProtocol } from './config.js'
import { readSseJsonEvents, SseStreamError } from './sse.js'
import { readResponsesStream, safeDisplay, type ResponsesProgress } from './responses-stream.js'
import { parseResponsesUsage } from './responses-usage.js'
import { InvalidToolCallError, ProviderError } from '../runtime/provider/provider-errors.js'

type FetchLike = typeof fetch

type AdapterOptions = {
  config: ResolvedRealAgentConfig
  tools: ToolRegistry
  fetchImpl?: FetchLike
  sleep?: (ms: number) => Promise<void>
  /** Opt-in Runtime Supervisor contract; legacy tool-capable adapters retain their behavior. */
  responsesTextOnly?: boolean
  omitNonStreamingResponsesOutputLimit?: boolean
  /** Strict completed output and allowlisted tool proposals for the controlled Runtime binding. */
  responsesControlledTools?: boolean
  responsesOutputValidator?: (value: unknown) => boolean
  onInternalTimeout?: () => void
  onResponsesProgress?: (event: ResponsesProgress) => void
  onResponsesValidated?: (response: unknown) => void
  onResponsesProtocolEvent?: (event: import('./responses-stream.js').ResponsesProtocolEvent) => void
}

type JsonObject = Record<string, unknown>

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

function providerEndpoint(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/$/, '')
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

function retryDelayMs(attempt: number): number {
  return Math.min(500 * Math.pow(2, attempt), 5000)
}

function shouldRetry(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600)
}

function parseAssistantText(content: string): {
  content: string
  kind?: 'final' | 'progress'
} {
  const trimmed = content.trim()
  const markers = [
    { prefix: '<final>', kind: 'final' as const },
    { prefix: '[FINAL]', kind: 'final' as const },
    { prefix: '<progress>', kind: 'progress' as const },
    { prefix: '[PROGRESS]', kind: 'progress' as const },
  ]
  for (const marker of markers) {
    if (trimmed.startsWith(marker.prefix)) {
      const raw = trimmed.slice(marker.prefix.length).trim()
      return {
        content: raw.replace(marker.kind === 'final' ? /<\/final>/gi : /<\/progress>/gi, '').trim(),
        kind: marker.kind,
      }
    }
  }
  return { content: trimmed }
}

function normalizeUsage(
  usage: unknown,
  source: string,
  fields: {
    input: string[]
    output: string[]
    total?: string[]
  },
): ProviderUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined
  const record = usage as Record<string, unknown>
  const sumFields = (names: string[]) =>
    names.reduce((sum, name) => sum + (typeof record[name] === 'number' ? record[name] : 0), 0)
  const inputTokens = sumFields(fields.input)
  const outputTokens = sumFields(fields.output)
  const explicitTotal = fields.total
    ?.map(name => record[name])
    .find((value): value is number => typeof value === 'number')
  const totalTokens = explicitTotal ?? inputTokens + outputTokens
  if (![inputTokens, outputTokens, totalTokens].every(value => Number.isSafeInteger(value) && value >= 0)) return undefined
  if (totalTokens <= 0) return undefined
  return { inputTokens, outputTokens, totalTokens, source }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  if (!text.trim()) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return { error: { message: text.trim() } }
  }
}

function extractProviderError(data: unknown, status: number): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>
    const error = record.error
    if (error && typeof error === 'object') {
      const message = (error as Record<string, unknown>).message
      if (typeof message === 'string' && message.trim()) return message.trim()
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message.trim()
    }
  }
  return `Model request failed: ${status}`
}

function providerHttpError(data: unknown, status: number): Error {
  const error = new Error(extractProviderError(data, status))
  Object.defineProperty(error, 'status', {
    value: status,
    enumerable: false,
    configurable: true,
  })
  return error
}

async function postJsonWithRetries(args: {
  url: string
  headers: Record<string, string>
  body: unknown
  timeoutMs: number
  maxRetries: number
  fetchImpl: FetchLike
  sleepImpl: (ms: number) => Promise<void>
  onInternalTimeout?: () => void
}): Promise<{ status: number; ok: boolean; data: unknown }> {
  let last: { status: number; ok: boolean; data: unknown } | null = null
  for (let attempt = 0; attempt <= args.maxRetries; attempt += 1) {
    if (attempt > 0 && !hasPhysicalAttemptBudget()) throw new PhysicalAttemptAdmissionError(
      'PHYSICAL_ATTEMPT_BUDGET_UNAVAILABLE')
    const controller = new AbortController()
    const timeout = setTimeout(() => {
      try { args.onInternalTimeout?.() } catch {}
      controller.abort()
    }, args.timeoutMs)
    try {
      const response = await dispatchPhysicalFetch(args.fetchImpl, args.url, {
        method: 'POST',
        headers: args.headers,
        body: JSON.stringify(args.body),
        signal: controller.signal,
      })
      const data = await readJson(response)
      last = { status: response.status, ok: response.ok, data }
      if (response.ok || !shouldRetry(response.status) || attempt >= args.maxRetries) {
        return last
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        last = { status: 0, ok: false, data: { error: { message: 'Model request timed out' } } }
        // No definitive acceptance signal: do not replay an ambiguous timeout.
        return last
      } else {
        throw error instanceof Error ? error : new Error(String(error))
      }
    } finally {
      clearTimeout(timeout)
    }
    await args.sleepImpl(retryDelayMs(attempt))
  }
  return last ?? { status: 0, ok: false, data: { error: { message: 'Model request failed' } } }
}

function toolDefinitions(tools: ToolRegistry): JsonObject[] {
  return tools.list().map(tool => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }))
}

function openAiToolDefinitions(tools: ToolRegistry): JsonObject[] {
  return tools.list().map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }))
}

function openAiResponsesToolDefinitions(tools: ToolRegistry): JsonObject[] {
  return tools.list().map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }))
}

function jsonArguments(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? {})
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? {}
  try {
    return JSON.parse(value) as unknown
  } catch {
    return value
  }
}

function assistantStepFromParts(args: {
  textParts: string[]
  toolCalls: ToolCall[]
  diagnostics: StepDiagnostics
  usage?: ProviderUsage
}): AgentStep {
  const parsed = parseAssistantText(args.textParts.join('\n').trim())
  if (args.toolCalls.length > 0) {
    return {
      type: 'tool_calls',
      calls: args.toolCalls,
      content: parsed.content || undefined,
      contentKind: parsed.kind === 'progress' ? 'progress' : undefined,
      diagnostics: args.diagnostics,
      usage: args.usage,
    }
  }
  return {
    type: 'assistant',
    content: parsed.content,
    kind: parsed.kind,
    diagnostics: args.diagnostics,
    usage: args.usage,
  }
}

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
  | JsonObject

function pushAnthropicMessage(
  messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>,
  role: 'user' | 'assistant',
  block: AnthropicBlock,
): void {
  const last = messages.at(-1)
  if (last?.role === role) {
    last.content.push(block)
  } else {
    messages.push({ role, content: [block] })
  }
}

function toAnthropicPayload(messages: ChatMessage[]): {
  system: string
  messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>
} {
  const system = messages
    .filter(message => message.role === 'system')
    .map(message => message.content)
    .join('\n\n')
  const converted: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = []
  for (const message of messages) {
    if (message.role === 'system') continue
    if (message.role === 'user') pushAnthropicMessage(converted, 'user', { type: 'text', text: message.content })
    else if (message.role === 'assistant' || message.role === 'assistant_progress') pushAnthropicMessage(converted, 'assistant', { type: 'text', text: message.content })
    else if (message.role === 'assistant_tool_call') pushAnthropicMessage(converted, 'assistant', { type: 'tool_use', id: message.toolUseId, name: message.toolName, input: message.input })
    else if (message.role === 'tool_result') pushAnthropicMessage(converted, 'user', { type: 'tool_result', tool_use_id: message.toolUseId, content: message.content, is_error: message.isError })
    else if (message.role === 'context_summary') pushAnthropicMessage(converted, 'user', { type: 'text', text: `[Context Summary]\n${message.content}` })
  }
  return { system, messages: converted }
}

export class AnthropicMessagesRealAdapter implements ModelAdapter {
  private readonly fetchImpl: FetchLike
  private readonly sleepImpl: (ms: number) => Promise<void>

  constructor(private readonly options: AdapterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleepImpl = options.sleep ?? sleep
  }

  async next(messages: ChatMessage[]): Promise<AgentStep> {
    const payload = toAnthropicPayload(messages)
    const response = await postJsonWithRetries({
      url: `${this.options.config.baseUrl.replace(/\/$/, '')}/v1/messages`,
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': this.options.config.apiKey,
      },
      body: {
        model: this.options.config.model,
        system: payload.system,
        messages: payload.messages,
        tools: toolDefinitions(this.options.tools),
        max_tokens: this.options.config.maxOutputTokens,
      },
      timeoutMs: this.options.config.requestTimeoutMs,
      onInternalTimeout: this.options.onInternalTimeout,
      maxRetries: this.options.config.maxRetries,
      fetchImpl: this.fetchImpl,
      sleepImpl: this.sleepImpl,
    })
    if (!response.ok) throw providerHttpError(response.data, response.status)
    const data = response.data as { content?: AnthropicBlock[]; stop_reason?: string; usage?: unknown }
    const textParts: string[] = []
    const toolCalls: ToolCall[] = []
    const blockTypes: string[] = []
    const ignoredBlockTypes = new Set<string>()
    for (const block of data.content ?? []) {
      const type = typeof block.type === 'string' ? block.type : 'unknown'
      blockTypes.push(type)
      if (block.type === 'text' && typeof (block as { text?: unknown }).text === 'string') {
        textParts.push((block as { text: string }).text)
      } else if (block.type === 'tool_use') {
        const typed = block as { id?: unknown; name?: unknown; input?: unknown }
        if (typeof typed.id === 'string' && typeof typed.name === 'string') {
          toolCalls.push({ id: typed.id, toolName: typed.name, input: typed.input })
        } else {
          ignoredBlockTypes.add(type)
        }
      } else {
        ignoredBlockTypes.add(type)
      }
    }
    return assistantStepFromParts({
      textParts,
      toolCalls,
      diagnostics: { stopReason: data.stop_reason, blockTypes, ignoredBlockTypes: [...ignoredBlockTypes] },
      usage: normalizeUsage(data.usage, 'anthropic', {
        input: ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'],
        output: ['output_tokens'],
      }),
    })
  }
}

function toOpenAiChatMessages(messages: ChatMessage[]): JsonObject[] {
  const converted: JsonObject[] = []
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'user') {
      converted.push({ role: message.role, content: message.content })
    } else if (message.role === 'assistant' || message.role === 'assistant_progress') {
      converted.push({ role: 'assistant', content: message.content })
    } else if (message.role === 'assistant_tool_call') {
      converted.push({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: message.toolUseId,
          type: 'function',
          function: { name: message.toolName, arguments: jsonArguments(message.input) },
        }],
      })
    } else if (message.role === 'tool_result') {
      converted.push({
        role: 'tool',
        tool_call_id: message.toolUseId,
        content: message.content,
      })
    } else if (message.role === 'context_summary') {
      converted.push({ role: 'user', content: `[Context Summary]\n${message.content}` })
    }
  }
  return converted
}

function openAiGenerationOptions(config: ResolvedRealAgentConfig): JsonObject {
  return {
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(config.responseFormat === undefined ? {} : { response_format: config.responseFormat }),
  }
}

export class OpenAIChatCompletionsRealAdapter implements ModelAdapter {
  private readonly fetchImpl: FetchLike
  private readonly sleepImpl: (ms: number) => Promise<void>

  constructor(private readonly options: AdapterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleepImpl = options.sleep ?? sleep
  }

  async next(messages: ChatMessage[], options?: ModelRequestOptions): Promise<AgentStep> {
    if (this.options.config.stream) return this.nextStream(messages, options)

    const response = await postJsonWithRetries({
      url: providerEndpoint(
        this.options.config.baseUrl,
        this.options.config.chatCompletionsPath ?? '/v1/chat/completions',
      ),
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${this.options.config.apiKey}`,
      },
      body: {
        model: this.options.config.model,
        messages: toOpenAiChatMessages(messages),
        tools: openAiToolDefinitions(this.options.tools),
        [this.options.config.chatOutputLimitParameter ?? 'max_tokens']: this.options.config.maxOutputTokens,
        ...openAiGenerationOptions(this.options.config),
      },
      timeoutMs: this.options.config.requestTimeoutMs,
      onInternalTimeout: this.options.onInternalTimeout,
      maxRetries: this.options.config.maxRetries,
      fetchImpl: this.fetchImpl,
      sleepImpl: this.sleepImpl,
    })
    if (!response.ok) throw providerHttpError(response.data, response.status)
    const data = response.data as { choices?: Array<{ finish_reason?: string; message?: JsonObject }>; usage?: unknown }
    if (!data || typeof data !== 'object') throw new SseStreamError('Invalid chat completion response', 'MALFORMED_STREAM')
    const choice = data.choices?.[0]
    if (!choice?.message) throw new SseStreamError('Missing chat completion message', 'MALFORMED_STREAM')
    const message = choice.message
    const text = typeof message.content === 'string' ? message.content : ''
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.flatMap(call => {
          if (!call || typeof call !== 'object') throw new SseStreamError('Invalid tool call', 'INVALID_TOOL_CALL')
          const record = call as JsonObject
          const fn = record.function as JsonObject | undefined
          if (typeof record.id !== 'string' || !record.id || typeof fn?.name !== 'string' || !fn.name) {
            throw new SseStreamError('Invalid tool call identity', 'INVALID_TOOL_CALL')
          }
          return [{
            id: record.id,
            toolName: fn.name,
            input: parseStreamToolArguments(typeof fn.arguments === 'string' ? fn.arguments : '', fn.name),
          }]
        })
      : []
    return assistantStepFromParts({
      textParts: [text],
      toolCalls,
      diagnostics: { stopReason: choice?.finish_reason },
      usage: normalizeUsage(data.usage, 'openai-chat-completions', {
        input: ['prompt_tokens'],
        output: ['completion_tokens'],
        total: ['total_tokens'],
      }),
    })
  }

  private async nextStream(messages: ChatMessage[], options?: ModelRequestOptions): Promise<AgentStep> {
    const body: JsonObject = {
      model: this.options.config.model,
      messages: toOpenAiChatMessages(messages),
      tools: openAiToolDefinitions(this.options.tools),
      [this.options.config.chatOutputLimitParameter ?? 'max_tokens']: this.options.config.maxOutputTokens,
      stream: true,
      ...openAiGenerationOptions(this.options.config),
    }
    if (this.options.config.streamIncludeUsage) {
      body.stream_options = { include_usage: true }
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), this.options.config.requestTimeoutMs)
    try {
      const response = await this.fetchImpl(providerEndpoint(
        this.options.config.baseUrl,
        this.options.config.chatCompletionsPath ?? '/v1/chat/completions',
      ), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${this.options.config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const events = await readSseJsonEvents(response, {
        onEvent: event => emitOpenAiChatTextDelta(event.data, options?.onTextDelta),
      })
      return openAiChatStepFromStreamEvents(events, this.options.config.streamToolCallIdPrefix)
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new SseStreamError(controller.signal.aborted ? 'SSE stream request timeout' : 'SSE stream cancelled',
          controller.signal.aborted ? 'TIMEOUT_ERROR' : 'STREAM_INTERRUPTED')
      }
      throw error instanceof Error ? error : new Error(String(error))
    } finally {
      clearTimeout(timeout)
    }
  }
}

type StreamToolCallAccumulator = {
  id: string
  type?: string
  name: string
  arguments: string
}

function parseStreamToolArguments(value: string, toolName: string): unknown {
  if (!value.trim()) throw new SseStreamError(`Invalid streamed tool arguments for ${toolName || 'unknown tool'}: empty JSON`, 'INVALID_TOOL_CALL')
  try {
    const parsed: unknown = JSON.parse(value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Tool arguments must be an object')
    return parsed
  } catch {
    throw new SseStreamError(`Invalid streamed tool arguments JSON for ${toolName || 'unknown tool'}`, 'INVALID_TOOL_CALL')
  }
}

function normalizeStreamToolCallId(id: string, index: number, prefix?: string): string {
  const fallback = id || `stream-tool-${index}`
  if (!prefix) return fallback
  const loosePrefix = prefix.endsWith('_') ? prefix.slice(0, -1) : prefix
  return fallback.startsWith(prefix) || fallback.startsWith(loosePrefix) ? fallback : `${prefix}${fallback}`
}

function emitOpenAiChatTextDelta(data: unknown, onTextDelta?: (delta: string) => void): void {
  if (!onTextDelta || !data || typeof data !== 'object') return
  const choices = (data as { choices?: unknown }).choices
  if (!Array.isArray(choices)) return
  for (const choice of choices) {
    if (!choice || typeof choice !== 'object') continue
    const delta = (choice as { delta?: unknown }).delta
    if (!delta || typeof delta !== 'object') continue
    const content = (delta as { content?: unknown }).content
    if (typeof content === 'string' && content.length > 0) {
      onTextDelta(content)
    }
  }
}

function openAiChatStepFromStreamEvents(events: Array<{ data: unknown }>, toolCallIdPrefix?: string): AgentStep {
  const textParts: string[] = []
  const blockTypes: string[] = []
  const toolCalls = new Map<number, StreamToolCallAccumulator>()
  let stopReason: string | undefined
  let usage: ProviderUsage | undefined

  for (const event of events) {
    const data = event.data
    if (!data || typeof data !== 'object') continue
    usage = normalizeUsage((data as { usage?: unknown }).usage, 'openai-chat-completions-stream', {
      input: ['prompt_tokens'],
      output: ['completion_tokens'],
      total: ['total_tokens'],
    }) ?? usage
    const choices = (data as { choices?: unknown }).choices
    if (!Array.isArray(choices)) continue
    for (const choice of choices) {
      if (!choice || typeof choice !== 'object') continue
      const finishReason = (choice as { finish_reason?: unknown }).finish_reason
      if (typeof finishReason === 'string') stopReason = finishReason
      const delta = (choice as { delta?: unknown }).delta
      if (!delta || typeof delta !== 'object') continue

      const content = (delta as { content?: unknown }).content
      if (typeof content === 'string') {
        blockTypes.push('delta_content')
        if (content.length > 0) textParts.push(content)
      }

      const deltaToolCalls = (delta as { tool_calls?: unknown }).tool_calls
      if (Array.isArray(deltaToolCalls)) {
        blockTypes.push('delta_tool_calls')
        for (const fallback of deltaToolCalls.keys()) {
          const toolDelta = deltaToolCalls[fallback]
          if (!toolDelta || typeof toolDelta !== 'object') continue
          const index = typeof (toolDelta as { index?: unknown }).index === 'number'
            ? (toolDelta as { index: number }).index
            : fallback
          const current = toolCalls.get(index) ?? { id: '', name: '', arguments: '' }
          const id = (toolDelta as { id?: unknown }).id
          if (typeof id === 'string') current.id += id
          const type = (toolDelta as { type?: unknown }).type
          if (typeof type === 'string') current.type = type
          const fn = (toolDelta as { function?: unknown }).function
          if (fn && typeof fn === 'object') {
            const name = (fn as { name?: unknown }).name
            if (typeof name === 'string') current.name += name
            const args = (fn as { arguments?: unknown }).arguments
            if (typeof args === 'string') current.arguments += args
          }
          toolCalls.set(index, current)
        }
      }
    }
  }

  if (!stopReason) throw new SseStreamError('SSE stream missing terminal finish reason', 'STREAM_INTERRUPTED')
  const calls = [...toolCalls.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, call], index) => {
      const toolName = call.name
      return {
        id: normalizeStreamToolCallId(call.id, index, toolCallIdPrefix),
        toolName,
        input: parseStreamToolArguments(call.arguments, toolName),
      }
    })

  return assistantStepFromParts({
    textParts: textParts.length > 0 ? [textParts.join('')] : [],
    toolCalls: calls,
    diagnostics: { stopReason, blockTypes },
    usage,
  })
}

function toOpenAiResponsesInput(messages: ChatMessage[]): JsonObject[] {
  const input: JsonObject[] = []
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'user') {
      input.push({ role: message.role, content: message.content })
    } else if (message.role === 'assistant' || message.role === 'assistant_progress') {
      input.push({ role: 'assistant', content: [{ type: 'output_text', text: message.content }] })
    } else if (message.role === 'assistant_tool_call') {
      input.push({
        type: 'function_call',
        call_id: message.toolUseId,
        name: message.toolName,
        arguments: jsonArguments(message.input),
      })
    } else if (message.role === 'tool_result') {
      input.push({
        type: 'function_call_output',
        call_id: message.toolUseId,
        output: message.content,
      })
    } else if (message.role === 'context_summary') {
      input.push({ role: 'user', content: `[Context Summary]\n${message.content}` })
    }
  }
  return input
}

function responsesEndpoint(baseUrl: string): string {
  const url = new URL(baseUrl)
  const basePath = url.pathname.replace(/\/+$/, '')
  // Preserve legacy prefixed roots while accepting an already versioned base.
  url.pathname = `${basePath}${basePath.endsWith('/v1') ? '' : '/v1'}/responses`
  return url.toString()
}

function responsesContractError(code: string): never {
  throw new ProviderError('Responses output did not satisfy the configured contract', {
    classification: 'INVALID_REQUEST', retryable: false,
  }, code)
}

function validateResponsesText(data: unknown): string {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return responsesContractError('RESPONSES_MALFORMED_RESPONSE')
  }
  const record = data as JsonObject
  if (record.status === 'incomplete') return responsesContractError('RESPONSES_INCOMPLETE')
  if (record.status === 'failed') return responsesContractError('RESPONSES_FAILED')
  if (record.status !== 'completed' || record.error != null || record.incomplete_details != null) {
    return responsesContractError('RESPONSES_NOT_COMPLETED')
  }
  if (!Array.isArray(record.output)) return responsesContractError('RESPONSES_MALFORMED_RESPONSE')
  const text: string[] = []
  for (const item of record.output) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return responsesContractError('RESPONSES_MALFORMED_RESPONSE')
    }
    const value = item as JsonObject
    if (value.type === 'function_call') throw new InvalidToolCallError('Supervisor Responses tools are disabled')
    if (value.type === 'reasoning') continue
    if (value.type !== 'message' || !Array.isArray(value.content)
      || (value.role !== undefined && value.role !== 'assistant')
      || (value.status !== undefined && value.status !== 'completed')) {
      return responsesContractError('RESPONSES_MALFORMED_RESPONSE')
    }
    for (const part of value.content) {
      if (!part || typeof part !== 'object' || Array.isArray(part)
        || (part as JsonObject).type !== 'output_text' || typeof (part as JsonObject).text !== 'string') {
        return responsesContractError('RESPONSES_MALFORMED_RESPONSE')
      }
      text.push((part as { text: string }).text)
    }
  }
  const content = text.join('')
  if (!content.trim()) return responsesContractError('RESPONSES_EMPTY_RESPONSE')
  return content
}

function completeResponsesUsage(usage: unknown): ProviderUsage | undefined {
  const parsed = parseResponsesUsage(usage)
  if (!parsed) return undefined
  // Keep the legacy AgentStep shape; the Run journal records the total's source.
  const { totalTokensSource: _totalSource, ...counts } = parsed
  return counts
}

function validateControlledResponses(data: unknown, tools: ToolRegistry): void {
  if (!data || typeof data !== 'object' || Array.isArray(data)) responsesContractError('RESPONSES_MALFORMED_RESPONSE')
  const record = data as JsonObject
  if (record.status !== 'completed' || record.error != null || record.incomplete_details != null) {
    responsesContractError('RESPONSES_NOT_COMPLETED')
  }
  if (!Array.isArray(record.output)) responsesContractError('RESPONSES_MALFORMED_RESPONSE')
  const names = new Set(tools.list().map(tool => tool.name))
  const callIds = new Set<string>()
  let content = false
  for (const item of record.output as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) responsesContractError('RESPONSES_MALFORMED_RESPONSE')
    const value = item as JsonObject
    if (value.type === 'reasoning') continue
    if (value.type === 'function_call') {
      if (typeof value.call_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value.call_id)
        || callIds.has(value.call_id) || typeof value.name !== 'string' || !names.has(value.name)
        || typeof value.arguments !== 'string' || (value.status !== undefined && value.status !== 'completed')) {
        throw new InvalidToolCallError('Controlled Responses returned an invalid or unavailable tool proposal')
      }
      let parsed: unknown
      try { parsed = JSON.parse(value.arguments) } catch { throw new InvalidToolCallError('Controlled Responses tool arguments must be JSON') }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new InvalidToolCallError('Controlled Responses tool arguments must be an object')
      callIds.add(value.call_id)
      content = true
      continue
    }
    if (value.type !== 'message' || !Array.isArray(value.content)
      || (value.role !== undefined && value.role !== 'assistant')
      || (value.status !== undefined && value.status !== 'completed')) responsesContractError('RESPONSES_MALFORMED_RESPONSE')
    for (const part of value.content as unknown[]) {
      if (!part || typeof part !== 'object' || Array.isArray(part)
        || (part as JsonObject).type !== 'output_text' || typeof (part as JsonObject).text !== 'string') {
        responsesContractError('RESPONSES_MALFORMED_RESPONSE')
      }
      if (((part as JsonObject).text as string).trim()) content = true
    }
  }
  if (!content) responsesContractError('RESPONSES_EMPTY_RESPONSE')
}

export class OpenAIResponsesRealAdapter implements ModelAdapter {
  private readonly fetchImpl: FetchLike
  private readonly sleepImpl: (ms: number) => Promise<void>

  constructor(private readonly options: AdapterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleepImpl = options.sleep ?? sleep
  }

  private async streamed(messages: ChatMessage[], options?: ModelRequestOptions) {
    const config = this.options.config
    if (config.maxRetries !== 0) throw new SseStreamError('Streaming requires zero retries', 'STREAM_RETRY_FORBIDDEN')
    const controller = new AbortController()
    const notify = (event: ResponsesProgress) => { try { this.options.onResponsesProgress?.(event) } catch {} }
    const displays = new Map<string, ReturnType<typeof safeDisplay>>()
    const timer = setTimeout(() => { try { this.options.onInternalTimeout?.() } catch {}; controller.abort() }, config.requestTimeoutMs)
    notify({ phase: 'started' })
    try {
      const result = await dispatchPhysicalFetch(this.fetchImpl, responsesEndpoint(config.baseUrl), {
        method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({ model: config.model, input: toOpenAiResponsesInput(messages), tools: openAiResponsesToolDefinitions(this.options.tools),
          stream: true, max_output_tokens: config.maxOutputTokens }), signal: controller.signal,
      })
      const data = await readResponsesStream(result, { model: config.model, signal: controller.signal,
        onProtocolEvent: this.options.onResponsesProtocolEvent, onDelta: (text, outputIndex, contentIndex) => {
        const key = `${outputIndex}:${contentIndex}`
        let display = displays.get(key)
        if (!display) {
          display = safeDisplay(config.apiKey, safeText => {
            try { options?.onTextDelta?.(safeText) } catch {}
            notify({ phase: 'delta', text: safeText, outputIndex, contentIndex })
          })
          displays.set(key, display)
        }
        notify({ phase: 'delta', receivedChars: text.length, outputIndex, contentIndex }); display.push(text)
      } })
      this.options.onResponsesValidated?.(structuredClone(data))
      for (const display of displays.values()) display.finish()
      return { ok: true, status: result.status, data }
    } catch (error) {
      const code = controller.signal.aborted ? 'STREAM_TIMEOUT' : error instanceof Error && error.name === 'AbortError' ? 'STREAM_ABORTED'
        : error instanceof SseStreamError ? error.provider_code : 'STREAM_TRANSPORT_FAILED'
      notify({ phase: 'failed', code })
      throw new ProviderError(code, { classification: controller.signal.aborted ? 'TIMEOUT'
        : error instanceof SseStreamError ? 'MALFORMED_STREAM' : 'AMBIGUOUS_PROVIDER_FAILURE', retryable: false,
        ...(error instanceof SseStreamError ? { status: error.status } : {}) }, code)
    } finally { clearTimeout(timer) }
  }

  async next(messages: ChatMessage[], options?: ModelRequestOptions): Promise<AgentStep> {
    const response = this.options.config.stream ? await this.streamed(messages, options) : await postJsonWithRetries({
      url: responsesEndpoint(this.options.config.baseUrl),
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${this.options.config.apiKey}`,
      },
      body: {
        model: this.options.config.model,
        input: toOpenAiResponsesInput(messages),
        tools: openAiResponsesToolDefinitions(this.options.tools),
        stream: false,
        ...(this.options.omitNonStreamingResponsesOutputLimit ? {} : { max_output_tokens: this.options.config.maxOutputTokens }),
      },
      timeoutMs: this.options.config.requestTimeoutMs,
      onInternalTimeout: this.options.onInternalTimeout,
      maxRetries: this.options.config.maxRetries,
      fetchImpl: this.fetchImpl,
      sleepImpl: this.sleepImpl,
    })
    if (!response.ok) throw providerHttpError(response.data, response.status)
    if (this.options.responsesControlledTools) validateControlledResponses(response.data, this.options.tools)
    if (this.options.responsesTextOnly) {
      const text = validateResponsesText(response.data)
      if (this.options.responsesOutputValidator) {
        let valid = false
        try { valid = this.options.responsesOutputValidator(JSON.parse(text)) } catch { /* Fail closed without retaining response text. */ }
        if (!valid) return responsesContractError('RESPONSES_SCHEMA_INVALID')
      }
      // Completed Supervisor text is data, never an Agent Loop progress directive.
      // Preserve exactly the text that was locally validated, including split JSON strings.
      const usage = completeResponsesUsage((response.data as JsonObject).usage)
      return {
        type: 'assistant', content: text, kind: 'final',
        diagnostics: { stopReason: 'completed' },
        usage: usage && {
          ...usage,
          ...(this.options.config.stream ? { responsesRaw: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, total_tokens: usage.totalTokens } } : {}),
        },
      }
    }
    const data = response.data as { output?: JsonObject[]; status?: string; usage?: unknown }
    const textParts: string[] = []
    const toolCalls: ToolCall[] = []
    const blockTypes: string[] = []
    for (const item of data.output ?? []) {
      const type = typeof item.type === 'string' ? item.type : 'unknown'
      blockTypes.push(type)
      if (type === 'message' && Array.isArray(item.content)) {
        for (const content of item.content) {
          if (
            content &&
            typeof content === 'object' &&
            (content as JsonObject).type === 'output_text' &&
            typeof (content as JsonObject).text === 'string'
          ) {
            textParts.push((content as { text: string }).text)
          }
        }
      } else if (type === 'function_call') {
        if (typeof item.call_id === 'string' && typeof item.name === 'string') {
          toolCalls.push({
            id: item.call_id,
            toolName: item.name,
            input: parseArguments(item.arguments),
          })
        }
      }
    }
    return assistantStepFromParts({
      textParts,
      toolCalls,
      diagnostics: { stopReason: data.status, blockTypes },
      usage: normalizeUsage(data.usage, 'openai-responses', {
        input: ['input_tokens'],
        output: ['output_tokens'],
        total: ['total_tokens'],
      }),
    })
  }
}

export function createRealAgentAdapter(args: AdapterOptions): ModelAdapter {
  const protocol = args.config.protocol
  if (protocol === 'anthropic-messages' || protocol === 'auto') {
    return new AnthropicMessagesRealAdapter(args)
  }
  if (protocol === 'openai-responses') {
    return new OpenAIResponsesRealAdapter(args)
  }
  if (protocol === 'openai-chat-completions') {
    return new OpenAIChatCompletionsRealAdapter(args)
  }
  const unreachable: never = protocol
  throw new Error(`Unknown real agent provider protocol: ${unreachable}`)
}

export function realAgentProtocolLabel(protocol: RealAgentProtocol): string {
  return protocol === 'auto' ? 'auto (Anthropic Messages default)' : protocol
}
