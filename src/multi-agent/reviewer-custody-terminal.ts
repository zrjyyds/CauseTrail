import { createIndependentReviewerTerminal } from './independent-reviewer-terminal.js'
import { loadReviewerCustody } from './reviewer-key-custody.js'
import type { LiveANodeTerminalIO } from './live-a-node-terminal.js'

/** Reviewer-process-only composition. Never pass this object or its trusted TTY
 * handles to an Executor. The public port has no raw signing or key export API.
 * Existing Trial V1 disclosure, confirmation, expiry and revoke semantics apply;
 * neither custody nor a valid signature grants Coding authorization. */
export async function createCustodiedReviewerTerminal(options: Readonly<{
  custody: Parameters<typeof loadReviewerCustody>[0]
  terminalIO: LiveANodeTerminalIO
  clock?: () => Date
}>) {
  const unlocked = await loadReviewerCustody(options.custody)
  return createIndependentReviewerTerminal({ identity: unlocked.trustRoot,
    privateKey: unlocked.privateKey, terminalIO: options.terminalIO, clock: options.clock })
}
