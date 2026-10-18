import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import tty from 'node:tty'
import { performance } from 'node:perf_hooks'
import { syncBuiltinESMExports } from 'node:module'
import { createIndependentReviewAuthority, reviewSigningBytes,
  type ExecutorReviewRequest, type SignedReviewCommand, type ReviewCommandPayload } from '../src/multi-agent/independent-review-authority.js'
import { createIndependentReviewerTerminal } from '../src/multi-agent/independent-reviewer-terminal.js'
import { createOfflineTrustedExecutorHost, createTrustedExecutorHost } from '../src/multi-agent/trusted-executor-host.js'
import { EXECUTOR_TRIAL_POLICY as policy } from '../src/multi-agent/controlled-executor-runner.js'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createReviewIdempotencyKey } from '../src/integration/supervisor-contract-v1/index.js'
import { BudgetManager } from '../src/runtime/budget/budget-manager.js'

function terminal(kind: 'REVIEW' | 'EXECUTOR', choice = 'APPROVE', interactive = true, confirm?: () => void, raw = false) {
  let view = '', responded = false
  const outside = () => {}
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: interactive, isRaw: raw,
    setRawMode(value: boolean) { this.isRaw = value }, resume() {}, pause() {} })
  input.on('data', outside)
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: interactive,
    write(text: string, callback: () => void) {
      view += text; queueMicrotask(callback)
      const phrase = kind === 'REVIEW' ? view.match(new RegExp(`Type ${choice}: (REVIEW ${choice} [^\\n]+)\\n`))?.[1]
        : view.match(/Confirm once: (.*)\n$/)?.[1]
      if (phrase && !responded) { responded = true; setImmediate(() => { confirm?.(); input.emit('data', phrase + '\n') }) }
      return true
    } })
  return { io: { input, output, isatty: () => interactive }, input, output, view: () => view,
    released() { assert.equal(input.isRaw, raw); assert.deepEqual(input.listeners('data'), [outside]);
      for (const e of ['error', 'end', 'close']) assert.equal(input.listenerCount(e), 0)
      for (const e of ['error', 'drain', 'close']) assert.equal(output.listenerCount(e), 0) } }
}
type Options = {
  noRoot?: boolean; noDelivery?: boolean; wrongRoot?: boolean; privateRoot?: boolean
  reviewerChoice?: string; reviewerTTY?: boolean; executorTTY?: boolean; noConsent?: boolean; baseTime?: number
  reviewerConfirm?: (state: State) => void; executorConfirm?: (state: State) => void
  mutateRequest?: (request: ExecutorReviewRequest) => void
  mutateCommand?: (command: SignedReviewCommand, state: State) => SignedReviewCommand
  duringResponse?: (n: number, state: State) => Promise<void> | void
  deliveryFailure?: boolean; deferred?: boolean
  deliveryHook?: (state: State, signal: AbortSignal) => Promise<void>
  authorityClock?: (state: State) => Date
}
type State = Awaited<ReturnType<typeof fixture>>
function resign(payload: ReviewCommandPayload, key: KeyObject): SignedReviewCommand {
  return { payload, signature: sign(null, reviewSigningBytes(payload), key).toString('base64url') }
}
async function fixture(t: TestContext, options: Options = {}) {
  // Fresh ephemeral TEST identity per fixture, never serialized or installed as a production default.
  const keys = generateKeyPairSync('ed25519'), other = generateKeyPairSync('ed25519')
  const identity = { reviewerId: 'SIMULATED_INDEPENDENT_REVIEWER', keyId: 'EPHEMERAL_TEST_KEY', publicKey: keys.publicKey }
  const directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-review-authority-test-'))
  let now = options.baseTime ?? Date.now(), reads = 0, sends = 0, request: ExecutorReviewRequest | undefined
  let command: SignedReviewCommand | undefined
  const signals = new EventEmitter()
  const reviewerTTY = terminal('REVIEW', options.reviewerChoice, options.reviewerTTY ?? true, () => options.reviewerConfirm?.(state), true)
  const executorTTY = terminal('EXECUTOR', 'APPROVE', options.executorTTY ?? true, () => {
    options.executorConfirm?.(state); if (options.noConsent) state.host.cancel()
  })
  const reviewer = createIndependentReviewerTerminal({ identity, privateKey: keys.privateKey,
    terminalIO: reviewerTTY.io, clock: () => new Date(now) })
  const deliver = async (original: ExecutorReviewRequest, signal: AbortSignal) => {
    request = original
    if (options.deliveryHook) return options.deliveryHook(state, signal)
    if (options.deliveryFailure) throw new Error('SIMULATED_SIGNER_CHANNEL_SECRET')
    if (options.deferred) return
    const presented = JSON.parse(canonicalJson(original)) as ExecutorReviewRequest
    options.mutateRequest?.(presented)
    command = await reviewer.review(presented, signal)
    if (!command) { authority.invalidate(); return }
    authority.submit(options.mutateCommand?.(command, state) ?? command)
  }
  const authority = createIndependentReviewAuthority({ trustRoot: options.noRoot ? undefined : { ...identity,
    publicKey: options.privateRoot ? keys.privateKey : options.wrongRoot ? other.publicKey : keys.publicKey },
    deliverRequest: options.noDelivery ? undefined : deliver, clock: () => options.authorityClock?.(state) ?? new Date(now) })
  const hostOptions = { workspaceRoot: process.cwd(), evidenceDirectory: directory, route: { kind: 'DIRECT' as const },
    reviewSource: authority.reviewSource, terminalIO: executorTTY.io, signals, clock: () => new Date(now),
    readMockCredential() { reads++; return 'MOCK_EXECUTOR_KEY_SECRET_MARKER' },
    mockFetch: (async (_url, init) => {
      const n = ++sends; await options.duringResponse?.(n, state)
      const body = JSON.parse(String(init?.body)); assert.equal(body.model, policy.model)
      const target = path.resolve(process.cwd(), 'test/fixtures/supervisor-contract-v1/valid_identity.json')
      return new Response(JSON.stringify({ choices: [{ finish_reason: n === 1 ? 'tool_calls' : 'stop', message: n === 1
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'signed-review-tool', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: target }) } }] }
        : { role: 'assistant', content: 'MEMORY_VALUE_42' } }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }))
    }) as typeof fetch }
  const host = createOfflineTrustedExecutorHost(hostOptions)
  const app = { host, hostOptions, authority, reviewer, reviewerTTY, executorTTY, directory, keys, other, identity, signals,
    request: () => request!, command: () => command!, counts: () => ({ sends, reads }), clock: () => new Date(now), advance(ms: number) { now += ms },
    signedRevoke(): SignedReviewCommand {
      const p = state.command().payload
      const { decision: _decision, ...fields } = p
      return resign({ ...fields, sequence: 2, action: 'REVOKE', issuedAt: new Date(now).toISOString() }, keys.privateKey)
    },
    released() { reviewerTTY.released(); executorTTY.released(); assert.deepEqual(signals.eventNames(), []) } }
  const state = app
  t.after(async () => { authority.close(); host.cancel(); assert.ok(directory.startsWith(path.join(os.tmpdir(), 'minicode-review-authority-test-'))); await rm(directory, { recursive: true, force: true }) })
  return app
}
function settled(result: Awaited<ReturnType<State['host']['run']>>, sends: number, tools: number) {
  const s = result.summary!; assert.equal(s.physicalSends, sends); assert.equal(s.toolCalls, tools)
  assert.equal(s.checkpointApproved, false); assert.equal(s.finalTaskApproved, false); assert.equal(s.supervisorApproval, 'NOT_PERFORMED')
  if (s.budget) assert.ok(Object.values(s.budget.reserved).every(n => n === 0))
}
it('signed independent terminal review traverses formal Host/Runner/Runtime/Budget/tool/checkpoint', async t => {
  const a = await fixture(t), p = a.host.run(); assert.strictEqual(a.host.run(), p)
  const r = await p; assert.equal(r.summary?.status, 'WAITING_FOR_CHECKPOINT', JSON.stringify(r))
  settled(r, 2, 1); assert.equal(r.summary!.providerAttempts, 2); assert.equal(r.summary!.budget!.consumed.turns, 1)
  assert.equal(r.summary!.contentValidation, 'PASS'); assert.equal(r.summary!.provenanceVerified, true)
  const current = a.authority.source.readCurrent(a.request().reviewId)!; assert.equal(current.candidateDigest, sha256Canonical(a.request().candidate))
  assert.equal(current.value.decision.decision, 'APPROVED'); assert.ok(Object.isFrozen(current.value.decision))
  const text = await readFile(r.evidencePath!, 'utf8')
  for (const marker of [a.command().signature, a.keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 'SECRET_MARKER', 'REVIEW APPROVE']) assert.ok(!text.includes(marker))
  assert.strictEqual(await a.host.run(), r); assert.equal(a.counts().sends, 2); a.released()
})
for (const [name, options] of Object.entries({
  'issuer missing': { noRoot: true }, 'channel missing': { noDelivery: true }, 'wrong public key': { wrongRoot: true },
  'private key supplied to verifier': { privateRoot: true }, 'explicit reject': { reviewerChoice: 'REJECT' },
  'noninteractive reviewer': { reviewerTTY: false }, 'noninteractive Executor': { executorTTY: false },
  'Consent absent': { noConsent: true }, 'channel read failure': { deliveryFailure: true },
  'reviewer confirms after deadline': { reviewerConfirm: (a: State) => a.advance(60001) },
} satisfies Record<string, Options>)) it(`host fails closed: ${name}`, async t => {
  const a = await fixture(t, options), r = await a.host.run(); assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT')
  assert.equal(a.counts().sends, 0); assert.equal(a.counts().reads, 0); if (r.summary) settled(r, 0, 0); a.released()
})
for (const name of ['signature', 'identity', 'keyId', 'candidateDigest', 'requestDigest', 'nonce', 'sequence', 'future', 'expired', 'bad-range', 'decision-tamper',
  'task', 'run', 'revision', 'grant-request', 'executor-self-sign', 'unknown-field'] as const) {
  it(`signed command rejects ${name} before credential access or send`, async t => {
    const a = await fixture(t, { mutateCommand(command, a) {
      const p = structuredClone(command.payload)
      if (name === 'signature') return { payload: p, signature: 'A'.repeat(86) }
      if (name === 'identity') p.reviewerId = 'EXECUTOR_NOT_REVIEWER'
      if (name === 'keyId') p.keyId = 'OTHER_KEY'
      if (name === 'candidateDigest') p.candidateDigest = '0'.repeat(64)
      if (name === 'requestDigest' || name === 'grant-request') p.requestDigest = '1'.repeat(64)
      if (name === 'nonce') p.nonce = '00000000-0000-4000-8000-000000000000'
      if (name === 'sequence') p.sequence = 2
      if (name === 'future') { p.issuedAt = new Date(Date.parse(a.request().createdAt) + 30000).toISOString(); p.decision!.decided_at = p.issuedAt }
      if (name === 'expired') { a.advance(1000); p.expiresAt = new Date(Date.parse(a.request().createdAt) + 500).toISOString() }
      if (name === 'bad-range') p.expiresAt = p.issuedAt
      if (name === 'decision-tamper') return { payload: { ...p, decision: { ...p.decision!, decision: 'REJECTED' } }, signature: command.signature }
      if (name === 'task') p.decision!.task_id = 'wrong-task'
      if (name === 'run') p.decision!.run_id = 'wrong-run'
      if (name === 'revision') p.decision!.revision_no++
      if (['task', 'run', 'revision'].includes(name)) { const d = p.decision!; d.idempotency_key = createReviewIdempotencyKey(d.task_id, d.run_id, d.revision_no, d.review_stage) }
      if (name === 'unknown-field') return { ...command, extra: 'unknown' } as SignedReviewCommand
      return resign(p, name === 'executor-self-sign' ? a.other.privateKey : a.keys.privateKey)
    } })
    const r = await a.host.run(); assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(a.counts().sends, 0); assert.equal(a.counts().reads, 0)
    if (r.summary) settled(r, 0, 0); a.released()
  })
}
for (const name of ['grant', 'budget', 'tools', 'resource', 'provider', 'model', 'plan', 'revision'] as const) {
  it(`signed disclosure cannot substitute ${name}`, async t => {
    const a = await fixture(t, { mutateRequest(r) {
      if (name === 'grant') (r.candidate.handoff as { budget_ref: string }).budget_ref = 'other-grant'
      if (name === 'budget') (r.candidate.handoff.budget_limit as { tool_calls: number }).tool_calls = 10
      if (name === 'tools') (r.candidate.handoff.allowed_tools as string[]).push('shell')
      if (name === 'resource') (r.candidate.stepResourceTargets as Record<string, string[]>).memory = ['C:/unauthorized']
      if (name === 'provider' || name === 'model') (r.policy as unknown as Record<string, unknown>)[name] = 'other'
      if (name === 'plan') (r.candidate as { planDigest: string }).planDigest = 'other'
      if (name === 'revision') (r.candidate as { planRevision: number }).planRevision++
      const { digest: _digest, ...fields } = r
      ;(r as { candidateDigest: string }).candidateDigest = sha256Canonical(r.candidate)
      fields.candidateDigest = r.candidateDigest
      ;(r as { digest: string }).digest = sha256Canonical(fields)
    } })
    const r = await a.host.run(); assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(a.counts().sends, 0); assert.equal(a.counts().reads, 0); a.released()
  })
}
it('rejected signed decision cannot be flipped into approval', async t => {
  const a = await fixture(t, { reviewerChoice: 'REJECT', mutateCommand(command) { return { ...command, payload: { ...command.payload, decision: { ...command.payload.decision!, decision: 'APPROVED' } } } } })
  const r = await a.host.run(); assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(a.counts().sends, 0); a.released()
})
it('revocation before first send invalidates even with valid terminal Consent', async t => {
  const a = await fixture(t, { executorConfirm(a) { assert.equal(a.authority.submit(a.signedRevoke()), true) } })
  const r = await a.host.run(); settled(r, 0, 0); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined); assert.equal(a.counts().reads, 0); a.released()
})
it('signed revoke during first response prevents tool and second send', async t => {
  const a = await fixture(t, { duringResponse(n, a) { if (n === 1) assert.equal(a.authority.submit(a.signedRevoke()), true) } })
  const r = await a.host.run(); settled(r, 1, 0); assert.equal(r.summary?.status, 'FAILED'); a.released()
})
it('signed revoke after tool settlement prevents second model round', async t => {
  const original = BudgetManager.prototype.commit
  const a = await fixture(t)
  t.mock.method(BudgetManager.prototype, 'commit', async function (this: BudgetManager, ...args: Parameters<typeof original>) {
    const result = await original.apply(this, args)
    const ledger = await this.getLedgerSnapshot()
    if (ledger.reservations.some(r => r.operation.kind === 'TOOL_CALL' && r.state === 'COMMITTED')) a.authority.submit(a.signedRevoke())
    return result
  })
  const r = await a.host.run(); settled(r, 1, 1); assert.equal(r.summary?.status, 'FAILED'); a.released()
})
it('revoke after successful settlement is visible synchronously and cannot be undone', async t => {
  const a = await fixture(t), r = await a.host.run(); settled(r, 2, 1)
  assert.equal(a.authority.submit(a.signedRevoke()), true); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
  assert.equal(a.authority.submit(a.command()), false); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
  await new Promise(resolve => setTimeout(resolve, 30)); assert.equal((await a.host.snapshot())?.status, 'FAILED'); assert.equal(a.counts().sends, 2); a.released()
})
for (const kind of ['replay', 'rollback', 'equal-reissue'] as const) it(`generation fail-closed: ${kind}`, async t => {
  const a = await fixture(t), r = await a.host.run(); settled(r, 2, 1)
  const before = a.authority.source.readCurrent(a.request().reviewId)!
  const command = kind === 'equal-reissue' ? resign({ ...a.command().payload, sequence: 2 }, a.keys.privateKey) : a.command()
  assert.equal(a.authority.submit(command), false); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
  assert.ok(before.generation); assert.strictEqual(await a.host.run(), r); assert.equal(a.counts().sends, 2)
})
it('new authority and new Candidate cannot accept a captured old signed approval', async t => {
  const a = await fixture(t); await a.host.run()
  const b = await fixture(t, { mutateCommand() { return a.command() } }); const r = await b.host.run()
  assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(b.counts().sends, 0); a.released(); b.released()
})
it('authority source exposes no signing, submit or default approval capability', async t => {
  const a = await fixture(t); assert.deepEqual(Object.keys(a.authority.source).sort(), ['readCurrent', 'request', 'subscribeInvalidation'])
  assert.equal(a.authority.source.readCurrent('approved=true'), undefined)
  const blank = createIndependentReviewAuthority({}); assert.equal(blank.source.readCurrent('anything'), undefined)
  let invalidated = false; blank.source.subscribeInvalidation(() => { invalidated = true }); assert.equal(invalidated, true)
})
it('subscription established after channel failure observes invalidation immediately', async t => {
  const a = await fixture(t); a.authority.invalidate(); let invalidated = 0
  const off = a.authority.source.subscribeInvalidation(() => { invalidated++ }); assert.equal(invalidated, 1); off()
  const r = await a.host.run(); assert.equal(a.counts().sends, 0); assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT')
})
it('authoritative query and signed revoke are serialized with no cached approval after acknowledgement', async t => {
  const a = await fixture(t); await a.host.run(); const ref = a.request().reviewId
  const values = await Promise.all([Promise.resolve().then(() => a.authority.source.readCurrent(ref)), Promise.resolve().then(() => a.authority.submit(a.signedRevoke())), Promise.resolve().then(() => a.authority.source.readCurrent(ref))])
  assert.ok(values[0]); assert.equal(values[1], true); assert.equal(values[2], undefined)
})
it('invalid command clears authoritative state before invalidation callbacks run', async t => {
  const a = await fixture(t); await a.host.run(); let count = 0
  a.authority.source.subscribeInvalidation(() => { count++; assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined) })
  assert.equal(a.authority.submit({ approved: true }), false); assert.equal(count, 1); a.authority.invalidate(); assert.equal(count, 1)
})
it('query expiry is relative to each fixture and does not mutate the global clock', async t => {
  const a = await fixture(t); await a.host.run(); a.advance(60001)
  assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined)
  const b = await fixture(t); const r = await b.host.run(); assert.equal(r.summary?.status, 'WAITING_FOR_CHECKPOINT'); settled(r, 2, 1)
})
it('valid signed approval cannot override the formal expired Grant', async t => {
  const a = await fixture(t, { baseTime: Date.now() - 120000 }); const r = await a.host.run()
  assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT'); assert.ok(JSON.stringify(r).includes('BudgetExceeded'))
  settled(r, 0, 0); assert.equal(a.counts().sends, 0); a.released()
})
it('channel loss while waiting for Reviewer cancels without credential access', async t => {
  const a = await fixture(t, { deferred: true }), p = a.host.run()
  const timer = setInterval(() => { if (a.request()) { clearInterval(timer); a.authority.invalidate() } }, 2)
  t.after(() => clearInterval(timer)); const r = await p; settled(r, 0, 0); assert.equal(a.counts().reads, 0); a.released()
})
it('Reviewer private key must match the pinned public identity', async t => {
  const a = await fixture(t)
  assert.throws(() => createIndependentReviewerTerminal({ identity: a.identity, privateKey: a.other.privateKey, terminalIO: a.reviewerTTY.io }), /IDENTITY_INVALID/)
})
it('production Host receives only verified authority.source; absent configuration never falls back to test signer', async t => {
  const a = await fixture(t, { noRoot: true })
  const host = createTrustedExecutorHost({ workspaceRoot: process.cwd(), evidenceDirectory: a.directory, route: { kind: 'DIRECT' },
    authorization: 'LIVE_EXPERIMENT_AUTHORIZED', reviewSource: a.authority.reviewSource })
  const r = await host.run(); assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT'); assert.equal(a.counts().sends, 0); a.released()
})
it('actual production Host composition accepts independently signed test identity with native HTTPS replaced in memory', async t => {
  const a = await fixture(t)
  const descriptors = Object.fromEntries(['stdin', 'stdout', 'env'].map(k => [k, Object.getOwnPropertyDescriptor(process, k)!]))
  const baseline = Object.fromEntries(['SIGINT', 'SIGTERM', 'uncaughtExceptionMonitor'].map(k => [k, process.listenerCount(k)]))
  let posts = 0, keys = 0
  t.mock.method(tty, 'isatty', () => true); syncBuiltinESMExports()
  t.mock.method(https, 'request', (_url: unknown, _options: unknown, callback: (r: unknown) => void) => {
    const response = Object.assign(new EventEmitter(), { statusCode: 200, destroy() {} })
    return Object.assign(new EventEmitter(), { destroy() {}, end() {
      const n = ++posts, target = path.resolve(process.cwd(), 'test/fixtures/supervisor-contract-v1/valid_identity.json')
      const data = { choices: [{ finish_reason: n === 1 ? 'tool_calls' : 'stop', message: n === 1
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'production-signed-test', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: target }) } }] }
        : { role: 'assistant', content: 'MEMORY_VALUE_42' } }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }
      queueMicrotask(() => { callback(response); response.emit('data', Buffer.from(JSON.stringify(data))); response.emit('end') })
    } })
  })
  let result: Awaited<ReturnType<State['host']['run']>>
  try {
    Object.defineProperty(process, 'stdin', { configurable: true, value: a.executorTTY.input })
    Object.defineProperty(process, 'stdout', { configurable: true, value: a.executorTTY.output })
    Object.defineProperty(process, 'env', { configurable: true, value: new Proxy({}, { get(_t, k) { if (k === 'EXECUTOR_TRIAL_PRIVATE') { keys++; return 'MOCK_ONLY_SIGNED_REVIEW_KEY' } return undefined } }) })
    const host = createTrustedExecutorHost({ workspaceRoot: process.cwd(), evidenceDirectory: a.directory, route: { kind: 'DIRECT' },
      authorization: 'LIVE_EXPERIMENT_AUTHORIZED', reviewSource: a.authority.reviewSource })
    t.after(() => host.cancel()); result = await host.run()
  } finally { for (const [k, d] of Object.entries(descriptors)) Object.defineProperty(process, k, d) }
  assert.equal(result!.summary?.status, 'WAITING_FOR_CHECKPOINT', JSON.stringify(result!)); settled(result!, 2, 1); assert.equal(posts, 2); assert.ok(keys > 0)
  a.reviewerTTY.released(); a.executorTTY.released(); for (const [k, n] of Object.entries(baseline)) assert.equal(process.listenerCount(k), n)
})
it('separate Reviewer terminal explicitly signs REVOKE without Executor Consent or private-key exposure', async t => {
  const a = await fixture(t), r = await a.host.run(); settled(r, 2, 1)
  const port = terminal('REVIEW', 'REVOKE', true, undefined, true)
  const revoker = createIndependentReviewerTerminal({ identity: a.identity, privateKey: a.keys.privateKey, terminalIO: port.io, clock: a.clock })
  const command = await revoker.revoke(a.request(), new AbortController().signal)
  assert.ok(command); assert.equal(command.payload.action, 'REVOKE'); assert.equal(command.payload.decision, undefined)
  assert.equal(a.authority.submit(command), true); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
  assert.equal(a.counts().sends, 2); port.released(); a.released()
})
it('Reviewer TTY rejects a syntactically different confirmation instead of treating any line as approve', async t => {
  const a = await fixture(t, { deliveryHook: async (a, signal) => {
    const port = terminal('REVIEW')
    const original = port.io.output.write
    port.io.output.write = function (text: string, cb: () => void) {
      // No automatic approval response; this separate test sends an unauthorized line.
      const accepted = original.call(this, text.replace(/Type APPROVE:/g, 'Review only:'), cb)
      if (text.includes('Type REJECT:')) setImmediate(() => port.input.emit('data', '--yes\n'))
      return accepted
    }
    const reviewer = createIndependentReviewerTerminal({ identity: a.identity, privateKey: a.keys.privateKey, terminalIO: port.io })
    assert.equal(await reviewer.review(a.request(), signal), undefined); port.released(); a.authority.invalidate()
  } })
  const r = await a.host.run(); settled(r, 0, 0); assert.equal(a.counts().reads, 0)
})
it('signed approval and revocation in the same delivery turn cannot expose transient approval to Host', async t => {
  const a = await fixture(t, { deliveryHook: async (a, signal) => {
    const command = await a.reviewer.review(a.request(), signal); assert.ok(command)
    assert.equal(a.authority.submit(command), true)
    const { decision: _decision, ...p } = command.payload
    assert.equal(a.authority.submit(resign({ ...p, sequence: 2, action: 'REVOKE' }, a.keys.privateKey)), true)
  } })
  const r = await a.host.run(); settled(r, 0, 0); assert.equal(a.counts().reads, 0); a.released()
})
it('monotonic expiry irreversibly clears a short signed lease with the fixture wall clock stationary', async t => {
  const a = await fixture(t, { mutateCommand(command, a) {
    return resign({ ...command.payload, expiresAt: new Date(Date.parse(a.request().createdAt) + 1000).toISOString() }, a.keys.privateKey)
  } })
  await a.host.run()
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
  assert.equal(a.authority.submit(a.command()), false); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
})
it('late signed command cannot resurrect a channel invalidated during Reviewer approval', async t => {
  const a = await fixture(t, { mutateCommand(command, a) { a.authority.invalidate(); return command } })
  const r = await a.host.run(); settled(r, 0, 0); assert.equal(a.counts().reads, 0)
  assert.equal(a.authority.submit(a.command()), false)
})
it('authority refuses reuse for a second Candidate without replacing the authoritative original record', async t => {
  const a = await fixture(t); await a.host.run()
  const request = a.request(), original = a.authority.source.readCurrent(request.reviewId)
  assert.equal(await a.authority.source.request(request.candidate, new AbortController().signal), undefined)
  assert.strictEqual(a.authority.source.readCurrent(request.reviewId), original)
})

