import type { RealE2EScenario } from './e2e-config.js'
import type { RealE2ETransport } from './e2e-runner.js'

export function injectedChatResponse(tool?: { name: string; arguments: string }, requestId = 'injected-request'): Response {
  return new Response(JSON.stringify({
    choices: [{ message: tool ? { role: 'assistant', content: null,
      tool_calls: [{ id: 'call-injected-1', type: 'function', function: tool }] }
      : { role: 'assistant', content: 'MINICODE_OK' }, finish_reason: tool ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
  }), { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': requestId } })
}

export function injectedSseResponse(events?: unknown[], terminal = true): Response {
  const payload = events ?? [
    { choices: [{ delta: { content: 'MINICODE_' }, finish_reason: null }] },
    { choices: [{ delta: { content: 'OK' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } },
  ]
  return new Response(payload.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
    + (terminal ? 'data: [DONE]\n\n' : ''), {
    status: 200, headers: { 'content-type': 'text/event-stream', 'x-request-id': 'injected-stream-request' },
  })
}

/** In-memory HTTP-shaped fixtures, never a network fallback. */
export function createInjectedE2ETransport(scenario: RealE2EScenario): RealE2ETransport {
  let requestCount = 0
  const fetchImpl: typeof fetch = async (_url, init) => {
    requestCount += 1
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; tool_call_id?: string }> }
    if (requestCount > 1 && !body.messages.some(message => message.role === 'tool' && message.tool_call_id === 'call-injected-1')) {
      throw new Error('Injected follow-up missing tool-call identity')
    }
    if (scenario === 'RP02') return injectedSseResponse()
    if (requestCount === 1) {
      if (scenario === 'RP03' || scenario === 'RP06') return injectedChatResponse({ name: 'read_file', arguments: '{"path":"input.txt"}' })
      if (scenario === 'RP04') return injectedChatResponse({ name: 'write_file', arguments: JSON.stringify({ path: 'output.txt', content: '42\n' }) })
      if (scenario === 'RP05') return injectedChatResponse({ name: 'run_command', arguments: JSON.stringify({ command: 'node', args: ['-e', 'console.log(6 * 7)'] }) })
    }
    return injectedChatResponse()
  }
  return { fetchImpl, sleep: async () => {} }
}
