// TEST ONLY: ephemeral identity and simulated TTY; never production deployment.
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers'
import { createIndependentReviewerTerminal } from '../src/multi-agent/independent-reviewer-terminal.ts'
const keys = generateKeyPairSync('ed25519')
const identity = { reviewerId: 'test-process-reviewer', keyId: 'test-ephemeral-process-key', publicKey: keys.publicKey }
const choice = process.argv[2]
let disclosure = '', responded = false
const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false,
  setRawMode(value) { this.isRaw = value }, resume() {}, pause() {} })
const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true,
  write(text, callback) {
    disclosure += text; globalThis.queueMicrotask(callback)
    const action = choice === 'REJECT' ? 'REJECT' : 'APPROVE'
    const phrase = disclosure.match(new RegExp(`Type ${action}: (REVIEW ${action} [^\\n]+)\\n`))?.[1]
      ?? disclosure.match(/Type REVOKE: (REVIEW REVOKE [^\n]+)\n/)?.[1]
    if (phrase && !responded && choice !== 'NO_APPROVAL') {
      responded = true; setImmediate(() => input.emit('data', `${phrase}\n`))
    }
    return true
  } })
const reviewer = createIndependentReviewerTerminal({ identity, privateKey: keys.privateKey,
  terminalIO: { input, output, isatty: () => true } })
process.send?.({ kind: 'TEST_READY', pid: process.pid, reviewerId: identity.reviewerId,
  keyId: identity.keyId, publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }),
  keyIsolation: 'NOT_VERIFIED', terminal: 'SIMULATED_TEST_TTY' })
let busy = false
process.on('message', async message => {
  if (!message || !['REVIEW', 'REVOKE'].includes(message.kind) || busy) return
  busy = true; disclosure = ''; responded = false
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 300)
  try {
    const command = await (message.kind === 'REVOKE' ? reviewer.revoke : reviewer.review)(message.request, controller.signal)
    process.send?.({ kind: 'TEST_RESULT', command: command ?? null,
      disclosedCandidate: disclosure.includes('full Candidate disclosure') })
  } finally { clearTimeout(timer); busy = false }
})
process.on('disconnect', () => process.exit(0))
