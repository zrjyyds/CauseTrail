// Manual Reviewer workstation utility; never imported by Executor/Provider code.
import { createInterface } from 'node:readline/promises'
import { isatty } from 'node:tty'
import { resolve } from 'node:path'
import { sign, verify } from 'node:crypto'
import { getWindowsReviewerPrincipal, initializeReviewerCustody, inspectReviewerCustody,
  loadReviewerCustody, type ReviewerCustodyIdentity } from './reviewer-key-custody.js'

const reviewerSid = 'S-1-5-21-4275230604-61085315-700931950-1032'
const productionFile = 'C:\\ProgramData\\MiniCode\\ReviewerKeyStore\\reviewer-key.dpapi.json'
async function confirm(phrase: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !isatty(0) || !isatty(1)) throw new Error('TTY_REQUIRED')
  const io = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const response = await io.question(`Type exactly: ${phrase}\n`, { signal: AbortSignal.timeout(60_000) })
    if (response !== phrase) throw new Error('CONFIRMATION_REQUIRED')
  } finally { io.close() }
}

async function main() {
  const [action, file, reviewerId, keyId, fingerprint, ...extra] = process.argv.slice(2)
  if (extra.length || !file) throw new Error('INVALID_ARGUMENTS')
  if (action === 'inspect') {
    if (reviewerId || keyId || fingerprint) throw new Error('INVALID_ARGUMENTS')
    console.log(JSON.stringify(await inspectReviewerCustody(file)))
    return
  }
  if (!['init-test', 'init-production', 'selftest-test', 'selftest-production'].includes(action)
    || !reviewerId || !keyId || (action.startsWith('init-') ? fingerprint !== undefined : !fingerprint)) throw new Error('INVALID_ARGUMENTS')
  const purpose = action.endsWith('-production') ? 'PRODUCTION' : 'TEST_ONLY'
  if ((purpose === 'PRODUCTION') !== (resolve(file).toLowerCase() === resolve(productionFile).toLowerCase())) {
    throw new Error('CUSTODY_PATH_PURPOSE_MISMATCH')
  }
  const expectedSid = purpose === 'PRODUCTION' ? reviewerSid : await getWindowsReviewerPrincipal()
  if (await getWindowsReviewerPrincipal() !== expectedSid) throw new Error('REVIEWER_IDENTITY_MISMATCH')
  const options: ReviewerCustodyIdentity & { filePath: string } = { purpose, expectedSid, reviewerId, keyId, filePath: file }
  console.log(JSON.stringify({ operation: action, file: resolve(file), expectedSid, reviewerId, keyId,
    purpose, productionKeyCustody: 'NOT_VERIFIED', codingAuthorization: 'PARTIAL', liveExecution: 'BLOCKED' }))
  await confirm(`${action.toUpperCase()} ${expectedSid} ${reviewerId} ${keyId} ${resolve(file)}${fingerprint ? ` ${fingerprint}` : ''}`)
  if (action.startsWith('init-')) {
    console.log(JSON.stringify(await initializeReviewerCustody(options)))
  } else {
    const unlocked = await loadReviewerCustody({ ...options, expectedPublicKeySha256: fingerprint! })
    // A fixed, non-authorization domain: never accepts caller-provided bytes.
    const challenge = Buffer.from(`MINICODE_REVIEWER_CUSTODY_SELFTEST_V1\n${unlocked.publicKeySha256}`, 'utf8')
    const signature = sign(null, challenge, unlocked.privateKey)
    if (!verify(null, challenge, unlocked.trustRoot.publicKey, signature)) throw new Error('SELFTEST_FAILED')
    console.log(JSON.stringify({ status: 'CUSTODY_SELFTEST_PASS', publicKeySha256: unlocked.publicKeySha256,
      signature: signature.toString('base64url'), authorizationEffect: 'NONE_SELFTEST_ONLY' }))
  }
}
void main().catch(() => { console.error('REVIEWER_CUSTODY_COMMAND_REJECTED'); process.exitCode = 1 })
