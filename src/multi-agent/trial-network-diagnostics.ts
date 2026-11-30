import type { Socket } from 'node:net'
import type { buildConnector } from 'undici'
import { z } from 'zod'

const codes = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH',
  'ENETUNREACH', 'EADDRNOTAVAIL', 'EACCES', 'EPERM', 'ECANCELED', 'ECONNABORTED', 'EPIPE', 'EPROTO',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'UND_ERR_PRX_TLS', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE'] as const
const stages = ['DNS_LOOKUP', 'TCP_CONNECT', 'TLS_HANDSHAKE', 'HTTP_REQUEST_NOT_VERIFIED',
  'HTTP_WRITE_OR_RESPONSE_WAIT', 'HTTP_RESPONSE_WAIT', 'HTTP_RESPONSE_BODY', 'CONNECT_DNS_TCP_OR_TLS', 'NOT_VERIFIED'] as const
type Progress = { route: 'DIRECT' | 'HTTP_CONNECT'; stage: typeof stages[number]
  dnsResolved: boolean | null; tcpConnected: boolean | null; tlsConnected: boolean | null; requestBytesWritten: boolean | null }
const observations = new WeakMap<object, Readonly<Progress>>()
export const trialNetworkFailureSchema = z.object({ source: z.enum(['SOCKET_OBSERVATION', 'ROUTE_ONLY', 'ERROR_CODE_ONLY']),
  route: z.enum(['DIRECT', 'HTTP_CONNECT']).nullable(), stage: z.enum(stages),
  dnsResolved: z.boolean().nullable(), tcpConnected: z.boolean().nullable(), tlsConnected: z.boolean().nullable(),
  requestBytesWritten: z.boolean().nullable(), firstUnderlyingCode: z.enum(codes).nullable(),
  errors: z.array(z.object({ code: z.enum(codes), errno: z.number().int().min(-2147483648).max(2147483647).nullable(),
    syscall: z.enum(['connect', 'getaddrinfo', 'read', 'write']).nullable() }).strict()).max(32),
  truncated: z.boolean() }).strict()
export type TrialNetworkFailure = z.infer<typeof trialNetworkFailureSchema>

function remember(error: unknown, progress: Progress) {
  if (error && typeof error === 'object' && !observations.has(error)) observations.set(error, Object.freeze({ ...progress }))
}

/** Same connector, options, callback and Socket. Only connection events are observed. */
export function observeTrialConnector(connect: buildConnector.connector): buildConnector.connector {
  return (options, callback) => {
    const progress: Progress = { route: 'DIRECT', stage: 'DNS_LOOKUP', dnsResolved: false,
      tcpConnected: false, tlsConnected: false, requestBytesWritten: false }
    // A connector callback can fail before its Socket has been returned.
    let socket: Socket | undefined = undefined
    const snapshot = () => ({ ...progress, requestBytesWritten: (socket?.bytesWritten ?? 0) > 0,
      stage: progress.tlsConnected && (socket?.bytesWritten ?? 0) > 0 ? 'HTTP_WRITE_OR_RESPONSE_WAIT' as const : progress.stage })
    const result = connect(options, (...args) => {
      if (args[0]) remember(args[0], snapshot())
      callback(...args)
    })
    // Undici 6.29.1 returns this Socket; its public connector typing declares void.
    socket = result as unknown as Socket
    socket.on('lookup', error => {
      if (!error) { progress.dnsResolved = true; progress.stage = 'TCP_CONNECT' }
    })
    socket.on('connect', () => {
      progress.tcpConnected = true
      progress.stage = options.protocol === 'https:' ? 'TLS_HANDSHAKE' : 'HTTP_REQUEST_NOT_VERIFIED'
    })
    socket.on('secureConnect', () => { progress.tlsConnected = true; progress.stage = 'HTTP_REQUEST_NOT_VERIFIED' })
    socket.on('error', error => remember(error, snapshot()))
    return result
  }
}

export function rememberTrialProxyFailure(error: unknown) {
  remember(error, { route: 'HTTP_CONNECT', stage: 'NOT_VERIFIED', dnsResolved: null,
    tcpConnected: null, tlsConnected: null, requestBytesWritten: null })
}

/** No messages, stacks, headers, URLs, bodies, or hashes of untrusted text. */
export function safeTrialNetworkFailure(error: unknown): TrialNetworkFailure {
  const own = (value: object, key: string): unknown => {
    try { const descriptor = Object.getOwnPropertyDescriptor(value, key); return descriptor && 'value' in descriptor ? descriptor.value : undefined }
    catch { return undefined }
  }
  const errors: TrialNetworkFailure['errors'] = [], seen = new WeakSet<object>()
  let observed: Readonly<Progress> | undefined, firstUnderlyingCode: typeof codes[number] | null = null
  let nodes = 0, truncated = false
  const visit = (value: unknown, depth: number, primary: boolean) => {
    if (!value || typeof value !== 'object') return
    if (depth > 8 || nodes >= 32 || seen.has(value)) { truncated = true; return }
    seen.add(value); nodes++
    observed ??= observations.get(value)
    const rawCode = own(value, 'code'), code = codes.find(code => code === rawCode)
    if (code) {
      const errno = own(value, 'errno'), syscall = own(value, 'syscall')
      errors.push({ code, errno: typeof errno === 'number' && Number.isInteger(errno) && errno >= -2147483648 && errno <= 2147483647 ? errno : null,
        syscall: syscall === 'connect' || syscall === 'getaddrinfo' || syscall === 'read' || syscall === 'write' ? syscall : null })
      if (primary) firstUnderlyingCode = code
    }
    visit(own(value, 'cause'), depth + 1, primary)
    const children = own(value, 'errors')
    if (Array.isArray(children)) {
      const length = own(children, 'length') as number
      if (length > 4) truncated = true
      for (let i = 0; i < Math.min(length, 4); i++) visit(own(children, String(i)), depth + 1, primary && i === 0)
    }
  }
  visit(error, 0, true)
  const native = firstUnderlyingCode as typeof codes[number] | null
  const inferred = native === 'ENOTFOUND' || native === 'EAI_AGAIN' ? 'DNS_LOOKUP'
    : native === 'UND_ERR_CONNECT_TIMEOUT' ? 'CONNECT_DNS_TCP_OR_TLS'
      : native === 'ECONNREFUSED' && errors.some(error => error.syscall === 'connect') ? 'TCP_CONNECT'
        : native && /^(CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|ERR_TLS_|ERR_SSL_)/.test(native) ? 'TLS_HANDSHAKE'
          : native === 'UND_ERR_HEADERS_TIMEOUT' ? 'HTTP_RESPONSE_WAIT'
            : native === 'UND_ERR_BODY_TIMEOUT' ? 'HTTP_RESPONSE_BODY' : 'NOT_VERIFIED'
  return { source: observed ? observed.route === 'DIRECT' ? 'SOCKET_OBSERVATION' : 'ROUTE_ONLY' : 'ERROR_CODE_ONLY',
    route: observed?.route ?? null, stage: observed?.stage ?? inferred, dnsResolved: observed?.dnsResolved ?? null,
    tcpConnected: observed?.tcpConnected ?? null, tlsConnected: observed?.tlsConnected ?? null,
    requestBytesWritten: observed?.requestBytesWritten ?? null, firstUnderlyingCode, errors, truncated }
}
