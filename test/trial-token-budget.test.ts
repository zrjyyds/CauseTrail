import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { TrialTokenBudget, TrialBudgetPause, createTokenBudgetJournal, inspectTokenBudgetJournal } from '../src/multi-agent/trial-token-budget.js'
import { createTrialProviders } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { createTestOnlyBoundedTrialConsent, bindTokenTrialConsent, bindBoundedTrialConsent, readBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { CODEX2API_EXECUTOR_RESPONSE_CONTRACT, CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { parseResponsesUsage } from '../src/real-agent/responses-usage.js'
import { runBudgetOperation, awaitBudgetApproval, runHumanApproval } from '../src/multi-agent/trial-run-lifecycle.js'
import { tokenFixture as fixture, h } from './trial-token-budget-fixture.js'

it('normal accounting: actual usage, cache/reasoning subsets, cross-Attempt accumulation', () => {
  const f = fixture()
  f.request('one'); assert.equal(f.budget.snapshot().remainingTokens, 495900)
  f.budget.settle('one', { input_tokens: 100, output_tokens: 50, total_tokens: 150, input_tokens_details: { cached_tokens: 70 }, output_tokens_details: { reasoning_tokens: 20 } }, { model: f.grant.roles.SUPERVISOR.model, sha256: h })
  f.budget.setResumePoint({ ...f.point, attemptId: f.grant.attempts.B })
  f.request('two'); f.settle('two', 200, 30)
  const state = f.budget.snapshot()
  assert.equal(state.actualTokens, 380); assert.equal(state.remainingTokens, 499620)
  assert.equal(state.requests[0].usage!.cachedInputTokens, 70); assert.equal(state.requests[0].usage!.reasoningTokens, 20)
  assert.equal(state.roles.SUPERVISOR.requests, 2); assert.equal(state.requests[1].attemptId, f.grant.attempts.B)
})

it('first insufficient tokens pause before send; signed approval resumes same Run without reset', () => {
  const f = fixture({ maxRunTokens: 4200 })
  f.request('one'); f.settle('one')
  assert.throws(() => f.request('two'), TrialBudgetPause)
  let state = f.budget.snapshot()
  assert.equal(state.status, 'PAUSED_AWAITING_HUMAN_APPROVAL'); assert.equal(state.requests.length, 1)
  const approval = f.extension()
  f.budget.applyExtension(approval, f.point); f.request('two'); f.settle('two')
  state = f.budget.snapshot()
  assert.equal(state.runId, f.task.runId); assert.equal(state.actualTokens, 300); assert.equal(state.resumeCount, 1)
  assert.equal(state.addedTokens, 50); assert.throws(() => f.budget.applyExtension(approval, f.point), /REPLAY/)
})

it('80 percent warning is nonblocking; request cap pauses then extends', () => {
  const f = fixture({ maxSupervisorRequests: 5 })
  for (let i = 0; i < 4; i++) { f.request(String(i)); f.settle(String(i)) }
  assert.ok(f.events.some(event => event.kind === 'BUDGET_WARNING')); assert.equal(f.budget.snapshot().status, 'RUNNING')
  f.request('last'); f.settle('last')
  assert.throws(() => f.request('denied'), TrialBudgetPause); assert.equal(f.budget.snapshot().requests.length, 5)
  f.budget.applyExtension(f.extension(), f.point); f.request('new'); f.settle('new')
  assert.equal(f.budget.snapshot().roles.SUPERVISOR.requests, 6)
})

for (const fault of ['missing', 'malformed', 'timeout', 'overflow', 'duplicate'] as const) it('Usage fail-safe: ' + fault, () => {
  const f = fixture(); f.request('one')
  if (fault === 'timeout') f.budget.uncertain('one', 'TIMED_OUT', 'TRIAL_TIMEOUT')
  else if (fault === 'duplicate') { f.settle('one'); assert.throws(() => f.settle('one'), /REPLAY/); assert.equal(f.budget.snapshot().actualTokens, 150); return }
  else if (fault === 'overflow') assert.throws(() => f.settle('one', 4001, 99), /EXCEEDS_RESERVATION/)
  else assert.throws(() => f.budget.settle('one', fault === 'missing' ? undefined : { input_tokens: 1, output_tokens: 2, total_tokens: 9 }, { model: f.grant.roles.SUPERVISOR.model, sha256: h }), /USAGE_UNKNOWN/)
  const state = f.budget.snapshot()
  assert.equal(state.status, 'BUDGET_NOT_VERIFIED'); assert.throws(() => f.request('two'), /NOT_RUNNING/)
  if (fault !== 'overflow') { assert.equal(state.unknownReservedTokens, 4100); assert.equal(state.totalTokens, null); assert.equal(state.remainingTokens, 495900) }
  else assert.equal(state.actualTokens, 4100)
})

it('atomic duplicate admission cannot consume twice; unknown prevents extension', async () => {
  const f = fixture()
  const results = await Promise.allSettled([1, 2].map(async () => f.request('same')))
  assert.equal(results.filter(value => value.status === 'fulfilled').length, 1)
  assert.equal(f.budget.snapshot().reservedTokens, 4100)
  f.budget.uncertain('same', 'UNKNOWN', 'TRIAL_REMOTE_UNKNOWN')
  assert.throws(() => f.budget.applyExtension({}, f.point)); assert.equal(f.budget.snapshot().unknownReservedTokens, 4100)
})

for (const attack of ['cross run', 'old budget', 'wrong point', 'wrong signature', 'expired', 'extra timeout', 'denied'] as const) it('signed extension attack: ' + attack, () => {
  const f = fixture({ maxRunTokens: 1 }); assert.throws(() => f.request('one'), TrialBudgetPause)
  const approval = f.extension(payload => {
    if (attack === 'cross run') payload.runId = 'other'
    if (attack === 'old budget') payload.previousBudgetDigest = '0'.repeat(64)
    if (attack === 'expired') payload.expiresAt = '2020-01-01T00:00:00.000Z'
    if (attack === 'denied') payload.decision = 'DENY'
    if (attack === 'extra timeout') (payload.limits as any).maxModelRequestDurationMs = 999999
  })
  if (attack === 'wrong signature') approval.signature = Buffer.alloc(64).toString('base64')
  const point = attack === 'wrong point' ? { ...f.point, sourceSha256: 'b'.repeat(64) } : f.point
  if (attack === 'denied') { f.budget.applyExtension(approval, point); assert.equal(f.budget.snapshot().status, 'BUDGET_EXTENSION_DENIED') }
  else assert.throws(() => f.budget.applyExtension(approval, point))
  assert.throws(() => f.request('no-send')); assert.equal(f.budget.snapshot().actualTokens, 0)
})

it('active/wait/wall accumulate monotonically; approval never extends absolute TTL', () => {
  let utc = Date.now(), mono = 100
  const f = fixture({ maxRunDurationMs: 2000 }, { utc: () => utc, monotonic: () => mono })
  mono += 1200; utc -= 60000
  assert.throws(() => f.request('one'), TrialBudgetPause)
  mono += 7000; utc += 7000
  f.budget.applyExtension(f.extension(), f.point)
  const state = f.budget.snapshot()
  assert.equal(state.activeExecutionDurationMs, 1200); assert.equal(state.humanApprovalWaitDurationMs, 7000)
  assert.equal(state.totalWallClockDurationMs, 8200); assert.equal(state.addedExecutionDurationMs, 200)
  mono += 3600000
  assert.throws(() => f.request('expired'), /AUTHORIZATION_EXPIRED/)
  assert.equal(f.budget.snapshot().status, 'BLOCKED_AUTHORIZATION_EXPIRED')
})

for (const kind of ['TOOL', 'VALIDATOR', 'COORDINATOR', 'CHECKPOINT'] as const) it(kind + ' deadline cancels, cleans, preserves error, cannot complete', async () => {
  const f = fixture(); let cancelled = false, cleaned = 0
  await assert.rejects(runBudgetOperation(f.budget, { kind, name: 'offline-stall', attemptId: f.point.attemptId, timeoutMs: 5,
    execute: signal => new Promise(() => signal!.addEventListener('abort', () => { cancelled = true })), cancel: async () => { cleaned++ } }), /DEADLINE_EXCEEDED/)
  assert.equal(cancelled, true); assert.equal(cleaned, 1); assert.equal(f.budget.snapshot().operations[0].status, 'TIMED_OUT')
  f.budget.finish(true); assert.notEqual(f.budget.snapshot().status, 'COMPLETED'); assert.match(f.budget.snapshot().firstError!.code, /DEADLINE_EXCEEDED/)
})

it('independent rejection or stale source prevents synthetic completion', () => {
  for (const validator of ['REJECTED', 'NOT_VERIFIED']) {
    const f = fixture(); f.budget.recordAcceptance({ validator, checkpoint: 'ACCEPTED', coordinator: 'TASK_COMPLETED', sourceSha256: h, candidateSha256: h })
    f.budget.finish(true); assert.equal(f.budget.snapshot().status, 'FAILED')
  }
  const f = fixture(); f.budget.recordAcceptance({ validator: 'ACCEPTED', checkpoint: 'ACCEPTED', coordinator: 'TASK_COMPLETED', sourceSha256: 'b'.repeat(64), candidateSha256: h })
  f.budget.finish(true); assert.equal(f.budget.snapshot().status, 'FAILED')
})

it('durable journal is exclusive, hashed and cannot be reset on restart; persistence fails closed', () => {
  const f = fixture(), root = mkdtempSync(path.join(tmpdir(), 'token-budget-offline-')), file = path.join(root, 'run.jsonl')
  const journal = createTokenBudgetJournal(file)
  const budget = new TrialTokenBudget({ task: f.task, grant: f.grant, evidenceRef: file, append: journal.append })
  budget.setResumePoint(f.point); budget.reserve('SUPERVISOR', 'crash', f.point.attemptId, 2100); journal.close()
  assert.throws(() => createTokenBudgetJournal(file), /EEXIST/)
  const events = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  let prior = '0'.repeat(64)
  for (const event of events) { const { digest, ...payload } = event; assert.equal(payload.previousDigest, prior); assert.equal(sha256Canonical(payload), digest); prior = digest }
  assert.equal(events.at(-1).state.requests[0].status, 'RESERVED')
  const inspection = inspectTokenBudgetJournal(readFileSync(file, 'utf8'), f.task.taskId, f.task.runId)
  assert.equal(inspection.resume, 'BLOCKED_TRUSTED_CAPABILITIES_REQUIRED'); assert.deepEqual(inspection.uncertainRequests, ['crash'])
  assert.throws(() => inspectTokenBudgetJournal(readFileSync(file, 'utf8').slice(0, -1), f.task.taskId, f.task.runId), /PARTIAL/)
  assert.throws(() => new TrialTokenBudget({ task: f.task, grant: f.grant, evidenceRef: file, append() { throw new Error('disk') } }), /PERSISTENCE_FAILED/)
})

it('v2 rejects legacy binding, offline-to-LIVE elevation and duplicate owners', () => {
  const f = fixture(), consent = createTestOnlyBoundedTrialConsent(f.task, f.grant)
  assert.throws(() => readBoundedTrialConsent(consent, f.task, 'LIVE'), /CAPABILITY_REQUIRED/)
  assert.throws(() => bindBoundedTrialConsent(consent, f.task, 'OFFLINE'), /MODE_MISMATCH/)
  bindTokenTrialConsent(consent, f.task, 'OFFLINE')
  assert.throws(() => bindTokenTrialConsent(consent, f.task, 'OFFLINE'), /OWNER_REJECTED/)
})

it('two actual Responses adapters map endpoint-specific Usage, output caps and multi-round accumulation OFFLINE', async () => {
  const f = fixture(); let sends = 0
  const transport: typeof fetch = async (_url, init) => {
    sends++; const body = JSON.parse(String(init!.body)); assert.equal(body.max_output_tokens, 100)
    const executor = body.model === f.grant.roles.EXECUTOR.model
    return new Response(JSON.stringify({ id: 'offline-' + sends, model: body.model, status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'offline' }] }],
      usage: executor ? { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 5 } }
        : { input_tokens: 80, output_tokens: 20, total_tokens: 100 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, liveTask: f.task,
    boundedConsent: createTestOnlyBoundedTrialConsent(f.task, f.grant), transports: { SUPERVISOR: transport, EXECUTOR: transport }, readCredential: () => 'OFFLINE_NOT_A_KEY', claimRequest() {} })
  providers.runBudget!.setResumePoint(f.point)
  try {
    for (const role of ['SUPERVISOR', 'EXECUTOR', 'EXECUTOR'] as const) {
      const model = providers.modelFor(role), provider = providers.routerFor(role).select(model).provider
      const step = await provider.request({ model, messages: [{ role: 'user', content: 'offline' }], tools: [], request_identity: { logical_request_id: randomUUID() },
        invocation_identity: { task_id: f.task.taskId, run_id: f.task.runId, session_id: 'session', agent_id: role } })
      assert.equal(step.usage!.totalTokens, 100)
      if (role === 'EXECUTOR') { assert.equal(step.usage!.cachedInputTokens, 30); assert.equal(step.usage!.reasoningTokens, 5) }
    }
    const state = providers.snapshot().runMetrics!
    assert.equal(sends, 3); assert.equal(state.actualTokens, 300); assert.equal(state.roles.EXECUTOR.requests, 2)
    assert.equal(state.requests[1].rawUsageDigest, sha256Canonical(state.requests[1].rawUsage))
  } finally { await providers.dispose() }
})

