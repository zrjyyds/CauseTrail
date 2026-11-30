import { generateKeyPairSync, createPublicKey, type KeyObject } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { createOfflineCodingV2Host, type OfflineCodingV2HostOptions } from './coding-v2-trusted-host.js'
import { signOfflineCodingV2, validateCodingV2Request, type CodingV2SignedAuthorization } from './coding-authorization-v2.js'
import { withCodingBinding, type CodingBinding } from './coding-execution-evidence.js'
import { canonicalJson } from '../integration/supervisor-contract-v1/semantics.js'
import { startAuthenticatedWindowsPipe, authenticatedWindowsPipeClient, WINDOWS_REVIEWER_SID, WINDOWS_EXECUTOR_SID, type WindowsPipePrincipals } from './windows-coding-v2-native-transport.js'

export const WINDOWS_CODING_V2_IPC_PROTOCOL = 'minicode-windows-coding-v2-ipc-1' as const
const MAX_FRAME_BYTES = 256 * 1024
export type WindowsCodingV2Operation = Readonly<{ tool: 'read_file' | 'write_file' | 'run_command'; input: unknown }>
export type WindowsCodingV2PipeRequest = Readonly<{
  protocol: typeof WINDOWS_CODING_V2_IPC_PROTOCOL
  type: 'describe' | 'review' | 'execute' | 'close'
  request?: unknown; authorization?: unknown; operation?: WindowsCodingV2Operation
}>
const protocol = z.literal(WINDOWS_CODING_V2_IPC_PROTOCOL)
const messageSchema = z.discriminatedUnion('type', [
  z.object({ protocol, type: z.literal('describe') }).strict(),
  z.object({ protocol, type: z.literal('review'), request: z.unknown() }).strict(),
  z.object({ protocol, type: z.literal('execute'), authorization: z.unknown(), operation: z.object({
    tool: z.enum(['read_file', 'write_file', 'run_command']), input: z.unknown(),
  }).strict() }).strict(),
  z.object({ protocol, type: z.literal('close') }).strict(),
])
export type WindowsReviewerBrokerOptions = Readonly<{
  pipeName: string; host: OfflineCodingV2HostOptions; binding: CodingBinding
  reviewerKeyId: string; reviewerPrivateKey: KeyObject; reviewerPublicKey: KeyObject
  expectedExecutorSid: string; expectedReviewerSid?: string
}>

function jsonFrame(value: unknown): string {
  const encoded = JSON.stringify(value)
  if (!encoded || Buffer.byteLength(encoded, 'utf8') > MAX_FRAME_BYTES) throw new Error('IPC_FRAME_TOO_LARGE')
  return encoded
}
function publicKeyPem(key: KeyObject): string { return key.export({ type: 'spki', format: 'pem' }).toString() }

