import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { readResponsesStream, safeDisplay } from '../src/real-agent/responses-stream.js'
import { SseStreamError } from '../src/real-agent/sse.js'
import { OpenAIResponsesRealAdapter } from '../src/real-agent/adapters.js'
import { ToolRegistry } from '../src/tool.js'
import { createTrialProviders, createTrialPlanning, generateTrialCandidate, readTrialCandidateProvenance, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { TTL_STARTER, TTL_REQUIREMENTS } from '../src/multi-agent/real-model-coding-trial-task.js'
import { startOfflineResponsesFixture } from '../scripts/streaming-offline-fixture.js'
import { LiveProgress, renderCliProgress } from '../src/web/live-progress.js'
import { HistoryStore } from '../src/web/history-store.js'
import { startWebConsole } from '../src/web/server.js'
import { createOpenAIResponsesProvider, createProviderConfiguration, createModelCapability, createProviderModelRequest, createRuntimeInvocationIdentity } from '../src/runtime/index.js'
import type { DisplayProgressEvent } from '../src/web/contracts.js'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { applyAssistantTextDeltaToTranscript, finalizeAssistantTextStreamInTranscript, type AssistantTextStream } from '../src/tty-app.js'
import type { TranscriptEntry } from '../src/tui/types.js'

const finalResponse = (text = 'Hello\n') => ({ id: 'resp-offline', status: 'completed', model: 'model-offline',
  output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
  usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } })
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const complete = (response: unknown = finalResponse()) => frame({ type: 'response.completed', response })
const delta = (text: string, outputIndex = 0, contentIndex = 0) => frame({ type: 'response.output_text.delta', output_index: outputIndex, content_index: contentIndex, delta: text })
function streamed(text: string, chunkSize = 7) {
  const bytes = new TextEncoder().encode(text)
  let index = 0
  return new Response(new ReadableStream({ pull(controller) {
    if (index >= bytes.length) { controller.close(); return }
    controller.enqueue(bytes.slice(index, index += chunkSize))
  } }), { headers: { 'content-type': 'text/event-stream' } })
}
const read = (text: string, onDelta = (_text: string) => {}) => readResponsesStream(streamed(text), { model: 'model-offline', signal: new AbortController().signal, onDelta })

it('Responses framing: split UTF8, CRLF, multiline data, comments, unknown events; done is not terminal', async () => {
  const text = 'Hello 涓栫晫\n', seen: string[] = []
  const result = await read(`: heartbeat\r\n\r\nevent: response.created\r\ndata: {"type":"response.created",\r\ndata: "response":{"id":"resp-offline"}}\r\n\r\n`
    + frame({ type: 'response.in_progress' }) + delta(text) + frame({ type: 'response.output_text.done', text })
    + frame({ type: 'response.output_item.done' }) + complete(finalResponse(text)) + 'data: [DONE]\n\n', value => seen.push(value))
  assert.deepEqual(result, finalResponse(text)); assert.deepEqual(seen, [text])
  assert.deepEqual(await read('event: ignored\nevent: response.completed\n' + complete()), finalResponse())
})

it('indexed output is compared to final array order rather than arrival order', async () => {
  const response = finalResponse('first')
  response.output.push({ ...response.output[0], content: [{ type: 'output_text', text: 'second' }] })
  assert.deepEqual(await read(delta('second', 1) + delta('first', 0) + complete(response)), response)
  await assert.rejects(read(delta('wrong') + complete()), /RESPONSES_DELTA_MISMATCH/)
  const progress: unknown[] = []
  const interleaved = finalResponse('first\n')
  interleaved.output.push({ ...interleaved.output[0], content: [{ type: 'output_text', text: 'second\n' }] })
  await adapter(async () => streamed(delta('fir') + delta('second\n', 1) + delta('st\n') + complete(interleaved)), 200, progress).next([])
  const lines = (progress as { text?: string; outputIndex?: number }[]).filter(event => event.text)
  assert.deepEqual(lines.map(event => [event.outputIndex, event.text]), [[1, 'second\n'], [0, 'first\n']])
})