it('Usage mapping rejects mixed formats and invalid subsets; derived total needs actual components', () => {
  assert.equal(parseResponsesUsage({ prompt_tokens: 5, completion_tokens: 2 }), undefined)
  assert.equal(parseResponsesUsage({ input_tokens: 5, output_tokens: 2, input_tokens_details: { cached_tokens: 6 } }), undefined)
  assert.equal(parseResponsesUsage({ input_tokens: 5, output_tokens: 2 })!.totalTokensSource, 'SUM_OF_REPORTED_COMPONENTS')
})

for (const cause of ['unbound alias', 'unrelated model', 'missing model', 'missing ID', 'incomplete', 'missing Usage'] as const) {
  it('Codex2API Executor response stops safely: ' + cause, async () => {
    const f = fixture({ usageOverrunPolicy: 'WARN_AND_CONTINUE' })
    const role = f.grant.roles.EXECUTOR
    const contract = CODEX2API_EXECUTOR_RESPONSE_CONTRACT
    Object.assign(role, { usageFormat: 'RESPONSES', maxOutputTokens: 4096, contextWindowTokens: 32768,
      ...(cause === 'unbound alias' ? {} : { responseContract: contract }) })
    let sends = 0
    const transport: typeof fetch = async (target, request) => {
      sends++
      assert.equal(String(target), role.endpoint)
      assert.equal(JSON.parse(String(request?.body)).model, role.model)
      return new Response(JSON.stringify({
        id: cause === 'missing ID' ? undefined : 'resp-test',
        model: cause === 'missing model' ? undefined : cause === 'unrelated model' ? 'other-model' : contract.observedAlias,
        status: cause === 'incomplete' ? 'incomplete' : 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixture' }] }],
        usage: cause === 'missing Usage' ? undefined : { input_tokens: 1462, output_tokens: 438, total_tokens: 1900 },
      }))
    }
    const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, liveTask: f.task,
      boundedConsent: createTestOnlyBoundedTrialConsent(f.task, f.grant), transports: { SUPERVISOR: transport, EXECUTOR: transport },
      readCredential: () => 'OFFLINE_NOT_A_KEY', claimRequest() {} })
    try {
      const roleName = 'EXECUTOR', model = providers.modelFor(roleName)
      const provider = providers.routerFor(roleName).select(model).provider
      const request = () => provider.request({ model, messages: [{ role: 'user', content: 'offline' }], tools: [],
        request_identity: { logical_request_id: randomUUID() }, invocation_identity: { task_id: f.task.taskId, run_id: f.task.runId,
          session_id: 'session', agent_id: roleName } })
      await assert.rejects(request, /TRIAL_PROVIDER_STOPPED_NO_RETRY/)
      const state = providers.runBudget!.snapshot()
      assert.equal(state.status, 'BUDGET_NOT_VERIFIED')
      assert.equal(state.requests[0].usageStatus, cause === 'missing Usage' ? 'USAGE_UNKNOWN' : 'REPORTED')
      assert.equal(state.actualTokens, cause === 'missing Usage' ? 0 : 1900)
      assert.equal(state.unknownReservedTokens, cause === 'missing Usage' ? role.maxInputTokens + 4096 : 0)
      if (cause !== 'incomplete') assert.equal(state.firstError?.code, cause === 'missing Usage' ? 'TRIAL_TOKEN_USAGE_UNKNOWN'
        : cause === 'missing ID' ? 'TRIAL_TOKEN_RESPONSE_ID_REQUIRED' : 'TRIAL_RESPONSE_MODEL_MISMATCH')
      await assert.rejects(request)
      assert.equal(sends, 1)
    } finally { await providers.dispose() }
  })
}