/** Local process identity only; incoming peers are authenticated by the native pipe token. */
export function currentWindowsSid(): string {
  if (process.platform !== 'win32') throw new Error('WINDOWS_SID_REQUIRED')
  const program = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe')
  const output = execFileSync(program, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
  const match = output.match(/(S-\d-\d+(?:-\d+)+)/i)
  if (!match) throw new Error('WINDOWS_SID_UNAVAILABLE')
  return match[1]
}
export function assertCurrentWindowsSid(expectedSid: string): string {
  const actual = currentWindowsSid()
  if (actual !== expectedSid) throw new Error('WINDOWS_PROCESS_SID_MISMATCH')
  return actual
}

/** Test-only control-plane factory. Native ACL and impersonation precede every message. */
export async function createWindowsReviewerBroker(options: WindowsReviewerBrokerOptions) {
  const principals = Object.freeze({ reviewerSid: options.expectedReviewerSid ?? WINDOWS_REVIEWER_SID, executorSid: options.expectedExecutorSid })
  assertCurrentWindowsSid(principals.reviewerSid)
  if (!options.reviewerKeyId.startsWith('test-')) throw new Error('TEST_ONLY_REVIEWER_KEY_ID_REQUIRED')
  if (options.reviewerPrivateKey.type !== 'private' || options.reviewerPrivateKey.asymmetricKeyType !== 'ed25519'
    || options.reviewerPublicKey.type !== 'public' || options.reviewerPublicKey.asymmetricKeyType !== 'ed25519'
    || publicKeyPem(createPublicKey(options.reviewerPrivateKey)) !== publicKeyPem(options.reviewerPublicKey)) throw new Error('TEST_ED25519_KEY_PAIR_REQUIRED')
  const host = await createOfflineCodingV2Host({ ...options.host, reviewerPublicKey: options.reviewerPublicKey, reviewerKeyId: options.reviewerKeyId })
  const binding = Object.freeze({ ...options.binding })
  let signed: CodingV2SignedAuthorization | undefined
  let closed = false, busy = false
  const invalidate = () => { closed = true; host.close() }
  let transport: Awaited<ReturnType<typeof startAuthenticatedWindowsPipe>>
  try {
    transport = await startAuthenticatedWindowsPipe(options.pipeName, principals, async (body, peerSid) => {
      try {
        if (closed) throw new Error('IPC_SERVICE_CLOSED')
        if (peerSid !== principals.executorSid) throw new Error('PIPE_PEER_SID_REJECTED')
        if (busy) throw new Error('IPC_CONCURRENT_REQUEST_REJECTED')
        busy = true
        const message = messageSchema.parse(JSON.parse(body))
        let result: unknown
        if (message.type === 'describe') {
          result = { request: host.request, reviewerKeyId: options.reviewerKeyId, reviewerPublicKeyPem: publicKeyPem(options.reviewerPublicKey),
            pipeDacl: 'PIPE_DACL_ENFORCED', peerAuthentication: 'PEER_WINDOWS_IDENTITY_VERIFIED', authenticatedSid: peerSid }
        } else if (message.type === 'review') {
          if (signed) throw new Error('REVIEW_REPLAY_REJECTED')
          const request = validateCodingV2Request(message.request)
          if (canonicalJson(request) !== canonicalJson(host.request)) throw new Error('FIXED_REQUEST_MISMATCH')
          signed = signOfflineCodingV2(host.request, options.reviewerKeyId, options.reviewerPrivateKey, 'APPROVED', 'WINDOWS_INTEGRATION_TEST_ONLY fixed scope')
          result = { authorization: signed, privateKeyExposed: false }
        } else if (message.type === 'execute') {
          if (!signed || canonicalJson(message.authorization) !== canonicalJson(signed)) throw new Error('AUTHORIZATION_NOT_ISSUED_BY_REVIEWER')
          if (!host.readState().authorizationId) host.authorize(signed)
          const definition = host.definitions.find(item => item.name === message.operation.tool)
          if (!definition) throw new Error('TOOL_NOT_AVAILABLE')
          result = await withCodingBinding(binding, () => definition.run(message.operation.input, { cwd: host.request.scope.workspace.root }))
        } else { invalidate(); result = { closed: true } }
        return jsonFrame({ protocol: WINDOWS_CODING_V2_IPC_PROTOCOL, ok: true, result })
      } catch (error) {
        return jsonFrame({ protocol: WINDOWS_CODING_V2_IPC_PROTOCOL, ok: false, error: error instanceof Error ? error.message : 'IPC_REQUEST_REJECTED' })
      } finally { busy = false }
    }, invalidate)
  } catch (error) { invalidate(); throw error }
  return Object.freeze({ pipeName: options.pipeName, request: host.request, publicKeyPem: publicKeyPem(options.reviewerPublicKey),
    close: () => { invalidate(); transport.close() }, peerAuthentication: 'WINDOWS_TOKEN_REQUIRED_PER_MESSAGE' as const,
    pipeDacl: 'PIPE_DACL_ENFORCED' as const, pipeSecurityDescriptor: transport.securityDescriptor, readState: host.readState })
}

export async function connectWindowsCodingV2Pipe(pipeName: string, request: WindowsCodingV2PipeRequest,
  principals: WindowsPipePrincipals = { reviewerSid: WINDOWS_REVIEWER_SID, executorSid: WINDOWS_EXECUTOR_SID }): Promise<unknown> {
  const text = await authenticatedWindowsPipeClient(pipeName, principals, jsonFrame(request))
  const response = z.object({ protocol, ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() }).strict().parse(JSON.parse(text))
  if (!response.ok) throw new Error(response.error ?? 'IPC_REQUEST_REJECTED')
  return response.result
}
export function createWindowsTestKeyPair(): Readonly<{ publicKey: KeyObject; privateKey: KeyObject }> { return generateKeyPairSync('ed25519') }
export function assertWindowsIntegrationWorkspace(root: string): void {
  const resolved = path.resolve(root)
  if (resolved !== 'C:\\MiniCodeCodingV2Acceptance' || !lstatSync(resolved).isDirectory() || realpathSync(resolved) !== resolved
    || lstatSync(resolved).isSymbolicLink()) throw new Error('WINDOWS_INTEGRATION_WORKSPACE_REQUIRED')
  readFileSync(path.join(resolved, 'src', 'calculator.ts'))
}