for (const [name, wire, code] of [
  ['truncated frame', 'data: {"type":', 'STREAM_INTERRUPTED'],
  ['missing terminal', delta('Hello\n'), 'RESPONSES_TERMINAL_MISSING'],
  ['text done only', frame({ type: 'response.output_text.done' }), 'RESPONSES_TERMINAL_MISSING'],
  ['failed', frame({ type: 'response.failed', response: { error: { message: 'DO_NOT_EXPOSE' } } }), 'RESPONSES_STREAM_FAILED'],
  ['incomplete', frame({ type: 'response.incomplete' }), 'RESPONSES_STREAM_FAILED'],
  ['error', frame({ type: 'error', message: 'DO_NOT_EXPOSE' }), 'RESPONSES_STREAM_FAILED'],
  ['duplicate terminal', complete() + complete(), 'RESPONSES_MULTIPLE_TERMINALS'],
  ['conflicting terminal', complete() + frame({ type: 'response.failed' }), 'RESPONSES_MULTIPLE_TERMINALS'],
  ['wrong model', complete({ ...finalResponse(), model: 'other' }), 'RESPONSES_ID_MODEL_INVALID'],
  ['missing usage', complete({ ...finalResponse(), usage: undefined }), 'RESPONSES_USAGE_INVALID'],
  ['invalid usage', complete({ ...finalResponse(), usage: { input_tokens: 3, output_tokens: 4, total_tokens: 8 } }), 'RESPONSES_USAGE_INVALID'],
  ['missing response id', complete({ ...finalResponse(), id: undefined }), 'RESPONSES_ID_MODEL_INVALID'],
  ['response identity changed', frame({ type: 'response.created', response: { id: 'other' } }) + complete(), 'RESPONSES_ID_MODEL_INVALID'],
  ['invalid JSON', 'data: {broken}\n\n', 'MALFORMED_STREAM'],
  ['oversized', `: ${'x'.repeat(131073)}\n\n`, 'STREAM_LIMIT'],
  ['event name mismatch', 'event: response.failed\n' + complete(), 'RESPONSES_EVENT_INVALID'],
  ['wrong event response identity', frame({ type: 'response.in_progress', response_id: 'other' }) + complete(), 'RESPONSES_ID_MODEL_INVALID'],
  ['repeated event sequence', frame({ type: 'response.in_progress', sequence_number: 0 }) + frame({ type: 'response.in_progress', sequence_number: 0 }), 'RESPONSES_SEQUENCE_INVALID'],
  ['non-completed final status', complete({ ...finalResponse(), status: 'incomplete' }), 'RESPONSES_ID_MODEL_INVALID'],
] as const) it(`fails closed: ${name}`, async () => {
  await assert.rejects(read(wire), error => error instanceof SseStreamError && error.provider_code === code)
})

it('safe display suppresses exact credential echo across chunks and sensitive lines; observers cannot abort', () => {
  const output: string[] = [], display = safeDisplay('SYNTHETIC_CREDENTIAL', text => output.push(text))
  display.push('visible\nSYNTHETIC_'); display.push('CREDENTIAL\nBearer ab'); display.push('cd\n'); display.finish()
  assert.equal(output.join(''), 'visible\n[REDACTED]\n[REDACTED]\n')
  const long = safeDisplay('', text => output.push(text)); long.push('x'.repeat(5000)); long.finish()
  assert.ok(output.every(value => value.length <= 2049))
  const throwing = safeDisplay('', () => { throw new Error('observer') }); throwing.push('visible\n'); throwing.finish()
})

function adapter(fetchImpl: typeof fetch, timeout = 200, progress: unknown[] = [], streaming = true) {
  return new OpenAIResponsesRealAdapter({ config: { protocol: 'openai-responses', baseUrl: 'https://offline.invalid/v1',
    apiKey: 'SYNTHETIC_CREDENTIAL', model: 'model-offline', requestTimeoutMs: timeout, maxOutputTokens: 64, maxRetries: 0,
    stream: streaming, streamIncludeUsage: false, mcpServers: {}, sourcePath: 'offline-fixture' }, tools: new ToolRegistry([]),
    fetchImpl, responsesTextOnly: true, onResponsesProgress: event => progress.push(event) })
}
it('streaming and JSON reuse the same final conversion; raw Responses usage remains lossless', async () => {
  const plain = await adapter(async () => new Response(JSON.stringify(finalResponse())), 200, [], false).next([])
  const streamedResult = await adapter(async () => streamed(delta('Hello\n') + complete())).next([])
  assert.equal(streamedResult.type, plain.type)
  if (plain.type === 'assistant' && streamedResult.type === 'assistant') {
    assert.equal(streamedResult.content, plain.content); assert.equal(streamedResult.kind, plain.kind)
    assert.deepEqual(streamedResult.diagnostics, plain.diagnostics)
    const { responsesRaw, ...usage } = streamedResult.usage!
    assert.deepEqual(usage, plain.usage); assert.deepEqual(responsesRaw, finalResponse().usage)
  }
})
it('whole stream deadline and caller abort stop a silent body; physical send is not retried', async () => {
  let sends = 0
  const progress: unknown[] = []
  await assert.rejects(adapter(async () => { sends++; return new Response(new ReadableStream({ start() {} }), {
    headers: { 'content-type': 'text/event-stream' } }) }, 20, progress).next([]), /STREAM_TIMEOUT/)
  assert.equal(sends, 1); assert.match(JSON.stringify(progress), /STREAM_TIMEOUT/)
  const controller = new AbortController()
  const pending = readResponsesStream(new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/event-stream' } }),
    { model: 'model-offline', signal: controller.signal, onDelta: () => {} })
  controller.abort(); await assert.rejects(pending, /Stream aborted/)
})

