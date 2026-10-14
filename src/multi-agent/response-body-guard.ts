import { z } from 'zod'

export class ResponseGuardError extends Error {
  constructor(readonly code: string) { super(code) }
}
export function requireResponse(value: unknown, code: string): asserts value {
  if (!value) throw new ResponseGuardError(code)
}
export function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => { signal.throwIfAborted(); return operation() })
      .then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}
export const MAX_RAW_RESPONSE_BODY_BYTES = 65_536
export function cancelWithoutWaiting(cancel: () => Promise<unknown>): void {
  try { void cancel().catch(() => undefined) } catch { /* Cancellation must not become an unbounded wait. */ }
}
export async function readLimitedBody(response: Response, signal: AbortSignal, checkDeadline: () => void): Promise<Uint8Array<ArrayBuffer>> {
  requireResponse(response.body, 'RAW_RESPONSE_BODY_MISSING')
  const reader = response.body.getReader()
  const cancel = () => cancelWithoutWaiting(() => reader.cancel())
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  const bytes = new Uint8Array(MAX_RAW_RESPONSE_BODY_BYTES)
  let length = 0
  try {
    signal.throwIfAborted()
    for (;;) {
      checkDeadline()
      const chunk = await abortable(signal, () => reader.read())
      signal.throwIfAborted()
      checkDeadline()
      if (chunk.done) return bytes.subarray(0, length)
      requireResponse(chunk.value instanceof Uint8Array, 'RAW_RESPONSE_CHUNK_INVALID')
      requireResponse(chunk.value.byteLength <= MAX_RAW_RESPONSE_BODY_BYTES - length, 'RAW_RESPONSE_TOO_LARGE')
      bytes.set(chunk.value, length)
      length += chunk.value.byteLength
    }
  } catch (error) {
    if (!signal.aborted) cancel()
    if (error instanceof ResponseGuardError || signal.aborted) throw error
    throw new ResponseGuardError('RAW_RESPONSE_READ_FAILED')
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}
const usageSchema = z.object({ input: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  output: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })
export function strictUsage(data: Record<string, unknown>, role: 'supervisor' | 'executor') {
  const raw = data.usage as Record<string, unknown> | undefined
  const parsed = usageSchema.safeParse({ input: raw?.[role === 'supervisor' ? 'input_tokens' : 'prompt_tokens'],
    output: raw?.[role === 'supervisor' ? 'output_tokens' : 'completion_tokens'], total: raw?.total_tokens })
  requireResponse(parsed.success && parsed.data.total === parsed.data.input + parsed.data.output, 'RAW_USAGE_INVALID_OR_PARTIAL')
  return Object.freeze(parsed.data)
}
export function validateSupervisorRaw(data: Record<string, unknown>): void {
  requireResponse(data.status === 'completed', 'RESPONSES_NOT_COMPLETED')
  const output = z.array(z.union([
    z.object({ type: z.literal('reasoning') }).passthrough(),
    z.object({ type: z.literal('message'), role: z.literal('assistant').optional(), status: z.literal('completed').optional(),
      content: z.array(z.object({ type: z.literal('output_text'), text: z.string() }).passthrough()) }).passthrough(),
  ])).safeParse(data.output)
  requireResponse(output.success && data.error == null && data.incomplete_details == null, 'SUPERVISOR_TEXT_ONLY_INVALID')
  requireResponse(output.data.flatMap(item => item.type === 'message' ? item.content.map(part => part.text) : []).join('').trim(), 'SUPERVISOR_TEXT_EMPTY')
}