it('approval wait cancels at absolute TTL without paid dispatch', async () => {
  const f = fixture({ maxRunTokens: 1 }); let now = Date.now()
  const shortGrant = { ...f.grant, expiresAt: new Date(now + 15).toISOString() }
  const b = new TrialTokenBudget({ grant: shortGrant, task: f.task, append() {}, evidenceRef: 'offline', clock: { utc: () => now, monotonic: () => now } })
  b.setResumePoint(f.point); assert.throws(() => b.reserve('SUPERVISOR', 'x', f.point.attemptId, 2100), TrialBudgetPause)
  await assert.rejects(awaitBudgetApproval(b, b.snapshot().pending!, async (_request, signal) => new Promise(() => signal.addEventListener('abort', () => { now += 100 })), async () => f.point), /AUTHORIZATION_EXPIRED/)
  assert.equal(b.snapshot().status, 'BLOCKED_AUTHORIZATION_EXPIRED')
})

it('underestimated input blocks further sends even with enough full reservation', () => {
  const f = fixture(); f.request('one')
  assert.throws(() => f.settle('one', 2101, 20), /EXCEEDS_ESTIMATE/)
  assert.equal(f.budget.snapshot().actualTokens, 2121); assert.throws(() => f.request('two'), /NOT_RUNNING/)
  f.budget.block('TRIAL_CLEANUP_NOT_VERIFIED'); assert.equal(f.budget.snapshot().budgetVerified, false)
})

