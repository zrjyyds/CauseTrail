import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { createIndependentReviewerTerminal } from '../src/multi-agent/independent-reviewer-terminal.js'
import { REVIEW_SIGNATURE_DOMAIN, validateExecutorReviewRequest } from '../src/multi-agent/independent-review-authority.js'
import { EXECUTOR_TRIAL_POLICY } from '../src/multi-agent/controlled-executor-runner.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { setup } from './executor-single-step-fixture.js'

function pendingIO(originalRaw: boolean) {
  const callbacks: ((error?: Error | null) => void)[] = [], rawTransitions: boolean[] = []
  let resumes = 0, pauses = 0
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: originalRaw,
    setRawMode(value: boolean) { this.isRaw = value; rawTransitions.push(value) },
    resume() { resumes++ }, pause() { pauses++ } })
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true,
    write(_text: string, callback: (error?: Error | null) => void) { callbacks.push(callback); return false } })
  const inputOutside = new Map<string, () => void>(), outputOutside = new Map<string, () => void>()
  for (const event of ['data', 'error', 'end', 'close']) {
    const listener = () => {}; input.on(event, listener); inputOutside.set(event, listener)
  }
  for (const event of ['error', 'close', 'drain']) {
    const listener = () => {}; output.on(event, listener); outputOutside.set(event, listener)
  }
  const snapshot = () => {
    const outputListeners = Object.fromEntries([...outputOutside.keys()].map(event => [event, output.listenerCount(event)]))
    return { outputListeners, pendingGuards: output.listenerCount('drain') - 1,
      ownedOutputListeners: Object.values(outputListeners).reduce((sum, count) => sum + count, 0) - 3,
      totalOutputListeners: Object.values(outputListeners).reduce((sum, count) => sum + count, 0),
      ownedInputListeners: [...inputOutside.keys()].reduce((sum, event) => sum + input.listenerCount(event) - 1, 0),
      writes: callbacks.length, raw: input.isRaw, rawChanges: rawTransitions.length, resumes, pauses }
  }
  const inputReleased = () => {
    assert.equal(input.isRaw, originalRaw)
    for (const [event, listener] of inputOutside) assert.deepEqual(input.listeners(event), [listener])
  }
  const released = () => {
    inputReleased()
    for (const [event, listener] of outputOutside) assert.deepEqual(output.listeners(event), [listener])
  }
  return { input, output, callbacks, rawTransitions, snapshot, inputReleased, released,
    io: { input, output, isatty: () => true } }
}

