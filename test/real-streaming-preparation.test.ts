import { it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { runOfflineTrial, localFixture, limits, prepareTrial } from '../scripts/prepare-real-streaming-trial.js'

const temporary = () => mkdtemp(path.join(os.tmpdir(), 'causetrail-sse-preparation-'))
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
function response(model: string, change: string) {
  const text = 'OFFLINE_SENTINEL secret text must never be journaled'
  const final = { id: 'fixture-id', model: change === 'model' ? 'incorrect' : model, status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: change === 'usage' ? undefined : { input_tokens: 3, output_tokens: 4, total_tokens: 7 } }
  const delta = frame({ type: 'response.output_text.delta', delta: text, output_index: 0, content_index: 0 })
  const completed = frame({ type: 'response.completed', response: final })
  if (change === 'json') return new Response(JSON.stringify(final), { headers: { 'content-type': 'application/json' } })
  const wire = change === 'eof' ? delta : change === 'failed' ? frame({ type: 'response.failed' })
    : change === 'incomplete' ? frame({ type: 'response.incomplete' }) : change === 'malformed' ? 'data: {broken}\n\n'
      : change === 'noDelta' ? completed : change === 'duplicate' ? delta + completed + completed : delta + completed
  return new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
}

it('actual local HTTP SSE uses both frozen Providers, strict budgets and isolated new identities without tools', async () => {
  const fixture = await localFixture(), directory = path.join(await temporary(), 'run')
  let calls = 0
  try {
    const result = await runOfflineTrial(directory, async (target, init) => {
      calls++
      const body = JSON.parse(String(init?.body))
      assert.equal(body.stream, true); assert.deepEqual(body.tools, []); assert.equal(body.max_output_tokens, 512)
      assert.ok(init?.signal); assert.equal(init?.redirect, 'error')
      return fixture.transport(target, init)
    })
    assert.equal(result.status, 'PASS'); assert.equal(calls, 2); assert.equal(result.realModelRequests, 0)
    assert.equal(result.codingTaskCompleted, false); assert.equal(result.toolsExecuted, 0)
    assert.notEqual(result.requests.SUPERVISOR, result.requests.EXECUTOR)
    assert.equal(limits.requestTimeoutMs, 150000); assert.equal(limits.retries, 0)
    for (const role of result.results) {
      assert.equal(role.physicalRequests, 1); assert.equal(role.contentType, 'text/event-stream')
      assert.ok(role.firstDelta); assert.equal(role.terminal, 'response.completed')
      assert.deepEqual(role.usage, { input_tokens: 24, output_tokens: 8, total_tokens: 32 })
    }
    await assert.rejects(runOfflineTrial(directory, fixture.transport))
  } finally { await fixture.close() }
})

for (const [change, code] of [
  ['eof', 'RESPONSES_TERMINAL_MISSING'], ['failed', 'RESPONSES_STREAM_FAILED'], ['incomplete', 'RESPONSES_STREAM_FAILED'],
  ['model', 'RESPONSES_ID_MODEL_INVALID'], ['usage', 'RESPONSES_USAGE_INVALID'], ['malformed', 'MALFORMED_STREAM'],
  ['json', 'TRIAL_SSE_CONTENT_TYPE_REQUIRED'], ['noDelta', 'TRIAL_INCREMENTAL_DELTA_REQUIRED'], ['duplicate', 'RESPONSES_MULTIPLE_TERMINALS'],
] as const) it(`independent provider grading: ${change} fails without retry while Executor still succeeds`, async () => {
  let calls = 0
  const directory = path.join(await temporary(), 'run')
  const result = await runOfflineTrial(directory, async (_target, init) => {
    calls++
    const body = JSON.parse(String(init?.body))
    return response(body.model, calls === 1 ? change : 'ok')
  })
  assert.equal(calls, 2); assert.equal(result.status, 'FAILED')
  assert.equal(result.results[0].firstError, code)
  assert.equal(result.results[1].status, 'PASS_STREAMING_COMPATIBILITY_ONLY')
  assert.equal(result.rerunAuthorized, false); assert.equal(result.codingTaskCompleted, false)
  for (const file of await readdir(directory)) {
    const content = await readFile(path.join(directory, file), 'utf8')
    assert.doesNotMatch(content, /OFFLINE_SENTINEL|secret text|Authorization|Bearer/)
  }
})

it('transport Abort and HTTP failures remain separately journaled, charge-possible attempts never retry', async () => {
  let calls = 0
  const directory = path.join(await temporary(), 'run')
  const result = await runOfflineTrial(directory, async () => {
    calls++
    if (calls === 1) throw new DOMException('DO_NOT_SAVE_SECRET', 'AbortError')
    return new Response('DO_NOT_SAVE_SECRET', { status: 503 })
  })
  assert.equal(calls, 2); assert.equal(result.results[0].firstError, 'STREAM_ABORTED')
  assert.equal(result.results[1].firstError, 'HTTP_ERROR'); assert.equal(result.results[1].httpStatus, 503)
  assert.doesNotMatch(await readFile(path.join(directory, 'summary.json'), 'utf8'), /DO_NOT_SAVE_SECRET/)
})

it('LIVE denies before preparation or credential access without explicit flag, even with poisoned network', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/prepare-real-streaming-trial.ts', '--mode', 'LIVE', '--preparation', 'missing'],
    { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:1' } })
  assert.notEqual(child.status, 0); assert.match(child.stderr, /ENTRY_REJECTED/)
})

it('preparation freezes new identities, existing route/config, guarded launchers and immutable manifest', async () => {
  const directory = path.join(await temporary(), 'prepared')
  const manifest = await prepareTrial(directory)
  assert.equal(manifest.providers.SUPERVISOR.model, 'gpt-6.1-sol')
  assert.equal(manifest.providers.EXECUTOR.model, 'deepseek-v4-pro-0813')
  assert.equal(manifest.network.proxyUrl, 'http://127.0.0.1:7897')
  assert.equal(manifest.stream, true); assert.equal(manifest.limits.maximumPhysicalRequests, 2)
  assert.ok(manifest.sourcePins.length > 0)
  const launcher = await readFile(path.join(directory, 'LIVE_CAUSETRAIL_STREAMING.ps1'), 'utf8')
  assert.match(launcher, /ApprovePaidTrial/); assert.match(launcher, /PreparationDirectory/)
  await assert.rejects(prepareTrial(directory))
})
