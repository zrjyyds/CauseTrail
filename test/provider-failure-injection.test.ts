import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { resolveRealE2EConfig, type RealE2EConfig, type RealE2EScenario } from '../src/real-agent/e2e-config.js'
import { runRealProviderScenario, type RealE2ETransport } from '../src/real-agent/e2e-runner.js'
import { injectedChatResponse, injectedSseResponse } from '../src/real-agent/e2e-fixtures.js'

const secret = 'MINICODE_TEST_SECRET_SENTINEL'
async function execute(transport: RealE2ETransport, scenario: RealE2EScenario = 'RP01', overrides: Partial<RealE2EConfig> = {}) {
  const outputRoot = await mkdtemp(path.join(tmpdir(), 'minicode-rp-failure-'))
  try {
    const result = await runRealProviderScenario({ config: { ...resolveRealE2EConfig(['--offline']), ...overrides }, scenario, outputRoot, transport })
    const traceText = await readFile(result.trace_refs[0], 'utf8')
    const budgetText = await readFile(result.trace_refs[1], 'utf8')
    assert.ok(!`${JSON.stringify(result)}${traceText}${budgetText}`.includes(secret))
    return { result, events: traceText.split('\n').filter(Boolean).map(s => JSON.parse(s)), ledger: JSON.parse(budgetText) }
  } finally { await rm(outputRoot, { recursive: true, force: true }) }
}
function failure(status: number, retryAfter?: string) {
  return new Response(JSON.stringify({ error: { message: `Bearer ${secret}`, code: secret } }), {
    status, headers: { 'content-type': 'application/json', 'x-request-id': secret,
      ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }) },
  })
}