it('shown deltas do not become a final result when final validation fails', async () => {
  const preview: string[] = []
  await assert.rejects(adapter(async () => streamed(delta('visible\n') + complete({ ...finalResponse('visible\n'), model: 'wrong' }))).next([], {
    onTextDelta: text => preview.push(text) }), /RESPONSES_ID_MODEL_INVALID/)
  assert.equal(preview.join(''), 'visible\n')
})

it('real local HTTP early disconnect, connection deadline and heartbeats never retry or extend the whole request budget', async () => {
  for (const mode of ['disconnect', 'silent', 'heartbeats']) {
    let sends = 0
    const server = createServer((_request, response) => {
      sends++
      if (mode === 'silent') return
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(delta('visible\n'))
      if (mode === 'disconnect') { setTimeout(() => response.destroy(), 5); return }
      const interval = setInterval(() => response.write(': heartbeat\n\n'), 5)
      response.once('close', () => clearInterval(interval))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/responses`
    const transport: typeof fetch = (_target, init) => fetch(url, init)
    try {
      await assert.rejects(adapter(transport, 300).next([]), mode === 'disconnect' ? /STREAM_INTERRUPTED/ : /STREAM_TIMEOUT/)
      assert.equal(sends, 1)
    } finally { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) }
  }
})

it('existing TUI transcript receives Responses deltas and replaces preview with one validated final entry', async () => {
  const state = { transcript: [] as TranscriptEntry[], transcriptScrollOffset: 0, nextEntryId: 1, transcriptBodyLines: 4 }
  const stream: AssistantTextStream = { entryId: null, buffer: '' }
  const step = await adapter(async () => streamed(delta('Hello\n') + complete())).next([], {
    onTextDelta: text => { applyAssistantTextDeltaToTranscript(state, stream, text) },
  })
  assert.equal(state.transcript.length, 1)
  assert.equal(step.type, 'assistant')
  if (step.type === 'assistant') {
    assert.equal(finalizeAssistantTextStreamInTranscript(state, stream, step.content), true)
    assert.equal(state.transcript[0].body, step.content)
    assert.deepEqual(step.usage?.responsesRaw, { input_tokens: 3, output_tokens: 4, total_tokens: 7 })
  }
})

it('malformed UTF8 and non-SSE HTTP failures expose no raw error payload', async () => {
  const invalid = new Response(new Uint8Array([0xff]), { headers: { 'content-type': 'text/event-stream' } })
  await assert.rejects(readResponsesStream(invalid, { model: 'model-offline', signal: new AbortController().signal, onDelta: () => {} }))
  await assert.rejects(adapter(async () => new Response('DO_NOT_EXPOSE', { status: 503 })).next([]), error => {
    assert.doesNotMatch(String(error), /DO_NOT_EXPOSE/); return true
  })
})

it('configured Provider.stream uses the existing CLI/TUI text hook and final telemetry', async () => {
  const model = { provider_id: 'stream-offline', model_id: 'model-offline', model_version: 'fixture' }
  const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: model.provider_id, type: 'openai-responses',
    base_url: 'https://offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: true, tool_calling: false, vision: false, context_window: null }) }],
    options: { stream: true, max_retries: 0 } }), { credentialResolver: () => 'SYNTHETIC_CREDENTIAL', fetchImpl: async () => streamed(delta('Hello\n') + complete()) })
  const request = createProviderModelRequest({ model, tools: [], messages: [], stream: true,
    invocation_identity: createRuntimeInvocationIdentity({ task_id: 'task-stream', run_id: 'run-stream', session_id: 'session-stream', agent_id: 'supervisor' }) })
  const events = []
  for await (const event of provider.stream(request)) events.push(event)
  assert.equal(events[0].type, 'TEXT_DELTA')
  const last = events[events.length - 1]
  assert.equal(last.type, 'COMPLETED')
  if (last.type === 'COMPLETED') { assert.equal(last.step.usage?.totalTokens, 7); assert.equal(last.step.provider_telemetry?.physical_attempts.length, 1) }
  await provider.dispose()
})

async function trial(mutate?: Parameters<typeof startOfflineResponsesFixture>[0]) {
  const fixture = await startOfflineResponsesFixture(mutate)
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-sse-'))
  await mkdir(path.join(root, 'src'))
  const task: TrialTask = { taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}`, objective: 'Implement offline TTL fixture',
    initialSource: TTL_STARTER, requirements: TTL_REQUIREMENTS, sourcePath: path.join(root, 'src/ttl-cache.ts'),
    runnerPath: path.join(root, 'check.mjs'), runnerSha256: createHash('sha256').update('offline').digest('hex'), responsesStreaming: true }
  await writeFile(task.sourcePath, TTL_STARTER); await writeFile(task.runnerPath, 'offline')
  const events: Omit<DisplayProgressEvent, 'sequence'>[] = []
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, streaming: true,
    transports: { SUPERVISOR: fixture.transport, EXECUTOR: fixture.transport }, readCredential: () => 'SYNTHETIC_CREDENTIAL', claimRequest: () => {}, onProgress: event => events.push(event) })
  return { fixture, task, providers, events, close: async () => { await providers.dispose(); await fixture.close() } }
}
it('both roles: real local HTTP SSE -> PlanValidator -> Candidate Provenance; one send each, no replay', async () => {
  const app = await trial()
  try {
    const planning = await createTrialPlanning(app.task, app.providers)
    const plan = await planning.service.createPlan(planning.baseline)
    assert.ok(plan.ok)
    const candidate = await generateTrialCandidate(app.task, plan, app.providers)
    const origin = readTrialCandidateProvenance(app.providers, candidate, 'TEST_ONLY')
    assert.equal(origin.taskId, app.task.taskId); assert.equal(origin.runId, app.task.runId)
    assert.equal(origin.modelId, CONFIRMED_TRIAL_PROVIDERS.EXECUTOR.model)
    assert.equal(origin.responseId, 'offline-executor'); assert.equal(origin.usage.totalTokens, 600)
    assert.ok(app.events.filter(event => event.role === 'EXECUTOR').every(event => event.requestId === origin.logicalRequestId))
    assert.doesNotMatch(JSON.stringify(app.events), /SYNTHETIC_CREDENTIAL|reasoning_text|Authorization/)
    assert.deepEqual(app.fixture.counts, { SUPERVISOR: 1, EXECUTOR: 1 })
    assert.equal(app.providers.snapshot().usage.EXECUTOR.physicalSends, 1)
    for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
      const events = app.events.filter(event => event.role === role)
      assert.equal(events[0].phase, 'started'); assert.equal(events[events.length - 1].phase, 'completed')
      assert.ok(events.some(event => event.text)); assert.ok(events.every(event => event.taskId === app.task.taskId && event.runId === app.task.runId && event.requestId))
    }
    assert.throws(() => readTrialCandidateProvenance(app.providers, { ...candidate }, 'TEST_ONLY'), /NOT_TRUSTED/)
    await assert.rejects(generateTrialCandidate(app.task, plan, app.providers), /TRIAL_LOGICAL_LIMIT_OR_SCOPE/)
    assert.deepEqual(app.fixture.counts, { SUPERVISOR: 1, EXECUTOR: 1 })
  } finally { await app.close() }
})

