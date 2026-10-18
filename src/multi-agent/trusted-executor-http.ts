import https from 'node:https'
import http from 'node:http'
import tls from 'node:tls'
import type { Socket } from 'node:net'
import { EXECUTOR_TRIAL_POLICY as policy } from './controlled-executor-runner.js'

export type ExecutorRoute = Readonly<{ kind: 'DIRECT' } | { kind: 'EXPLICIT_PROXY'; endpoint: string; trustedNoReplay: true }>

export function executorRoute(value: ExecutorRoute | undefined): ExecutorRoute {
  if (value?.kind === 'DIRECT' && Object.keys(value).length === 1) return Object.freeze({ kind: 'DIRECT' })
  if (value?.kind === 'EXPLICIT_PROXY' && value.trustedNoReplay === true
    && Object.keys(value).sort().join(',') === 'endpoint,kind,trustedNoReplay'
    && /^http:\/\/(127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/.test(value.endpoint)
    && Number(new URL(value.endpoint).port) <= 65535) return Object.freeze({ ...value })
  throw new Error('EXECUTOR_HOST_ROUTE_REQUIRED_OR_INVALID')
}

/** One HTTPS POST per invocation. Fresh, non-pooling connections; no redirect,
 * retry, environment proxy, global dispatcher or fallback path. CONNECT creates
 * a tunnel only; trust in the explicitly configured proxy cannot be inferred here. */
export function createExecutorHttpClient(configuration: ExecutorRoute) {
  const route = executorRoute(configuration)
  const active = new Set<() => void>()
  let disposed = false, invocations = 0
  const fetchImpl: typeof fetch = async (url, init) => {
    if (disposed || String(url) !== policy.url || init?.method !== 'POST' || init.redirect !== 'error'
      || typeof init.body !== 'string' || !init.signal) throw new Error('EXECUTOR_HOST_HTTP_CONTRACT')
    init.signal.throwIfAborted()
    const body = JSON.parse(init.body) as Record<string, unknown>
    if (body.model !== policy.model || body.stream === true || body.max_tokens !== policy.maxTokens)
      throw new Error('EXECUTOR_HOST_HTTP_CONTRACT')
    if (invocations >= policy.physicalSends) throw new Error('EXECUTOR_HOST_SEND_LIMIT')
    invocations++
    return new Promise<Response>((resolve, reject) => {
      let settled = false, bytes = 0
      const chunks: Buffer[] = []
      let request: http.ClientRequest | undefined, tunnel: http.ClientRequest | undefined
      let socket: tls.TLSSocket | undefined, rawSocket: Socket | undefined, agent: https.Agent | undefined
      const signal = init.signal!
      const cleanup = () => {
        clearTimeout(timer); signal.removeEventListener('abort', abort); active.delete(abort)
        request?.destroy(); tunnel?.destroy(); socket?.destroy(); rawSocket?.destroy(); agent?.destroy()
      }
      const finish = (response?: Response) => {
        if (settled) return
        settled = true; cleanup()
        if (response) resolve(response)
        else reject(new Error('EXECUTOR_HOST_HTTP_FAILED'))
      }
      const abort = () => finish()
      const timer = setTimeout(abort, policy.responseTimeoutMs)
      active.add(abort); signal.addEventListener('abort', abort, { once: true })
      const post = () => {
        if (settled || signal.aborted || disposed) { abort(); return }
        try {
          const headers: Record<string, string> = {}
          new Headers(init.headers).forEach((value, name) => { headers[name] = value })
          request = https.request(policy.url, { method: 'POST', agent: agent ?? false,
            headers }, response => {
            response.on('error', abort)
            response.on('aborted', abort)
            if (settled) { response.destroy(); return }
            if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400) { finish(); return }
            response.on('data', (chunk: Buffer) => {
              bytes += chunk.length
              if (bytes > 65536) { finish(); return }
              chunks.push(chunk)
            })
            response.on('end', () => {
              if (settled) return
              try { finish(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 502 })) }
              catch { finish() }
            })
          })
          request.on('error', abort)
          request.end(init.body)
        } catch { finish() }
      }
      try {
        if (route.kind === 'DIRECT') post()
        else {
          // No credentials in proxy URLs; no implicit proxy discovery. A tunnel
          // failure stops this invocation and can never trigger a direct POST.
          tunnel = http.request(route.endpoint, { method: 'CONNECT', path: 'ark.cn-beijing.volces.com:443',
            agent: false, headers: { Host: 'ark.cn-beijing.volces.com:443' } })
          tunnel.on('error', abort)
          tunnel.on('response', abort)
          tunnel.on('connect', (response, raw, head) => {
            rawSocket = raw
            raw.on('error', abort)
            if (settled || response.statusCode !== 200 || head.length || signal.aborted) { raw.destroy(); finish(); return }
            try {
              socket = tls.connect({ socket: raw, servername: 'ark.cn-beijing.volces.com', rejectUnauthorized: true })
              socket.on('error', abort)
              socket.once('secureConnect', () => {
                if (settled || signal.aborted) { socket?.destroy(); return }
                try {
                  agent = new https.Agent({ keepAlive: false, maxSockets: 1 })
                  agent.createConnection = () => socket!
                  post()
                } catch { finish() }
              })
            } catch { finish() }
          })
          tunnel.end()
        }
      } catch { finish() }
      if (signal.aborted) abort()
    })
  }
  return Object.freeze({ fetch: fetchImpl, invocations: () => invocations, dispose() {
    if (disposed) return
    disposed = true
    for (const abort of [...active]) abort()
  } })
}