describe('Injected Provider failure matrix (no real network)', () => {
  it('enforces physical cap inside retries before the second HTTP dispatch', async () => {
    let n = 0
    const { result, ledger } = await execute({ fetchImpl: async () => { n++; return failure(429) }, sleep: async () => {} },
      'RP01', { maxRetries: 2, maxPhysicalRequests: 1 })
    assert.equal(n, 1)
    assert.equal(result.classification, 'AGENT_LOOP_LIMIT_REACHED')
    assert.equal(result.physical_attempt_count, 1)
    assert.equal(ledger.consumed.provider_attempts, 1)
    assert.equal(ledger.reservations.find((r: any) => r.operation.kind === 'MODEL_REQUEST').state, 'COMMITTED')
  })
  for (const status of [401, 403, 400, 404]) it(`maps HTTP ${status} without retry or secret retention`, async () => {
    let n = 0
    const { result, ledger, events } = await execute({ fetchImpl: async () => { n++; return failure(status) } }, 'RP01', { maxRetries: 2 })
    assert.equal(n, 1)
    assert.equal(result.classification, status === 401 || status === 403 ? 'PROVIDER_AUTH_FAILURE' : 'PRECONDITION_FAILED')
    assert.equal(result.request_ids.length, 0)
    const model = events.find(e => e.event_type === 'MODEL_RESPONDED')
    assert.equal(model.status, 'FAILED')
    assert.equal(model.provider_metadata.physical_attempts[0].status, status)
    const reservation = ledger.reservations.find((r: any) => r.operation.kind === 'MODEL_REQUEST')
    assert.equal(reservation.state, 'COMMITTED')
    assert.equal(reservation.accounting_quality, 'ESTIMATED')
  })

  for (const status of [429, 500, 502, 503]) it(`bounds HTTP ${status} retries and records physical attempts`, async () => {
    let n = 0
    const delays: number[] = []
    const { result, ledger, events } = await execute({ fetchImpl: async () => {
      n++; return failure(status, '999')
    }, sleep: async ms => { delays.push(ms) } }, 'RP01', { maxRetries: 1 })
    assert.equal(n, 2)
    assert.equal(result.classification, status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_SERVER_ERROR')
    assert.equal(result.logical_request_count, 1)
    assert.equal(result.physical_attempt_count, 2)
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.deepEqual(delays, [status === 429 || status === 503 ? 5000 : 500])
    const attempts = events.find(e => e.event_type === 'MODEL_RESPONDED').provider_metadata.physical_attempts
    assert.deepEqual(attempts.map((a: any) => a.attempt_number), [1, 2])
    assert.equal(new Set(attempts.map((a: any) => a.physical_attempt_id)).size, 2)
  })

  it('recovers from injected 429 with one logical request, two attempts, actual final-response usage', async () => {
    let n = 0
    const delays: number[] = []
    const { result, ledger } = await execute({ fetchImpl: async () => ++n === 1 ? failure(429, '0.002') : injectedChatResponse(),
      sleep: async ms => { delays.push(ms) } }, 'RP01', { maxRetries: 1 })
    assert.equal(result.classification, 'PASS')
    assert.equal(result.logical_request_count, 1)
    assert.equal(result.physical_attempt_count, 2)
    assert.equal(result.usage.scope, 'REPORTED_RESPONSES_ONLY')
    assert.equal(ledger.consumed.provider_attempts, 2)
    assert.deepEqual(delays, [2])
  })

  it('does not blindly retry an ambiguous network failure and conservatively commits Budget', async () => {
    let n = 0
    const { result, ledger } = await execute({ fetchImpl: async () => { n++; throw new TypeError(`network ${secret}`) } }, 'RP01', { maxRetries: 2 })
    assert.equal(n, 1)
    assert.equal(result.classification, 'PROVIDER_NETWORK_FAILURE')
    assert.equal(ledger.consumed.provider_attempts, 1)
    assert.equal(ledger.reservations.find((r: any) => r.operation.kind === 'MODEL_REQUEST').state, 'COMMITTED')
  })

  it('maps a real AbortController deadline using injected pending transport', async () => {
    const { result, ledger } = await execute({ fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')), { once: true })
    }) }, 'RP01', { timeoutMs: 15 })
    assert.equal(result.classification, 'PROVIDER_TIMEOUT')
    assert.equal(result.physical_attempt_count, 1)
    assert.equal(ledger.reservations.find((r: any) => r.operation.kind === 'MODEL_REQUEST').accounting_quality, 'ESTIMATED')
  })

  for (const status of [401, 429, 503]) it(`preserves stream HTTP ${status} with no blind stream retry`, async () => {
    let n = 0
    const { result } = await execute({ fetchImpl: async () => { n++; return failure(status) } }, 'RP02', { maxRetries: 2 })
    assert.equal(n, 1)
    assert.equal(result.classification, status === 401 ? 'PROVIDER_AUTH_FAILURE' : status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_SERVER_ERROR')
  })

  it('rejects interrupted SSE after partial tool arguments without tool execution', async () => {
    let n = 0
    const { result, events } = await execute({ fetchImpl: async () => {
      n++
      return injectedSseResponse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'partial',
        function: { name: 'write_file', arguments: '{"path":"output.txt"' } }] }, finish_reason: null }] }], false)
    } }, 'RP02', { maxRetries: 2 })
    assert.equal(n, 1)
    assert.equal(result.classification, 'STREAM_INTERRUPTED')
    assert.equal(events.filter(e => e.event_type === 'TOOL_CALLED').length, 0)
  })

  it('rejects malformed SSE with sanitized errors and no tool dispatch', async () => {
    const { result, events } = await execute({ fetchImpl: async () => new Response(`data: {${secret}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    }) }, 'RP02')
    assert.equal(result.classification, 'MALFORMED_PROVIDER_RESPONSE')
    assert.equal(events.filter(e => e.event_type === 'TOOL_CALLED').length, 0)
  })

  it('rejects malformed tool argument JSON before executing any tool', async () => {
    const { result, events } = await execute({ fetchImpl: async () => injectedChatResponse({ name: 'write_file', arguments: `{${secret}` }) }, 'RP04')
    assert.equal(result.classification, 'INVALID_TOOL_CALL')
    assert.equal(events.filter(e => e.event_type === 'TOOL_CALLED').length, 0)
  })

  it('rejects unknown tools through ScopedToolRegistry', async () => {
    const { result, events } = await execute({ fetchImpl: async () => injectedChatResponse({ name: 'unknown_tool', arguments: '{}' }) }, 'RP06')
    assert.equal(result.classification, 'INVALID_TOOL_CALL')
    assert.equal(events.filter(e => e.event_type === 'TOOL_COMPLETED' && e.status === 'SUCCEEDED').length, 0)
  })

  it('keeps absent Provider usage and request IDs unreported, estimates Budget separately', async () => {
    const payload = await injectedChatResponse().json()
    delete payload.usage
    const { result, ledger } = await execute({ fetchImpl: async () => new Response(JSON.stringify(payload)) })
    assert.equal(result.classification, 'PASS')
    assert.equal(result.usage.source, 'NOT_REPORTED')
    assert.equal(result.usage.input_tokens, null)
    assert.equal(result.usage.output_tokens, null)
    assert.equal(result.usage.total_tokens, null)
    assert.deepEqual(result.request_ids, [])
    assert.equal(result.usage.cost, 'NOT_MEASURED')
    assert.equal(ledger.reservations.find((r: any) => r.operation.kind === 'MODEL_REQUEST').accounting_quality, 'ESTIMATED')
  })
})
