import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, writeFile, rm, realpath, symlink, rename } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createReviewIdempotencyKey, INTEGRATION_SCHEMA_VERSION, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import { runStagedReadonlyE2E, createOfflineProtocolTransport, readonlyStageAllocation,
  type OfflineProtocolRequest, type ReadonlyE2EStage, type ReadonlyE2EInput, type OfflineReadonlyControl } from '../src/multi-agent/staged-readonly-e2e-runner.js'
import type { TrustedHumanConfirmation } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { trustedLookup } from './trusted-authorization-fixture.js'
import { SupervisorSemanticReviewService } from '../src/multi-agent/supervisor-semantic-review-service.js'
import { SemanticReviewControlAdoptionBridge } from '../src/multi-agent/semantic-review-control-adoption-bridge.js'
import { getSingleStepCheckpoint } from '../src/multi-agent/executor-single-step-bridge.js'
import { PinnedReadonlyInput } from '../src/multi-agent/pinned-readonly-input.js'
import type { TrustedAuthorizationLookup } from '../src/multi-agent/trusted-authorization-lookup.js'
import type { ExecutionDomain } from '../src/runtime/execution-domain/index.js'
import type { TestContext } from 'node:test'

const digest = (content: string | Uint8Array) => createHash('sha256').update(content).digest('hex')

function measuredBody(chunks: Uint8Array[], suspend = false, cancelHangs = false) {
  const entered = deferred<void>()
  const state = { bytes: 0, pulls: 0, cancels: 0, stopped: false, clones: 0 }
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      entered.resolve()
      const chunk = chunks.shift()
      if (chunk) { state.pulls++; state.bytes += chunk.byteLength; controller.enqueue(chunk) }
      else if (!suspend) controller.close()
    },
    cancel() { state.cancels++; state.stopped = !cancelHangs; if (cancelHangs) return new Promise<void>(() => {}) },
  }, { highWaterMark: 0 }))
  const clone = response.clone.bind(response)
  response.clone = () => { state.clones++; return clone() }
  return { response, state, entered }
}

test('stream boundary: multi-chunk overflow cancels before draining the source', async () => {
  await harness('LIVE-A', async input => {
    const body = measuredBody(Array.from({ length: 32 }, () => new Uint8Array(8192).fill(32)))
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async () => body.response) })
    assert.equal(result.code, 'RAW_RESPONSE_TOO_LARGE')
    assert.equal(body.state.bytes, 73728)
    assert.equal(body.state.cancels, 1)
    assert.equal(body.state.stopped, true)
    assert.equal(result.toolCalls, 0)
  })
})

test('stream boundary: body timeout notifies the reader source', async context => {
  await harness('LIVE-A', async input => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const body = measuredBody([], true)
      const pending = runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async () => body.response) })
      await body.entered.promise
      context.mock.timers.tick(20001)
      const result = await pending
      assert.equal(result.status, 'FAILED')
      assert.equal(body.state.cancels, 1)
      assert.equal(body.state.stopped, true)
      assert.equal(result.toolCalls, 0)
    } finally { context.mock.timers.reset() }
  })
})

test('stream boundary: raw guard consumes one body without creating a tee branch', async () => {
  await harness('LIVE-A', async input => {
    let clones = -1
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      const body = measuredBody([new TextEncoder().encode(JSON.stringify(reply(request)))])
      const clone = body.response.clone
      body.response.clone = () => { const result = clone(); clones = body.state.clones; return result }
      clones = 0
      return body.response
    }) })
    assert.equal(result.status, 'COMPLETED')
    assert.equal(clones, 0)
  })
})

test('stream boundary: Fetch clone diagnostic proves an unread branch retains bytes after its peer drains', async () => {
  const body = measuredBody(Array.from({ length: 8 }, () => new Uint8Array(8192).fill(32)))
  const cloned = body.response.clone()
  assert.equal((await cloned.text()).length, 65536)
  assert.equal(body.response.bodyUsed, false)
  assert.equal(body.state.bytes, 65536)
  const before = body.state.pulls
  assert.equal((await body.response.text()).length, 65536)
  assert.equal(body.state.pulls, before, 'The unread branch supplies all bytes without asking the source again')
})

test('stream boundary: Adapter parses reconstructed bytes without re-reading the original Response', async () => {
  await harness('LIVE-C', async input => {
    let count = 0
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      count++
      const response = measuredBody([new TextEncoder().encode(JSON.stringify(reply(request)))]).response
      response.text = async () => { throw new Error('Original text must not be read') }
      response.json = async () => { throw new Error('Original JSON must not be read') }
      response.clone = () => { throw new Error('Original must not be cloned') }
      return response
    }) })
    assert.equal(result.status, 'COMPLETED', result.code); assert.equal(result.checkpointApproved, true)
    assert.equal(count, 4); assert.equal(result.toolCalls, 1)
    assert.equal(result.budget!.hasEstimatedUsage, false)
  })
})
type Json = Record<string, any>
function json(data: unknown, status = 200) { return new Response(JSON.stringify(data), { status, headers: { 'x-request-id': 'offline-request' } }) }
function reply(request: OfflineProtocolRequest): Json {
  if (request.role === 'executor') return { choices: [{ finish_reason: request.ordinal === 1 ? 'tool_calls' : 'stop', message: request.ordinal === 1
    ? { role: 'assistant', content: null, tool_calls: [{ id: 'read-call', type: 'function', function: { name: 'read_file',
      arguments: JSON.stringify({ path: fixtureFilename(request) }) } }] }
    : { role: 'assistant', content: '[FINAL] Read completed' } }], usage: { prompt_tokens: 30, completion_tokens: 40, total_tokens: 70 } }
  const messages = request.body.input as { role: string; content: string }[]
  const input = JSON.parse(messages.find(message => message.role === 'user')!.content) as Json
  const opinion = input.purpose === 'INITIAL_PLAN' ? {
    binding: input.binding,
    plan: { schemaVersion: '1.0', planId: 'offline-model-plan', objective: input.task.objective, assumptions: [],
      constraints: input.task.requiredConstraints, successCriteria: input.task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
      steps: [{ id: 'read', title: 'Read file', description: 'Read approved input once', dependsOn: [], allowedTools: ['read_file'],
        expectedInputs: ['approved-input'], expectedOutputs: ['read observation'], successCriteria: [{ id: 'step-read', type: 'tool_called', target: 'read_file' }], maxAttempts: 1, optional: false }] },
    stepResources: [{ stepId: 'read', resourceIds: ['approved-input'] }],
  } : { reviewTarget: input.reviewTarget, verdict: 'SUPPORTS_COMPLETION',
    criterionAssessments: input.untrustedEvidencePacket.requiredCriterionIds.map((criterionId: string) => ({ criterionId, assessment: 'SUPPORTED',
      evidenceRefs: input.untrustedEvidencePacket.evidenceRefs.map((ref: Json) => ref.evidence_id), reason: 'Offline advisory observation' })),
    evidenceRefs: input.untrustedEvidencePacket.evidenceRefs.map((ref: Json) => ref.evidence_id), concerns: [], requestedEvidence: [],
    reason: 'Opinion does not approve execution', suggestedNextAction: 'CONTINUE_APPROVAL_PROCESS' }
  return { status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(opinion) }] }],
    usage: { input_tokens: 30, output_tokens: 40, total_tokens: 70 } }
}
function fixtureFilename(request: OfflineProtocolRequest): string {
  const messages = request.body.messages as { role: string; content: string }[]
  return (JSON.parse(messages.find(message => message.role === 'user')!.content) as Json).resources[0]
}