it('Run deadline pauses before tools, never starts work beyond the current active budget', async () => {
  const f = fixture({ maxRunDurationMs: 1 }); let calls = 0
  await assert.rejects(runBudgetOperation(f.budget, { kind: 'TOOL', name: 'never-started', attemptId: f.point.attemptId,
    timeoutMs: 500, execute: async () => { calls++ } }), TrialBudgetPause)
  assert.equal(calls, 0); assert.equal(f.budget.snapshot().status, 'PAUSED_AWAITING_HUMAN_APPROVAL')
  assert.equal(f.budget.snapshot().operations.length, 0)
})

it('first IPC failure survives cleanup failure; Coordinator cannot continue', async () => {
  const f = fixture()
  await assert.rejects(runBudgetOperation(f.budget, { kind: 'VALIDATOR', name: 'offline-ipc', attemptId: f.point.attemptId,
    timeoutMs: 1000, execute: async () => { throw new Error('TRIAL_NATIVE_OWNER_EOF') }, cancel: async () => { throw new Error('CLEANUP_FAILED') } }), /OWNER_EOF/)
  assert.equal(f.budget.snapshot().firstError!.code, 'TRIAL_NATIVE_OWNER_EOF'); assert.throws(() => f.request('later'), /NOT_RUNNING/)
})

