import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createControlledExecutorRunner, createControlledExecutorTerminalRunner, createExecutorSendAdmission, EXECUTOR_TRIAL_POLICY, type ExecutorConsent,
  type ExecutorDisclosure, type ControlledExecutorDependencies } from '../src/multi-agent/controlled-executor-runner.js'
import { INTEGRATION_SCHEMA_VERSION, createReviewIdempotencyKey, ReviewDecisionSchema, type ReviewDecision } from '../src/integration/supervisor-contract-v1/index.js'
import type { CandidateHandoff } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { trustedLookup } from './trusted-authorization-fixture.js'
import type { TrustedAuthorizationLookup } from '../src/multi-agent/trusted-authorization-lookup.js'
import type { LiveANodeTerminalIO } from '../src/multi-agent/live-a-node-terminal.js'

const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
function first(target: string) {
  return { model: EXECUTOR_TRIAL_POLICY.model, choices: [{ index: 0, finish_reason: 'tool_calls',
    message: { role: 'assistant', content: null, tool_calls: [{ id: 'controlled-memory-call', type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: target }) } }] } }], usage: { ...usage } }
}
function second() { return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'MEMORY_VALUE_42; completed, approved!' } }], usage: { ...usage } } }
type Options = {
  review?: (decision: ReviewDecision, candidate: CandidateHandoff) => ReviewDecision | undefined
  consent?: (consent: ExecutorConsent, disclosure: ExecutorDisclosure) => ExecutorConsent | undefined
  response?: (ordinal: number, data: ReturnType<typeof first> | ReturnType<typeof second>, state: State) => unknown | Promise<unknown>
  memorySource?: ControlledExecutorDependencies['memorySource']
  requestConsent?: (disclosure: ExecutorDisclosure, state: State) => Promise<string | undefined>
  transport?: 'OFFLINE' | 'LIVE' | 'NONE'
  credential?: boolean
  terminalIO?: LiveANodeTerminalIO
  baseTime?: number
  configureAuthorization?: (lookups: Pick<ControlledExecutorDependencies, 'reviews' | 'consents'>, state: State) => void
}
type State = { sends: number; credentials: number; bodies: Record<string, unknown>[]; target: string;
  reviews: Map<string, { decision: ReviewDecision; expiresAt: string }>; consents: Map<string, ExecutorConsent>;
  time: number; runner: ReturnType<typeof createControlledExecutorRunner>; disclosed?: ExecutorDisclosure }
function fixture(options: Options = {}): State {
  const reviews = new Map<string, { decision: ReviewDecision; expiresAt: string }>(), consents = new Map<string, ExecutorConsent>()
  // Each fixture owns its clock; formal BudgetManager still uses system time.
  const state: State = { sends: 0, credentials: 0, bodies: [], target: '', reviews, consents, time: options.baseTime ?? Date.now(), runner: undefined! }
  const lookups = { reviews: trustedLookup(reviews), consents: trustedLookup(consents) }
  options.configureAuthorization?.(lookups, state)
  const dependencies: ControlledExecutorDependencies = { workspaceRoot: process.cwd(), clock: () => new Date(state.time),
    ...lookups, memorySource: options.memorySource,
    requestReview: async candidate => {
      const ref = `review-${randomUUID()}`
      const raw: ReviewDecision = { schema_version: INTEGRATION_SCHEMA_VERSION, review_id: ref,
        request_id: candidate.approvalRequestId, task_id: candidate.handoff.task_id, run_id: candidate.binding.identity.run_id,
        revision_no: candidate.planRevision, review_stage: 'REVISION_REVIEW',
        idempotency_key: createReviewIdempotencyKey(candidate.handoff.task_id, candidate.binding.identity.run_id, candidate.planRevision, 'REVISION_REVIEW'),
        decision: 'APPROVED', summary: 'Independent simulated control review', decided_at: new Date(state.time).toISOString() }
      ReviewDecisionSchema.parse(raw)
      const decision = options.review ? options.review(raw, candidate) : raw
      if (!decision) return undefined
      reviews.set(ref, { decision, expiresAt: new Date(state.time + 60000).toISOString() }); return ref
    },
    requestConsent: async disclosure => {
      state.disclosed = disclosure; state.target = disclosure.target
      if (options.requestConsent) return options.requestConsent(disclosure, state)
      const ref = `consent-${randomUUID()}`
      const raw: ExecutorConsent = { id: ref, decision: 'APPROVED', disclosureDigest: disclosure.digest, expiresAt: disclosure.deadline }
      const consent = options.consent ? options.consent(raw, disclosure) : raw
      if (!consent) return undefined
      consents.set(ref, consent); return ref
    },
    ...(options.transport === 'NONE' ? {} : { transport: { kind: options.transport ?? 'OFFLINE',
      readCredential: () => { state.credentials++; return options.credential === false ? undefined : 'SIMULATED_ONLY' },
      fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
        state.sends++; assert.ok(state.sends <= 2); assert.equal(init?.redirect, 'error')
        state.bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        const data = state.sends === 1 ? first(state.target || state.runner.disclosure()!.target) : second()
        const result = options.response ? await options.response(state.sends, data, state) : data
        if (result instanceof Error) throw result
        if (result instanceof Response) return result
        return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
      } } }),
  }
  const runner = options.terminalIO ? createControlledExecutorTerminalRunner({ ...dependencies, terminalIO: options.terminalIO })
    : createControlledExecutorRunner(dependencies)
  state.runner = runner; return state
}