function paddedReply(request: OfflineProtocolRequest, size: number, multibyte = false): Uint8Array {
  const data = reply(request)
  if (multibyte) data.padding = '\u754c'.repeat(10000)
  const encoded = new TextEncoder().encode(JSON.stringify(data))
  assert.ok(encoded.byteLength <= size)
  const bytes = new Uint8Array(size).fill(32)
  bytes.set(encoded)
  return bytes
}

for (const stage of ['LIVE-A', 'LIVE-B'] as const) {
  for (const [label, size, chunkSize, multibyte, contentLength] of [
    ['exact limit', 65536, 8192, false, undefined],
    ['one byte overflow', 65537, 8192, false, undefined],
    ['single huge chunk', 262144, 262144, false, undefined],
    ['UTF-8 exact limit', 65536, 997, true, '1'],
    ['UTF-8 overflow false length', 65537, 997, true, '1'],
    ['overflow invalid length', 65537, 8192, false, 'invalid'],
  ] as const) test(`stream boundary: ${stage} ${label}`, async () => {
    await harness(stage, async (input, calls) => {
      let measured: ReturnType<typeof measuredBody> | undefined, firstSignal: AbortSignal | undefined
      const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
        calls.push(request)
        if (request.ordinal > 1) return json(reply(request))
        firstSignal = request.signal
        const bytes = paddedReply(request, size, multibyte), chunks: Uint8Array[] = []
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) chunks.push(bytes.slice(offset, offset + chunkSize))
        measured = measuredBody(chunks)
        if (contentLength) measured.response.headers.set('content-length', contentLength)
        return measured.response
      }) })
      assert.ok(measured)
      assert.equal(measured.state.clones, 0)
      assert.equal(measured.response.bodyUsed, true)
      if (size <= 65536) {
        assert.equal(result.status, 'COMPLETED', result.code)
        assert.equal(measured.state.bytes, size)
        assert.equal(firstSignal!.aborted, false)
        assert.equal(result.toolCalls, stage === 'LIVE-B' ? 1 : 0)
        assert.equal(result.protocol.every(record => record.accepted), true)
      } else {
        assert.equal(result.code, 'RAW_RESPONSE_TOO_LARGE')
        assert.equal(firstSignal!.aborted, true)
        assert.equal(measured.state.cancels, 1)
        assert.equal(result.toolCalls, 0)
        assert.equal(calls.length, 1)
        assert.equal(result.budget!.consumed.provider_attempts, 1)
        assert.equal(result.budget!.hasEstimatedUsage, true)
        assert.ok(result.budget!.consumed.output_tokens > 0)
        assert.equal(result.requestTrace[0].physicalAttemptIds.length, 1)
        assert.equal(result.requestTrace[0].reservationIds.length, 1)
        assert.ok(result.traceEventIds.length > 0)
        assert.equal(result.protocol[0].usage, undefined)
      }
      const serialized = JSON.stringify(result)
      assert.ok(!serialized.includes('MINICODE_OFFLINE_PROTOCOL_SENTINEL'))
      assert.ok(!serialized.includes('NON_SENSITIVE_OFFLINE_INPUT_42'))
      assert.ok(!serialized.includes('Authorization'))
    })
  })
}

for (const [label, bytes, code] of [
  ['invalid UTF-8', new Uint8Array([0xc3, 0x28]), 'RAW_RESPONSE_UTF8_INVALID'],
  ['invalid JSON', new TextEncoder().encode('{PRIVATE_RESPONSE_BODY'), 'RAW_PROTOCOL_INVALID'],
] as const) test(`stream boundary: ${label} aborts before tools and does not leak text`, async () => {
  await harness('LIVE-B', async input => {
    let signal: AbortSignal | undefined
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      signal = request.signal
      return measuredBody([bytes]).response
    }) })
    assert.equal(result.code, code); assert.equal(signal!.aborted, true)
    assert.equal(result.toolCalls, 0); assert.equal(result.modelRequests.executor, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true)
    assert.ok(!JSON.stringify(result).includes('PRIVATE_RESPONSE_BODY'))
  })
})

test('stream boundary: read failure cancels transport and preserves estimated attempt', async () => {
  await harness('LIVE-B', async input => {
    let signal: AbortSignal | undefined
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      signal = request.signal
      return new Response(new ReadableStream({ pull(controller) { controller.error(new Error('PRIVATE_RESPONSE_BODY')) } }))
    }) })
    assert.equal(result.code, 'RAW_RESPONSE_READ_FAILED'); assert.equal(signal!.aborted, true)
    assert.equal(result.toolCalls, 0); assert.equal(result.budget!.consumed.provider_attempts, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true)
    assert.ok(!JSON.stringify(result).includes('PRIVATE_RESPONSE_BODY'))
  })
})

test('stream boundary: Ark second-response overflow preserves the first tool fact', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      calls.push(request)
      return request.ordinal === 1 ? json(reply(request)) : measuredBody([new Uint8Array(65537)]).response
    }) })
    assert.equal(result.code, 'RAW_RESPONSE_TOO_LARGE'); assert.equal(result.toolCalls, 1)
    assert.equal(result.fileDigestVerified, true); assert.equal(calls.length, 2)
    assert.equal(result.budget!.consumed.provider_attempts, 2); assert.equal(result.budget!.consumed.tool_calls, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true); assert.equal(result.requestTrace.length, 2)
  })
})

for (const cancelHangs of [false, true]) test(`stream boundary: timeout aborts transport, cancel hangs=${cancelHangs}`, async context => {
  await harness('LIVE-B', async (input, calls) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const body = measuredBody([], true, cancelHangs)
    let signal: AbortSignal | undefined
    try {
      const pending = runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
        calls.push(request); signal = request.signal; return body.response
      }) })
      await body.entered.promise
      context.mock.timers.tick(20000)
      const result = await pending
      assert.equal(result.code, 'RESPONSE_BODY_TIMEOUT')
      assert.equal(body.state.cancels, 1); assert.equal(body.state.stopped, !cancelHangs)
      assert.equal(body.response.body!.locked, false)
      assert.equal(signal!.aborted, true); assert.equal(result.toolCalls, 0); assert.equal(calls.length, 1)
      assert.equal(result.protocol[0].accepted, false)
      assert.equal(result.budget!.hasEstimatedUsage, true); assert.equal(result.budget!.consumed.provider_attempts, 1)
      assert.equal(result.requestTrace.length, 1)
      context.mock.timers.tick(20000); await drainContinuations()
      assert.equal(calls.length, 1)
    } finally { context.mock.timers.reset() }
  })
})

test('stream boundary: explicit task cancellation stops a pending body without affecting another task', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const controller = new AbortController(), body = measuredBody([], true)
    let signal: AbortSignal | undefined
    const pending = runStagedReadonlyE2E({ ...input, signal: controller.signal, transport: createOfflineProtocolTransport(async request => {
      calls.push(request); signal = request.signal; return body.response
    }) })
    await body.entered.promise; controller.abort()
    const result = await pending
    assert.equal(result.code, 'TASK_CANCELLED'); assert.equal(signal!.aborted, true)
    assert.equal(body.state.cancels, 1); assert.equal(body.response.body!.locked, false)
    assert.equal(result.toolCalls, 0); assert.equal(calls.length, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true)
    await drainContinuations(); assert.equal(calls.length, 1)
    await harness('LIVE-C', async other => {
      const unaffected = await runStagedReadonlyE2E(other)
      assert.equal(unaffected.status, 'COMPLETED'); assert.equal(unaffected.checkpointApproved, true)
    })
  })
})

