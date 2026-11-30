import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import { readResponsesStream, type ResponsesProtocolEvent } from '../src/real-agent/responses-stream.js'
import { SseStreamError } from '../src/real-agent/sse.js'
import { runOfflineTrial, prepareTrial } from '../scripts/prepare-real-streaming-trial.js'

const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
const text = 'Synthetic protocol fixture, not retained real model text.'
function wire(model: string, variant = 'normal') {
  const output = [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }]
  const final: Record<string, unknown> = { id: 'fixture-response', model, status: 'completed', output,
    usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } }
  if (variant === 'missing') delete final.output
  if (variant === 'null') final.output = null
  if (variant === 'empty') final.output = []
  if (variant === 'object') final.output = { DO_NOT_LOG_SECRET: 'DO_NOT_LOG_SECRET' }
  if (variant === 'wrong-model') final.model = 'DO_NOT_LOG_SECRET'
  if (variant === 'bad-usage') final.usage = { input_tokens: 'DO_NOT_LOG_SECRET', output_tokens: 4, total_tokens: 7 }
  if (variant === 'delta-mismatch') final.output = [output[0], { type: 'message', content: [{ type: 'output_text', text: 'different' }] }]
  const chunks = model === 'gpt-6.1-sol' ? 6 : 7
  const deltas = Array.from({ length: chunks }, (_value, index) => text.slice(Math.floor(index * text.length / chunks), Math.floor((index + 1) * text.length / chunks)))
  return frame({ type: 'response.created', response: { id: 'fixture-response' } })
    + frame({ type: 'response.output_item.done', output_index: 0, item: output[0] })
    + deltas.map(delta => frame({ type: 'response.output_text.delta', output_index: 1, content_index: 0, delta })).join('')
    + frame({ type: 'response.output_text.done', output_index: 1, content_index: 0, text })
    + frame({ type: 'response.output_item.done', output_index: 1, item: output[1] })
    + frame({ type: 'response.completed', response: final })
}
const streamed = (body: string) => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
const temporary = () => mkdtemp(path.join(os.tmpdir(), 'causetrail incident '))

for (const [variant, shape] of [['missing', 'MISSING'], ['null', 'NULL'], ['empty', 'ARRAY'], ['object', 'OBJECT']] as const) {
  it(`synthetic incident candidate ${variant}: six Supervisor deltas cannot replace invalid final output; Executor passes`, async () => {
    const directory = path.join(await temporary(), 'run')
    let calls = 0
    const summary = await runOfflineTrial(directory, async (_target, init) => {
      calls++
      const body = JSON.parse(String(init?.body))
      return streamed(wire(body.model, calls === 1 ? variant : 'normal'))
    })
    assert.equal(summary.status, 'FAILED'); assert.equal(calls, 2)
    const [supervisor, executor] = summary.results
    assert.equal(supervisor.firstError, 'RESPONSES_OUTPUT_INVALID')
    assert.equal(supervisor.events['response.output_text.delta'], 6)
    assert.equal(supervisor.events['response.completed'], 1)
    assert.equal(supervisor.terminalStructure?.outputShape, shape)
    assert.equal(supervisor.terminalStructure?.outputCount, variant === 'empty' ? 0 : null)
    assert.equal(supervisor.terminalStructure?.modelMatchesExpected, true)
    assert.deepEqual(supervisor.validationCheckpoints, ['RESPONSE_ID_MODEL_VALIDATED', 'RESPONSE_USAGE_VALIDATED'])
    assert.equal(supervisor.usage, null); assert.equal(supervisor.finalOutputSha256, null)
    assert.equal(executor.status, 'PASS_STREAMING_COMPATIBILITY_ONLY')
    assert.equal(executor.events['response.output_text.delta'], 7)
    assert.equal(executor.terminalStructure?.outputCount, 2)
    assert.ok(executor.validationCheckpoints.includes('SSE_READER_FINISHED'))
    assert.equal(summary.toolsExecuted, 0); assert.equal(summary.realModelRequests, 0); assert.equal(summary.rerunAuthorized, false)
    assert.equal(summary.codingTaskCompleted, false)
    assert.equal(supervisor.events.TERMINAL_RESPONSE_STRUCTURE, undefined)
    for (const filename of await readdir(directory)) {
      const content = await readFile(path.join(directory, filename), 'utf8')
      assert.doesNotMatch(content, /DO_NOT_LOG_SECRET|Synthetic protocol fixture|OFFLINE_SENTINEL/)
    }
  })
}

for (const [variant, code] of [['wrong-model', 'RESPONSES_ID_MODEL_INVALID'], ['bad-usage', 'RESPONSES_USAGE_INVALID'], ['delta-mismatch', 'RESPONSES_DELTA_MISMATCH']] as const) {
  it(`structure diagnostics do not weaken ${variant} rejection`, async () => {
    const events: ResponsesProtocolEvent[] = []
    await assert.rejects(readResponsesStream(streamed(wire('gpt-6.1-sol', variant)), {
      model: 'gpt-6.1-sol', signal: new AbortController().signal, onDelta: () => {}, onProtocolEvent: event => events.push(event),
    }), error => error instanceof SseStreamError && error.provider_code === code)
    assert.ok(events.find(event => event.terminalStructure))
    assert.doesNotMatch(JSON.stringify(events), /DO_NOT_LOG_SECRET|Synthetic protocol fixture/)
  })
}