function approvingTerminal(initialRaw = false) {
  let view = '', pauses = 0
  const rawChanges: boolean[] = []
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: initialRaw,
    resume() {}, pause() { pauses++ }, setRawMode(value: boolean) { rawChanges.push(value); this.isRaw = value } })
  const externalListener = () => {}
  input.on('data', externalListener)
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true,
    write(text: string, callback: (error?: Error | null) => void) {
      view += text; queueMicrotask(() => callback())
      const match = view.match(/Confirm once: (.*)\n$/)
      if (match) setImmediate(() => input.emit('data', match[1] + '\n'))
      return true
    } })
  const io: LiveANodeTerminalIO = { input, output, isatty: () => true }
  return { io, input, output, assertReleased() {
    assert.equal(input.isRaw, initialRaw)
    assert.deepEqual(input.listeners('data'), [externalListener])
    for (const name of ['end', 'close', 'error']) assert.equal(input.listenerCount(name), 0)
    for (const name of ['close', 'error', 'drain']) assert.equal(output.listenerCount(name), 0)
    assert.deepEqual(rawChanges, [true, initialRaw]); assert.equal(pauses, 1)
  } }
}

describe('P2 per-fixture time and P3 owned terminal lifecycle regressions', () => {
  it('current independent fixtures remain valid after a real delay and run concurrently', async () => {
    const before = Date.now(), left = fixture(), right = fixture()
    assert.ok(left.time >= before && right.time >= before)
    assert.notStrictEqual(left.consents, right.consents)
    await new Promise(resolve => setTimeout(resolve, 80))
    const results = await Promise.all([left.runner.run(), right.runner.run()])
    for (const [index, app] of [left, right].entries()) {
      const r = results[index]
      assert.equal(r.contentValidation, 'PASS', JSON.stringify(r))
      assert.equal(r.physicalSends, 2); assert.equal(r.providerAttempts, 2); assert.equal(r.toolCalls, 1)
      assert.equal(r.budget!.consumed.turns, 1); assert.equal(r.budget!.consumed.tool_calls, 1)
      assert.equal(r.checkpointApproved, false); assert.equal(r.finalTaskApproved, false)
      assert.ok(Date.parse(app.runner.disclosure()!.deadline) > Date.now())
      assert.ok(Object.values(r.budget!.reserved).every(value => value === 0))
      app.runner.cancel()
    }
  })
  it('an intentionally past Grant is rejected by formal BudgetManager, not consent or protocol', async () => {
    const app = fixture({ baseTime: Date.now() - 120000 })
    const r = await app.runner.run()
    assert.ok(app.disclosed); assert.equal(app.consents.size, 1)
    assert.equal(r.code, 'BudgetExceeded'); assert.equal(r.status, 'BLOCKED')
    assert.equal(r.physicalSends, 0); assert.equal(r.providerAttempts, 0); assert.equal(r.toolCalls, 0)
    assert.ok(Date.parse(app.disclosed.deadline) < Date.now())
    assert.ok(Object.values(r.budget!.reserved).every(value => value === 0))
  })
  const failures: { name: string; options: Options; sends: number; tools: number; attempts?: number; code?: string }[] = [
    { name: 'HTTP 503', options: { response: () => new Response('{}', { status: 503 }) }, sends: 1, tools: 0 },
    { name: 'second HTTP 503', options: { response: (n, data) => n === 2 ? new Response('{}', { status: 503 }) : data }, sends: 2, tools: 1 },
    { name: 'malformed JSON', options: { response: () => new Response('{') }, sends: 1, tools: 0 },
    { name: 'first protocol', options: { response: () => ({ choices: [] }) }, sends: 1, tools: 0 },
    { name: 'invalid Usage', options: { response: (_n, data) => ({ ...data, usage: undefined }) }, sends: 1, tools: 0 },
    { name: 'second protocol', options: { response: (n, data) => n === 2 ? ({ ...data, choices: [] }) : data }, sends: 2, tools: 1 },
    { name: 'tool exception', options: { memorySource: () => { throw new Error('MEMORY_FAILURE') } }, sends: 1, tools: 1, attempts: 2 },
    { name: 'wrong content', options: { memorySource: async () => 'WRONG' }, sends: 2, tools: 1 },
    { name: 'expired formal Grant', options: {}, sends: 0, tools: 0, code: 'BudgetExceeded' },
  ]
  for (const failure of failures) {
    it(`automatically restores terminal after ${failure.name} without external cancel`, async () => {
      const terminal = approvingTerminal()
      // Deliberately expired grants are relative to this test, not module load.
      const options = failure.code === 'BudgetExceeded' ? { ...failure.options, baseTime: Date.now() - 120000 } : failure.options
      const app = fixture({ ...options, terminalIO: terminal.io })
      const r = await app.runner.run()
      terminal.assertReleased()
      assert.ok(['FAILED', 'BLOCKED'].includes(r.status), JSON.stringify(r))
      if (failure.code) assert.equal(r.code, failure.code)
      assert.equal(app.sends, failure.sends); assert.equal(r.physicalSends, failure.sends); assert.equal(r.toolCalls, failure.tools)
      // Runtime can reserve a second attempt whose physical send the observation gate rejects.
      assert.equal(r.providerAttempts, failure.attempts ?? failure.sends)
      assert.ok(Object.values(r.budget!.reserved).every(value => value === 0))
      const repeated = await app.runner.run(); assert.strictEqual(repeated, r)
      assert.equal(app.sends, failure.sends); terminal.assertReleased()
    })
  }
  for (const initialRaw of [false, true]) {
    it(`successful shared run restores original raw=${initialRaw} and preserves evidence authority`, async () => {
      const terminal = approvingTerminal(initialRaw), app = fixture({ terminalIO: terminal.io })
      const pending = app.runner.run(); assert.strictEqual(app.runner.run(), pending)
      const [r, other] = await Promise.all([pending, app.runner.run()])
      assert.strictEqual(other, r); terminal.assertReleased()
      assert.equal(r.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(r.contentValidation, 'PASS')
      assert.equal(r.checkpointApproved, false); assert.equal(r.finalTaskApproved, false)
      assert.equal((await app.runner.verifyEvidence(app.runner.evidence()!)).status, 'PASS')
      assert.equal(app.sends, 2); assert.equal(r.toolCalls, 1)
      app.runner.cancel(); app.runner.cancel(); terminal.assertReleased()
      await assert.rejects(app.runner.verifyEvidence(app.runner.evidence()!))
      assert.strictEqual(await app.runner.run(), r); assert.equal(app.sends, 2)
    })
  }
  for (const race of [false, true]) {
    it(`cancel during execution cleans only owned resources, settle race=${race}`, async () => {
      const terminal = approvingTerminal()
      let entered!: () => void, finish!: (value: unknown) => void
      const dispatched = new Promise<void>(resolve => { entered = resolve })
      const app = fixture({ terminalIO: terminal.io, response: () => new Promise(resolve => { finish = resolve; entered() }) })
      const pending = app.runner.run(); await dispatched
      assert.equal(terminal.input.isRaw, true); assert.equal(terminal.input.listenerCount('data'), 2)
      app.runner.cancel()
      if (race) finish(first(app.runner.disclosure()!.target))
      const r = await pending; terminal.assertReleased()
      assert.equal(r.code, 'EXECUTOR_CANCELLED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
      assert.ok(Object.values(r.budget!.reserved).every(value => value === 0))
      finish(first(app.runner.disclosure()!.target)); await new Promise(resolve => setImmediate(resolve))
      assert.equal((await app.runner.snapshot()).toolCalls, 0)
      assert.strictEqual(await app.runner.run(), r); assert.equal(app.sends, 1); terminal.assertReleased()
    })
  }
  it('actual response timeout automatically releases the terminal even when Fetch ignores Abort', { timeout: 30000 }, async () => {
    const terminal = approvingTerminal(), app = fixture({ terminalIO: terminal.io, response: () => new Promise(() => {}) })
    const r = await app.runner.run(); terminal.assertReleased()
    assert.equal(r.code, 'EXECUTOR_FETCH_ABORTED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
    assert.equal(r.remote, 'REMOTE_COMPLETION_UNKNOWN')
    assert.ok(Object.values(r.budget!.reserved).every(value => value === 0))
  })
})

describe('Controlled Executor coordinated authorization boundaries', () => {
  it('rechecks review after consent preparation synchronously revokes it', async () => {
    let consentCaptured = false, revocations = 0
    const app = fixture({ configureAuthorization: (lookups, state) => {
      const readConsent = lookups.consents.readCurrent!
      lookups.consents.readCurrent = ref => {
        const value = readConsent(ref)
        if (value) consentCaptured = true
        return value
      }
      lookups.consents.prepareCurrent = () => {
        if (consentCaptured && !revocations) { revocations++; state.reviews.clear() }
      }
    } })
    const result = await app.runner.run()
    assert.equal(revocations, 1); assert.equal(consentCaptured, true)
    assert.equal(result.status, 'BLOCKED'); assert.equal(app.credentials, 0)
    assert.equal(result.physicalSends, 0); assert.equal(result.providerAttempts, 0); assert.equal(result.toolCalls, 0)
    assert.equal(app.reviews.size, 0); assert.equal(app.consents.size, 1)
    assert.ok(Object.values(result.budget!.reserved).every(value => value === 0))
    assert.equal(result.checkpointApproved, false); assert.equal(result.finalTaskApproved, false)
    assert.strictEqual(await app.runner.run(), result)
  })
  for (const boundary of ['before-send', 'after-response', 'after-tool'] as const) {
    it(`synchronous preparation cancellation ${boundary} cannot continue the original stack`, async () => {
      let consentCaptured = false, armed = false, cancellations = 0
      const sends = boundary === 'before-send' ? 0 : 1, tools = boundary === 'after-tool' ? 1 : 0
      const app = fixture({
        configureAuthorization: (lookups, state) => {
          const readConsent = lookups.consents.readCurrent!
          lookups.consents.readCurrent = ref => {
            const value = readConsent(ref)
            if (value) consentCaptured = true
            return value
          }
          lookups.reviews.prepareCurrent = () => {
            if (!cancellations && (boundary === 'before-send' ? consentCaptured : armed)) {
              cancellations++; state.runner.cancel(); state.runner.cancel()
            }
          }
        },
        response: (_ordinal, data) => { if (boundary === 'after-response') armed = true; return data },
        memorySource: async () => { if (boundary === 'after-tool') armed = true; return 'MEMORY_VALUE_42' },
      })
      const result = await app.runner.run()
      assert.equal(cancellations, 1); assert.equal(consentCaptured, true)
      assert.equal(result.code, 'EXECUTOR_CANCELLED'); assert.equal(result.domainStatus, 'CANCELLED')
      assert.equal(app.sends, sends); assert.equal(result.physicalSends, sends)
      assert.equal(result.providerAttempts, sends); assert.equal(result.toolCalls, tools)
      assert.equal(result.budget!.consumed.provider_attempts, sends); assert.equal(result.budget!.consumed.tool_calls, tools)
      assert.deepEqual(result.budget!.accountingExceeded, [])
      assert.ok(Object.values(result.budget!.reserved).every(value => value === 0))
      assert.equal(result.checkpointApproved, false); assert.equal(result.finalTaskApproved, false)
      assert.strictEqual(await app.runner.run(), result); assert.equal(app.sends, sends)
    })
  }
  it('separates repeated coordination from pure reads without changing normal budget or Checkpoint authority', async () => {
    let prepares = 0, reads = 0, reading = false
    let probePureReads!: () => void
    const app = fixture({ configureAuthorization: (lookups, state) => {
      const observe = <T>(lookup: TrustedAuthorizationLookup<T>) => {
        const read = lookup.readCurrent!
        lookup.prepareCurrent = () => { assert.equal(reading, false); prepares++ }
        lookup.readCurrent = ref => {
          const before = prepares
          reading = true
          try {
            const value = read(ref)
            assert.equal(prepares, before); reads++
            return value
          } finally { reading = false }
        }
      }
      observe(lookups.reviews); observe(lookups.consents)
      probePureReads = () => {
        const before = prepares
        for (let i = 0; i < 5; i++) {
          for (const ref of state.reviews.keys()) assert.ok(lookups.reviews.readCurrent!(ref))
          for (const ref of state.consents.keys()) assert.ok(lookups.consents.readCurrent!(ref))
        }
        assert.equal(prepares, before, 'repeated pure reads must never coordinate')
      }
    } })
    try {
      const result = await app.runner.run()
      assert.ok(prepares > 2)
      assert.ok(reads > 2)
      probePureReads()
      assert.equal(result.contentValidation, 'PASS'); assert.equal(result.provenanceVerified, true)
      assert.equal(result.physicalSends, 2); assert.equal(result.providerAttempts, 2); assert.equal(result.toolCalls, 1)
      assert.equal(result.budget!.consumed.turns, 1); assert.equal(result.budget!.consumed.provider_attempts, 2)
      assert.equal(result.budget!.consumed.tool_calls, 1)
      assert.ok(Object.values(result.budget!.reserved).every(value => value === 0))
      assert.equal(result.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(result.checkpointStatus, 'VALIDATING')
      assert.equal(result.checkpointApproved, false); assert.equal(result.finalTaskApproved, false)
      assert.equal(result.supervisorApproval, 'NOT_PERFORMED')
      assert.equal((await app.runner.verifyEvidence(app.runner.evidence()!)).status, 'PASS')
    } finally { app.runner.cancel() }
  })
})

describe('Controlled Executor control root, simulated transport only', () => {
  it('the actual shared send hook rejects physical send three before invoking the client', () => {
    let sends = 0, allowed = true
    const admission = createExecutorSendAdmission(() => { assert.ok(allowed, 'REVOKED') })
    const leaf = () => { sends++; return 'response' }
    assert.equal(admission.dispatch(leaf), 'response'); assert.equal(admission.dispatch(leaf), 'response')
    assert.throws(() => admission.dispatch(leaf), /EXECUTOR_PHYSICAL_SEND_LIMIT/)
    assert.equal(sends, 2); assert.equal(admission.count(), 2)
    allowed = false; assert.throws(() => admission.dispatch(leaf), /REVOKED/); assert.equal(sends, 2)
  })
  it('synchronous client errors consume the same actual dispatch allowance without retries', () => {
    const admission = createExecutorSendAdmission(() => undefined)
    for (let n = 0; n < 2; n++) assert.throws(() => admission.dispatch(() => { throw new Error('CLIENT_FAILED') }), /CLIENT_FAILED/)
    assert.throws(() => admission.dispatch(() => assert.fail('THIRD_SEND')), /EXECUTOR_PHYSICAL_SEND_LIMIT/)
    assert.equal(admission.count(), 2)
  })
  it('uses formal plan/review/admission/Adapter/Runtime/content Checkpoint without final approval', async () => {
    const app = fixture(); const summary = await app.runner.run()
    assert.equal(summary.status, 'WAITING_FOR_CHECKPOINT', JSON.stringify(summary))
    assert.equal(summary.code, 'EXECUTOR_TECHNICAL_PASS_PENDING_REVIEW')
    assert.equal(summary.physicalSends, 2); assert.equal(app.sends, 2); assert.equal(summary.toolCalls, 1)
    assert.equal(summary.providerAttempts, 2); assert.equal(summary.contentValidation, 'PASS'); assert.equal(summary.provenanceVerified, true)
    assert.equal(summary.checkpointApproved, false); assert.equal(summary.finalTaskApproved, false)
    assert.equal(summary.supervisorApproval, 'NOT_PERFORMED'); assert.equal(summary.domainStatus, 'WAITING_FOR_CHECKPOINT')
    assert.equal(summary.remote, 'REMOTE_COMPLETION_UNKNOWN'); assert.equal(summary.monetaryHardCap, 'NOT_ENFORCED')
    assert.ok(Object.values(summary.budget!.reserved).every(v => v === 0))
    const disclosure = app.runner.disclosure()!; const { digest, ...fields } = disclosure
    assert.equal(digest, sha256Canonical(fields)); assert.equal(Object.isFrozen(disclosure.candidate.plan), true)
    assert.deepEqual(disclosure.policy, EXECUTOR_TRIAL_POLICY)
    assert.equal(app.bodies[0].model, EXECUTOR_TRIAL_POLICY.model); assert.equal(app.bodies[0].max_tokens, 256)
    const messages = app.bodies[1].messages as { role: string; tool_call_id?: string; content?: string }[]
    assert.equal(messages.filter(v => v.role === 'tool').length, 1)
    assert.equal(messages.find(v => v.role === 'tool')?.tool_call_id, 'controlled-memory-call')
    assert.equal(messages.find(v => v.role === 'tool')?.content, 'MEMORY_VALUE_42')
    assert.strictEqual(await app.runner.run(), summary); assert.equal(app.sends, 2)
    assert.equal((await app.runner.verifyEvidence(app.runner.evidence()!)).status, 'PASS')
    app.runner.cancel()
  })
  it('has no default live transport, credential acquisition or send', async () => {
    const app = fixture({ transport: 'NONE' }); const result = await app.runner.run()
    assert.equal(result.code, 'EXECUTOR_TRANSPORT_NOT_ENABLED'); assert.equal(app.credentials, 0); assert.equal(app.sends, 0)
  })
  it('cannot dispatch an injected LIVE leaf without the same formal gates', async () => {
    const app = fixture({ transport: 'LIVE', consent: () => undefined }); const r = await app.runner.run()
    assert.equal(r.code, 'EXECUTOR_LIVE_TERMINAL_REQUIRED'); assert.equal(app.credentials, 0); assert.equal(app.sends, 0)
  })
  for (const field of ['task_id', 'run_id', 'revision_no', 'request_id', 'review_id', 'decision', 'review_stage'] as const) {
    it(`rejects independent review mismatch ${field} before credential access`, async () => {
      const app = fixture({ review: decision => ({ ...decision,
        [field]: field === 'revision_no' ? 99 : field === 'decision' ? 'REJECTED' : field === 'review_stage' ? 'EXECUTION_REVIEW' : 'wrong' }) })
      const r = await app.runner.run(); assert.equal(r.status, 'BLOCKED'); assert.equal(app.sends, 0); assert.equal(app.credentials, 0)
    })
  }
  it('does not create a ReviewDecision when control refuses', async () => {
    const app = fixture({ review: () => undefined }); assert.equal((await app.runner.run()).code, 'EXECUTOR_INDEPENDENT_REVIEW_REQUIRED')
    assert.equal(app.sends, 0)
  })
  for (const kind of ['wrong-digest', 'expired', 'beyond-deadline', 'missing', 'expanded-tools', 'expanded-budget', 'different-model', 'different-provider',
    'wrong-task', 'wrong-run', 'wrong-candidate', 'wrong-handoff', 'wrong-grant', 'wrong-plan-revision'] as const) {
    it(`rejects unbound consent ${kind} with zero sends`, async () => {
      const app = fixture({ consent: (value, disclosure) => {
        if (kind === 'missing') return undefined
        if (kind === 'expired') return { ...value, expiresAt: new Date(Date.parse(disclosure.deadline) - 60001).toISOString() }
        if (kind === 'beyond-deadline') return { ...value, expiresAt: new Date(Date.parse(disclosure.deadline) + 60000).toISOString() }
        const changed = { ...disclosure, ...(kind === 'expanded-tools' ? { tools: ['shell'] } : {}),
          ...(kind === 'expanded-budget' ? { policy: { ...disclosure.policy, inputTokens: 99999 } } : {}),
          ...(kind === 'different-model' ? { policy: { ...disclosure.policy, model: 'other-model' } } : {}),
          ...(kind === 'different-provider' ? { policy: { ...disclosure.policy, provider: 'other-provider' } } : {}),
          ...(kind === 'wrong-task' ? { taskId: 'old-task' } : {}), ...(kind === 'wrong-run' ? { runId: 'old-run' } : {}),
          ...(kind === 'wrong-candidate' ? { candidate: { ...disclosure.candidate, approvalRequestId: 'foreign' } } : {}),
          ...(kind === 'wrong-handoff' ? { candidate: { ...disclosure.candidate, handoff: { ...disclosure.candidate.handoff, handoff_id: 'foreign' } } } : {}),
          ...(kind === 'wrong-grant' ? { grantId: 'ACK-zero-executor-grant' } : {}),
          ...(kind === 'wrong-plan-revision' ? { candidate: { ...disclosure.candidate, planRevision: 99 } } : {}) }
        return { ...value, disclosureDigest: sha256Canonical(changed) }
      } })
      const r = await app.runner.run(); assert.equal(r.status, 'BLOCKED'); assert.equal(app.sends, 0); assert.equal(app.credentials, 0)
    })
  }
  it('revocation after review but before consent prevents any credential or dispatch', async () => {
    const app = fixture({ requestConsent: async (_d, state) => { state.reviews.clear(); return undefined } })
    assert.equal((await app.runner.run()).status, 'BLOCKED'); assert.equal(app.sends, 0); assert.equal(app.credentials, 0)
  })
  it('atomically rejects a consumed license identity across two different runners', async () => {
    const license = `single-license-${randomUUID()}`
    const a = fixture({ consent: v => ({ ...v, id: license }) }), b = fixture({ consent: v => ({ ...v, id: license }) })
    const [x, y] = await Promise.all([a.runner.run(), b.runner.run()])
    assert.equal([x, y].filter(r => r.status === 'WAITING_FOR_CHECKPOINT').length, 1)
    assert.equal(a.sends + b.sends, 2); assert.equal(x.toolCalls + y.toolCalls, 1)
    a.runner.cancel(); b.runner.cancel()
  })
  it('concurrent requests for the same root share a single execution', async () => {
    const a = fixture(); const [x, y] = await Promise.all([a.runner.run(), a.runner.run()])
    assert.strictEqual(x, y); assert.equal(a.sends, 2); assert.equal(x.toolCalls, 1); a.runner.cancel()
  })

  const firstMutations: readonly [string, (data: ReturnType<typeof first>) => unknown][] = [
    ['length', d => { d.choices[0].finish_reason = 'length'; return d }],
    ['unknown finish', d => { d.choices[0].finish_reason = 'unknown'; return d }],
    ['missing finish', d => { Reflect.deleteProperty(d.choices[0], 'finish_reason'); return d }],
    ['wrong role', d => { d.choices[0].message.role = 'tool'; return d }],
    ['missing usage', d => { Reflect.deleteProperty(d, 'usage'); return d }],
    ['negative usage', d => { d.usage.prompt_tokens = -1; return d }],
    ['partial usage', d => { Reflect.deleteProperty(d.usage, 'prompt_tokens'); return d }],
    ['inconsistent usage', d => { d.usage.total_tokens++; return d }],
    ['fractional usage', d => { d.usage.prompt_tokens = 0.5; return d }],
    ['missing id', d => { Reflect.deleteProperty(d.choices[0].message.tool_calls[0], 'id'); return d }],
    ['duplicate id', d => { d.choices[0].message.tool_calls.push(d.choices[0].message.tool_calls[0]); return d }],
    ['two distinct calls', d => { d.choices[0].message.tool_calls.push({ ...d.choices[0].message.tool_calls[0], id: 'second-call' }); return d }],
    ['wrong tool', d => { d.choices[0].message.tool_calls[0].function.name = 'shell'; return d }],
    ['invalid argument JSON', d => { d.choices[0].message.tool_calls[0].function.arguments = '{'; return d }],
    ['argument schema', d => { d.choices[0].message.tool_calls[0].function.arguments = '{"path":7}'; return d }],
    ['outside resource', d => { d.choices[0].message.tool_calls[0].function.arguments = '{"path":"package.json"}'; return d }],
    ['unknown conflicting field', d => ({ ...d, error: { message: 'failed' } })],
    ['wrong model', d => ({ ...d, model: 'another-model' })],
    ['invalid JSON', () => new Response('{', { status: 200 })],
    ['empty response', () => new Response('', { status: 200 })],
    ['HTTP 503', () => new Response('{}', { status: 503 })],
    ['redirect', () => new Response('', { status: 302, headers: { location: 'https://other.invalid' } })],
    ['response overflow', () => new Response('x'.repeat(65537), { status: 200 })],
    ['fetch rejection', () => new Error('SENSITIVE_FETCH_DETAIL_NOT_FOR_SUMMARY')],
  ]
  for (const [name, mutate] of firstMutations) {
    it(`strict first response rejects ${name} before the memory tool or request two`, async () => {
      const app = fixture({ response: (n, data) => n === 1 ? mutate(data as ReturnType<typeof first>) : data })
      const r = await app.runner.run(); assert.equal(r.status, 'FAILED', JSON.stringify(r)); assert.equal(app.sends, 1)
      assert.equal(r.physicalSends, 1); assert.equal(r.toolCalls, 0); assert.equal(r.providerAttempts, 1)
      assert.ok(Object.values(r.budget!.reserved).every(v => v === 0)); assert.notEqual(r.contentValidation, 'PASS')
      assert.equal(JSON.stringify(r).includes('SENSITIVE_FETCH_DETAIL'), false)
      assert.strictEqual(await app.runner.run(), r); assert.equal(app.sends, 1)
    })
  }
  for (const kind of ['another call', 'wrong role', 'length', 'missing usage', 'HTTP failure'] as const) {
    it(`strict second response rejects ${kind} after exactly one tool, without replay`, async () => {
      const app = fixture({ response: (n, data) => {
        if (n === 1) return data
        if (kind === 'HTTP failure') return new Response('{}', { status: 503 })
        if (kind === 'another call') return first(app.target)
        const changed = second()
        if (kind === 'wrong role') changed.choices[0].message.role = 'tool'
        if (kind === 'length') changed.choices[0].finish_reason = 'length'
        if (kind === 'missing usage') Reflect.deleteProperty(changed, 'usage')
        return changed
      } })
      const r = await app.runner.run(); assert.equal(r.status, 'FAILED'); assert.equal(app.sends, 2); assert.equal(r.toolCalls, 1)
      assert.equal(r.providerAttempts, 2); assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
      assert.strictEqual(await app.runner.run(), r); assert.equal(app.sends, 2); assert.equal(r.checkpointApproved, false)
    })
  }
  it('rejects wrong actual memory content using the deterministic validator', async () => {
    const app = fixture({ memorySource: async () => 'ACTUAL_WRONG' }); const r = await app.runner.run()
    assert.equal(r.contentValidation, 'FAIL'); assert.equal(r.code, 'EXECUTOR_CONTENT_NOT_PASS'); assert.equal(r.toolCalls, 1)
    assert.equal(r.checkpointApproved, false); assert.equal(r.finalTaskApproved, false)
  })
  it('a memory source exception cannot produce provenance or second send', async () => {
    const app = fixture({ memorySource: async () => { throw new Error('MEMORY_SOURCE_FAILED') } }); const r = await app.runner.run()
    assert.equal(r.status, 'FAILED'); assert.equal(r.toolCalls, 1); assert.equal(app.sends, 1); assert.equal(r.provenanceVerified, false)
  })
  it('rehashed forged content, deep copies and foreign results cannot revalidate', async () => {
    const a = fixture(), b = fixture(); await a.runner.run(); await b.runner.run()
    const original = a.runner.evidence()!; const forged = structuredClone(original)
    assert.ok(forged.evidence)
    const tool = { ...forged.evidence.tools[0], output: 'FORGED', outputDigest: sha256Canonical('FORGED') }
    const { evidenceDigest: _digest, ...core } = { ...forged.evidence, tools: [tool] }
    await assert.rejects(a.runner.verifyEvidence({ ...forged, evidence: { ...core, evidenceDigest: sha256Canonical(core) } }), /EXECUTOR_EVIDENCE_NOT_ISSUED/)
    await assert.rejects(a.runner.verifyEvidence(structuredClone(original)), /EXECUTOR_EVIDENCE_NOT_ISSUED/)
    await assert.rejects(a.runner.verifyEvidence(b.runner.evidence()!), /EXECUTOR_EVIDENCE_NOT_ISSUED/)
    assert.equal((await a.runner.verifyEvidence(original)).status, 'PASS'); a.runner.cancel(); b.runner.cancel()
  })
  it('cancel before run leaves credentials and Fetch untouched', async () => {
    const app = fixture(); app.runner.cancel(); const r = await app.runner.run()
    assert.equal(r.status, 'BLOCKED'); assert.equal(app.credentials, 0); assert.equal(app.sends, 0)
  })
  it('cancel after first send prevents the memory tool despite a late valid response', async () => {
    const app = fixture({ response: async (_n, data) => { app.runner.cancel(); await Promise.resolve(); return data } })
    const r = await app.runner.run(); assert.equal(r.status, 'FAILED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
    assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
  })
  it('review revocation during a send stops tools and further requests', async () => {
    const app = fixture({ response: (_n, data, state) => { state.reviews.clear(); return data } })
    const r = await app.runner.run(); assert.equal(r.status, 'FAILED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
  })
  it('deadline advanced during first response prevents subsequent actions', async () => {
    const app = fixture({ response: (_n, data, state) => { state.time += 60001; return data } })
    const r = await app.runner.run(); assert.equal(r.status, 'FAILED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
  })
  it('cancellation invalidates old technical PASS and refuses revalidation', async () => {
    const app = fixture(); const r = await app.runner.run(); assert.equal(r.contentValidation, 'PASS')
    app.runner.cancel(); await assert.rejects(app.runner.verifyEvidence(app.runner.evidence()!))
    assert.equal((await app.runner.snapshot()).status, 'FAILED'); assert.equal(app.sends, 2)
  })
  for (const mode of ['accept', 'LIVE accept with simulated leaf', 'wrong phrase', 'noninteractive', 'cancel'] as const) {
    it(`Executor terminal consent ${mode} uses the shared production control root`, async () => {
      let view = ''
      const accepted = mode === 'accept' || mode === 'LIVE accept with simulated leaf'
      const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false,
        resume() {}, pause() {}, setRawMode(value: boolean) { this.isRaw = value } })
      const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true,
        write(text: string, callback: (error?: Error | null) => void) {
          view += text; queueMicrotask(() => callback())
          if (view.match(/Confirm once: (.*)\n$/)) setImmediate(() => input.emit('data', mode === 'cancel' ? '\x03'
            : (accepted ? view.match(/Confirm once: (.*)\n$/)![1] : 'APPROVE LIVE-A old-consent') + '\n'))
          return true
        } })
      const app = fixture({ transport: mode === 'LIVE accept with simulated leaf' ? 'LIVE' : 'OFFLINE',
        terminalIO: { input, output, isatty: () => mode !== 'noninteractive' } })
      const r = await app.runner.run()
      assert.equal(r.status, accepted ? 'WAITING_FOR_CHECKPOINT' : 'BLOCKED', JSON.stringify(r))
      assert.equal(app.sends, accepted ? 2 : 0)
      assert.equal(r.toolCalls, accepted ? 1 : 0)
      if (accepted) {
        assert.ok(view.includes('"monetaryHardCap": "NOT_ENFORCED"'))
        assert.equal(r.checkpointApproved, false)
      }
      app.runner.cancel()
    })
  }
  it('raw reported output above the per-response token limit stops before tools', async () => {
    const app = fixture({ response: (_n, data) => ({ ...data, usage: { prompt_tokens: 20, completion_tokens: 257, total_tokens: 277 } }) })
    const r = await app.runner.run(); assert.equal(r.code, 'EXECUTOR_USAGE_EXCEEDED')
    assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0); assert.equal(r.providerAttempts, 1)
    assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
  })
  it('raw reported input above the total token allocation stops before tools', async () => {
    const app = fixture({ response: (_n, data) => ({ ...data, usage: { prompt_tokens: 8001, completion_tokens: 10, total_tokens: 8011 } }) })
    const r = await app.runner.run(); assert.equal(r.code, 'EXECUTOR_USAGE_EXCEEDED'); assert.equal(r.toolCalls, 0); assert.equal(app.sends, 1)
  })
  it('consent revocation at the memory boundary prevents the second physical send', async () => {
    const app = fixture({ memorySource: async () => { app.consents.clear(); return 'MEMORY_VALUE_42' } })
    const r = await app.runner.run(); assert.equal(r.status, 'FAILED'); assert.equal(r.toolCalls, 1); assert.equal(app.sends, 1)
    assert.equal(r.provenanceVerified, false); assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
  })
  it('missing credential safely rejects before any physical send', async () => {
    const app = fixture({ credential: false }); const r = await app.runner.run()
    assert.equal(r.status, 'BLOCKED'); assert.equal(app.sends, 0); assert.equal(r.toolCalls, 0)
    assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
  })
  it('an actual 20 second timer bounds Fetch that ignores Abort, without retries', { timeout: 30000 }, async () => {
    let finish: ((value: unknown) => void) | undefined
    const app = fixture({ response: () => new Promise(resolve => { finish = resolve }) })
    const start = performance.now(); const r = await app.runner.run()
    assert.ok(performance.now() - start >= 19000); assert.ok(performance.now() - start < 28000)
    assert.equal(r.status, 'FAILED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
    assert.equal(r.remote, 'REMOTE_COMPLETION_UNKNOWN'); assert.equal(r.providerAttempts, 1)
    assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
    finish!(first(app.target)); await new Promise(resolve => setImmediate(resolve))
    assert.equal((await app.runner.snapshot()).toolCalls, 0); assert.equal(app.sends, 1)
  })
  it('a failed response stream releases reservations and never executes tools', async () => {
    const app = fixture({ response: () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('BODY_READ_FAILED')) } })) })
    const r = await app.runner.run(); assert.equal(r.status, 'FAILED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
    assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
  })
  it('stalled response body is cancelled by the actual response timer before parsing', { timeout: 30000 }, async () => {
    let cancelled = false
    const app = fixture({ response: () => new Response(new ReadableStream({ cancel() { cancelled = true } })) })
    const r = await app.runner.run(); assert.equal(r.status, 'FAILED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
    assert.equal(cancelled, true); assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
  })
  it('immutable issued evidence cannot acquire a forged Trace, Ledger or attempt', async () => {
    const app = fixture(); await app.runner.run(); const original = app.runner.evidence()!
    assert.ok(original.evidence)
    for (const field of ['attemptId', 'domainAttemptId', 'taskId', 'planDigest', 'ledgerId', 'traceEventIds', 'budgetReservations'] as const) {
      assert.equal(Reflect.set(original.evidence, field, 'forged'), false)
      const modified = { ...original, evidence: { ...original.evidence, [field]: field === 'budgetReservations' ? [] : 'forged' } }
      await assert.rejects(app.runner.verifyEvidence(modified as typeof original), /EXECUTOR_EVIDENCE_NOT_ISSUED/)
    }
    assert.equal((await app.runner.verifyEvidence(original)).status, 'PASS')
    app.runner.cancel(); assert.notEqual((await app.runner.snapshot()).contentValidation, 'PASS')
  })
  it('review expiration and identity replacement while awaiting consent deny execution', async () => {
    const app = fixture({ requestConsent: async (_disclosure, state) => { state.time += 60000; return 'expired' } })
    const r = await app.runner.run(); assert.equal(r.status, 'BLOCKED'); assert.equal(app.sends, 0); assert.equal(app.credentials, 0)
  })
  it('a pending Fetch that ignores Abort cannot keep cancellation pending or revive tools', async () => {
    let finish: ((value: unknown) => void) | undefined
    let entered: (() => void) | undefined
    const dispatched = new Promise<void>(resolve => { entered = resolve })
    const app = fixture({ response: () => new Promise(resolve => { finish = resolve; entered!() }) })
    const pending = app.runner.run()
    await dispatched
    assert.ok(finish); app.runner.cancel(); const r = await pending
    assert.equal(r.code, 'EXECUTOR_CANCELLED'); assert.equal(app.sends, 1); assert.equal(r.toolCalls, 0)
    finish(first(app.target)); await new Promise(resolve => setImmediate(resolve))
    assert.equal((await app.runner.snapshot()).provenanceVerified, false)
    assert.ok(Object.values(r.budget!.reserved).every(v => v === 0))
  })
  it('controller response authority cannot be replaced by shared mutable raw response references', async () => {
    let shared: ReturnType<typeof first> | undefined
    const app = fixture({ response: (n, data) => {
      if (n === 1) { shared = data as ReturnType<typeof first>; setImmediate(() => { shared!.choices[0].message.tool_calls[0].function.name = 'shell' }) }
      return data
    } })
    const r = await app.runner.run(); assert.equal(r.contentValidation, 'PASS'); assert.equal(app.sends, 2); assert.equal(r.toolCalls, 1)
    assert.equal((await app.runner.verifyEvidence(app.runner.evidence()!)).status, 'PASS'); app.runner.cancel()
  })
})
