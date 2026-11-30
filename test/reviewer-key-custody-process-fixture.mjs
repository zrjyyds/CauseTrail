// TEST ONLY: current Windows SID, temporary DPAPI material, simulated TTY.
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers'
import { createCustodiedReviewerTerminal } from '../src/multi-agent/reviewer-custody-terminal.ts'

const [choice, optionsJson] = process.argv.slice(2)
const custody = JSON.parse(optionsJson)
let disclosure = '', responded = false
const interactive = choice !== 'NON_TTY'
const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: interactive, isRaw: false,
  setRawMode(value) { this.isRaw = value }, resume() {}, pause() {} })
const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: interactive,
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
try {
  const reviewer = await createCustodiedReviewerTerminal({ custody,
    terminalIO: { input, output, isatty: () => interactive } })
  process.send?.({ kind: 'TEST_READY', pid: process.pid, principalSid: custody.expectedSid,
    keyIsolation: 'NOT_VERIFIED', terminal: 'SIMULATED_TEST_TTY', exposedMethods: Object.keys(reviewer).sort() })
  let busy = false
  process.on('message', async message => {
    if (!message || !['REVIEW', 'REVOKE'].includes(message.kind) || busy) return
    busy = true; disclosure = ''; responded = false
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 500)
    try {
      const command = await (message.kind === 'REVOKE' ? reviewer.revoke : reviewer.review)(message.request, controller.signal)
      process.send?.({ kind: 'TEST_RESULT', command: command ?? null,
        disclosedCandidate: disclosure.includes('full Candidate disclosure') })
    } finally { clearTimeout(timer); busy = false }
  })
} catch {
  process.send?.({ kind: 'TEST_CUSTODY_REJECTED' })
  process.disconnect?.()
}
process.on('disconnect', () => process.exit(0))