it('outer Checkpoint cancellation reaches human wait and releases its timer', async () => {
  const f = fixture(); let cancelled = false, cleaned = 0
  await assert.rejects(runBudgetOperation(f.budget, { kind: 'CHECKPOINT', name: 'human-wait', attemptId: f.point.attemptId, timeoutMs: 15,
    execute: signal => runHumanApproval(f.budget, 'CHECKPOINT', humanSignal => new Promise(() => {
      humanSignal!.addEventListener('abort', () => { cancelled = true })
    }), f.grant.expiresAt, signal), cancel: async () => { cleaned++ } }), /DEADLINE_EXCEEDED/)
  assert.ok(cancelled); assert.equal(cleaned, 1); assert.equal(f.budget.snapshot().humanApprovalPhase, null)
  assert.equal(f.budget.snapshot().operations[0].status, 'TIMED_OUT')
})

for (const failure of ['settlement', 'IPC'] as const) it('durable operation failure still cancels and cleans: ' + failure, async () => {
  const f = fixture(); let cleaned = 0, cancelled = false
  const budget = new TrialTokenBudget({ task: f.task, grant: f.grant, evidenceRef: 'OFFLINE', append(event) {
    if (event.kind === 'OPERATION_ENDED') throw new Error('OFFLINE_DISK_FAILURE')
  } })
  budget.setResumePoint(f.point)
  await assert.rejects(runBudgetOperation(budget, { kind: 'VALIDATOR', name: 'durable-failure', attemptId: f.point.attemptId, timeoutMs: 1000,
    execute: async signal => { signal!.addEventListener('abort', () => { cancelled = true }); if (failure === 'IPC') throw new Error('TRIAL_NATIVE_OWNER_EOF'); return true },
    cancel: async () => { cleaned++ } }), failure === 'IPC' ? /OWNER_EOF/ : /EVIDENCE_PERSISTENCE_FAILED/)
  assert.ok(cancelled); assert.equal(cleaned, 1); assert.equal(budget.snapshot().status, 'BLOCKED_UNSAFE_RESUME')
  assert.equal(budget.snapshot().firstError!.code, failure === 'IPC' ? 'TRIAL_NATIVE_OWNER_EOF' : 'TRIAL_TOKEN_EVIDENCE_PERSISTENCE_FAILED')
  assert.throws(() => budget.reserve('SUPERVISOR', 'later', f.point.attemptId, 100), /PERSISTENCE_FAILED/)
})