for (const encoding of ['unused-bits', 'short', 'long', 'padding', 'space', 'newline', 'standard-alphabet', 'changed-bytes'] as const) {
  it(`canonical signature gate rejects ${encoding} through formal Host with zero effects`, async t => {
    let equalBytes = false
    const a = await fixture(t, { mutateCommand(command) {
      let signature = command.signature
      if (encoding === 'unused-bits') {
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
        signature = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)!) | 1]
        equalBytes = Buffer.from(signature, 'base64url').equals(Buffer.from(command.signature, 'base64url'))
      }
      if (encoding === 'short') signature = signature.slice(0, -1)
      if (encoding === 'long') signature += 'A'
      if (encoding === 'padding') signature += '=='
      if (encoding === 'space') signature = ' ' + signature.slice(1)
      if (encoding === 'newline') signature = signature.slice(0, -1) + '\n'
      if (encoding === 'standard-alphabet') signature = '+' + signature.slice(1)
      if (encoding === 'changed-bytes') {
        const bytes = Buffer.from(signature, 'base64url'); bytes[0] ^= 1; signature = bytes.toString('base64url')
      }
      return { ...command, signature }
    } })
    const result = await a.host.run()
    if (encoding === 'unused-bits') assert.equal(equalBytes, true)
    settled(result, 0, 0); assert.deepEqual(a.counts(), { sends: 0, reads: 0 })
    assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined); a.released()
  })
}

