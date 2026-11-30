import assert from 'node:assert/strict'
import { execFile, fork, type ChildProcess } from 'node:child_process'
import { createPublicKey, sign, verify } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { before, it, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { getWindowsReviewerPrincipal, initializeReviewerCustody, inspectReviewerCustody,
  loadReviewerCustody } from '../src/multi-agent/reviewer-key-custody.js'
import { reviewerPublicKeyFingerprint } from '../src/multi-agent/reviewer-deployment-config.js'
import { createIndependentReviewAuthority, type ExecutorReviewRequest,
  type SignedReviewCommand } from '../src/multi-agent/independent-review-authority.js'
import { createOfflineTrustedExecutorHost } from '../src/multi-agent/trusted-executor-host.js'
import type { CandidateHandoff } from '../src/multi-agent/supervisor-handoff-bridge.js'

const windowsOnly = { skip: process.platform !== 'win32' }
let directory: string, filePath: string, principalSid: string
let publicInfo: Awaited<ReturnType<typeof initializeReviewerCustody>>
const identity = () => ({ purpose: 'TEST_ONLY' as const, expectedSid: principalSid,
  reviewerId: 'test-dpapi-reviewer', keyId: 'test-dpapi-current-user-key' })
const options = () => ({ ...identity(), filePath, expectedPublicKeySha256: publicInfo.publicKeySha256 })
before(async () => {
  if (process.platform !== 'win32') return
  principalSid = await getWindowsReviewerPrincipal()
  assert.match(principalSid, /^S-1-5-21-(?:\d+-){3}\d+$/)
  directory = await mkdtemp(path.join(os.tmpdir(), 'minicode-custody-test-'))
  filePath = path.join(directory, 'test-key.dpapi.json')
  publicInfo = await initializeReviewerCustody({ ...identity(), filePath })
})

it('DPAPI test custody initializes under actual current SID without claiming Reviewer identity', windowsOnly, async t => {
  t.diagnostic(`TEST_ONLY_CUSTODY_DIRECTORY=${directory}`)
  t.diagnostic(`TEST_ONLY_PUBLIC_KEY_SHA256=${publicInfo.publicKeySha256}`)
  t.diagnostic(`ACTUAL_TEST_PRINCIPAL_SID=${principalSid}; CROSS_PRINCIPAL_KEY_ISOLATION=NOT_VERIFIED`)
  assert.equal(publicInfo.principalSid, principalSid)
  assert.equal(publicInfo.purpose, 'TEST_ONLY')
  assert.deepEqual(await inspectReviewerCustody(filePath), publicInfo)
  const text = await readFile(filePath, 'utf8')
  assert.ok(!text.includes('PRIVATE KEY'))
  assert.ok(!text.includes('privateKeyPem'))
  assert.ok(!text.includes('privateKeyDer'))
})
it('current-user DPAPI reload preserves Ed25519 public fingerprint and signature verification', windowsOnly, async () => {
  const loaded = await loadReviewerCustody(options())
  assert.equal(loaded.privateKey.asymmetricKeyType, 'ed25519')
  assert.equal(reviewerPublicKeyFingerprint(loaded.trustRoot.publicKey), publicInfo.publicKeySha256)
  const bytes = Buffer.from('TEST_ONLY_ED25519_COMPATIBILITY_NOT_AUTHORIZATION')
  const signature = sign(null, bytes, loaded.privateKey)
  assert.equal(verify(null, bytes, loaded.trustRoot.publicKey, signature), true)
  assert.equal(verify(null, Buffer.from('different'), loaded.trustRoot.publicKey, signature), false)
})
it('initialization refuses to overwrite existing test custody bytes', windowsOnly, async () => {
  const original = await readFile(filePath)
  await assert.rejects(initializeReviewerCustody({ ...identity(), filePath }))
  assert.deepEqual(await readFile(filePath), original)
})
it('identity mismatch cannot initialize or unlock custody', windowsOnly, async () => {
  const wrongSid = principalSid.endsWith('-1033') ? principalSid.replace(/-1033$/, '-1032') : principalSid.replace(/-\d+$/, '-1033')
  await assert.rejects(initializeReviewerCustody({ ...identity(), expectedSid: wrongSid,
    filePath: path.join(directory, 'wrong-sid.json') }))
  await assert.rejects(loadReviewerCustody({ ...options(), expectedSid: wrongSid }))
})
it('test custody cannot load as production or another reviewer/key', windowsOnly, async () => {
  await assert.rejects(loadReviewerCustody({ ...options(), purpose: 'PRODUCTION' }))
  await assert.rejects(loadReviewerCustody({ ...options(), reviewerId: 'different-reviewer' }))
  await assert.rejects(loadReviewerCustody({ ...options(), keyId: 'different-key' }))
})
it('public fingerprint mismatch and absent custody fail closed', windowsOnly, async () => {
  await assert.rejects(loadReviewerCustody({ ...options(), expectedPublicKeySha256: '0'.repeat(64) }))
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: path.join(directory, 'missing.json') }))
})
it('malformed custody envelope does not fall back to a plaintext key', windowsOnly, async () => {
  const corrupt = path.join(directory, 'malformed.json')
  await writeFile(corrupt, '{"privateKey":"TEST_PLAINTEXT_NOT_A_REAL_KEY"}')
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: corrupt }))
})
it('tampered ciphertext or envelope cannot produce a trusted key', windowsOnly, async () => {
  const corrupt = path.join(directory, 'tampered.json'), raw = await readFile(filePath)
  // Keep a valid JSON document while invalidating every persisted value.
  const envelope = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
  for (const key of Object.keys(envelope)) {
    if (typeof envelope[key] === 'string' && (envelope[key] as string).length > 100) envelope[key] = 'A'.repeat((envelope[key] as string).length)
  }
  await writeFile(corrupt, JSON.stringify(envelope))
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: corrupt }))
})
it('rebound reviewer and key metadata cannot decrypt DPAPI ciphertext with changed entropy', windowsOnly, async () => {
  const original = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>
  for (const field of ['reviewerId', 'keyId'] as const) {
    const tampered = path.join(directory, `rebound-${field}.json`)
    const changed = `test-rebound-${field}`
    await writeFile(tampered, JSON.stringify({ ...original, [field]: changed }))
    // Caller matches the modified envelope, so field equality alone cannot reject it.
    await assert.rejects(loadReviewerCustody({ ...options(), filePath: tampered, [field]: changed }))
  }
})
it('rebound SID and purpose cannot promote test custody into another security context', windowsOnly, async () => {
  const original = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>
  const otherSid = principalSid.replace(/-\d+$/, principalSid.endsWith('-1033') ? '-1032' : '-1033')
  const sidFile = path.join(directory, 'rebound-sid.json')
  await writeFile(sidFile, JSON.stringify({ ...original, principalSid: otherSid }))
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: sidFile, expectedSid: otherSid }))
  const purposeFile = path.join(directory, 'rebound-production.json')
  const reviewerId = 'production-rebound-reviewer', keyId = 'production-rebound-key'
  await writeFile(purposeFile, JSON.stringify({ ...original, purpose: 'PRODUCTION',
    principalSid: 'S-1-5-21-4275230604-61085315-700931950-1032', reviewerId, keyId }))
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: purposeFile, purpose: 'PRODUCTION',
    expectedSid: 'S-1-5-21-4275230604-61085315-700931950-1032', reviewerId, keyId }))
})
it('noncanonical Base64 and oversized envelopes are rejected before decrypt', windowsOnly, async () => {
  const original = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>
  const malformed = path.join(directory, 'noncanonical-base64.json')
  // Decodes to the same byte as AA==, but its unused padding bits are not canonical.
  await writeFile(malformed, JSON.stringify({ ...original, encryptedPkcs8: 'AB==' }))
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: malformed }))
  const oversized = path.join(directory, 'oversized.json')
  await writeFile(oversized, ' '.repeat(32769))
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: oversized }))
})
it('Windows alternate data stream and relative custody paths are rejected', windowsOnly, async () => {
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: `${filePath}:hidden` }))
  await assert.rejects(initializeReviewerCustody({ ...identity(), filePath: `${filePath}:hidden` }))
  await assert.rejects(loadReviewerCustody({ ...options(), filePath: 'relative-custody.json' }))
})
it('manual CLI init-test without real TTY cannot initialize a key', windowsOnly, async () => {
  const cliPath = fileURLToPath(new URL('../src/multi-agent/reviewer-key-custody-cli.ts', import.meta.url))
  const target = path.join(directory, 'cli-non-tty-init.json')
  await assert.rejects(promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--import', process.env.MINICODE_P0_D_TEST_GUARD ?? new URL('./offline-network-guard.mjs', import.meta.url).href,
      cliPath, 'init-test', target, identity().reviewerId, identity().keyId],
    { env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }, windowsHide: true }),
  (error: unknown) => {
    const e = error as { code?: number; stdout?: string; stderr?: string }
    assert.equal(e.code, 1); assert.match(e.stderr ?? '', /REVIEWER_CUSTODY_COMMAND_REJECTED/)
    assert.ok(!e.stdout?.includes('PRIVATE KEY'))
    return true
  })
  await assert.rejects(readFile(target), { code: 'ENOENT' })
})
it('manual CLI selftest-test without real TTY cannot obtain even a selftest signature', windowsOnly, async () => {
  const cliPath = fileURLToPath(new URL('../src/multi-agent/reviewer-key-custody-cli.ts', import.meta.url))
  const original = await readFile(filePath)
  await assert.rejects(promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--import', process.env.MINICODE_P0_D_TEST_GUARD ?? new URL('./offline-network-guard.mjs', import.meta.url).href,
      cliPath, 'selftest-test', filePath, identity().reviewerId, identity().keyId, publicInfo.publicKeySha256],
    { env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }, windowsHide: true }),
  (error: unknown) => {
    const e = error as { code?: number; stdout?: string; stderr?: string }
    assert.equal(e.code, 1); assert.match(e.stderr ?? '', /REVIEWER_CUSTODY_COMMAND_REJECTED/)
    assert.ok(!e.stdout?.includes('CUSTODY_SELFTEST_PASS')); assert.ok(!e.stdout?.includes('"signature"'))
    return true
  })
  assert.deepEqual(await readFile(filePath), original)
})