test('stream boundary: late headers after timeout are cancelled without entering the guard or tools', async context => {
  await harness('LIVE-B', async (input, calls) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const entered = deferred<void>(), headers = deferred<Response>(), body = measuredBody([], true)
    let signal: AbortSignal | undefined
    try {
      const pending = runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
        calls.push(request); signal = request.signal; entered.resolve(); return headers.promise
      }) })
      await entered.promise; context.mock.timers.tick(20000)
      const result = await pending
      assert.equal(result.code, 'RESPONSE_BODY_TIMEOUT'); assert.equal(signal!.aborted, true)
      headers.resolve(body.response); await drainContinuations()
      assert.equal(body.state.cancels, 1); assert.equal(body.state.pulls, 0)
      assert.equal(result.toolCalls, 0); assert.equal(calls.length, 1)
      assert.equal(result.protocol[0].accepted, false)
    } finally { context.mock.timers.reset() }
  })
})

test('stream boundary: a rejected source cancellation cannot stall overflow cleanup or escape as an unhandled rejection', async () => {
  await harness('LIVE-B', async input => {
    let cancels = 0, controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const response = new Response(new ReadableStream<Uint8Array>({
      start(value) { controller = value },
      pull(value) { value.enqueue(new Uint8Array(65537)) },
      cancel() { cancels++; return Promise.reject(new Error('PRIVATE_CANCEL_ERROR')) },
    }, { highWaterMark: 0 }))
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async () => response) })
    await drainContinuations()
    assert.equal(result.code, 'RAW_RESPONSE_TOO_LARGE'); assert.equal(cancels, 1)
    assert.equal(response.body!.locked, false)
    assert.throws(() => controller!.enqueue(new Uint8Array(1)), TypeError, 'The cancelled stream rejects late chunks')
    assert.equal(result.toolCalls, 0)
    assert.ok(!JSON.stringify(result).includes('PRIVATE_CANCEL_ERROR'))
  })
})

test('stream boundary: HTTP failure aborts and cancels the unread body', async () => {
  await harness('LIVE-B', async input => {
    let cancels = 0, pulls = 0, signal: AbortSignal | undefined
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      signal = request.signal
      return new Response(new ReadableStream({ pull() { pulls++ }, cancel() { cancels++ } }, { highWaterMark: 0 }), { status: 503 })
    }) })
    assert.equal(result.code, 'PROVIDER_HTTP_FAILURE'); assert.equal(signal!.aborted, true)
    assert.equal(cancels, 1); assert.equal(pulls, 0)
    assert.equal(result.toolCalls, 0); assert.equal(result.modelRequests.executor, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1)
  })
})

test('stream boundary: pre-cancelled task starts no physical attempt', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const controller = new AbortController(); controller.abort()
    const result = await runStagedReadonlyE2E({ ...input, signal: controller.signal })
    assert.equal(result.code, 'TASK_CANCELLED'); assert.equal(calls.length, 0)
    assert.equal(result.budget!.consumed.provider_attempts, 0)
  })
})

test('stream boundary: task deadline cancels an active body even before the HTTP timer fires', async context => {
  await harness('LIVE-B', async (input, calls) => {
    const base = Date.now() + 1000, body = measuredBody([], true), entered = deferred<void>()
    let elapsed = 0, signal: AbortSignal | undefined
    context.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const approvalSource = input.control!.approvals
      const extend = <T extends { expiresAt: string }>(value: T | undefined) => value && { ...value, expiresAt: new Date(base + 600000).toISOString() }
      const control = { ...input.control!,
        approvals: Object.assign(async (ref: string) => extend(await approvalSource(ref)),
          { readCurrent: (ref: string) => {
            const current = approvalSource.readCurrent!(ref)
            return current && { generation: current.generation, value: extend(current.value)! }
          } }),
        onDomain: async () => { elapsed = 170000 } }
      const pending = runStagedReadonlyE2E({ ...input, control, clock: () => new Date(base + elapsed), transport: createOfflineProtocolTransport(async request => {
        calls.push(request); signal = request.signal; entered.resolve(); return body.response
      }) })
      await Promise.race([entered.promise, pending.then(result => { throw new Error(`Request did not start: ${result.code}`) })])
      await body.entered.promise
      elapsed = 180000; context.mock.timers.tick(10000)
      const result = await pending
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED')
      assert.equal(signal!.aborted, true); assert.equal(body.state.cancels, 1)
      assert.equal(result.toolCalls, 0); assert.equal(calls.length, 1)
      assert.equal(body.response.body!.locked, false)
    } finally { context.mock.timers.reset() }
  })
})

test('stream boundary: late transport rejection after timeout is observed and cannot restart work', async context => {
  await harness('LIVE-A', async (input, calls) => {
    const entered = deferred<void>(), response = deferred<Response>()
    context.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const pending = runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
        calls.push(request); entered.resolve(); return response.promise
      }) })
      await entered.promise; context.mock.timers.tick(20000)
      const result = await pending
      response.reject(new Error('PRIVATE_LATE_REJECTION')); await drainContinuations()
      assert.equal(result.code, 'RESPONSE_BODY_TIMEOUT'); assert.equal(calls.length, 1)
      assert.equal(result.toolCalls, 0); assert.ok(!JSON.stringify(result).includes('PRIVATE_LATE_REJECTION'))
    } finally { context.mock.timers.reset() }
  })
})

