import { timingSafeEqual } from 'node:crypto'
import { createServer, request as requestHistory, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startWebConsole } from './server.js'
import type { WorkbenchStore } from './workbench-store.js'
import { verifyWorkbenchProviders } from './workbench-provider-check.js'
import type { WorkbenchBackground } from './workbench-background.js'
import type { openOrdinaryWorkbench } from './workbench-task-launch.js'
import { readExtendedExperimentProgress, readExtendedExperimentResults, readWorkbenchEvidence, readWorkbenchRunProgress } from './workbench-evidence.js'

/** Composes the frozen read-only console and adds local settings and draft routes. */
export async function startWorkbenchConsole(options: Parameters<typeof startWebConsole>[0] & {
  workbench: { store: WorkbenchStore; accessToken: string; background?: WorkbenchBackground; ordinary?: ReturnType<typeof openOrdinaryWorkbench> }
}) {
  const history = await startWebConsole({ ...options, port: 0 })
  const location = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const send = (response: ServerResponse, status: number, value: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' })
    response.end(JSON.stringify(value))
  }
  const handle = async (incoming: IncomingMessage, response: ServerResponse) => {
    const url = incoming.url ?? '', origin = location()
    if (incoming.headers.host !== new URL(origin).host || (incoming.headers.origin !== undefined && incoming.headers.origin !== origin)
      || incoming.headers['sec-fetch-site'] === 'cross-site') return send(response, 403, { error: 'LOCAL_REQUEST_REQUIRED' })
    if (!url.startsWith('/') || url.includes('?') || url.includes('%') || url.includes('..') || url.includes('\\') || url.length > 256) {
      return send(response, 400, { error: 'INVALID_ROUTE' })
    }
    if (!url.startsWith('/api/workbench/')) {
      if (incoming.method !== 'GET') return send(response, 405, { error: 'READ_ONLY' })
      const upstream = requestHistory(history.url + url, { method: 'GET' }, received => {
        response.writeHead(received.statusCode ?? 500, received.headers)
        received.once('error', () => response.destroy())
        received.pipe(response)
      })
      response.once('close', () => upstream.destroy())
      upstream.once('error', () => {
        if (!response.headersSent) send(response, 502, { error: 'HISTORY_READ_FAILED' })
        else response.destroy()
      })
      upstream.end()
      return
    }
    const { store, accessToken, background, ordinary } = options.workbench
    const supplied = Buffer.from(String(incoming.headers['x-causetrail-workbench'] ?? ''))
    const expected = Buffer.from(accessToken)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return send(response, 403, { error: 'WORKBENCH_LOCAL_SESSION_REQUIRED' })
    }
    if (incoming.method === 'GET' && url === '/api/workbench/settings') return send(response, 200, await store.read())
    if (incoming.method === 'GET' && url === '/api/workbench/drafts') return send(response, 200, await store.drafts())
    if (incoming.method === 'GET' && url === '/api/workbench/background') return send(response, 200, ordinary?.view() ?? background?.view() ?? null)
    if (incoming.method === 'GET' && url === '/api/workbench/capabilities') return send(response, 200, { ordinaryTasks: !!ordinary })
    if (incoming.method === 'GET' && url === '/api/workbench/evidence') return send(response, 200,
      process.env.LOCALAPPDATA ? await readWorkbenchEvidence(options.store.outputsRoot, process.env.LOCALAPPDATA) : { runs: [], arms: [] })
    if (incoming.method === 'GET' && url === '/api/workbench/experiment-progress') return send(response, 200,
      await readExtendedExperimentProgress(options.store.outputsRoot))
    if (incoming.method === 'GET' && url === '/api/workbench/experiment-results') return send(response, 200,
      await readExtendedExperimentResults(options.store.outputsRoot))
    if (incoming.method === 'GET' && url === '/api/workbench/run-progress') {
      const run = ordinary?.view() ?? background?.view()
      return send(response, 200, run && process.env.LOCALAPPDATA ? await readWorkbenchRunProgress(process.env.LOCALAPPDATA, run.runId) : null)
    }
    if (incoming.method !== 'POST' || incoming.headers.origin !== origin || incoming.headers['content-type'] !== 'application/json') {
      return send(response, 405, { error: 'WORKBENCH_METHOD_REJECTED' })
    }
    const fixture = /^\/api\/workbench\/drafts\/([a-f0-9]{32})\/verify$/.exec(url)
    if (fixture) return send(response, 200, await verifyWorkbenchProviders(await store.draft(fixture[1])))
    if (!['/api/workbench/settings', '/api/workbench/drafts', '/api/workbench/catalog'].includes(url)
      && !(background && url === '/api/workbench/background') && !(ordinary && url === '/api/workbench/run')) return send(response, 404, { error: 'NOT_FOUND' })
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of incoming) {
      const buffer = Buffer.from(chunk)
      bytes += buffer.byteLength
      if (bytes > 256 * 1024) throw new Error('WORKBENCH_REQUEST_TOO_LARGE')
      chunks.push(buffer)
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (url === '/api/workbench/settings') return send(response, 200, await store.save(value))
    if (url === '/api/workbench/catalog') return send(response, 200, await store.discover(value))
    if (background && url === '/api/workbench/background') return send(response, 202, await background.start(value))
    if (ordinary && url === '/api/workbench/run') return send(response, 202, await ordinary.run(value))
    return send(response, 201, await store.freeze(value))
  }
  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000, keepAliveTimeout: 1000 }, (incoming, response) => {
    void handle(incoming, response).catch(error => {
      const message = error instanceof Error ? error.message : ''
      if (!response.headersSent) send(response, message === 'WORKBENCH_SETTINGS_CHANGED' ? 409 : 400,
        { error: /^WORKBENCH_[A-Z0-9_]+$/.test(message) ? message : 'WORKBENCH_INPUT_OR_STORAGE_FAILED' })
      else response.destroy()
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve() })
    })
  } catch (error) { await history.close(); throw error }
  return { url: location(), close: async () => {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections()
    await Promise.all([closed, history.close()])
  } }
}