type PeerMessage = { kind: string; pid?: number; principalSid?: string; keyIsolation?: string; terminal?: string;
  exposedMethods?: string[]; command?: SignedReviewCommand | null; disclosedCandidate?: boolean }
async function message(child: ChildProcess): Promise<PeerMessage> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 20000)
  try { return (await once(child, 'message', { signal: controller.signal }))[0] as PeerMessage }
  finally { clearTimeout(timer) }
}
async function candidate(): Promise<CandidateHandoff> {
  let value: CandidateHandoff | undefined
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: false, setRawMode() {}, resume() {}, pause() {} })
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: false,
    write(_text: string, callback: () => void) { queueMicrotask(callback); return true } })
  const host = createOfflineTrustedExecutorHost({ workspaceRoot: process.cwd(),
    evidenceDirectory: await mkdtemp(path.join(os.tmpdir(), 'minicode-custody-candidate-test-')),
    route: { kind: 'DIRECT' }, terminalIO: { input, output, isatty: () => false }, signals: new EventEmitter(),
    reviewSource: { async request(c) { value = c; return undefined }, lookupCurrent() { return undefined },
      readCurrent() { return undefined }, subscribeInvalidation() { return () => {} } },
    readMockCredential() { assert.fail('credential access forbidden') },
    mockFetch: (async () => { assert.fail('provider access forbidden') }) as typeof fetch })
  await host.run()
  assert.ok(value)
  return value
}
async function fixture(t: TestContext, choice: string) {
  const guard = process.env.MINICODE_P0_D_TEST_GUARD ?? new URL('./offline-network-guard.mjs', import.meta.url).href
  assert.ok(guard.startsWith('file:'))
  const child = fork(fileURLToPath(new URL('./reviewer-key-custody-process-fixture.mjs', import.meta.url)),
    [choice, JSON.stringify(options())], { execArgv: ['--import', 'tsx', '--import', guard],
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  let logs = ''
  child.stdout?.on('data', data => { logs += String(data) })
  child.stderr?.on('data', data => { logs += String(data) })
  t.after(() => { if (child.connected) child.disconnect(); child.kill() })
  const ready = await message(child)
  assert.equal(ready.kind, 'TEST_READY'); assert.notEqual(ready.pid, process.pid)
  assert.equal(ready.principalSid, principalSid)
  assert.equal(ready.keyIsolation, 'NOT_VERIFIED'); assert.equal(ready.terminal, 'SIMULATED_TEST_TTY')
  assert.deepEqual(ready.exposedMethods, ['review', 'revoke'])
  let request: ExecutorReviewRequest | undefined, command: SignedReviewCommand | undefined
  const authority = createIndependentReviewAuthority({ trustRoot: { reviewerId: identity().reviewerId,
    keyId: identity().keyId, publicKey: createPublicKey({ key: Buffer.from(publicInfo.publicKeySpkiBase64, 'base64'), format: 'der', type: 'spki' }) },
  async deliverRequest(value) {
    request = value
    const response = message(child)
    child.send({ kind: 'REVIEW', request: value })
    const result = await response
    if (!result.command) { authority.invalidate(); return }
    assert.equal(result.disclosedCandidate, true)
    command = result.command; authority.submit(command)
  } })
  child.on('disconnect', authority.invalidate); child.on('exit', authority.invalidate)
  t.after(() => authority.close())
  const candidateValue = await candidate()
  return { child, authority, start: () => authority.reviewSource.request(candidateValue, new AbortController().signal),
    request: () => request!, command: () => command!, logs: () => logs }
}
it('custodied child signs only explicit simulated TTY approval, original authority verifies Trial V1', windowsOnly, async t => {
  const f = await fixture(t, 'APPROVE'), ref = await f.start()
  assert.ok(ref); assert.equal(f.authority.lookupCurrent(ref)?.value.decision.decision, 'APPROVED')
  assert.ok(!f.logs().includes('PRIVATE KEY')); assert.ok(!JSON.stringify(f.command()).includes('PRIVATE KEY'))
})
it('custodied child explicit rejection stays rejected', windowsOnly, async t => {
  const f = await fixture(t, 'REJECT'), ref = await f.start()
  assert.ok(ref); assert.equal(f.authority.lookupCurrent(ref)?.value.decision.decision, 'REJECTED')
})
it('custodied child without explicit approval cannot mint authorization', windowsOnly, async t => {
  const f = await fixture(t, 'NO_APPROVAL')
  assert.equal(await f.start(), undefined)
})
it('custodied child non-TTY cannot mint authorization', windowsOnly, async t => {
  const f = await fixture(t, 'NON_TTY')
  assert.equal(await f.start(), undefined)
})
it('custodied child revocation and replay use original authority semantics', windowsOnly, async t => {
  const f = await fixture(t, 'APPROVE'), ref = await f.start()
  assert.ok(ref)
  const response = message(f.child)
  f.child.send({ kind: 'REVOKE', request: f.request() })
  const result = await response
  assert.ok(result.command); assert.equal(f.authority.submit(result.command), true)
  assert.equal(f.authority.lookupCurrent(ref), undefined)
  assert.equal(f.authority.submit(f.command()), false)
})
it('custodied child has no raw signing or private-key export IPC operation', windowsOnly, async t => {
  const f = await fixture(t, 'APPROVE')
  let unexpectedResults = 0
  const listener = () => { unexpectedResults++ }
  f.child.on('message', listener)
  f.child.send({ kind: 'SIGN', data: 'arbitrary-unsigned-input' })
  f.child.send({ kind: 'EXPORT_KEY' })
  await delay(80)
  f.child.off('message', listener)
  assert.equal(unexpectedResults, 0)
  const ref = await f.start()
  assert.ok(ref); assert.equal(f.authority.lookupCurrent(ref)?.value.decision.decision, 'APPROVED')
})
it('custodied child channel loss invalidates prior approval instead of preserving a usable grant', windowsOnly, async t => {
  const f = await fixture(t, 'APPROVE'), ref = await f.start()
  assert.ok(ref)
  const disconnected = once(f.child, 'disconnect')
  f.child.disconnect(); await disconnected
  assert.equal(f.authority.lookupCurrent(ref), undefined)
})
