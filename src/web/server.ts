import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile, readdir, lstat } from 'node:fs/promises'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { HistoryStore } from './history-store.js'
import type { LiveProgress } from './live-progress.js'
import { evaluateTask } from './evaluation.js'

export async function startWebConsole(options: { store: HistoryStore; distRoot: string; port?: number; cacheMs?: number; progress?: LiveProgress }) {
  const streams = new Set<ServerResponse>()
  const assets = new Map<string, { body: Buffer; type: string }>()
  const add = async (url: string, file: string, type: string) => {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new Error('STATIC_ASSET_REJECTED')
    assets.set(url, { body: await readFile(file), type })
  }
  if ((await lstat(options.distRoot)).isSymbolicLink()) throw new Error('STATIC_ROOT_REJECTED')
  await add('/', path.join(options.distRoot, 'index.html'), 'text/html; charset=utf-8')
  const assetsRoot = path.join(options.distRoot, 'assets')
  if ((await lstat(assetsRoot)).isSymbolicLink()) throw new Error('STATIC_ROOT_REJECTED')
  for (const name of (await readdir(assetsRoot)).slice(0, 100)) {
    if (/^[a-zA-Z0-9_-]+\.(js|css)$/.test(name)) await add(`/assets/${name}`, path.join(assetsRoot, name), name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8')
  }
  let snapshot: Awaited<ReturnType<HistoryStore['load']>> | undefined
  let pending: ReturnType<HistoryStore['load']> | undefined
  let loadedAt = 0
  const load = async () => {
    if (snapshot && Date.now() - loadedAt < (options.cacheMs ?? 5000)) return snapshot
    pending ??= options.store.load()
    try { snapshot = await pending; loadedAt = Date.now(); return snapshot }
    finally { pending = undefined }
  }
  const server = createServer((request, response) => { void handle(request, response).catch(() => {
    if (!response.headersSent) send(response, 500, { error: 'HISTORY_READ_FAILED' })
    else response.end()
  }) })
  const send = (response: ServerResponse, status: number, value: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(value))
  }
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('X-Frame-Options', 'DENY')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    const authority = `127.0.0.1:${(server.address() as AddressInfo).port}`
    if (request.headers.host !== authority || (request.headers.origin !== undefined && request.headers.origin !== `http://${authority}`)
      || request.headers['sec-fetch-site'] === 'cross-site') return send(response, 403, { error: 'LOCAL_REQUEST_REQUIRED' })
    if (request.method !== 'GET') return send(response, 405, { error: 'READ_ONLY' })
    const url = request.url ?? ''
    if (url.includes('?') || url.includes('%') || url.includes('..') || url.includes('\\') || url.length > 256) return send(response, 400, { error: 'INVALID_ROUTE' })
    const asset = assets.get(url)
    if (asset) { response.writeHead(200, { 'Content-Type': asset.type }); response.end(asset.body); return }
    if (url === '/api/tasks') {
      const list = (await load()).list
      return send(response, 200, { ...list, tasks: [...(options.progress?.details().map(item => item.summary) ?? []), ...list.tasks],
        streaming: options.progress ? 'READ_ONLY_SSE' : list.streaming })
    }
    const liveMatch = /^\/api\/tasks\/([a-f0-9]{24})\/(live|subscribe)$/.exec(url)
    if (liveMatch) {
      const progress = options.progress, id = liveMatch[1]
      if (!progress?.snapshot(id)) return send(response, 404, { error: 'NOT_FOUND' })
      if (liveMatch[2] === 'live') return send(response, 200, progress.snapshot(id))
      let unsubscribe: (() => void) | undefined
      let cursor = 0, blocked = false
      let slowTimer: ReturnType<typeof setTimeout> | undefined
      const write = () => {
        if (blocked || response.destroyed) return
        const snapshot = progress.snapshot(id)!
        for (const event of snapshot.events.filter(item => item.sequence > cursor)) {
          cursor = event.sequence
          if (!response.write(`event: progress\ndata: ${JSON.stringify({ events: [event], truncated: snapshot.truncated, append: true })}\n\n`)) {
            blocked = true
            slowTimer = setTimeout(() => response.destroy(), 5000)
            return
          }
        }
      }
      try { unsubscribe = progress.subscribe(id, write) } catch { return send(response, 429, { error: 'SUBSCRIBER_LIMIT' }) }
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Connection': 'keep-alive' })
      response.write('event: reset\ndata: {}\n\n')
      const drain = () => { if (slowTimer) clearTimeout(slowTimer); blocked = false; write() }
      response.on('drain', drain)
      streams.add(response)
      const heartbeat = setInterval(() => { if (!blocked && !response.write(': heartbeat\n\n')) response.end() }, 15000)
      response.once('close', () => { clearInterval(heartbeat); if (slowTimer) clearTimeout(slowTimer); response.off('drain', drain); unsubscribe?.(); streams.delete(response) })
      write()
      return
    }
    const match = /^\/api\/tasks\/([a-f0-9]{24})(?:\/(events|evidence|diagnostics|evaluation)(?:\/([a-z-]{1,40}))?)?$/.exec(url)
    if (!match) return send(response, 404, { error: 'NOT_FOUND' })
    const detail = options.progress?.details().find(item => item.summary.id === match[1]) ?? (await load()).details.find(item => item.summary.id === match[1])
    if (!detail) return send(response, 404, { error: 'NOT_FOUND' })
    if (match[2] === 'evaluation' && !match[3]) return send(response, 200, evaluateTask(detail))
    if (match[2] === 'diagnostics' && !match[3]) return detail.diagnostic ? send(response, 200, detail.diagnostic) : send(response, 404, { error: 'DIAGNOSTIC_NOT_APPLICABLE' })
    if (match[2] === 'events' && !match[3]) return send(response, 200, { events: detail.events, mode: 'ARCHIVED_SNAPSHOT', liveModelStreaming: false })
    if (match[2] === 'evidence' && match[3]) {
      const evidence = detail.evidence.find(item => item.id === match[3])
      return evidence ? send(response, 200, evidence) : send(response, 404, { error: 'NOT_FOUND' })
    }
    if (match[2]) return send(response, 404, { error: 'NOT_FOUND' })
    return send(response, 200, { ...detail, evaluation: evaluateTask(detail) })
  }
  server.requestTimeout = 10000
  server.headersTimeout = 10000
  server.keepAliveTimeout = 1000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 4317, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((resolve, reject) => {
    for (const response of streams) response.destroy()
    server.close(error => error ? reject(error) : resolve()); server.closeIdleConnections()
  }) }
}
