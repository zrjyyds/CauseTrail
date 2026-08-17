import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendUserPromptToTranscript,
  applyAssistantTextDeltaToTranscript,
  applyTranscriptWheelScroll,
  finalizeAssistantTextStreamInTranscript,
  type AssistantTextStream,
} from '../src/tty-app.ts'
import { parseInputChunk } from '../src/tui/input-parser.ts'
import {
  jumpTranscriptOffset,
  renderTranscriptLines,
} from '../src/tui/transcript.ts'
import type { TranscriptEntry } from '../src/tui/types.ts'

function makeState() {
  return {
    transcript: [] as TranscriptEntry[],
    transcriptScrollOffset: 0,
    nextEntryId: 1,
    transcriptBodyLines: 4,
  }
}

function withTerminalWidth<T>(columns: number, fn: () => T): T {
  const original = process.stdout.columns
  Object.defineProperty(process.stdout, 'columns', {
    value: columns,
    configurable: true,
  })
  try {
    return fn()
  } finally {
    Object.defineProperty(process.stdout, 'columns', {
      value: original,
      configurable: true,
    })
  }
}

function makeLongState() {
  const state = makeState()
  state.transcript = [
    { id: 1, kind: 'user', body: 'first question' },
    { id: 2, kind: 'assistant', body: 'first answer' },
    { id: 3, kind: 'user', body: 'second question' },
    { id: 4, kind: 'assistant', body: 'second answer' },
    { id: 5, kind: 'user', body: 'third question' },
    { id: 6, kind: 'assistant', body: 'third answer' },
  ]
  state.nextEntryId = 7
  state.transcriptBodyLines = 5
  state.transcriptScrollOffset = 4
  return state
}

function visibleTranscriptWindow(state: ReturnType<typeof makeState>): string[] {
  const lines = renderTranscriptLines(state.transcript)
  const start = Math.max(
    0,
    lines.length - state.transcriptBodyLines - state.transcriptScrollOffset,
  )
  return lines
    .slice(start, start + state.transcriptBodyLines)
    .map(line => line.replace(/\u001b\[[\d;]*[A-Za-z]/g, ''))
}

describe('tty assistant streaming transcript', () => {
  it('updates one visible assistant entry as text deltas arrive and finalizes without duplication', () => {
    const state = makeState()
    const stream: AssistantTextStream = { entryId: null, buffer: '' }
    const observedBodies: string[] = []

    for (const delta of ['Hel', 'lo', ' world']) {
      applyAssistantTextDeltaToTranscript(state, stream, delta)
      const assistant = state.transcript.find(entry => entry.kind === 'assistant')
      observedBodies.push(assistant?.kind === 'assistant' ? assistant.body : '')
    }

    const consumed = finalizeAssistantTextStreamInTranscript(
      state,
      stream,
      'Hello world',
      { workedForSeconds: 3 },
    )

    assert.deepEqual(observedBodies, ['Hel', 'Hello', 'Hello world'])
    assert.equal(consumed, true)
    assert.equal(state.transcript.length, 1)
    assert.equal(state.transcript[0]?.kind, 'assistant')
    assert.equal(state.transcript[0]?.kind === 'assistant' ? state.transcript[0].body : '', 'Hello world')
    assert.equal(state.transcript[0]?.kind === 'assistant' ? state.transcript[0].workedForSeconds : undefined, 3)
    assert.deepEqual(stream, { entryId: null, buffer: '' })
  })

  it('keeps a failed partial UI entry local and lets a later stream complete independently', () => {
    const state = makeState()
    const failedStream: AssistantTextStream = { entryId: null, buffer: '' }

    applyAssistantTextDeltaToTranscript(state, failedStream, 'partial')

    const nextStream: AssistantTextStream = { entryId: null, buffer: '' }
    applyAssistantTextDeltaToTranscript(state, nextStream, 'ok')
    assert.equal(finalizeAssistantTextStreamInTranscript(state, nextStream, 'ok'), true)

    assert.deepEqual(
      state.transcript
        .filter((entry): entry is Extract<TranscriptEntry, { kind: 'assistant' }> => entry.kind === 'assistant')
        .map(entry => entry.body),
      ['partial', 'ok'],
    )
  })

  it('preserves the visible transcript viewport when a scrolled user submits a new prompt', () => {
    withTerminalWidth(60, () => {
      const state = makeLongState()
      const before = visibleTranscriptWindow(state)

      appendUserPromptToTranscript(state, 'new question while reading history')

      assert.ok(state.transcriptScrollOffset > 0)
      assert.deepEqual(visibleTranscriptWindow(state), before)
    })
  })

  it('keeps following the latest transcript when a bottom user submits a new prompt', () => {
    withTerminalWidth(60, () => {
      const state = makeLongState()
      state.transcriptScrollOffset = 0

      appendUserPromptToTranscript(state, 'new latest question')

      assert.equal(state.transcriptScrollOffset, 0)
    })
  })

  it('preserves scrolled transcript viewport through submit and assistant streaming until End jumps latest', () => {
    withTerminalWidth(60, () => {
      const state = makeLongState()
      const stream: AssistantTextStream = { entryId: null, buffer: '' }
      const before = visibleTranscriptWindow(state)

      appendUserPromptToTranscript(state, 'new question')
      assert.ok(state.transcriptScrollOffset > 0)
      assert.deepEqual(visibleTranscriptWindow(state), before)

      for (const delta of ['streamed ', 'assistant ', 'response']) {
        applyAssistantTextDeltaToTranscript(state, stream, delta)
        assert.ok(state.transcriptScrollOffset > 0)
        assert.deepEqual(visibleTranscriptWindow(state), before)
      }

      state.transcriptScrollOffset = jumpTranscriptOffset(
        state.transcript,
        'bottom',
        state.transcriptBodyLines,
      )
      assert.equal(state.transcriptScrollOffset, 0)
    })
  })

  it('moves the transcript in response to parsed wheel events', () => {
    withTerminalWidth(60, () => {
      const state = makeLongState()
      state.transcriptScrollOffset = 0
      const parsed = parseInputChunk('', '\u001b[<64;12;8M\u001b[<65;12;8M')

      assert.equal(parsed.rest, '')
      assert.equal(parsed.events[0]?.kind, 'wheel')
      assert.equal(parsed.events[1]?.kind, 'wheel')
      assert.equal(applyTranscriptWheelScroll(state, parsed.events[0].kind === 'wheel' ? parsed.events[0].direction : 'up'), true)
      assert.equal(state.transcriptScrollOffset, 3)
      assert.equal(applyTranscriptWheelScroll(state, parsed.events[1].kind === 'wheel' ? parsed.events[1].direction : 'down'), true)
      assert.equal(state.transcriptScrollOffset, 0)
    })
  })
})
