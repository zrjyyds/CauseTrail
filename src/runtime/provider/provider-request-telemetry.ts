import { dispatchPhysicalFetch, hasPhysicalAttemptBudget, markBudgetedPhysicalFetch, PhysicalAttemptAdmissionError } from '../budget/physical-attempt-budget.js'
import { randomUUID } from 'node:crypto'
import type { AgentStep, ModelAdapter, ProviderPhysicalAttempt, ProviderRequestTelemetry } from '../../types.js'
import { mapProviderError, ProviderError } from './provider-errors.js'
import { RuntimeInvocationDispatchError, assertRuntimeExecutionDispatch } from '../context/index.js'

/** Bounded, allowlisted transport facts. Response bodies and headers are never retained. */
export function observeProviderRequest(input: {
  logicalRequestId?: string
  credential: string
  stream: boolean
  fetchImpl: typeof fetch
  sleep?: (ms: number) => Promise<void>
  beforeAttempt?: () => void
  onPreDispatchFailure?: (error: unknown) => void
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
        // Async-only optional runner hooks are not a physical budget authority.
        if (attempts.length && !hasPhysicalAttemptBudget()) throw new PhysicalAttemptAdmissionError('PHYSICAL_ATTEMPT_BUDGET_UNAVAILABLE')
        assertRuntimeExecutionDispatch()
        const index = attempts.length
        let attempt: ProviderPhysicalAttempt = {
          physical_attempt_id: `physical-${randomUUID()}`,
          attempt_number: index + 1,
          started_at: new Date().toISOString(),
          outcome: 'FAILED',
        }
        let began = false
        try {
          const response = await dispatchPhysicalFetch(input.fetchImpl, url, { ...init, redirect: 'error' }, reservationId => {
            input.beforeAttempt?.()
            assertRuntimeExecutionDispatch()
            attempt = { ...attempt, started_at: new Date().toISOString(), ...(reservationId ? { budget_reservation_id: reservationId } : {}) }
            attempts.push(attempt); began = true
          })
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
            if (began) attempts.pop()
            throw error
          }
          if (!began || error instanceof PhysicalAttemptAdmissionError) throw error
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
        const step: AgentStep = await input.createAdapter(markBudgetedPhysicalFetch(trackedFetch), trackedSleep).next(messages, options)
        const last = attempts.at(-1)
        if (last) attempts[attempts.length - 1] = { ...last, completed_at: new Date().toISOString() }
        const finish = step.diagnostics?.stopReason
        return { ...step, provider_telemetry: { ...telemetry(), ...(step.usage ? { usage: step.usage } : {}),
          tool_call_count: step.type === 'tool_calls' ? step.calls.length : 0,
          ...(finish && ['stop', 'tool_calls', 'length', 'content_filter', 'function_call', 'completed'].includes(finish)
            ? { finish_reason: finish } : {}),
        } }
      } catch (error) {
        if (attempts.length === 0) { try { input.onPreDispatchFailure?.(error) } catch {} }
        if (error instanceof PhysicalAttemptAdmissionError) throw new ProviderError(error.code, {
          classification: attempts.length ? 'AMBIGUOUS_PROVIDER_FAILURE' : 'INVALID_REQUEST', status: attempts.at(-1)?.status, telemetry: telemetry(),
        }, error.code)
        if (error instanceof RuntimeInvocationDispatchError) {
          if (attempts.length === 0) throw error
          // Failure to dispatch a retry cannot release earlier attempted work.
          const code = /^APPROVAL_|^AUTHORIZATION_/.test(error.message) ? 'PHYSICAL_ATTEMPT_AUTHORIZATION_REVOKED'
            : error.message.includes('ExecutionDomain is CANCELLED') ? 'PHYSICAL_ATTEMPT_DOMAIN_CANCELLED'
              : error.message.includes('ExecutionDomain is BLOCKED') ? 'PHYSICAL_ATTEMPT_DOMAIN_BLOCKED' : 'PHYSICAL_ATTEMPT_DISPATCH_REJECTED'
          throw new ProviderError('Provider retry was not dispatched after an earlier attempt', {
            classification: 'AMBIGUOUS_PROVIDER_FAILURE', status: attempts.at(-1)?.status, telemetry: telemetry(),
          }, code)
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