it('completed stream still passes business validation; invalid Plan and Candidate are rejected', async () => {
  for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
    const app = await trial({ transformText: (text, actual) => actual === role ? 'invalid final business JSON' : text })
    try {
      const planning = await createTrialPlanning(app.task, app.providers)
      const result = await planning.service.createPlan(planning.baseline)
      if (role === 'SUPERVISOR') assert.equal(result.ok, false)
      else { assert.ok(result.ok); await assert.rejects(generateTrialCandidate(app.task, result, app.providers)) }
      assert.ok(app.events.some(event => event.phase === 'completed'))
    } finally { await app.close() }
  }
})

it('model/usage rejection retains one possibly billable attempt, safe correlated error and no Plan or Executor request', async () => {
  for (const defect of ['model', 'usage']) {
    const app = await trial({ mutate: response => { if (defect === 'model') response.model = 'wrong'; else delete response.usage } })
    try {
      const planning = await createTrialPlanning(app.task, app.providers)
      const result = await planning.service.createPlan(planning.baseline)
      assert.equal(result.ok, false)
      assert.deepEqual(app.fixture.counts, { SUPERVISOR: 1, EXECUTOR: 0 })
      assert.equal(app.providers.snapshot().usage.SUPERVISOR.physicalSends, 1)
      assert.equal(app.providers.snapshot().reportedUsage.SUPERVISOR, null)
      assert.ok(app.events.some(event => event.phase === 'failed' && event.code === (defect === 'model' ? 'RESPONSES_ID_MODEL_INVALID' : 'RESPONSES_USAGE_INVALID')))
      assert.ok(!app.events.some(event => event.phase === 'completed'))
    } finally { await app.close() }
  }
})

