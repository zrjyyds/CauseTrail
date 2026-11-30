import type { ProviderUsage } from '../types.js'

export type ResponsesUsageFormat = 'RESPONSES' | 'PROMPT_COMPLETION'
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const token = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** No price inference, no cache/reasoning double counting, no invented zero usage. */
export function parseResponsesUsage(raw: unknown, format: ResponsesUsageFormat = 'RESPONSES'): ProviderUsage | undefined {
  const value = record(raw)
  const input = value[format === 'RESPONSES' ? 'input_tokens' : 'prompt_tokens']
  const output = value[format === 'RESPONSES' ? 'output_tokens' : 'completion_tokens']
  const reportedTotal = value.total_tokens
  if (!token(input) || !token(output) || !Number.isSafeInteger(input + output)
    || (reportedTotal !== undefined && (!token(reportedTotal) || reportedTotal !== input + output))) return undefined
  const cached = record(value[format === 'RESPONSES' ? 'input_tokens_details' : 'prompt_tokens_details']).cached_tokens
    ?? value.cached_input_tokens
  const reasoning = record(value[format === 'RESPONSES' ? 'output_tokens_details' : 'completion_tokens_details']).reasoning_tokens
    ?? value.reasoning_tokens
  if ((cached !== undefined && (!token(cached) || cached > input))
    || (reasoning !== undefined && (!token(reasoning) || reasoning > output))) return undefined
  return { inputTokens: input, outputTokens: output, totalTokens: input + output, source: 'openai-responses',
    totalTokensSource: reportedTotal === undefined ? 'SUM_OF_REPORTED_COMPONENTS' : 'PROVIDER_REPORTED',
    ...(cached === undefined ? {} : { cachedInputTokens: cached as number }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning as number }) }
}

/** Usage is provider data: retain numeric structure, redact arbitrary strings. */
export function safeRawUsage(raw: unknown, depth = 0): unknown {
  if (depth > 6) return '[DEPTH_LIMIT]'
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : '[INVALID_NUMBER]'
  if (typeof raw === 'boolean') return raw
  if (Array.isArray(raw)) return raw.slice(0, 32).map(value => safeRawUsage(value, depth + 1))
  if (typeof raw !== 'object') return '[REDACTED]'
  return Object.fromEntries(Object.entries(raw).slice(0, 64).map(([key, value]) =>
    [/^[a-z][a-z0-9_]{0,63}$/.test(key) ? key : 'redacted_field', safeRawUsage(value, depth + 1)]))
}
