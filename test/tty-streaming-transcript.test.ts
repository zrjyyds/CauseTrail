import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyAssistantTextDeltaToTranscript,
  finalizeAssistantTextStreamInTranscript,
  type AssistantTextStream,
} from '../src/tty-app.ts'
import type { TranscriptEntry } from '../src/tui/types.ts'

function makeState() {
  return {
    transcript: [] as TranscriptEntry[],
    transcriptScrollOffset: 0,
    nextEntryId: 1,
    transcriptBodyLines: 4,
  }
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
})