async function terminalReady(input: ReturnType<typeof terminal>['input']) {
  // Let open/present/read settle without advancing any global clock.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(input.listenerCount('data'), 2)
}
function reviewerPhrase(port: ReturnType<typeof terminal>, action = 'APPROVE') {
  const matches = [...port.view().matchAll(new RegExp(`Type ${action}: (REVIEW ${action} [^\\n]+)\\n`, 'g'))]
  assert.ok(matches.length); return matches.at(-1)![1] + '\n'
}
for (const raw of [false, true]) it(`cross-instance shared input lease is exclusive and restores raw=${raw}`, async t => {
  const a = await fixture(t); settled(await a.host.run(), 2, 1)
  const port = terminal('REVIEW', 'MANUAL', true, undefined, raw)
  const make = () => createIndependentReviewerTerminal({ identity: a.identity, privateKey: a.keys.privateKey, terminalIO: { ...port.io }, clock: a.clock })
  const owner = make(), contender = make(), abort = new AbortController()
  t.after(() => abort.abort())
  const pending = owner.review(a.request(), abort.signal); await terminalReady(port.input)
  const disclosed = port.view()
  assert.equal(await contender.review(a.request(), abort.signal), undefined)
  assert.equal(port.view(), disclosed); assert.equal(port.input.isRaw, true); assert.equal(port.input.listenerCount('data'), 2)
  port.input.emit('data', reviewerPhrase(port)); assert.ok(await pending); port.released()
  const next = contender.review(a.request(), abort.signal); await terminalReady(port.input)
  port.input.emit('data', reviewerPhrase(port)); assert.ok(await next); port.released()
  assert.equal(a.counts().sends, 2); a.released()
})