test('stream boundary: one request timeout leaves a concurrently active task signal and ledger intact', async context => {
  await harness('LIVE-A', async first => {
    await harness('LIVE-A', async second => {
      const body = measuredBody([], true), secondEntered = deferred<void>(), secondResponse = deferred<Response>()
      let secondRequest: OfflineProtocolRequest | undefined, firstSignal: AbortSignal | undefined
      context.mock.timers.enable({ apis: ['setTimeout'] })
      try {
        const failed = runStagedReadonlyE2E({ ...first, transport: createOfflineProtocolTransport(async request => {
          firstSignal = request.signal; return body.response
        }) })
        await body.entered.promise; context.mock.timers.tick(19000)
        const successful = runStagedReadonlyE2E({ ...second, transport: createOfflineProtocolTransport(async request => {
          secondRequest = request; secondEntered.resolve(); return secondResponse.promise
        }) })
        await secondEntered.promise; context.mock.timers.tick(1000)
        const failedResult = await failed
        assert.equal(failedResult.code, 'RESPONSE_BODY_TIMEOUT'); assert.equal(firstSignal!.aborted, true)
        assert.equal(secondRequest!.signal!.aborted, false)
        secondResponse.resolve(json(reply(secondRequest!)))
        const successfulResult = await successful
        assert.equal(successfulResult.status, 'COMPLETED', successfulResult.code)
        assert.notEqual(failedResult.taskId, successfulResult.taskId)
        assert.equal(failedResult.budget!.consumed.provider_attempts, 1)
        assert.equal(successfulResult.budget!.consumed.provider_attempts, 1)
        assert.equal(failedResult.budget!.hasEstimatedUsage, true)
        assert.equal(successfulResult.budget!.hasEstimatedUsage, false)
      } finally { context.mock.timers.reset() }
    })
  })
})
async function harness(stage: ReadonlyE2EStage, run: (input: ReadonlyE2EInput, calls: OfflineProtocolRequest[]) => Promise<void>,
  modify: (data: Json, request: OfflineProtocolRequest) => Promise<void> | void = () => {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-readonly-'))
  try {
    const filename = path.join(directory, 'input.txt'), content = 'NON_SENSITIVE_OFFLINE_INPUT_42'
    await writeFile(filename, content)
    const canonical = await realpath(filename)
    const calls: OfflineProtocolRequest[] = []
    const approvals = new Map<string, { decision: ReviewDecision; expiresAt: string }>()
    const humans = new Map<string, TrustedHumanConfirmation>()
    const control: OfflineReadonlyControl = { kind: 'OFFLINE_CONTROL_FIXTURE', approvals: trustedLookup(approvals), humans: trustedLookup(humans),
      approve: async candidate => {
        const ref = 'offline-approval', now = new Date().toISOString()
        approvals.set(ref, { expiresAt: new Date(Date.now() + 60000).toISOString(), decision: {
          schema_version: INTEGRATION_SCHEMA_VERSION, review_id: ref, request_id: candidate.approvalRequestId,
          task_id: candidate.handoff.task_id, run_id: candidate.binding.identity.run_id, revision_no: candidate.planRevision,
          review_stage: 'REVISION_REVIEW', decision: 'APPROVED', summary: 'Offline independent trusted control', decided_at: now,
          idempotency_key: createReviewIdempotencyKey(candidate.handoff.task_id, candidate.binding.identity.run_id, candidate.planRevision, 'REVISION_REVIEW'),
        } })
        return ref
      },
      confirm: async (request, bindingDigest, reviewDigest) => {
        const ref = 'offline-human'
        humans.set(ref, { confirmationId: ref, authorityId: request.candidate.handoff.source_agent_id, role: 'supervisor', source: 'TRUSTED_HUMAN_CONFIRMATION',
          bindingDigest, reviewId: request.review!.evidence.reviewId, reviewDigest, confirmedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60000).toISOString(), revoked: false })
        return ref
      } }
    const input: ReadonlyE2EInput = { stage, taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}`, filename: canonical, expectedDigest: digest(content), control,
      transport: createOfflineProtocolTransport(async request => { calls.push(request); const data = reply(request); await modify(data, request); return json(data) }) }
    await run(input, calls)
  } finally { await rm(directory, { recursive: true, force: true }) }
}

for (const mode of ['normal', 'clock-human-revoke', 'human-prepare-revoke', 'approval-prepare-revoke',
  'human-reissue', 'approval-reissue', 'clock-throw', 'clock-nan', 'clock-cancel'] as const) {
  test(`staged authorization purity and final Checkpoint coordination: ${mode}`, async context => {
    await harness('LIVE-C', async (input, calls) => {
      const base = Date.now() + 1000, controller = new AbortController()
      let finalQueryReturned = false, triggered = false, decisionQueries = 0, clocksInPureReads = 0
      let humanCurrent = true, approvalCurrent = true, humanGeneration = 0, approvalGeneration = 0
      let checkpoint: NonNullable<ReturnType<typeof getSingleStepCheckpoint>> | undefined
      type DecisionLookup = { lookupDecision: (ref: string) => Promise<unknown> }
      const prototype = SemanticReviewControlAdoptionBridge.prototype as unknown as DecisionLookup
      const lookupDecision = prototype.lookupDecision
      context.mock.method(prototype, 'lookupDecision', async function (this: DecisionLookup, ref: string) {
        const record = await lookupDecision.call(this, ref)
        if (record && ++decisionQueries === 2) finalQueryReturned = true
        return record
      })
      const changeAuthority = () => {
        if (!finalQueryReturned || triggered || mode === 'normal') return
        triggered = true
        if (mode === 'clock-human-revoke' || mode === 'human-prepare-revoke') humanCurrent = false
        if (mode === 'approval-prepare-revoke') approvalCurrent = false
        if (mode === 'human-reissue') humanGeneration++
        if (mode === 'approval-reissue') approvalGeneration++
        if (mode === 'clock-cancel') controller.abort()
      }
      const decorate = <T>(lookup: TrustedAuthorizationLookup<T>, kind: 'approval' | 'human'): TrustedAuthorizationLookup<T> => {
        const available = () => kind === 'approval' ? approvalCurrent : humanCurrent
        return Object.assign(async (ref: string) => available() ? lookup(ref) : undefined, {
          prepareCurrent(ref: string) {
            lookup.prepareCurrent?.(ref)
            if ((kind === 'approval' && ['human-prepare-revoke', 'human-reissue', 'approval-reissue'].includes(mode))
              || (kind === 'human' && mode === 'approval-prepare-revoke')) changeAuthority()
          },
          readCurrent(ref: string) {
            const record = available() ? lookup.readCurrent!(ref) : undefined
            const generation = kind === 'approval' ? approvalGeneration : humanGeneration
            return record && { generation: `${record.generation}:${generation}`, value: record.value }
          },
        })
      }
      const control = input.control!
      const result = await runStagedReadonlyE2E({ ...input, signal: controller.signal,
        control: { ...control, approvals: decorate(control.approvals, 'approval'), humans: decorate(control.humans, 'human'),
          confirm: async (...args) => {
            checkpoint = getSingleStepCheckpoint(args[0].result, args[0].domain, args[0].checkpointId)
            return control.confirm(...args)
          } },
        clock: () => {
          const stack = new Error().stack ?? ''
          if (stack.includes('readCurrent')) clocksInPureReads++
          if (mode.startsWith('clock-') && stack.includes('prepareCurrent')) changeAuthority()
          if (triggered && mode === 'clock-throw') throw new Error('OFFLINE_COORDINATION_CLOCK_FAILURE')
          return new Date(triggered && mode === 'clock-nan' ? NaN : base)
        },
      })
      assert.equal(clocksInPureReads, 0, 'formal pure reads must never invoke the injected clock')
      assert.ok(checkpoint)
      assert.deepEqual(result.modelRequests, { supervisor: 2, executor: 2 })
      assert.equal(calls.length, 4); assert.equal(result.toolCalls, 1)
      assert.equal(result.budget!.consumed.provider_attempts, 4)
      assert.equal(result.budget!.consumed.tool_calls, 1)
      for (const ledger of [result.budget!.supervisor, result.budget!.executor]) {
        assert.ok(ledger)
        assert.ok(Object.values(ledger.reserved).every(value => value === 0))
      }
      if (mode === 'normal') {
        assert.equal(result.status, 'COMPLETED', result.code)
        assert.equal(result.checkpointApproved, true); assert.equal(checkpoint.status, 'APPROVED')
      } else {
        assert.equal(triggered, true, 'fault must run after the final asynchronous decision query')
        assert.notEqual(result.status, 'COMPLETED')
        assert.equal(result.checkpointApproved, false, 'revoked or changed authority must prevent Checkpoint approval')
        assert.notEqual(checkpoint.status, 'APPROVED'); assert.equal(checkpoint.barrier.active, true)
      }
    })
  })
}

for (const stage of ['LIVE-A', 'LIVE-B', 'LIVE-C'] as const) test(`${stage}: actual production modules complete only the selected offline stage`, async () => {
  await harness(stage, async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.status, 'COMPLETED', result.code)
    assert.deepEqual(result.modelRequests, { supervisor: stage === 'LIVE-A' ? 1 : stage === 'LIVE-C' ? 2 : 0, executor: stage === 'LIVE-A' ? 0 : 2 })
    assert.equal(result.toolCalls, stage === 'LIVE-A' ? 0 : 1)
    assert.equal(result.checkpointApproved, stage === 'LIVE-C')
    assert.equal(result.network, 'NETWORK_DISABLED'); assert.equal(result.realDualModelE2E, 'NOT_VERIFIED')
    assert.equal(calls.length, stage === 'LIVE-A' ? 1 : stage === 'LIVE-B' ? 2 : 4)
    assert.equal(result.requestTrace.length, calls.length)
    for (const record of result.requestTrace) { assert.match(record.logicalRequestId, /^logical-/); assert.equal(record.physicalAttemptIds.length, 1); assert.equal(record.reservationIds.length, 1) }
    assert.equal(result.budget!.consumed.provider_attempts, calls.length)
    assert.equal(result.budget!.consumed.turns, stage === 'LIVE-C' ? 3 : 1)
    assert.equal(result.budget!.consumed.agent_attempts, 0); assert.equal(result.budget!.consumed.revisions, 0)
    assert.equal(result.budget!.hasEstimatedUsage, false)
    assert.equal(result.budget!.consumed.output_tokens, calls.length * 40)
    assert.ok(result.traceEventIds.length > 0, 'Both role traces must be observable')
    const serialized = JSON.stringify(result)
    assert.ok(!serialized.includes('NON_SENSITIVE_OFFLINE_INPUT_42'), 'File content must stay out of runner result')
    assert.ok(!serialized.includes('MINICODE_OFFLINE_PROTOCOL_SENTINEL'), 'No credentials'); assert.ok(!serialized.includes('Authorization'), 'No Authorization')
    if (stage === 'LIVE-C') assert.equal(result.budget!.supervisor!.reservations.length, 2)
  })
})

for (const stage of ['LIVE-A', 'LIVE-B', 'LIVE-C'] as const) test(`${stage}: missing or forged capability cannot enable network`, async () => {
  await harness(stage, async (input, calls) => {
    for (const transport of [undefined, { kind: 'OFFLINE_RESPONSE_FIXTURE' as const }]) {
      const result = await runStagedReadonlyE2E({ ...input, transport })
      assert.equal(result.code, 'NETWORK_DISABLED'); assert.equal(result.status, 'BLOCKED'); assert.equal(calls.length, 0)
      assert.equal(result.budget, undefined)
    }
  })
})

const invalidArk: [string, (data: Json) => void, string][] = [
  ['length finish', data => { data.choices[0].finish_reason = 'length' }, 'ARK_FINISH_REASON_INVALID'],
  ['missing finish', data => { delete data.choices[0].finish_reason }, 'ARK_FINISH_REASON_INVALID'],
  ['extra tool', data => { data.choices[0].message.tool_calls.push(structuredClone(data.choices[0].message.tool_calls[0])) }, 'ARK_TOOL_COUNT_INVALID'],
  ['shell tool', data => { data.choices[0].message.tool_calls[0].function.name = 'run_command' }, 'ARK_TOOL_IDENTITY_INVALID'],
  ['missing call ID', data => { delete data.choices[0].message.tool_calls[0].id }, 'ARK_TOOL_IDENTITY_INVALID'],
  ['wrong call type', data => { data.choices[0].message.tool_calls[0].type = 'other' }, 'ARK_TOOL_IDENTITY_INVALID'],
  ['malformed arguments', data => { data.choices[0].message.tool_calls[0].function.arguments = '{' }, 'RAW_PROTOCOL_INVALID'],
  ['outside path', data => { data.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ path: path.resolve('package.json') }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['traversal path', data => { data.choices[0].message.tool_calls[0].function.arguments = JSON.stringify({ path: '../input.txt' }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['offset', data => { const fn = data.choices[0].message.tool_calls[0].function; fn.arguments = JSON.stringify({ ...JSON.parse(fn.arguments), offset: 1 }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['unknown arguments', data => { const fn = data.choices[0].message.tool_calls[0].function; fn.arguments = JSON.stringify({ ...JSON.parse(fn.arguments), command: 'ignored' }) }, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE'],
  ['partial usage', data => { delete data.usage.completion_tokens }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['missing usage', data => { delete data.usage }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['negative usage', data => { data.usage.prompt_tokens = -1 }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['fractional usage', data => { data.usage.prompt_tokens = 1.5 }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['incorrect usage total', data => { data.usage.total_tokens = 99 }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['string usage', data => { data.usage.prompt_tokens = '30' }, 'RAW_USAGE_INVALID_OR_PARTIAL'],
  ['extra choice', data => { data.choices.push(structuredClone(data.choices[0])) }, 'ARK_CHOICE_INVALID'],
  ['wrong role', data => { data.choices[0].message.role = 'system' }, 'ARK_CHOICE_INVALID'],
  ['wrong model', data => { data.model = 'unapproved-model' }, 'RAW_MODEL_MISMATCH'],
]
for (const [name, mutate, code] of invalidArk) test(`LIVE-B rejects ${name} before entering read tool`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.code, code); assert.equal(result.status, 'FAILED'); assert.equal(result.toolCalls, 0)
    assert.equal(calls.length, 1); assert.equal(result.checkpointApproved, false)
    assert.equal(result.budget!.executor!.consumed.provider_attempts, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true)
    assert.equal(result.requestTrace[0].physicalAttemptIds.length, 1)
  }, data => mutate(data))
})

for (const [name, mutate] of [
  ['invalid plan JSON', (data: Json) => { data.output[0].content[0].text = '{' }],
  ['missing plan binding', (data: Json) => { const plan = JSON.parse(data.output[0].content[0].text); delete plan.binding; data.output[0].content[0].text = JSON.stringify(plan) }],
  ['incomplete status', (data: Json) => { data.status = 'incomplete' }],
  ['Supervisor tool output', (data: Json) => { data.output = [{ type: 'function_call', name: 'read_file', arguments: '{}' }] }],
  ['partial Responses Usage', (data: Json) => { delete data.usage.input_tokens }],
] as const) test(`LIVE-A ${name} stops without Handoff or Executor`, async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0)
    assert.equal(result.checkpointApproved, false); assert.equal(result.modelRequests.executor, 0)
    assert.equal(result.budget!.consumed.provider_attempts, 1)
  }, data => mutate(data))
})

for (const [name, mutate] of [
  ['second tool call', (data: Json) => { data.choices[0].message.tool_calls = [{ id: 'second', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }],
  ['length final', (data: Json) => { data.choices[0].finish_reason = 'length' }],
  ['empty final', (data: Json) => { data.choices[0].message.content = '' }],
  ['partial final Usage', (data: Json) => { delete data.usage.prompt_tokens }],
] as const) test(`LIVE-B rejects ${name} after retaining first tool and request facts`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.status, 'FAILED'); assert.equal(result.toolCalls, 1); assert.equal(result.fileDigestVerified, true)
    assert.equal(calls.length, 2); assert.equal(result.budget!.consumed.provider_attempts, 2); assert.equal(result.budget!.consumed.tool_calls, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true)
  }, (data, request) => { if (request.ordinal === 2) mutate(data) })
})

test('oversized file, directory, symlink and unapproved digest are rejected before any model request', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const directory = path.dirname(input.filename), link = path.join(directory, 'directory-link')
    await symlink(directory, link, 'junction')
    for (const filename of [directory, link]) {
      const result = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`, filename })
      assert.equal(result.code, 'INPUT_NOT_REGULAR_FILE'); assert.equal(calls.length, 0)
    }
    const invalidDigest = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`, expectedDigest: '0'.repeat(64) })
    assert.equal(invalidDigest.code, 'INPUT_DIGEST_CHANGED')
    await writeFile(input.filename, 'x'.repeat(1025))
    const oversized = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}` })
    assert.equal(oversized.code, 'INPUT_TOO_LARGE'); assert.equal(calls.length, 0)
  })
})

