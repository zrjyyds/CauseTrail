import { randomUUID } from 'node:crypto'
import type { AgentStep, ModelAdapter, ProviderPhysicalAttempt, ProviderRequestTelemetry } from '../../types.js'
import { mapProviderError, ProviderError } from './provider-errors.js'
import { RuntimeInvocationDispatchError } from '../context/index.js'

/** Bounded, allowlisted transport facts. Response bodies and headers are never retained. */
export function observeProviderRequest(input: {
  logicalRequestId?: string
  credential: string
  stream: boolean
  fetchImpl: typeof fetch
  sleep?: (ms: number) => Promise<void>
  beforeAttempt?: () => void
  createAdapter: (fetchImpl: typeof fetch, sleep: (ms: number) => Promise<void>) => ModelAdapter
}): ModelAdapter {
  return {
    async next(messages, options) {
      const started = performance.now()
      const logicalId = input.logicalRequestId ?? `logical-${randomUUID()}`
      const attempts: ProviderPhysicalAttempt[] = []
      let retryAfter: number | undefined
      const telemetry = (): ProviderRequestTelemetry => Object.freeze({
        logical_request_id: logicalId,
        physical_attempts: Object.freeze(attempts.map(attempt => Object.freeze({ ...attempt }))),
        request_id: attempts.at(-1)?.request_id,
        latency_ms: Math.max(0, performance.now() - started),
        stream: input.stream,
      })
      const trackedFetch: typeof fetch = async (url, init) => {
        input.beforeAttempt?.()
        const index = attempts.length
        const attempt: ProviderPhysicalAttempt = {
          physical_attempt_id: `physical-${randomUUID()}`,
          attempt_number: index + 1,
          started_at: new Date().toISOString(),
          outcome: 'FAILED',
        }
        attempts.push(attempt)
        try {
          const response = await input.fetchImpl(url, { ...init, redirect: 'error' })
          const rawId = ['x-request-id', 'request-id', 'x-tt-logid', 'openai-request-id']
            .map(name => response.headers.get(name)).find(Boolean)
          const requestId = rawId && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(rawId)
            && !rawId.includes(input.credential) ? rawId : undefined
          retryAfter = undefined
          if (response.status === 429 || response.status === 503) {
            const value = response.headers.get('retry-after')
            if (value !== null) {
              const ms = /^\d+(\.\d+)?$/.test(value)
                ? Number(value) * 1000 : Date.parse(value) - Date.now()
              if (Number.isFinite(ms)) retryAfter = Math.min(5000, Math.max(0, ms))
            }
          }
          attempts[index] = { ...attempt, status: response.status, request_id: requestId,
            completed_at: new Date().toISOString(), outcome: response.ok ? 'SUCCEEDED' : 'FAILED' }
          return response
        } catch (error) {
          if (error instanceof RuntimeInvocationDispatchError) {
            attempts.pop()
            throw error
          }
          const code = error instanceof Error && error.name === 'AbortError' ? 'TIMEOUT_ERROR' : 'NETWORK_ERROR'
          attempts[index] = { ...attempt, completed_at: new Date().toISOString(), error_code: code }
          // Transport exception text may contain URLs, headers, or secrets.
          if (code === 'TIMEOUT_ERROR') throw new DOMException('Provider request timed out', 'AbortError')
          throw new TypeError('Provider network request failed')
        }
      }
      const trackedSleep = async (backoff: number) => {
        const delay = retryAfter ?? Math.min(5000, Math.max(0, backoff))
        const last = attempts.at(-1)
        if (last) attempts[attempts.length - 1] = { ...last, retry_delay_ms: delay }
        await (input.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(delay)
      }
      try {
        const step: AgentStep = await input.createAdapter(trackedFetch, trackedSleep).next(messages, options)
        const last = attempts.at(-1)
        if (last) attempts[attempts.length - 1] = { ...last, completed_at: new Date().toISOString() }
        const finish = step.diagnostics?.stopReason
        return { ...step, provider_telemetry: { ...telemetry(), ...(step.usage ? { usage: step.usage } : {}),
          tool_call_count: step.type === 'tool_calls' ? step.calls.length : 0,
          ...(finish && ['stop', 'tool_calls', 'length', 'content_filter', 'function_call'].includes(finish)
            ? { finish_reason: finish } : {}),
        } }
      } catch (error) {
        if (error instanceof RuntimeInvocationDispatchError) {
          if (attempts.length === 0) throw error
          // Failure to dispatch a retry cannot release earlier attempted work.
          throw new ProviderError('Provider retry was not dispatched after an earlier attempt', {
            classification: 'AMBIGUOUS_PROVIDER_FAILURE', telemetry: telemetry(),
          }, 'AMBIGUOUS_PROVIDER_FAILURE')
        }
        const mapped = mapProviderError(error)
        const last = attempts.at(-1)
        if (last) attempts[attempts.length - 1] = { ...last, outcome: 'FAILED',
          completed_at: new Date().toISOString(), error_code: mapped.code }
        if (mapped.classification === 'UNKNOWN') {
          throw new ProviderError('Provider request outcome is ambiguous', {
            classification: 'AMBIGUOUS_PROVIDER_FAILURE', telemetry: telemetry(),
          }, 'AMBIGUOUS_PROVIDER_FAILURE')
        }
        // Preserve the typed boundary, but never retain the untrusted cause/body.
        const safe = mapProviderError(Object.assign(new Error(`Provider request failed (${mapped.code})`), {
          status: mapped.status, provider_code: mapped.code,
          provider_telemetry: telemetry(),
        }))
        if (safe.classification === mapped.classification) throw safe
        throw new ProviderError(`Provider request failed (${mapped.code})`, {
          classification: mapped.classification, retryable: mapped.retryable,
          status: mapped.status, telemetry: telemetry(),
        }, mapped.code)
      }
    },
  }
}