for (const originalRaw of [false, true]) {
  test(`Reviewer: pending output bounds 32 new cancelled sessions and preserves raw=${originalRaw}`, async t => {
    // Existing fixture prepares the formal Candidate without running its Provider or tools.
    const fixture = await setup(), keys = generateKeyPairSync('ed25519')
    assert.equal(fixture.planningCalls, 0); assert.deepEqual(fixture.provider.calls(), [])
    assert.deepEqual(fixture.calls, { read: 0, list: 0 })
    const identity = { reviewerId: 'SIMULATED_OUTPUT_BOUND_REVIEWER', keyId: 'EPHEMERAL_MEMORY_ONLY', publicKey: keys.publicKey }
    const now = Date.now(), nonce = randomUUID()
    const fields = { domain: REVIEW_SIGNATURE_DOMAIN, reviewerId: identity.reviewerId, keyId: identity.keyId,
      nonce, reviewId: `independent-review-${nonce}`, candidate: fixture.candidate,
      candidateDigest: sha256Canonical(fixture.candidate), policy: EXECUTOR_TRIAL_POLICY,
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + EXECUTOR_TRIAL_POLICY.deadlineMs).toISOString() }
    const request = { ...fields, digest: sha256Canonical(fields) }
    validateExecutorReviewRequest(request)
    const shared = pendingIO(originalRaw), foreign = pendingIO(!originalRaw), parallel = pendingIO(!originalRaw)
    const controllers: AbortController[] = []
    const begin = (io = shared.io) => {
      const controller = new AbortController(); controllers.push(controller)
      const reviewer = createIndependentReviewerTerminal({ identity, privateKey: keys.privateKey, terminalIO: io, clock: () => new Date(now) })
      return { controller, result: reviewer.review(request, controller.signal) }
    }
    t.after(() => {
      for (const controller of controllers) controller.abort()
      for (const port of [shared, foreign, parallel]) {
        for (const callback of port.callbacks) callback()
        port.output.emit('drain')
      }
    })
    const turn = () => new Promise<void>(resolve => setImmediate(resolve))
    const observations: { stage: string; state: ReturnType<typeof shared.snapshot> }[] = []
    const observe = (stage: string) => { const state = shared.snapshot(); observations.push({ stage, state }); return state }
    const first = begin(); await turn()
    assert.deepEqual(observe('first-active'), { outputListeners: { error: 3, close: 3, drain: 2 }, pendingGuards: 1,
      ownedOutputListeners: 5, totalOutputListeners: 8, ownedInputListeners: 4, writes: 1, raw: true, rawChanges: 1, resumes: 1, pauses: 0 })

    // A different output does not bypass the Reviewer's existing shared-input lease.
    const sameInput = begin({ ...shared.io, output: foreign.output })
    assert.equal(await sameInput.result, undefined); sameInput.controller.abort()
    assert.equal(foreign.callbacks.length, 0); assert.equal(shared.input.isRaw, true)
    assert.equal(shared.input.listenerCount('data'), 2)

    // An independent input/output pair may progress while the first pair is active.
    const independent = begin(parallel.io); await turn()
    assert.equal(parallel.callbacks.length, 1)
    assert.equal(parallel.snapshot().ownedOutputListeners, 5)
    independent.controller.abort(); assert.equal(await independent.result, undefined)
    parallel.inputReleased(); parallel.callbacks[0](); parallel.output.emit('drain'); parallel.released()

    first.controller.abort(); first.controller.abort(); assert.equal(await first.result, undefined)
    shared.inputReleased()
    assert.equal(observe('first-cancelled').ownedOutputListeners, 3)
    const baseline = shared.snapshot()
    for (let attempt = 1; attempt <= 32; attempt++) {
      // Alternate shared input and a different input to reach output admission itself.
      const blocked = begin(attempt % 2 ? shared.io : { ...foreign.io, output: shared.output })
      await turn()
      blocked.controller.abort(); blocked.controller.abort(); assert.equal(await blocked.result, undefined)
      assert.deepEqual(shared.snapshot(), baseline); shared.inputReleased(); foreign.released()
      observe(`blocked-${attempt}`)
    }
    assert.equal(shared.callbacks.length, 1)
    // Neither half of native backpressure completion alone releases pending admission.
    if (originalRaw) shared.output.emit('drain'); else shared.callbacks[0]()
    const halfDone = begin({ ...foreign.io, output: shared.output })
    assert.equal(await halfDone.result, undefined); halfDone.controller.abort()
    assert.deepEqual(shared.snapshot(), baseline); observe('one-completion-half')
    if (originalRaw) shared.callbacks[0](); else shared.output.emit('drain')
    shared.released(); observe('pending-write-retired')

    // Retired pending ownership admits a fresh Reviewer and returns to the same bound.
    const next = begin(); await turn()
    assert.equal(shared.callbacks.length, 2); observe('next-active')
    next.controller.abort(); next.controller.abort(); assert.equal(await next.result, undefined)
    shared.inputReleased(); observe('next-cancelled')
    shared.callbacks[1](); shared.output.emit('drain'); shared.released(); observe('all-retired')
    assert.deepEqual(shared.rawTransitions, [true, originalRaw, true, originalRaw])
    assert.deepEqual(fixture.provider.calls(), []); assert.deepEqual(fixture.calls, { read: 0, list: 0 })
    const metrics = { originalRaw, blockedAttempts: 33, sameInputBlockedAttempts: 1, admittedCancelledSessions: 3,
      maxPendingGuardsPerOutput: Math.max(...observations.map(entry => entry.state.pendingGuards)),
      maxOwnedOutputListeners: Math.max(...observations.map(entry => entry.state.ownedOutputListeners)),
      maxTotalOutputListenersIncludingThreeExternal: Math.max(...observations.map(entry => entry.state.totalOutputListeners)),
      cancelledOwnedOutputListeners: baseline.ownedOutputListeners, cancelledTotalOutputListeners: baseline.totalOutputListeners,
      sharedPhysicalWrites: shared.callbacks.length, independentPhysicalWrites: parallel.callbacks.length,
      finalPendingGuards: shared.snapshot().pendingGuards, finalOwnedOutputListeners: shared.snapshot().ownedOutputListeners,
      mockProviderAttempts: 0, mockPhysicalSends: 0, mockToolCalls: 0, signedCommands: 0, observations }
    assert.equal(metrics.maxPendingGuardsPerOutput, 1); assert.equal(metrics.maxOwnedOutputListeners, 5)
    assert.equal(metrics.maxTotalOutputListenersIncludingThreeExternal, 8)
    assert.equal(metrics.cancelledOwnedOutputListeners, 3); assert.equal(metrics.cancelledTotalOutputListeners, 6)
    assert.equal(metrics.finalPendingGuards, 0); assert.equal(metrics.finalOwnedOutputListeners, 0)
    t.diagnostic('REVIEWER_OUTPUT_BOUND_METRICS ' + JSON.stringify(metrics))
  })
}