for (const replacement of [false, true]) test(`file ${replacement ? 'identity replacement' : 'digest change'} after preflight cannot start another request`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    const transport = createOfflineProtocolTransport(async request => {
      calls.push(request)
      if (replacement) await rename(input.filename, input.filename + '.old')
      await writeFile(input.filename, 'changed after preflight')
      return json(reply(request))
    })
    const result = await runStagedReadonlyE2E({ ...input, transport })
    assert.equal(result.code, replacement ? 'INPUT_IDENTITY_CHANGED' : 'INPUT_DIGEST_CHANGED')
    assert.equal(result.fileDigestVerified, false); assert.equal(calls.length, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.equal(result.checkpointApproved, false)
  })
})

test('invalid static sum, lower model budget and lower tool budget fail closed', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-B')
    const invalid = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, taskCap: { ...defaults.taskCap, provider_attempts: 1 } } })
    assert.match(invalid.code, /TASK_BUDGET_ALLOCATION_EXCEEDED/); assert.equal(calls.length, 0)
    const noModel = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`,
      allocation: { ...defaults, executorAllocation: { ...defaults.executorAllocation, provider_attempts: 0 } } })
    assert.notEqual(noModel.status, 'COMPLETED'); assert.equal(calls.length, 0)
    const noTool = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`,
      allocation: { ...defaults, executorAllocation: { ...defaults.executorAllocation, tool_calls: 0 } } })
    assert.notEqual(noTool.status, 'COMPLETED'); assert.equal(calls.length, 0); assert.equal(noTool.toolCalls, 0)
  })
})

