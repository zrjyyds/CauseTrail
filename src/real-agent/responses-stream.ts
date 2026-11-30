import { readSseJsonEvents, SseStreamError } from './sse.js'

export type ResponsesProgress = { phase: 'started' | 'delta' | 'completed' | 'failed'; text?: string; code?: string; receivedChars?: number; outputIndex?: number; contentIndex?: number }
export type ResponsesTerminalStructure = {
  responseShape: string; status: string; responseIdValid: boolean; modelMatchesExpected: boolean
  usageShape: string; inputTokens: number | null; outputTokens: number | null; totalTokens: number | null
  outputShape: string; outputCount: number | null
  outputItems: { index: number; type: string; contentShape: string; contentCount: number | null }[]
  outputItemsTruncated: boolean
}
export type ResponsesProtocolEvent = { type: string; deltaChars?: number; outputIndex?: number; contentIndex?: number
  diagnostic?: true; terminalStructure?: ResponsesTerminalStructure }
type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue => value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
const reject = (code: string): never => { throw new SseStreamError(code, code) }

function terminalStructure(value: unknown, model: string): ResponsesTerminalStructure {
  const shape = (item: unknown) => item === undefined ? 'MISSING' : item === null ? 'NULL'
    : Array.isArray(item) ? 'ARRAY' : typeof item === 'object' ? 'OBJECT' : typeof item === 'string' ? 'STRING'
      : typeof item === 'number' ? 'NUMBER' : typeof item === 'boolean' ? 'BOOLEAN' : 'OTHER'
  const result = object(value), usage = object(result.usage)
  const token = (item: unknown) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 ? item : null
  const output = Array.isArray(result.output) ? result.output : null
  return { responseShape: shape(value), status: typeof result.status === 'string' && ['completed', 'failed', 'incomplete', 'in_progress', 'queued', 'cancelled'].includes(result.status)
    ? result.status : result.status === undefined ? 'MISSING' : 'OTHER',
    responseIdValid: typeof result.id === 'string' && /^[\w.:-]{1,128}$/.test(result.id), modelMatchesExpected: result.model === model,
    usageShape: shape(result.usage), inputTokens: token(usage.input_tokens), outputTokens: token(usage.output_tokens), totalTokens: token(usage.total_tokens),
    outputShape: shape(result.output), outputCount: output?.length ?? null,
    outputItems: (output ?? []).slice(0, 16).map((item: unknown, index: number) => {
      const record = object(item)
      return { index, type: typeof record.type === 'string' && ['message', 'reasoning', 'function_call'].includes(record.type) ? record.type : 'OTHER',
        contentShape: shape(record.content), contentCount: Array.isArray(record.content) ? record.content.length : null }
    }), outputItemsTruncated: (output?.length ?? 0) > 16 }
}