for (const exit of ['APPROVE', 'REJECT', 'REVOKE', 'wrong-phrase', 'cancel', 'timeout', 'exception', 'already-aborted'] as const) {
  it(`Reviewer shared input lease releases after ${exit} without removing external listeners`, async t => {
    const a = await fixture(t); settled(await a.host.run(), 2, 1)
    const port = terminal('REVIEW', 'MANUAL'), controller = new AbortController()
    t.after(() => controller.abort())
    const make = () => createIndependentReviewerTerminal({ identity: a.identity, privateKey: a.keys.privateKey, terminalIO: port.io, clock: a.clock })
    let request = a.request()
    if (exit === 'timeout') {
      const { digest: _digest, ...fields } = request
      const shorter = { ...fields, expiresAt: new Date(a.clock().getTime() + 100).toISOString() }
      request = { ...shorter, digest: sha256Canonical(shorter) }
    }
    const write = port.output.write
    if (exit === 'exception') port.output.write = () => { throw new Error('SIMULATED_TTY_WRITE_FAILURE') }
    if (exit === 'already-aborted') controller.abort()
    const reviewer = make(), pending = exit === 'REVOKE' ? reviewer.revoke(request, controller.signal) : reviewer.review(request, controller.signal)
    if (!['exception', 'already-aborted'].includes(exit)) {
      await terminalReady(port.input)
      if (exit === 'cancel') { controller.abort(); controller.abort() }
      else if (exit !== 'timeout') port.input.emit('data', exit === 'wrong-phrase' ? '--yes\n' : reviewerPhrase(port, exit))
    }
    const result = await pending
    if (['APPROVE', 'REJECT', 'REVOKE'].includes(exit)) assert.ok(result)
    else assert.equal(result, undefined)
    port.released(); port.output.write = write
    const retry = make().review(a.request(), new AbortController().signal)
    await terminalReady(port.input); port.input.emit('data', reviewerPhrase(port)); assert.ok(await retry); port.released()
    assert.equal(a.counts().sends, 2); a.released()
  })
}