test('one Executor physical permit cannot fund a second model call', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-B')
    const result = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, executorAllocation: { ...defaults.executorAllocation, provider_attempts: 1 } } })
    assert.equal(calls.length, 1); assert.equal(result.toolCalls, 1); assert.notEqual(result.status, 'COMPLETED')
    assert.equal(result.budget!.consumed.provider_attempts, 1)
  })
})

test('planning consumes the same Supervisor permit pool needed by review', async () => {
  await harness('LIVE-C', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-C')
    const result = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, supervisorAllocation: { ...defaults.supervisorAllocation, provider_attempts: 1 } } })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(result.modelRequests.supervisor, 1); assert.equal(calls.length, 3)
    assert.equal(result.checkpointApproved, false); assert.equal(result.budget!.supervisor!.consumed.provider_attempts, 1)
  })
})

test('HUMAN_REQUIRED cannot be satisfied by model support alone', async () => {
  await harness('LIVE-C', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, confirm: async () => undefined } })
    assert.equal(result.status, 'BLOCKED'); assert.equal(result.code, 'PENDING_HUMAN_CONFIRMATION')
    assert.equal(calls.length, 4); assert.equal(result.checkpointApproved, false)
  })
})

test('missing synchronous authority and missing approval stop before Executor', async () => {
  await harness('LIVE-C', async (input, calls) => {
    const noSource = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, approvals: async () => undefined } })
    assert.equal(noSource.code, 'TRUSTED_CONTROL_SOURCE_REQUIRED'); assert.equal(calls.length, 0)
    const noApproval = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, approve: async () => undefined } })
    assert.equal(noApproval.code, 'HANDOFF_APPROVAL_REQUIRED'); assert.equal(calls.length, 1)
  })
})

for (const status of ['cancel', 'block', 'revoke'] as const) test(`authority ${status} while response waits blocks tool and subsequent requests`, async () => {
  await harness('LIVE-B', async (input, calls) => {
    let domain: Parameters<NonNullable<OfflineReadonlyControl['onDomain']>>[0] | undefined
    let approved: Awaited<ReturnType<OfflineReadonlyControl['approvals']>>
    const transport = createOfflineProtocolTransport(async request => {
      calls.push(request)
      if (status === 'cancel') await domain!.cancel()
      else if (status === 'block') await domain!.block()
      else approved = undefined
      return json(reply(request))
    })
    const original = input.control!
    const approvals = Object.assign(async () => approved, { readCurrent: () => approved ? { generation: 'issued', value: approved } : undefined })
    const control: OfflineReadonlyControl = { ...original, approvals,
      approve: async candidate => { const ref = await original.approve(candidate); approved = await original.approvals(ref!); return ref },
      onDomain: async value => { domain = value } }
    const result = await runStagedReadonlyE2E({ ...input, transport, control })
    assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0); assert.equal(result.checkpointApproved, false)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.notEqual(result.status, 'COMPLETED')
  })
})

test('actual output overrun remains recorded and blocks tool/new model work', async () => {
  await harness('LIVE-B', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.equal(result.code, 'ACCOUNTING_EXCEEDED'); assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0)
    assert.equal(result.budget!.executor!.consumed.output_tokens, 1000); assert.equal(result.budget!.hasEstimatedUsage, false)
    assert.ok(result.budget!.roleAccountingExceeded.executor.includes('output_tokens'))
  }, data => { data.usage.completion_tokens = 1000; data.usage.total_tokens = 1030 })
})

test('HTTP 503 is retained as one failed estimated attempt without task or HTTP retry', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => { calls.push(request); return json({ error: 'offline HTTP failure' }, 503) }) })
    assert.equal(result.code, 'PROVIDER_HTTP_FAILURE'); assert.equal(calls.length, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.equal(result.budget!.hasEstimatedUsage, true)
  })
})

test('same Task/Run cannot repeat a completed stage and acquire fresh ledgers', async () => {
  await harness('LIVE-A', async (input, calls) => {
    assert.equal((await runStagedReadonlyE2E(input)).status, 'COMPLETED')
    const repeated = await runStagedReadonlyE2E(input)
    assert.equal(repeated.code, 'TASK_BUDGET_ALLOCATION_CONFLICT'); assert.equal(calls.length, 1)
  })
})

for (const [criterionType, expected] of [['tool_not_called', 'FAIL'], ['custom_evaluator', 'INCONCLUSIVE']] as const) test(`LIVE-C deterministic ${expected} stops before semantic review or human approval`, async () => {
  await harness('LIVE-C', async (input, calls) => {
    let confirmations = 0
    const result = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, confirm: async () => { confirmations++; return undefined } } })
    assert.equal(result.deterministicValidation, expected); assert.equal(result.checkpointApproved, false)
    assert.equal(calls.length, 3); assert.equal(result.modelRequests.supervisor, 1); assert.equal(confirmations, 0)
  }, (data, request) => {
    if (request.role === 'supervisor' && request.ordinal === 1) {
      const plan = JSON.parse(data.output[0].content[0].text) as Json
      plan.plan.steps[0].successCriteria[0].type = criterionType
      data.output[0].content[0].text = JSON.stringify(plan)
    }
  })
})

for (const forged of [false, true]) test(`LIVE-C ${forged ? 'forged Checkpoint approval in review JSON' : 'semantic concerns'} cannot approve`, async () => {
  await harness('LIVE-C', async (input, calls) => {
    const result = await runStagedReadonlyE2E(input)
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(result.checkpointApproved, false); assert.equal(calls.length, 4)
  }, (data, request) => {
    if (request.role === 'supervisor' && request.ordinal === 2) {
      const opinion = JSON.parse(data.output[0].content[0].text) as Json
      if (forged) opinion.checkpointApproved = true
      else { opinion.verdict = 'CONCERNS'; opinion.concerns = ['Offline concern']; opinion.criterionAssessments.forEach((item: Json) => { item.assessment = 'CONCERN' }) }
      data.output[0].content[0].text = JSON.stringify(opinion)
    }
  })
})

