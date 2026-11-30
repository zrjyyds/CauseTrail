import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { createPublicKey } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createIndependentReviewAuthority, type ExecutorReviewRequest,
  type SignedReviewCommand } from '../src/multi-agent/independent-review-authority.js'
import { createOfflineTrustedExecutorHost } from '../src/multi-agent/trusted-executor-host.js'
import type { CandidateHandoff } from '../src/multi-agent/supervisor-handoff-bridge.js'
import { createReviewerTestProcessChannel } from '../src/multi-agent/reviewer-deployment-channel.js'
import { reviewerPublicKeyFingerprint } from '../src/multi-agent/reviewer-deployment-config.js'
import { DualModelWorkflow, type DualModelWorkflowOptions } from '../src/multi-agent/dual-model-workflow.js'

type PeerMessage = { kind: string; pid?: number; reviewerId?: string; keyId?: string;
  publicKeyPem?: string; keyIsolation?: string; terminal?: string; command?: SignedReviewCommand | null;
  disclosedCandidate?: boolean }
async function message(child: ChildProcess): Promise<PeerMessage> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000)
  try { return (await once(child, 'message', { signal: controller.signal }))[0] as PeerMessage }
  finally { clearTimeout(timer) }
}
async function candidate(): Promise<CandidateHandoff> {
  let value: CandidateHandoff | undefined
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: false, setRawMode() {}, resume() {}, pause() {} })
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: false,
    write(_text: string, callback: () => void) { queueMicrotask(callback); return true } })
  // The original Host constructs a formal Candidate. No credential or Provider is available.
  const host = createOfflineTrustedExecutorHost({ workspaceRoot: process.cwd(),
    evidenceDirectory: await mkdtemp(path.join(os.tmpdir(), 'minicode-review-process-test-')),
    route: { kind: 'DIRECT' }, terminalIO: { input, output, isatty: () => false }, signals: new EventEmitter(),
    reviewSource: { async request(c) { value = c; return undefined }, lookupCurrent() { return undefined },
      readCurrent() { return undefined }, subscribeInvalidation() { return () => {} } },
    readMockCredential() { assert.fail('credential access forbidden') },
    mockFetch: (async () => { assert.fail('provider access forbidden') }) as typeof fetch })
  await host.run()
  assert.ok(value, 'formal Candidate must be produced before approval')
  return value
}
async function fixture(t: TestContext, choice = 'APPROVE', mutate?: (command: SignedReviewCommand) => SignedReviewCommand) {
  const guard = process.env.MINICODE_P0_D_TEST_GUARD ?? new URL('./offline-network-guard.mjs', import.meta.url).href
  assert.ok(guard.startsWith('file:'), 'Reviewer process guard must be a local file URL')
  const child = fork(fileURLToPath(new URL('./reviewer-process-fixture.mjs', import.meta.url)), [choice], {
    execArgv: ['--import', 'tsx', '--import', guard],
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let logs = ''
  child.stdout?.on('data', data => { logs += String(data) })
  child.stderr?.on('data', data => { logs += String(data) })
  t.after(() => { if (child.connected) child.disconnect(); child.kill() })
  const ready = await message(child).catch(error => { throw new Error(`TEST reviewer child unavailable: ${logs}`, { cause: error }) })
  assert.equal(ready.kind, 'TEST_READY'); assert.notEqual(ready.pid, process.pid)
  assert.equal(ready.keyIsolation, 'NOT_VERIFIED'); assert.equal(ready.terminal, 'SIMULATED_TEST_TTY')
  assert.deepEqual(Object.keys(ready).sort(), ['keyId', 'keyIsolation', 'kind', 'pid', 'publicKeyPem', 'reviewerId', 'terminal'])
  let request: ExecutorReviewRequest | undefined, command: SignedReviewCommand | undefined
  const authority = createIndependentReviewAuthority({ trustRoot: { reviewerId: ready.reviewerId!, keyId: ready.keyId!,
    publicKey: createPublicKey(ready.publicKeyPem!) },
  async deliverRequest(value) {
    request = value
    const response = message(child)
    child.send({ kind: 'REVIEW', request: value })
    const result = await response
    assert.equal(result.disclosedCandidate, true)
    if (!result.command) { authority.invalidate(); return }
    command = result.command; authority.submit(mutate ? mutate(command) : command)
  } })
  child.on('disconnect', authority.invalidate); child.on('exit', authority.invalidate)
  t.after(() => authority.close())
  return { child, authority, ready, start: () => authority.reviewSource.request(candidateValue, new AbortController().signal),
    request: () => request!, command: () => command!, logs: () => logs }
}
const candidateValue = await candidate()

it('independent TEST process signs disclosed Candidate and original authority verifies it', async t => {
  const f = await fixture(t), ref = await f.start()
  assert.ok(ref); assert.equal(f.authority.lookupCurrent(ref)?.value.decision.decision, 'APPROVED')
  assert.ok(!f.logs().includes('PRIVATE KEY')); assert.ok(!JSON.stringify(f.command()).includes('PRIVATE KEY'))
})
it('independent TEST process explicit rejection remains rejected', async t => {
  const f = await fixture(t, 'REJECT'), ref = await f.start()
  assert.ok(ref); assert.equal(f.authority.lookupCurrent(ref)?.value.decision.decision, 'REJECTED')
})
it('independent TEST process without controlled TTY response cannot mint approval', async t => {
  const f = await fixture(t, 'NO_APPROVAL')
  assert.equal(await f.start(), undefined); assert.equal(f.authority.lookupCurrent('unapproved'), undefined)
})
it('invalid process signature fails closed in original verifier', async t => {
  const f = await fixture(t, 'APPROVE', command => ({ ...command, signature: 'A'.repeat(86) }))
  assert.equal(await f.start(), undefined)
})
it('replayed process approval invalidates rather than creating another lease', async t => {
  const f = await fixture(t), ref = await f.start()
  assert.ok(ref); assert.equal(f.authority.submit(f.command()), false); assert.equal(f.authority.lookupCurrent(ref), undefined)
})
it('TEST reviewer process revocation synchronously clears approval', async t => {
  const f = await fixture(t), ref = await f.start()
  assert.ok(ref)
  const response = message(f.child)
  f.child.send({ kind: 'REVOKE', request: f.request() })
  const result = await response
  assert.ok(result.command); assert.equal(f.authority.submit(result.command), true)
  assert.equal(f.authority.lookupCurrent(ref), undefined)
})
it('reviewer process loss invalidates previously verified approval', async t => {
  const f = await fixture(t), ref = await f.start()
  assert.ok(ref)
  const disconnected = once(f.child, 'disconnect')
  f.child.disconnect(); await disconnected
  assert.equal(f.authority.lookupCurrent(ref), undefined)
})

async function configuredChannel(t: TestContext, choice = 'APPROVE') {
  const f = await fixture(t, choice), publicKey = createPublicKey(f.ready.publicKeyPem!)
  const channel = createReviewerTestProcessChannel({ config: { mode: 'TEST_ONLY',
    trustRoot: { reviewerId: f.ready.reviewerId!, keyId: f.ready.keyId!, publicKey },
    publicKeySha256: reviewerPublicKeyFingerprint(publicKey), reviewerPrincipal: 'test-reviewer-principal',
    executorPrincipal: 'test-executor-principal', custodyReference: 'test-process-memory-only',
    authenticatedChannelReference: 'test-local-inherited-ipc' }, transport: {
    async sendRequest(request, signal) { signal.throwIfAborted(); f.child.send({ kind: 'REVIEW', request }) },
    subscribe(handlers) {
      const command = (value: PeerMessage) => {
        if (value.kind === 'TEST_RESULT') {
          if (value.command) handlers.command(value.command)
          else handlers.unavailable()
        }
      }
      f.child.on('message', command); f.child.on('disconnect', handlers.unavailable); f.child.on('exit', handlers.unavailable)
      return () => { f.child.off('message', command); f.child.off('disconnect', handlers.unavailable); f.child.off('exit', handlers.unavailable) }
    },
  } })
  t.after(channel.close)
  return { ...f, channel }
}
it('deployment adapter accepts pinned TEST process approval with actual IPC', async t => {
  const f = await configuredChannel(t)
  const ref = await f.channel.reviewSource.request(candidateValue, new AbortController().signal)
  assert.ok(ref)
  assert.equal(f.channel.reviewSource.lookupCurrent(ref)?.value.decision.decision, 'APPROVED')
  assert.equal(f.channel.summary().acceptedCommands, 1)
  assert.equal(f.channel.summary().realIndependentReviewReady, 'NO')
  assert.equal(f.channel.summary().keyIsolation, 'NOT_VERIFIED')
  let providerAccess = 0
  await assert.rejects(DualModelWorkflow.create({ mode: 'LIVE_GATED',
    budgetLimits: { maxLogicalRequests: 8, maxPhysicalSends: 8, maxTokens: 64000, maxToolCalls: 2, maxDurationMs: 180000 },
    get providers() { providerAccess++; throw new Error('PROVIDER_MUST_NOT_BE_READ') },
  } as unknown as DualModelWorkflowOptions), /REAL_REVIEWER_DEPLOYMENT_NOT_ACCEPTED/)
  assert.equal(providerAccess, 0, 'A legal TEST approval cannot open the real Provider path')
})
it('deployment adapter carries explicit TEST process denial without approval', async t => {
  const f = await configuredChannel(t, 'REJECT')
  const ref = await f.channel.reviewSource.request(candidateValue, new AbortController().signal)
  assert.ok(ref)
  assert.equal(f.channel.reviewSource.lookupCurrent(ref)?.value.decision.decision, 'REJECTED')
})
it('deployment adapter closes verified TEST approval when process IPC disconnects', async t => {
  const f = await configuredChannel(t)
  const ref = await f.channel.reviewSource.request(candidateValue, new AbortController().signal)
  assert.ok(ref)
  const disconnected = once(f.child, 'disconnect')
  f.child.disconnect(); await disconnected
  assert.equal(f.channel.reviewSource.lookupCurrent(ref), undefined)
  assert.equal(f.channel.summary().closed, true)
})