for (const expiry of ['active', 'authorization'] as const) it('cleanup crossing ' + expiry + ' deadline cannot produce completed Run', () => {
  let now = Date.now(), mono = 0
  const f = fixture({ maxRunDurationMs: 1000 }, { utc: () => now, monotonic: () => mono })
  f.budget.recordAcceptance({ validator: 'ACCEPTED', checkpoint: 'ACCEPTED', coordinator: 'TASK_COMPLETED', sourceSha256: h, candidateSha256: h })
  mono += expiry === 'active' ? 1001 : 3600001; now += mono
  f.budget.finish(true)
  assert.equal(f.budget.snapshot().status, expiry === 'active' ? 'BLOCKED_UNSAFE_RESUME' : 'BLOCKED_AUTHORIZATION_EXPIRED')
  assert.match(f.budget.snapshot().firstError!.code, expiry === 'active' ? /ACTIVE_DEADLINE/ : /AUTHORIZATION_EXPIRED/)
})

for (const scenario of ['missing', 'http', 'timeout', 'budget pause'] as const) it('actual Provider send boundary fault injection: ' + scenario, async () => {
  const f = fixture({ maxModelRequestDurationMs: 15, ...(scenario === 'budget pause' ? { maxRunTokens: 1 } : {}) })
  let sends = 0, aborted = false
  const transport: typeof fetch = async (_target, init) => {
    sends++
    if (scenario === 'timeout') return new Promise(() => init!.signal!.addEventListener('abort', () => { aborted = true }))
    if (scenario === 'http') return new Response('{}', { status: 503 })
    return new Response(JSON.stringify({ model: f.grant.roles.SUPERVISOR.model, id: 'missing', status: 'completed', output: [] }))
  }
  const p = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS, liveTask: f.task,
    boundedConsent: createTestOnlyBoundedTrialConsent(f.task, f.grant), transports: { SUPERVISOR: transport, EXECUTOR: transport },
    readCredential: () => 'OFFLINE_NOT_A_KEY', claimRequest() {} })
  p.runBudget!.setResumePoint(f.point)
  const model = p.modelFor('SUPERVISOR'), provider = p.routerFor('SUPERVISOR').select(model).provider
  const input = { model, messages: [{ role: 'user' as const, content: 'offline' }], tools: [],
    invocation_identity: { task_id: f.task.taskId, run_id: f.task.runId, session_id: 'test', agent_id: 'test' } }
  try {
    await assert.rejects(provider.request(input)); const state = p.runBudget!.snapshot()
    if (scenario === 'budget pause') { assert.equal(sends, 0); assert.equal(state.status, 'PAUSED_AWAITING_HUMAN_APPROVAL') }
    else { assert.equal(sends, 1); assert.equal(state.totalTokens, null); assert.equal(state.unknownReservedTokens, 4100) }
    if (scenario === 'timeout') { assert.ok(aborted); assert.equal(state.requests[0].status, 'TIMED_OUT') }
    await assert.rejects(provider.request(input)); assert.equal(sends, scenario === 'budget pause' ? 0 : 1)
  } finally { await p.dispose() }
})