it('diagnostic projection is bounded, inert, and safe for adversarial metadata fields', async () => {
  const events: ResponsesProtocolEvent[] = []
  const result = { id: 'response-fixture', status: 'completed', model: 'fixture',
    output: Array.from({ length: 30 }, () => ({ type: { toString: 'DO_NOT_LOG_SECRET' }, content: 'DO_NOT_LOG_SECRET' })),
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } }
  await readResponsesStream(streamed(frame({ type: 'response.completed', response: result })), { model: 'fixture',
    signal: new AbortController().signal, onDelta: () => {}, onProtocolEvent: event => {
      events.push(structuredClone(event))
      if (event.terminalStructure) event.terminalStructure.outputCount = -99
      throw new Error('observer must not change validation')
    } })
  const snapshot = events.find(event => event.terminalStructure)?.terminalStructure
  assert.equal(snapshot?.outputItems.length, 16); assert.equal(snapshot?.outputItemsTruncated, true)
  assert.equal(snapshot?.outputCount, 30); assert.doesNotMatch(JSON.stringify(events), /DO_NOT_LOG_SECRET/)
})

it('observed completed is not a validated EOF: duplicates and missing terminal still fail', async () => {
  const events: ResponsesProtocolEvent[] = []
  await assert.rejects(readResponsesStream(streamed(wire('fixture') + frame({ type: 'response.completed', response: {} })), {
    model: 'fixture', signal: new AbortController().signal, onDelta: () => {}, onProtocolEvent: event => events.push(event),
  }), error => error instanceof SseStreamError && error.provider_code === 'RESPONSES_MULTIPLE_TERMINALS')
  assert.ok(!events.some(event => event.type === 'SSE_READER_FINISHED'))
  await assert.rejects(readResponsesStream(streamed(frame({ type: 'response.output_text.done', text })), {
    model: 'fixture', signal: new AbortController().signal, onDelta: () => {},
  }), error => error instanceof SseStreamError && error.provider_code === 'RESPONSES_TERMINAL_MISSING')
})

for (const exitCode of [0, 1]) it(`offline child exit evidence binds actual PID and code ${exitCode} without LIVE`, async () => {
  const directory = await temporary()
  const script = pathToFileURL(path.resolve('scripts/prepare-real-streaming-trial.ts')).href
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    `import {observeNodeExit} from ${JSON.stringify(script)}; observeNodeExit(${JSON.stringify(directory)}, {taskId:'offline-task',runId:'offline-run',requests:{SUPERVISOR:'offline-s',EXECUTOR:'offline-e'},extra:'DO_NOT_LOG_SECRET'},'OFFLINE'); process.exitCode=${exitCode}`], { encoding: 'utf8' })
  assert.equal(child.status, exitCode)
  const filename = (await readdir(directory)).find(name => name.startsWith('node-exit-'))
  assert.ok(filename)
  const receipt = JSON.parse(await readFile(path.join(directory, filename), 'utf8'))
  assert.equal(receipt.pid, child.pid); assert.equal(receipt.exitCode, exitCode); assert.equal(receipt.runId, 'offline-run')
  assert.doesNotMatch(JSON.stringify(receipt), /DO_NOT_LOG_SECRET|extra/)
})

it('generated PRECHECK PowerShell exits zero for two PASS roles, captures Node exit, and handles spaces', async () => {
  const directory = path.join(await temporary(), 'prepared offline')
  await prepareTrial(directory)
  const child = spawnSync('pwsh', ['-NoProfile', '-File', path.join(directory, 'PRECHECK_CAUSETRAIL_STREAMING.ps1'), '-PreparationDirectory', directory], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
  const names = await readdir(directory)
  assert.ok(!names.includes('live-consent-consumed.json'))
  const filename = names.find(name => name.startsWith('node-exit-'))
  assert.ok(filename)
  const receipt = JSON.parse(await readFile(path.join(directory, filename), 'utf8'))
  assert.equal(receipt.exitCode, 0); assert.equal(receipt.mode, 'OFFLINE')
})

it('local HTTP reproduces the confirmed error class without asserting which real output shape occurred', async () => {
  let calls = 0
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      calls++
      const input = JSON.parse(body)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(wire(input.model, input.model === 'gpt-6.1-sol' ? 'empty' : 'normal'))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const directory = path.join(await temporary(), 'http-reproduction')
  try {
    const summary = await runOfflineTrial(directory, (_target, init) => fetch(`http://127.0.0.1:${address.port}/responses`, {
      ...init, headers: { 'Content-Type': 'application/json' },
    }))
    assert.equal(calls, 2); assert.equal(summary.status, 'FAILED')
    assert.equal(summary.results[0].httpStatus, 200); assert.equal(summary.results[0].firstError, 'RESPONSES_OUTPUT_INVALID')
    assert.equal(summary.results[0].terminalStructure?.outputCount, 0)
    assert.equal(summary.results[1].status, 'PASS_STREAMING_COMPATIBILITY_ONLY')
    console.log(`OFFLINE_HTTP_EVIDENCE=${directory}`)
  } finally {
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
  }
})
