import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { TRIAL_MODELS, type TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'

export async function startOfflineResponsesFixture(options: { delayMs?: number; disconnectAfterDeltas?: number; transformText?: (text: string, role: TrialRole) => string; mutate?: (response: Record<string, unknown>, role: TrialRole) => void } = {}) {
  const counts = { SUPERVISOR: 0, EXECUTOR: 0 }
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== 'POST' || request.url !== '/responses') { response.writeHead(404); response.end(); return }
      let raw = ''
      for await (const chunk of request) { raw += String(chunk); if (raw.length > 32000) { response.writeHead(413); response.end(); return } }
      const body = JSON.parse(raw)
      const role: TrialRole = body.model === TRIAL_MODELS.SUPERVISOR ? 'SUPERVISOR' : 'EXECUTOR'
      counts[role]++
      if (body.stream !== true) throw new Error('FIXTURE_STREAM_REQUIRED')
      let text: string
      if (role === 'SUPERVISOR') {
        const prompt = body.input.find((value: { role: string }) => value.role === 'user')
        const contract = JSON.parse(typeof prompt.content === 'string' ? prompt.content : prompt.content[0].text)
        text = JSON.stringify({ binding: contract.binding, plan: { schemaVersion: '1.0', planId: 'offline-stream-plan', objective: contract.task.objective,
          assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
          createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(id => ({ id,
            title: id === 'A' ? 'Draft candidate' : 'Run pinned checks', description: 'Offline SSE fixture; no autonomous model or tool execution',
            dependsOn: id === 'A' ? [] : ['A'], allowedTools: [id === 'A' ? 'write_file' : 'run_command'],
            expectedInputs: [], expectedOutputs: [], successCriteria: [{ id: `criterion-${id}`, type: 'custom_evaluator',
              target: id === 'A' ? 'coding:file-changed' : 'coding:test-passed' }], maxAttempts: 1, optional: false })) },
          stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }, null, 2)
      } else text = JSON.stringify({ source: 'export const offlineCandidate = true\n' }, null, 2)
      text = options.transformText?.(text, role) ?? text
      const final: Record<string, unknown> = { id: `offline-${role.toLowerCase()}`, model: body.model, status: 'completed',
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (data: unknown) => response.write(`data: ${JSON.stringify(data)}\r\n\r\n`)
      send({ type: 'response.created', response: { id: final.id } })
      for (let offset = 0; offset < text.length; offset += 48) {
        if (response.destroyed) return
        send({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text.slice(offset, offset + 48) })
        if (options.disconnectAfterDeltas && offset / 48 + 1 >= options.disconnectAfterDeltas) {
          await delay(10)
          response.destroy()
          return
        }
        if (options.delayMs) await delay(options.delayMs)
      }
      send({ type: 'response.output_text.done', output_index: 0, content_index: 0, text })
      options.mutate?.(final, role)
      send({ type: 'response.completed', response: final })
      response.end()
    })().catch(() => { response.destroy() })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/responses`
  const transport: typeof fetch = (_target, init) => fetch(url, { ...init, headers: { 'content-type': 'application/json' } })
  return { counts, transport, close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) }
}