test('deadline expiry after a response stops before tool work and never repeats the task', async () => {
  await harness('LIVE-B', async (input, calls) => {
    let offset = 0
    const result = await runStagedReadonlyE2E({ ...input, clock: () => new Date(Date.now() + offset), transport: createOfflineProtocolTransport(async request => {
      calls.push(request); offset += 180001; return json(reply(request))
    }) })
    assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); assert.equal(result.toolCalls, 0); assert.equal(calls.length, 1)
    assert.equal(result.budget!.consumed.provider_attempts, 1)
  })
})

test('a transport connection exception is not retried and keeps estimated sent accounting', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => { calls.push(request); throw new TypeError('offline transport exception') }) })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 1)
    assert.equal(result.budget!.hasEstimatedUsage, true); assert.equal(result.budget!.consumed.provider_attempts, 1)
    assert.equal(result.requestTrace[0].physicalAttemptIds.length, 1)
  })
})

test('raw oversized response and unbounded allocation are rejected', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-A')
    const cap = { ...defaults.taskCap, input_tokens: 32000 }
    const larger = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, taskCap: cap, supervisorAllocation: { ...defaults.supervisorAllocation, input_tokens: 32000 } } })
    assert.equal(larger.code, 'STAGE_BUDGET_TOO_LARGE'); assert.equal(calls.length, 0)
    const huge = await runStagedReadonlyE2E({ ...input, runId: `run-${randomUUID()}`, transport: createOfflineProtocolTransport(async request => {
      calls.push(request); return json({ status: 'completed', extra: 'x'.repeat(65536) })
    }) })
    assert.equal(huge.code, 'RAW_RESPONSE_TOO_LARGE'); assert.equal(calls.length, 1)
  })
})

test('Supervisor zero physical allocation refuses planning before transmission', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const defaults = readonlyStageAllocation('LIVE-A')
    const result = await runStagedReadonlyE2E({ ...input, allocation: { ...defaults, supervisorAllocation: { ...defaults.supervisorAllocation, provider_attempts: 0 } } })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 0)
    assert.equal(result.budget!.consumed.provider_attempts, 0)
  })
})

test('configuration-shaped data cannot replace fixed providers, credential refs or enable real transport', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const data = { ...input, transport: undefined, allowNetwork: true, networkAuthorization: true,
      supervisorCredentialRef: 'env:UNAUTHORIZED_KEY', executorCredentialRef: 'env:UNAUTHORIZED_KEY' }
    const blocked = await runStagedReadonlyE2E(data)
    assert.equal(blocked.code, 'NETWORK_DISABLED'); assert.equal(calls.length, 0)
  })
})

for (const altered of ['binding', 'expired'] as const) test(`HUMAN_REQUIRED rejects ${altered} confirmation from the trusted lookup`, async () => {
  await harness('LIVE-C', async (input, calls) => {
    const original = input.control!.humans
    const expiredAt = altered === 'expired' ? new Date(Date.now() - 1000).toISOString() : ''
    const change = (value: TrustedHumanConfirmation) => ({ ...value,
      ...(altered === 'binding' ? { bindingDigest: '0'.repeat(64) } : { expiresAt: expiredAt }) })
    const humans = Object.assign(async (ref: string) => { const value = await original(ref); return value && change(value) },
      { readCurrent: (ref: string) => { const current = original.readCurrent!(ref); return current && { ...current, value: change(current.value) } } })
    const result = await runStagedReadonlyE2E({ ...input, control: { ...input.control!, humans } })
    assert.equal(result.code, 'HUMAN_CONFIRMATION_INVALID'); assert.equal(result.checkpointApproved, false); assert.equal(calls.length, 4)
  })
})

test('non UTF-8 input is refused before requests even with matching byte digest', async () => {
  await harness('LIVE-A', async (input, calls) => {
    const bytes = Buffer.from([0xff, 0xfe])
    await writeFile(input.filename, bytes)
    const result = await runStagedReadonlyE2E({ ...input, expectedDigest: digest(bytes) })
    assert.equal(result.code, 'INPUT_NOT_UTF8'); assert.equal(calls.length, 0)
  })
})

for (const stage of ['LIVE-B', 'LIVE-C'] as const) test(`${stage}: an unresolved trusted confirmation stops at the task deadline`, async context => {
  await harness(stage, async (input, calls) => {
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const never = async () => { entered(); return new Promise<string>(() => undefined) }
    context.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const control = { ...input.control!, ...(stage === 'LIVE-B' ? { approve: never } : { confirm: never }) }
      const pending = runStagedReadonlyE2E({ ...input, control })
      await waiting
      context.mock.timers.tick(180001)
      const result = await pending
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED')
      assert.equal(result.checkpointApproved, false)
      assert.equal(calls.length, stage === 'LIVE-B' ? 0 : 4)
      assert.equal(result.budget!.consumed.provider_attempts, calls.length)
    } finally { context.mock.timers.reset() }
  })
})

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
const drainContinuations = () => new Promise<void>(resolve => setImmediate(resolve))
type FinalLookupPoint = 'final-verification' | 'adoption-authorization' | 'adoption-human'

/** Hooks mark real service entry; the gated lookup and every control decision still use production code. */
async function finalLookupCase(context: TestContext, point: FinalLookupPoint,
  exercise: (state: {
    advance: (milliseconds: number) => void; setTrustedElapsed: (milliseconds: number) => void; elapsed: () => number; release: () => void
    pending: ReturnType<typeof runStagedReadonlyE2E>; settled: () => boolean; closed: () => number
    assertDescriptorClosed: () => Promise<void>; domain: ExecutionDomain
    checkpoint: NonNullable<ReturnType<typeof getSingleStepCheckpoint>>; calls: OfflineProtocolRequest[]
    revoke: () => void; background: () => Promise<void>
  }) => Promise<void>, verificationDelay = 0) {
  await harness('LIVE-C', async (input, calls) => {
    const entered = deferred<void>(), gate = deferred<void>(), background = deferred<void>()
    const baseTime = Date.now() + 1000
    let elapsed = 0, armed = false, used = false, settled = false, closed = 0, revoked = false
    let domain!: ExecutionDomain, checkpoint!: NonNullable<ReturnType<typeof getSingleStepCheckpoint>>
    let fileHandle: { stat: () => Promise<unknown> } | undefined
    const reviewPrototype = SupervisorSemanticReviewService.prototype
    const adoptionPrototype = SemanticReviewControlAdoptionBridge.prototype
    const originalVerify = reviewPrototype.lookupVerifiedReview, originalAdopt = adoptionPrototype.adopt
    const originalClose = PinnedReadonlyInput.prototype.close
    const clock = () => new Date(baseTime + elapsed)
    const decorate = <T extends { expiresAt: string }>(lookup: TrustedAuthorizationLookup<T>, kind: 'authorization' | 'human'): TrustedAuthorizationLookup<T> => {
      const extend = (value: T | undefined) => value && { ...value, expiresAt: new Date(baseTime + 600000).toISOString() }
      return Object.assign(async (ref: string) => {
        if (armed && !used && ((point === 'adoption-human') === (kind === 'human'))) {
          used = true; entered.resolve(); await gate.promise
        }
        return revoked ? undefined : extend(await lookup(ref))
      }, { readCurrent: (ref: string) => {
        const current = revoked ? undefined : lookup.readCurrent!(ref)
        return current && { generation: current.generation, value: extend(current.value)! }
      } })
    }
    reviewPrototype.lookupVerifiedReview = async function (...args) {
      checkpoint = getSingleStepCheckpoint(args[1].result, args[1].domain, args[1].checkpointId)!
      if (point === 'final-verification') armed = true
      try {
        const result = await originalVerify.apply(this, args)
        if (verificationDelay && !armed) { elapsed += verificationDelay; context.mock.timers.tick(verificationDelay) }
        return result
      }
      finally { if (point === 'final-verification') background.resolve() }
    }
    adoptionPrototype.adopt = async function (...args) {
      if (point !== 'final-verification') armed = true
      try { return await originalAdopt.apply(this, args) }
      finally { if (point !== 'final-verification') background.resolve() }
    }
    PinnedReadonlyInput.prototype.close = async function () {
      await originalClose.call(this)
      fileHandle = (this as unknown as { handle: { stat: () => Promise<unknown> } }).handle
      closed++
    }
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = runStagedReadonlyE2E({ ...input, clock, control: { ...input.control!,
      approvals: decorate(input.control!.approvals, 'authorization'), humans: decorate(input.control!.humans, 'human'),
      onDomain: async value => { domain = value } } })
    void pending.then(() => { settled = true })
    try {
      await entered.promise
      await exercise({ advance: milliseconds => { elapsed += milliseconds; context.mock.timers.tick(milliseconds) },
        setTrustedElapsed: milliseconds => { elapsed = milliseconds }, elapsed: () => elapsed,
        release: () => gate.resolve(), pending, settled: () => settled, closed: () => closed, domain, checkpoint, calls,
        revoke: () => { revoked = true }, background: () => background.promise,
        assertDescriptorClosed: async () => {
          assert.equal(closed, 1)
          await assert.rejects(fileHandle!.stat(), { code: 'EBADF' })
        } })
    } finally {
      gate.resolve(); await pending; await background.promise
      context.mock.timers.reset()
      reviewPrototype.lookupVerifiedReview = originalVerify; adoptionPrototype.adopt = originalAdopt
      PinnedReadonlyInput.prototype.close = originalClose
    }
  })
}