it('distinct input leases permit concurrent Reviewer sessions without shared terminal state', async t => {
  const a = await fixture(t); settled(await a.host.run(), 2, 1)
  const ports = [terminal('REVIEW', 'MANUAL'), terminal('REVIEW', 'MANUAL', true, undefined, true)]
  const controller = new AbortController(); t.after(() => controller.abort())
  const pending = ports.map(port => createIndependentReviewerTerminal({ identity: a.identity, privateKey: a.keys.privateKey,
    terminalIO: port.io, clock: a.clock }).review(a.request(), controller.signal))
  await Promise.all(ports.map(port => terminalReady(port.input)))
  for (const port of ports) port.input.emit('data', reviewerPhrase(port))
  assert.ok((await Promise.all(pending)).every(Boolean)); ports.forEach(port => port.released()); a.released()
})

function oneSecondApproval(command: SignedReviewCommand, a: State) {
  return resign({ ...command.payload, expiresAt: new Date(Date.parse(a.request().createdAt) + 1000).toISOString() }, a.keys.privateKey)
}
it('P2 expiry: original forward-observe-rollback attack cannot reach official Host effects', async t => {
  let oldGeneration: string | undefined, notifications = 0
  const a = await fixture(t, { mutateCommand: oneSecondApproval, executorConfirm(a) {
    const ref = a.request().reviewId
    oldGeneration = a.authority.lookupCurrent(ref)!.generation
    a.advance(1000)
    assert.equal(a.authority.lookupCurrent(ref), undefined)
    a.advance(-1000)
    assert.equal(a.authority.lookupCurrent(ref), undefined)
    assert.equal(a.authority.source.readCurrent(ref), undefined)
  } })
  a.authority.source.subscribeInvalidation(() => { notifications++; assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined) })
  const r = await a.host.run(); settled(r, 0, 0)
  assert.ok(oldGeneration); assert.equal(notifications, 1); assert.equal(r.summary!.providerAttempts, 0)
  assert.deepEqual(a.counts(), { sends: 0, reads: 0 }); assert.equal(a.authority.submit(a.command()), false); a.released()
})
it('P2 expiry: raw inspection is pure; explicit advancement commits expiry before callbacks once', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  const ref = a.request().reviewId, record = a.authority.source.readCurrent(ref)
  let notified = 0
  a.authority.source.subscribeInvalidation(() => { notified++; assert.equal(a.authority.source.readCurrent(ref), undefined) })
  a.advance(1000)
  for (let i = 0; i < 3; i++) assert.strictEqual(a.authority.source.readCurrent(ref), record)
  assert.equal(notified, 0)
  a.authority.advanceExpiry(); assert.equal(notified, 1)
  a.advance(-1000)
  for (let i = 0; i < 3; i++) { a.authority.advanceExpiry(); assert.equal(a.authority.lookupCurrent(ref), undefined) }
  assert.equal(notified, 1); assert.equal(a.authority.submit(a.command()), false)
})
it('P2 expiry: Host itself advances expiry before first send without a test-side lookup', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval, executorConfirm(a) { a.advance(1000) } })
  const r = await a.host.run(); settled(r, 0, 0); assert.deepEqual(a.counts(), { sends: 0, reads: 0 })
  a.advance(-1000); assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined); a.released()
})
it('P2 expiry: Host observes expiry after first response before any tool invocation', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval, duringResponse(n, a) { if (n === 1) a.advance(1000) } })
  const r = await a.host.run(); settled(r, 1, 0); assert.equal(a.counts().sends, 1)
  a.advance(-1000); assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined); a.released()
})
it('P2 expiry: Host observes expiry after tool settlement before second physical send', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }), commit = BudgetManager.prototype.commit
  let advanced = false
  t.mock.method(BudgetManager.prototype, 'commit', async function (this: BudgetManager, ...args: Parameters<BudgetManager['commit']>) {
    const result = await commit.apply(this, args), ledger = await this.getLedgerSnapshot()
    if (!advanced && ledger.reservations.some(r => r.operation.kind === 'TOOL_CALL' && r.state === 'COMMITTED')) { advanced = true; a.advance(1000) }
    return result
  })
  const r = await a.host.run(); assert.equal(advanced, true); settled(r, 1, 1); assert.equal(a.counts().sends, 1)
  a.advance(-1000); assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined); a.released()
})
it('P2 expiry: monotonic lease terminates approval even while wall clock is rolled back', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  a.advance(-10000); await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined)
  a.advance(10000); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
  assert.equal(a.authority.submit(a.command()), false)
})
it('P2 expiry: unreadable clock invalidates safe lookup without affecting pure reads', async t => {
  let broken = false, clockReads = 0
  const a = await fixture(t, { authorityClock(a) { clockReads++; if (broken) throw new Error('SIMULATED_CLOCK_FAILURE'); return a.clock() } })
  settled(await a.host.run(), 2, 1)
  const ref = a.request().reviewId, record = a.authority.source.readCurrent(ref), before = clockReads
  broken = true
  assert.strictEqual(a.authority.source.readCurrent(ref), record); assert.equal(clockReads, before)
  assert.equal(a.authority.lookupCurrent(ref), undefined)
  broken = false; assert.equal(a.authority.lookupCurrent(ref), undefined)
})
it('P2 expiry: nonfinite time at a live Host boundary fails closed and stays invalid', async t => {
  let broken = false
  const a = await fixture(t, { authorityClock(a) { return broken ? new Date(NaN) : a.clock() }, executorConfirm() { broken = true } })
  const r = await a.host.run(); settled(r, 0, 0); assert.deepEqual(a.counts(), { sends: 0, reads: 0 })
  broken = false; assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined); a.released()
})
it('P2 expiry: throwing subscriber cannot suppress invalidation or another notification', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  let notified = 0
  a.authority.source.subscribeInvalidation(() => { throw new Error('SIMULATED_SUBSCRIBER_FAILURE') })
  a.authority.source.subscribeInvalidation(() => { notified++; assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined) })
  a.advance(1000); assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined)
  a.advance(-1000); a.authority.advanceExpiry(); assert.equal(notified, 1)
  let late = 0; const off = a.authority.source.subscribeInvalidation(() => { late++ }); off()
  assert.equal(late, 1); assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined)
})
for (const first of ['expiry', 'revoke'] as const) it(`P2 expiry: ${first} wins without an approval resurrection window`, async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  const revoke = a.signedRevoke(); let notified = 0
  a.authority.source.subscribeInvalidation(() => { notified++ })
  if (first === 'revoke') assert.equal(a.authority.submit(revoke), true)
  a.advance(1000); a.authority.advanceExpiry()
  if (first === 'expiry') assert.equal(a.authority.submit(revoke), false)
  a.advance(-1000); assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined)
  assert.equal(a.authority.submit(a.command()), false); assert.equal(notified, 1)
})
it('P2 expiry: concurrent lookup and subscription interleavings cannot restore a generation', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  const ref = a.request().reviewId; let notified = 0
  a.advance(1000)
  const results = await Promise.all([
    Promise.resolve().then(() => a.authority.lookupCurrent(ref)),
    Promise.resolve().then(() => a.authority.source.subscribeInvalidation(() => { notified++ })),
    Promise.resolve().then(() => { a.advance(-1000); return a.authority.lookupCurrent(ref) }),
  ])
  assert.equal(results[0], undefined); assert.equal(results[2], undefined); assert.equal(notified, 1)
  ;(results[1] as () => void)()
  assert.equal(a.authority.source.readCurrent(ref), undefined)
})
it('P2 expiry: new Host after rollback cannot reuse the expired Authority', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  a.advance(1000); a.authority.advanceExpiry(); a.advance(-1000)
  const b = createOfflineTrustedExecutorHost(a.hostOptions); t.after(() => b.cancel())
  const r = await b.run(); settled(r, 0, 0); assert.equal(a.counts().sends, 2)
  assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined); a.released()
})
it('P2 expiry: legacy inspection source is denied by Host rather than bypassing coordination', async t => {
  const a = await fixture(t)
  const host = createOfflineTrustedExecutorHost({ ...a.hostOptions, reviewSource: a.authority.source as unknown as typeof a.authority.reviewSource })
  t.after(() => host.cancel()); const result = await host.run()
  assert.equal(result.status, 'BLOCKED'); assert.deepEqual(a.counts(), { sends: 0, reads: 0 }); a.released()
})
it('P2 expiry: pending Review request expires through explicit advancement and settles', async t => {
  const a = await fixture(t, { deliveryHook: async a => { a.advance(60000); a.authority.advanceExpiry(); a.advance(-60000) } })
  const r = await a.host.run(); assert.notEqual(r.summary?.status, 'WAITING_FOR_CHECKPOINT')
  assert.deepEqual(a.counts(), { sends: 0, reads: 0 }); assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined); a.released()
})
it('P2 expiry: signed rejection remains rejected across time changes and old command replay', async t => {
  const a = await fixture(t, { reviewerChoice: 'REJECT' }); settled(await a.host.run(), 0, 0)
  a.advance(60000); a.authority.advanceExpiry(); a.advance(-60000)
  assert.equal(a.authority.lookupCurrent(a.request().reviewId), undefined); assert.equal(a.authority.submit(a.command()), false)
  assert.deepEqual(a.counts(), { sends: 0, reads: 0 }); a.released()
})
it('P2 expiry: synchronous advancement observes monotonic expiry before its timer can run', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  const ref = a.request().reviewId, old = a.authority.source.readCurrent(ref)
  assert.ok(old)
  let notified = 0; a.authority.source.subscribeInvalidation(() => { notified++ })
  const until = performance.now() + 1100
  while (performance.now() < until) { /* Keep the expiry timer queued in this turn, without changing either clock. */ }
  assert.strictEqual(a.authority.source.readCurrent(ref), old); assert.equal(notified, 0)
  a.authority.advanceExpiry(); assert.equal(notified, 1)
  assert.equal(a.authority.source.readCurrent(ref), undefined)
  a.advance(-10000); assert.equal(a.authority.lookupCurrent(ref), undefined)
})
it('P2 expiry: an unknown reference cannot opt out of the expiry advancement phase', async t => {
  const a = await fixture(t, { mutateCommand: oneSecondApproval }); settled(await a.host.run(), 2, 1)
  a.advance(1000); assert.equal(a.authority.lookupCurrent('unknown-review'), undefined)
  a.advance(-1000); assert.equal(a.authority.source.readCurrent(a.request().reviewId), undefined)
  assert.equal(a.authority.submit(a.command()), false)
})
