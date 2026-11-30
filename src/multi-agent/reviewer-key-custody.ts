import { spawn } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { lstat, open } from 'node:fs/promises'
import { dirname, isAbsolute, parse, resolve } from 'node:path'
import type { ReviewerTrustRoot } from './independent-review-authority.js'
import { reviewerPublicKeyFingerprint } from './reviewer-deployment-config.js'

export const PRODUCTION_REVIEWER_SID = 'S-1-5-21-4275230604-61085315-700931950-1032'
export type ReviewerCustodyIdentity = Readonly<{
  purpose: 'TEST_ONLY' | 'PRODUCTION'; expectedSid: string; reviewerId: string; keyId: string
}>
export type ReviewerCustodyPublic = Readonly<{
  purpose: 'TEST_ONLY' | 'PRODUCTION'; principalSid: string; reviewerId: string; keyId: string
  publicKeySha256: string; publicKeySpkiBase64: string
}>
type Envelope = ReviewerCustodyPublic & { version: 1; mechanism: 'WINDOWS_DPAPI_CURRENT_USER'; encryptedPkcs8: string }
const fail = () => new Error('REVIEWER_KEY_CUSTODY_REJECTED')
const LIMIT = 32 * 1024

// This helper is local to the Reviewer process. Its stdin/stdout are anonymous pipes,
// never command-line arguments or logs. Plaintext exists only transiently in memory.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $r = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($r.operation -eq 'identity') { [Console]::Out.Write($sid); exit 0 }
  if ($sid -cne $r.expectedSid) { throw 'DENIED' }
  $data = [Convert]::FromBase64String($r.data)
  $entropy = [Convert]::FromBase64String($r.entropy)
  try {
    if ($r.operation -eq 'protect') {
      $result = [System.Security.Cryptography.ProtectedData]::Protect($data, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    } elseif ($r.operation -eq 'unprotect') {
      $result = [System.Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    } else { throw 'DENIED' }
    [Console]::Out.Write([Convert]::ToBase64String($result))
  } finally {
    if ($data) { [Array]::Clear($data, 0, $data.Length) }
    if ($result) { [Array]::Clear($result, 0, $result.Length) }
  }
} catch { [Console]::Error.Write('CUSTODY_DENIED'); exit 1 }
`

async function windowsHelper(request: Record<string, string>): Promise<string> {
  if (process.platform !== 'win32') throw fail()
  // Fixed deployment path: no caller-controlled SystemRoot, PATH, or helper override.
  // A different Windows installation needs a separately reviewed deployment adapter.
  const executable = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  return new Promise((resolveResult, reject) => {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let total = 0, failed = false
    const timer = setTimeout(() => { failed = true; child.kill() }, 15_000)
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > LIMIT) { failed = true; child.kill() } else chunks.push(chunk)
    })
    // Never retain or expose helper stderr: failures must not leak protected inputs.
    child.stderr.on('data', () => {})
    child.stdin.on('error', () => { failed = true })
    child.on('error', () => { failed = true })
    child.on('close', code => {
      clearTimeout(timer)
      if (failed || code !== 0) { for (const chunk of chunks) chunk.fill(0); reject(fail()); return }
      const output = Buffer.concat(chunks)
      const value = output.toString('utf8').trim()
      output.fill(0)
      for (const chunk of chunks) chunk.fill(0)
      resolveResult(value)
    })
    child.stdin.end(JSON.stringify(request))
  })
}

export async function getWindowsReviewerPrincipal(): Promise<string> {
  const sid = await windowsHelper({ operation: 'identity' })
  if (!/^S-1-5-21-(?:\d+-){3}\d+$/.test(sid)) throw fail()
  return sid
}

function validateIdentity(identity: ReviewerCustodyIdentity) {
  if (!identity || !['TEST_ONLY', 'PRODUCTION'].includes(identity.purpose)
    || !/^S-1-5-21-(?:\d+-){3}\d+$/.test(identity.expectedSid)
    || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.reviewerId) || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.keyId)) throw fail()
  const testIds = identity.reviewerId.startsWith('test-') && identity.keyId.startsWith('test-')
  if (identity.purpose === 'TEST_ONLY' && !testIds) throw fail()
  if (identity.purpose === 'PRODUCTION' && (identity.expectedSid !== PRODUCTION_REVIEWER_SID
    || identity.reviewerId.startsWith('test-') || identity.keyId.startsWith('test-'))) throw fail()
}

// Administrator-provisioned parent ACLs are a deployment prerequisite. This rejects
// existing reparse links but is not an OS lock against privileged concurrent changes.
async function validatePath(filePath: string): Promise<string> {
  if (!isAbsolute(filePath) || filePath.startsWith('\\\\') || filePath.includes('\0') || /[<>"|?*]/.test(filePath)) throw fail()
  const absolute = resolve(filePath), root = parse(absolute).root
  if (absolute.slice(root.length).includes(':')) throw fail()
  let current = dirname(absolute)
  while (true) {
    const info = await lstat(current)
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail()
    if (current === root) break
    const parent = dirname(current)
    if (parent === current) throw fail()
    current = parent
  }
  return absolute
}

function metadata(envelope: Envelope): ReviewerCustodyPublic {
  return Object.freeze({ purpose: envelope.purpose, principalSid: envelope.principalSid, reviewerId: envelope.reviewerId,
    keyId: envelope.keyId, publicKeySha256: envelope.publicKeySha256, publicKeySpkiBase64: envelope.publicKeySpkiBase64 })
}
function entropy(envelope: Envelope): string {
  return createHash('sha256').update(JSON.stringify({ version: envelope.version, mechanism: envelope.mechanism,
    ...metadata(envelope) })).digest('base64')
}
function decode(value: unknown): Buffer {
  if (typeof value !== 'string' || !value || value.length > LIMIT || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw fail()
  const buffer = Buffer.from(value, 'base64')
  if (buffer.toString('base64') !== value) { buffer.fill(0); throw fail() }
  return buffer
}

async function readEnvelope(filePath: string): Promise<Envelope> {
  const absolute = await validatePath(filePath)
  const before = await lstat(absolute)
  if (!before.isFile() || before.isSymbolicLink() || before.size > LIMIT) throw fail()
  const handle = await open(absolute, 'r')
  let data: Buffer | undefined
  try {
    const actual = await handle.stat()
    if (before.dev !== actual.dev || before.ino !== actual.ino || actual.size > LIMIT) throw fail()
    data = await handle.readFile()
    if (data.length > LIMIT) throw fail()
    const envelope = JSON.parse(data.toString('utf8')) as Envelope
    if (!envelope || Object.keys(envelope).sort().join(',') !== ['version', 'mechanism', 'purpose', 'principalSid', 'reviewerId', 'keyId', 'publicKeySha256', 'publicKeySpkiBase64', 'encryptedPkcs8'].sort().join(',')
      || envelope.version !== 1 || envelope.mechanism !== 'WINDOWS_DPAPI_CURRENT_USER') throw fail()
    validateIdentity({ purpose: envelope.purpose, expectedSid: envelope.principalSid, reviewerId: envelope.reviewerId, keyId: envelope.keyId })
    const publicDer = decode(envelope.publicKeySpkiBase64)
    const publicKey = createPublicKey({ key: publicDer, format: 'der', type: 'spki' })
    if (reviewerPublicKeyFingerprint(publicKey) !== envelope.publicKeySha256) throw fail()
    if (!publicDer.equals(publicKey.export({ format: 'der', type: 'spki' }))) throw fail()
    decode(envelope.encryptedPkcs8).fill(0)
    return envelope
  } catch { throw fail() } finally { data?.fill(0); await handle.close() }
}

/** Public discovery is not a trust decision. Pin the fingerprint independently. */
export async function inspectReviewerCustody(filePath: string): Promise<ReviewerCustodyPublic> {
  return metadata(await readEnvelope(filePath))
}

/** Explicit initialization only. Never invoked automatically during load/signing.
 * PRODUCTION requires the real pinned Reviewer SID; this API does not certify ACLs. */
export async function initializeReviewerCustody(options: ReviewerCustodyIdentity & { filePath: string }): Promise<ReviewerCustodyPublic> {
  options = Object.freeze({ ...options })
  validateIdentity(options)
  const absolute = await validatePath(options.filePath)
  if (await getWindowsReviewerPrincipal() !== options.expectedSid) throw fail()
  const pair = generateKeyPairSync('ed25519')
  const raw = pair.privateKey.export({ format: 'der', type: 'pkcs8' })
  try {
    const envelope: Envelope = { version: 1, mechanism: 'WINDOWS_DPAPI_CURRENT_USER', purpose: options.purpose,
      principalSid: options.expectedSid, reviewerId: options.reviewerId, keyId: options.keyId,
      publicKeySha256: reviewerPublicKeyFingerprint(pair.publicKey),
      publicKeySpkiBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), encryptedPkcs8: '' }
    envelope.encryptedPkcs8 = await windowsHelper({ operation: 'protect', expectedSid: options.expectedSid,
      data: raw.toString('base64'), entropy: entropy(envelope) })
    decode(envelope.encryptedPkcs8).fill(0)
    const handle = await open(absolute, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(envelope, null, 2) + '\n', 'utf8'); await handle.sync() } finally { await handle.close() }
    return metadata(envelope)
  } catch { throw fail() } finally { raw.fill(0) }
}

/** Reviewer-process-only primitive. Never expose its KeyObject over IPC or to
 * Executor/Supervisor. This grants no signing/approval endpoint; the existing
 * Reviewer Terminal must still validate the request and require explicit TTY consent. */
export async function loadReviewerCustody(options: ReviewerCustodyIdentity & { filePath: string; expectedPublicKeySha256: string }): Promise<ReviewerCustodyPublic & { privateKey: KeyObject; trustRoot: ReviewerTrustRoot }> {
  options = Object.freeze({ ...options })
  validateIdentity(options)
  if (!/^[a-f0-9]{64}$/.test(options.expectedPublicKeySha256)) throw fail()
  const envelope = await readEnvelope(options.filePath)
  if (envelope.purpose !== options.purpose || envelope.principalSid !== options.expectedSid
    || envelope.reviewerId !== options.reviewerId || envelope.keyId !== options.keyId
    || envelope.publicKeySha256 !== options.expectedPublicKeySha256) throw fail()
  const encoded = await windowsHelper({ operation: 'unprotect', expectedSid: options.expectedSid,
    data: envelope.encryptedPkcs8, entropy: entropy(envelope) })
  const raw = decode(encoded)
  try {
    const privateKey = createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' })
    const publicKey = createPublicKey(privateKey)
    if (privateKey.asymmetricKeyType !== 'ed25519' || reviewerPublicKeyFingerprint(publicKey) !== options.expectedPublicKeySha256) throw fail()
    return Object.freeze({ ...metadata(envelope), privateKey, trustRoot: Object.freeze({ reviewerId: options.reviewerId, keyId: options.keyId, publicKey }) })
  } catch { throw fail() } finally { raw.fill(0) }
}
