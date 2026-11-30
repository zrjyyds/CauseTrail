export class SseStreamError extends Error {
  constructor(message: string, readonly provider_code: string, readonly status?: number) {
    super(message)
    this.name = 'SseStreamError'
  }
}

function redactError(message: string): string {
  return message
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[REDACTED]')
    .slice(0, 240)
}

async function readJsonError(response: Response): Promise<string> {
  const text = await response.text()
  if (!text.trim()) return `HTTP ${response.status}`
  try {
    const data = JSON.parse(text) as unknown
    if (data && typeof data === 'object') {
      const error = (data as { error?: unknown }).error
      if (error && typeof error === 'object') {
        const message = (error as { message?: unknown }).message
        if (typeof message === 'string' && message.trim()) return redactError(message)
      }
      const message = (data as { message?: unknown }).message
      if (typeof message === 'string' && message.trim()) return redactError(message)
    }
  } catch {
    // Fall through to a status-only diagnostic. The raw body may be provider text.
  }
  return `HTTP ${response.status}`
}

export type SseJsonEvent = {
  data: unknown
  event?: string
}

export type SseReadOptions = {
  onEvent?: (event: SseJsonEvent) => void
  requireDone?: boolean
  collect?: boolean
  maxBytes?: number
  signal?: AbortSignal
}

function parseSseEvent(rawEvent: string): SseJsonEvent | 'done' | null {
  const dataLines: string[] = []
  for (const line of rawEvent.split('\n')) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('data:')) {
      const data = line.slice('data:'.length)
      dataLines.push(data.startsWith(' ') ? data.slice(1) : data)
    }
  }
  if (dataLines.length === 0) return null
  const data = dataLines.join('\n').trim()
  if (data === '[DONE]') return 'done'
  try {
    const name = rawEvent.split('\n').filter(line => line.startsWith('event:')).at(-1)?.slice(6).trim()
    return { data: JSON.parse(data) as unknown, ...(name ? { event: name } : {}) }
  } catch {
    throw new SseStreamError('Invalid SSE JSON event', 'MALFORMED_STREAM')
  }
}

function normalizeSseBuffer(buffer: string): string {
  // A chunk may end between CR and LF. Preserve the trailing CR so the next
  // chunk can form one CRLF instead of two LF characters and a false boundary.
  const trailingCr = buffer.endsWith('\r')
  const body = trailingCr ? buffer.slice(0, -1) : buffer
  return `${body.replace(/\r\n/g, '\n').replace(/\r/g, '\n')}${trailingCr ? '\r' : ''}`
}

export async function readSseJsonEvents(
  response: Response,
  options: SseReadOptions = {},
): Promise<SseJsonEvent[]> {
  if (!response.ok) {
    if (options.requireDone === false) {
      void response.body?.cancel().catch(() => {})
      throw new SseStreamError(`SSE HTTP ${response.status}`, 'HTTP_ERROR', response.status)
    }
    throw new SseStreamError(`SSE request failed: ${await readJsonError(response)}`, 'HTTP_ERROR', response.status)
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('text/event-stream')) {
    throw new SseStreamError(`Expected text/event-stream response, received ${contentType || 'missing content-type'}`, 'MALFORMED_STREAM')
  }
  if (!response.body) {
    throw new SseStreamError('SSE response body is missing', 'STREAM_INTERRUPTED')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const events: SseJsonEvent[] = []
  let buffer = ''
  let sawDone = false
  let bytes = 0
  let count = 0
  const interrupted = () => { void reader.cancel().catch(() => {}) }
  options.signal?.addEventListener('abort', interrupted, { once: true })
  if (options.signal?.aborted) interrupted()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (options.signal?.aborted) throw new SseStreamError('Stream aborted', 'STREAM_ABORTED')
      if (done) break
      bytes += value.byteLength
      if (bytes > (options.maxBytes ?? 8 * 1024 * 1024)) throw new SseStreamError('Stream limit exceeded', 'STREAM_LIMIT')
      buffer += decoder.decode(value, { stream: true })
      buffer = normalizeSseBuffer(buffer)

      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const rawEvent = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const event = parseSseEvent(rawEvent)
        if (event === 'done') {
          sawDone = true
          if (options.requireDone !== false) break
        } else if (event) {
          if (++count > 8192 || (sawDone && options.requireDone === false)) throw new SseStreamError('Invalid trailing stream', 'MALFORMED_STREAM')
          if (options.collect !== false) events.push(event)
          options.onEvent?.(event)
        }
        boundary = buffer.indexOf('\n\n')
      }
      if (sawDone && options.requireDone !== false) break
    }
  } catch (error) {
    if (error instanceof SseStreamError) throw error
    if (error instanceof Error && error.name === 'AbortError') throw error
    throw new SseStreamError('SSE stream read failed', 'STREAM_INTERRUPTED')
  } finally {
    options.signal?.removeEventListener('abort', interrupted)
    // A cloned/teed Response can defer cancellation until the other branch ends.
    // Request cancellation without blocking the consumer on that unrelated branch.
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  if (options.requireDone === false && (decoder.decode() || buffer.trim())) throw new SseStreamError('Unterminated SSE frame', 'STREAM_INTERRUPTED')
  if (!sawDone && options.requireDone !== false) {
    throw new SseStreamError('SSE stream ended before [DONE]', 'STREAM_INTERRUPTED')
  }
  return events
}
