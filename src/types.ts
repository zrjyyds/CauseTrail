export type ProviderUsage = {
  cachedInputTokens?: number
  reasoningTokens?: number
  totalTokensSource?: 'PROVIDER_REPORTED' | 'SUM_OF_REPORTED_COMPONENTS'
  responsesRaw?: { input_tokens: number; output_tokens: number; total_tokens: number }
  inputTokens: number
  outputTokens: number
  totalTokens: number
  source: string
}

export type ProviderRequestIdentity = Readonly<{
  logical_request_id: string
}>

export type ProviderPhysicalAttempt = Readonly<{
  physical_attempt_id: string
  budget_reservation_id?: string
  attempt_number: number
  started_at: string
  completed_at?: string
  status?: number
  request_id?: string
  outcome: 'SUCCEEDED' | 'FAILED'
  error_code?: string
  retry_delay_ms?: number
}>

export type ProviderRequestTelemetry = Readonly<{
  logical_request_id: string
  physical_attempts: readonly ProviderPhysicalAttempt[]
  request_id?: string
  latency_ms?: number
  stream: boolean
  usage?: ProviderUsage
  tool_call_count?: number
  finish_reason?: string
}>

export type ProviderUsageMetadata = {
  providerUsage?: ProviderUsage
  usageStale?: boolean
  usageStaleReason?: string
}

export type ProviderThinkingBlock = {
  type: 'thinking' | 'redacted_thinking'
  [key: string]: unknown
}

export type MessageIdentity = {
  id?: string
}

export type ChatMessage =
  | ({ role: 'system'; content: string } & MessageIdentity)
  | ({ role: 'user'; content: string } & MessageIdentity)
  | ({ role: 'assistant_thinking'; blocks: ProviderThinkingBlock[] } & MessageIdentity)
  | ({ role: 'assistant'; content: string } & ProviderUsageMetadata & MessageIdentity)
  | ({ role: 'assistant_progress'; content: string } & ProviderUsageMetadata & MessageIdentity)
  | ({
      role: 'assistant_tool_call'
      toolUseId: string
      toolName: string
      input: unknown
    } & ProviderUsageMetadata & MessageIdentity)
  | ({
      role: 'tool_result'
      toolUseId: string
      toolName: string
      content: string
      isError: boolean
    } & MessageIdentity)
  | ({
      role: 'context_summary'
      content: string
      compressedCount: number
      timestamp: number
    } & MessageIdentity)
  | ({
      role: 'snip_boundary'
      content: string
      removedMessageIds: string[]
      removedCount: number
      tokensFreed: number
      timestamp: number
    } & MessageIdentity)

export type ToolCall = {
  id: string
  toolName: string
  input: unknown
}

export type StepDiagnostics = {
  stopReason?: string
  blockTypes?: string[]
  ignoredBlockTypes?: string[]
}

export type AgentStep =
  | {
      type: 'assistant'
      content: string
      kind?: 'final' | 'progress'
      thinkingBlocks?: ProviderThinkingBlock[]
      diagnostics?: StepDiagnostics
      usage?: ProviderUsage
      provider_telemetry?: ProviderRequestTelemetry
    }
  | {
      type: 'tool_calls'
      calls: ToolCall[]
      content?: string
      contentKind?: 'progress'
      thinkingBlocks?: ProviderThinkingBlock[]
      diagnostics?: StepDiagnostics
      usage?: ProviderUsage
      provider_telemetry?: ProviderRequestTelemetry
    }

export type ModelRequestOptions = {
  onTextDelta?: (delta: string) => void
}

export interface ModelAdapter {
  next(messages: ChatMessage[], options?: ModelRequestOptions): Promise<AgentStep>
}

export type CompressionResult = {
  messages: ChatMessage[]
  summary: Extract<ChatMessage, { role: 'context_summary' }>
  removedCount: number
  tokensBefore: number
  tokensAfter: number
}
