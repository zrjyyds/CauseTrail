import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { localFixture } from './prepare-real-streaming-trial.js'

export const diagnosticFaults = ['output', 'model', 'usage', 'missing', 'failed', 'disconnect', 'timeout', 'abort'] as const
export type DiagnosticFault = typeof diagnosticFaults[number]
export async function diagnosticStreamingFixture(fault: DiagnosticFault) {
  const base = await localFixture()
  const nativeFetch = globalThis.fetch
  const server = createServer((request, response) => {
    void (async () => {
      let body = ''
      for await (const chunk of request) { body += String(chunk); if (body.length > 4096) throw new Error('FIXTURE_INPUT_LIMIT') }
      const model = JSON.parse(body).model
      const original = await base.transport('http://127.0.0.1/fixture-only', { method: 'POST', body })
      const frames = (await original.text()).trim().split(/\n\n/).map(line => JSON.parse(line.replace(/^data: /, '')))
      if (model === 'gpt-6.1-sol') {
        const final = frames.at(-1)
        if (fault === 'output') final.response.output = []
        if (fault === 'model') final.response.model = 'WRONG_MODEL'
        if (fault === 'usage') delete final.response.usage
        if (fault === 'failed') frames[frames.length - 1] = { type: 'response.failed' }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const frame of frames) {
        if (model === 'gpt-6.1-sol' && frame.type === 'response.completed' && ['missing', 'disconnect', 'timeout', 'abort'].includes(fault)) break
        response.write(`data: ${JSON.stringify(frame)}\n\n`)
      }
      if (model === 'gpt-6.1-sol' && fault === 'disconnect') { setTimeout(() => response.destroy(), 10); return }
      if (model === 'gpt-6.1-sol' && ['timeout', 'abort'].includes(fault)) return
      response.end()
    })().catch(() => response.destroy())
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const transport: typeof fetch = (_target, init) => {
    const supervisor = JSON.parse(String(init?.body)).model === 'gpt-6.1-sol'
    const controller = new AbortController()
    const timer = supervisor && ['timeout', 'abort'].includes(fault)
      ? setTimeout(() => controller.abort(new DOMException('OFFLINE_INJECTED_ABORT', fault === 'timeout' ? 'TimeoutError' : 'AbortError')), 150) : undefined
    const signals = [controller.signal, ...(init?.signal ? [init.signal] : [])]
    return nativeFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/responses`, { ...init, headers: { 'content-type': 'application/json' }, signal: AbortSignal.any(signals) })
      .then(response => {
        if (!timer || !response.body) return response
        const reader = response.body.getReader()
        return new Response(new ReadableStream({
          async pull(stream) {
            try { const next = await reader.read(); if (next.done) { clearTimeout(timer); stream.close() } else stream.enqueue(next.value) }
            catch (error) { clearTimeout(timer); stream.error(error) }
          },
          async cancel() { clearTimeout(timer); await reader.cancel() },
        }), { status: response.status, headers: response.headers })
      }, error => { if (timer) clearTimeout(timer); throw error })
  }
  return { transport, close: async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    await base.close()
  } }
}