for (const point of ['final-verification', 'adoption-authorization', 'adoption-human'] as const)
  test(`final Deadline: ${point} ends waiting and closes descriptor at the original deadline`, { timeout: 5000 }, async context => {
    await finalLookupCase(context, point, async state => {
      state.advance(180000)
      await drainContinuations()
      const result = await state.pending
      assert.equal(state.settled(), true, 'Runner must settle even while the final lookup is unresolved')
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); assert.equal(result.checkpointApproved, false)
      await state.assertDescriptorClosed()
      assert.equal(state.calls.length, 4); assert.equal(result.toolCalls, 1)
      assert.equal(result.budget!.consumed.provider_attempts, 4); assert.equal(result.budget!.consumed.tool_calls, 1)
      assert.equal(result.budget!.reserved.provider_attempts, 0); assert.equal(result.budget!.reserved.tool_calls, 0)
      assert.ok(result.traceEventIds.length > 0, 'Completed work must retain trace references')
      assert.equal(state.domain.status, 'CANCELLED')
      assert.throws(() => state.domain.assertExecutionAllowed(), /CANCELLED|barrier is active/)
      // Even a trusted clock rewind cannot restore the terminated run's commit authority.
      state.setTrustedElapsed(0)
      state.release(); await state.background(); await drainContinuations()
      assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.checkpoint.decision, undefined)
      assert.equal(state.calls.length, 4)
      assert.equal(state.domain.trace.read().filter(event => event.event_type === 'CHECKPOINT_DECIDED').length, 0)
      const ledger = await state.domain.budget.getLedgerSnapshot()
      assert.deepEqual(ledger.consumed, result.budget!.executor!.consumed)
    })
  })

for (const point of ['final-verification', 'adoption-authorization', 'adoption-human'] as const) {
  test(`final Deadline: ${point} completed just before deadline remains legal`, async context => {
    await finalLookupCase(context, point, async state => {
      state.advance(179999); state.release()
      const result = await state.pending
      assert.equal(result.status, 'COMPLETED', result.code); assert.equal(result.checkpointApproved, true)
      assert.equal(state.checkpoint.status, 'APPROVED'); assert.equal(state.calls.length, 4)
      await state.assertDescriptorClosed()
      const decisions = state.domain.trace.read().filter(event => event.event_type === 'CHECKPOINT_DECIDED')
      // Runtime and its control bridge both trace the same single decision.
      assert.equal(new Set(decisions.map(event => event.decision_id)).size, 1)
      assert.equal(decisions[0].decision_id, state.checkpoint.decision!.decision_id)
    })
  })
  test(`final Deadline: ${point} returns after trusted expiry before timer delivery`, async context => {
    await finalLookupCase(context, point, async state => {
      state.setTrustedElapsed(180001); state.release()
      const result = await state.pending
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); assert.equal(result.checkpointApproved, false)
      await state.background(); await state.assertDescriptorClosed()
      assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.checkpoint.decision, undefined)
      assert.equal(state.calls.length, 4)
    })
  })
}

for (const competing of ['revoke', 'BLOCKED', 'CANCELLED'] as const)
  test(`final Deadline: adoption timeout concurrent with ${competing} never commits`, async context => {
    await finalLookupCase(context, 'adoption-human', async state => {
      if (competing === 'revoke') state.revoke()
      else if (competing === 'BLOCKED') await state.domain.block()
      else await state.domain.cancel()
      state.advance(180000)
      const result = await state.pending
      assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); await state.assertDescriptorClosed()
      state.release(); await state.background(); await drainContinuations()
      assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.checkpoint.decision, undefined)
      assert.equal(state.calls.length, 4); assert.equal(result.toolCalls, 1)
      assert.equal(result.budget!.consumed.provider_attempts, 4)
      if (competing !== 'revoke') assert.equal(state.domain.status, competing)
    })
  })

test('final Deadline: verification and adoption share one absolute deadline', async context => {
  await finalLookupCase(context, 'adoption-authorization', async state => {
    assert.equal(state.elapsed(), 90000)
    state.advance(89999); await drainContinuations()
    assert.equal(state.settled(), false, 'Only one millisecond of the original task allowance remains')
    state.advance(1)
    const result = await state.pending
    assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED'); await state.assertDescriptorClosed()
    state.release(); await state.background()
    assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.calls.length, 4)
  }, 90000)
})

test('final Deadline: a real timer expiry revokes authority even if the trusted clock has not advanced', async context => {
  await finalLookupCase(context, 'adoption-human', async state => {
    state.advance(180000); state.setTrustedElapsed(0)
    const result = await state.pending
    assert.equal(result.code, 'TASK_DEADLINE_EXCEEDED')
    state.release(); await state.background()
    assert.notEqual(state.checkpoint.status, 'APPROVED'); assert.equal(state.calls.length, 4)
    await state.assertDescriptorClosed()
  })
})

test('the fixed 20-second HTTP timeout also stops a response body that never completes', { timeout: 25000 }, async () => {
  await harness('LIVE-A', async (input, calls) => {
    const result = await runStagedReadonlyE2E({ ...input, transport: createOfflineProtocolTransport(async request => {
      calls.push(request)
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')) } }))
    }) })
    assert.notEqual(result.status, 'COMPLETED'); assert.equal(calls.length, 1); assert.equal(result.toolCalls, 0)
    assert.equal(result.budget!.consumed.provider_attempts, 1); assert.equal(result.budget!.hasEstimatedUsage, true)
    assert.equal(result.requestTrace[0].physicalAttemptIds.length, 1)
  })
})