it('Web SSE snapshot/reconnect/disconnect is read-only, bounded, correlated and locally protected; CLI observer is inert', async () => {
  const progress = new LiveProgress()
  const id = progress.register({ taskId: 'task-live', runId: 'run-live', taskName: 'Offline', objective: 'Display only', executionMode: 'OFFLINE_SSE_FIXTURE',
    status: 'NOT_VERIFIED', startedAt: null, endedAt: null, evidenceStatus: 'NOT_VERIFIED', models: [] })
  const event: Omit<DisplayProgressEvent, 'sequence'> = { taskId: 'task-live', runId: 'run-live', requestId: 'req-live', role: 'SUPERVISOR', providerId: 'provider-live', timestamp: '', phase: 'delta', displayOnly: true, text: 'safe text' }
  const published = progress.publish(event)
  assert.equal(published?.sequence, 1)
  published!.text = 'mutated observer copy'
  assert.equal(progress.snapshot(id)?.events[0].text, 'safe text')
  const app = await startWebConsole({ progress, store: new HistoryStore('not-present', 'not-present'), distRoot: path.resolve('web/dist'), port: 0 })
  try {
    for (let index = 0; index < 2; index++) {
      const controller = new AbortController()
      const response = await fetch(`${app.url}/api/tasks/${id}/subscribe`, { signal: controller.signal })
      assert.equal(response.status, 200)
      const reader = response.body!.getReader()
      const first = await reader.read()
      assert.match(new TextDecoder().decode(first.value), /safe text/)
      controller.abort(); await reader.cancel().catch(() => {})
    }
    assert.equal(progress.snapshot(id)?.lastSequence, 1)
    assert.equal((await fetch(`${app.url}/api/tasks/${id}/live`, { headers: { origin: 'https://untrusted.invalid' } })).status, 403)
    assert.equal((await fetch(`${app.url}/api/tasks/${id}/subscribe`, { method: 'POST' })).status, 405)
    progress.publish({ ...event, text: 'Bearer DO_NOT_EXPOSE' })
    assert.doesNotMatch(JSON.stringify(progress.snapshot(id)), /DO_NOT_EXPOSE/)
    for (let index = 0; index < 200; index++) progress.publish(event)
    assert.equal(progress.snapshot(id)?.events.length, 128); assert.equal(progress.snapshot(id)?.truncated, true)
    const listeners = Array.from({ length: 16 }, () => progress.subscribe(id, () => {}))
    assert.throws(() => progress.subscribe(id, () => {}), /SUBSCRIBER_LIMIT/)
    for (const unsubscribe of listeners) unsubscribe()
    progress.subscribe(id, () => {})()
    assert.equal(progress.details()[0].summary.status, 'NOT_VERIFIED')
    const cli: string[] = []; renderCliProgress(event, text => cli.push(text)); assert.match(cli[0], /SUPERVISOR\/req-live/)
    renderCliProgress(event, () => { throw new Error('closed stdout') })
  } finally { await app.close() }
})