export function safeDisplay(credential: string, emit: (text: string) => void) {
  let pending = '', dropping = false
  const line = (text: string) => {
    const unsafe = (credential && text.includes(credential)) || /authorization|bearer|api[_ -]?key|password|secret|token|sk-|private.key|grantDigest|authorityDigest|grantId/i.test(text)
    try { emit(unsafe ? '[REDACTED]\n' : text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')) } catch {}
  }
  return {
    push(text: string) {
      for (const character of text) {
        if (dropping) { if (character === '\n') dropping = false; continue }
        pending += character
        if (pending.length > 2048) { pending = ''; dropping = true; line('[REDACTED]\n') }
        else if (character === '\n') { line(pending); pending = '' }
      }
    },
    finish() { if (pending) line(pending); pending = '' },
  }
}

export async function readResponsesStream(response: Response, options: {
  model: string; signal: AbortSignal; onDelta: (text: string, outputIndex: number, contentIndex: number) => void
  onProtocolEvent?: (event: ResponsesProtocolEvent) => void
}): Promise<RecordValue> {
  let terminal: RecordValue | undefined
  let createdId: string | undefined
  let eventResponseId: string | undefined
  let lastSequence = -1
  const parts = new Map<string, string>()
  const diagnostic = (type: string, structure?: ResponsesTerminalStructure) => {
    try { options.onProtocolEvent?.({ type, diagnostic: true, ...(structure ? { terminalStructure: structure } : {}) }) } catch {}
  }
  await readSseJsonEvents(response, { requireDone: false, collect: false, maxBytes: 131072, signal: options.signal,
    onEvent: event => {
      const data = object(event.data), type = data.type
      if (typeof type !== 'string' || (event.event && event.event !== type)) reject('RESPONSES_EVENT_INVALID')
      const observedType = ['response.created', 'response.output_text.delta', 'response.output_text.done', 'response.output_item.done',
        'response.completed', 'response.failed', 'response.incomplete', 'response.error', 'error'].includes(type as string) ? type as string : 'OTHER'
      try { options.onProtocolEvent?.({ type: observedType }) } catch {}
      if (data.sequence_number !== undefined) {
        if (!Number.isSafeInteger(data.sequence_number) || Number(data.sequence_number) <= lastSequence) reject('RESPONSES_SEQUENCE_INVALID')
        lastSequence = Number(data.sequence_number)
      }
      if (data.response_id !== undefined) {
        if (typeof data.response_id !== 'string' || (eventResponseId && eventResponseId !== data.response_id)) reject('RESPONSES_ID_INVALID')
        eventResponseId = data.response_id as string
      }
      if (terminal) reject('RESPONSES_MULTIPLE_TERMINALS')
      if (['response.completed', 'response.failed', 'response.incomplete', 'response.error', 'error'].includes(type as string)) {
        diagnostic('TERMINAL_RESPONSE_STRUCTURE', terminalStructure(data.response, options.model))
      }
      if (type === 'response.failed' || type === 'response.incomplete' || type === 'response.error' || type === 'error') reject('RESPONSES_STREAM_FAILED')
      if (type === 'response.created') {
        const id = object(data.response).id
        if (createdId || typeof id !== 'string') reject('RESPONSES_ID_INVALID')
        createdId = id as string
      }
      if (type === 'response.output_text.delta') {
        if (typeof data.delta !== 'string' || !Number.isSafeInteger(data.output_index) || !Number.isSafeInteger(data.content_index)
          || Number(data.output_index) < 0 || Number(data.content_index) < 0) reject('RESPONSES_DELTA_INVALID')
        const key = `${data.output_index}:${data.content_index}`
        try { options.onProtocolEvent?.({ type: 'VALID_TEXT_DELTA', deltaChars: (data.delta as string).length,
          outputIndex: Number(data.output_index), contentIndex: Number(data.content_index) }) } catch {}
        parts.set(key, (parts.get(key) ?? '') + data.delta)
        options.onDelta(data.delta as string, Number(data.output_index), Number(data.content_index))
      }
      if (type === 'response.completed') {
        const result = object(data.response), usage = object(result.usage)
        if (result.status !== 'completed' || typeof result.id !== 'string' || !/^[\w.:-]{1,128}$/.test(result.id)
          || (createdId && createdId !== result.id) || (eventResponseId && eventResponseId !== result.id) || result.model !== options.model) reject('RESPONSES_ID_MODEL_INVALID')
        diagnostic('RESPONSE_ID_MODEL_VALIDATED')
        if (![usage.input_tokens, usage.output_tokens, usage.total_tokens].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
          || usage.total_tokens !== Number(usage.input_tokens) + Number(usage.output_tokens)) reject('RESPONSES_USAGE_INVALID')
        diagnostic('RESPONSE_USAGE_VALIDATED')
        if (!Array.isArray(result.output) || !result.output.length) reject('RESPONSES_OUTPUT_INVALID')
        diagnostic('RESPONSE_OUTPUT_ARRAY_VALIDATED')
        for (const [key, text] of parts) {
          const [outputIndex, contentIndex] = key.split(':').map(Number)
          const content = object((result.output as unknown[])[outputIndex]).content
          if (!Array.isArray(content) || object(content[contentIndex]).type !== 'output_text' || object(content[contentIndex]).text !== text) reject('RESPONSES_DELTA_MISMATCH')
        }
        terminal = result
        diagnostic('RESPONSE_DELTA_PARTS_VALIDATED')
      }
    } })
  diagnostic('SSE_READER_FINISHED')
  if (!terminal) reject('RESPONSES_TERMINAL_MISSING')
  return terminal!
}
