import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractSelectedText,
  getTranscriptMaxScrollOffset,
  getTranscriptPageScrollAmount,
  jumpTranscriptOffset,
  preserveTranscriptScrollOffsetAfterChange,
  renderTranscript,
  renderTranscriptLines,
  scrollTranscriptOffset,
  type TranscriptEntry,
  type TranscriptSelection,
} from '../src/tui/transcript.ts'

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

function makeWrappedAssistantEntry(): TranscriptEntry[] {
  const wrappedBody = `${'a'.repeat(166)}BCDEFG`
  return [
    {
      id: 1,
      kind: 'assistant',
      body: wrappedBody,
    },
  ]
}

describe('transcript wrapping', () => {
  it('uses a compact single-line separator between transcript entries', () => {
    const entries: TranscriptEntry[] = [
      { id: 1, kind: 'user', body: 'first' },
      { id: 2, kind: 'assistant', body: 'second' },
    ]

    const lines = withTerminalWidth(60, () =>
      renderTranscriptLines(entries).map(line => line.replace(/\u001b\[[\d;]*[A-Za-z]/g, '')),
    )

    assert.equal(lines[0], 'you')
    assert.equal(lines[1]?.startsWith('> first'), true)
    assert.equal(lines[1]?.length, 56)
    assert.equal(lines[2], '·')
    assert.equal(lines[3], 'Minicode')
    assert.equal(lines[4], '  second')
  })

  it('renders user message body with gray background without styling the label', () => {
    const entries: TranscriptEntry[] = [
      { id: 1, kind: 'user', body: 'abcdef'.repeat(12) },
    ]

    const lines = withTerminalWidth(20, () => renderTranscriptLines(entries))

    assert.equal(lines[0].includes('\u001b[48;5;236m'), false)
    assert.equal(lines[1]?.startsWith('\u001b[48;5;236m'), true)
    assert.equal(lines[2]?.startsWith('\u001b[48;5;236m'), true)
    const firstBodyLine = lines[1]?.replace(/\u001b\[[\d;]*[A-Za-z]/g, '')
    assert.equal(firstBodyLine?.startsWith('> abcdef'), true)
    assert.equal(firstBodyLine?.length, 56)
    assert.equal(lines[1]?.endsWith('\u001b[0m'), true)
  })

  it('renders worked duration on final assistant entries', () => {
    const entries: TranscriptEntry[] = [
      { id: 1, kind: 'assistant', body: 'done', workedForSeconds: 10 },
    ]

    const lines = withTerminalWidth(60, () =>
      renderTranscriptLines(entries).map(line => line.replace(/\u001b\[[\d;]*[A-Za-z]/g, '')),
    )

    assert.equal(lines[0], 'Minicode')
    assert.equal(lines[1], '  done')
    assert.equal(lines[2]?.endsWith('Worked for 10s'), true)
    assert.equal(lines[2]?.length, 56)
    assert.equal(lines[2]?.includes('-'), false)
  })

  it('counts wrapped visual rows when calculating scroll offset', () => {
    const entries = makeWrappedAssistantEntry()

    const offset = withTerminalWidth(60, () => getTranscriptMaxScrollOffset(entries, 4))

    assert.equal(offset, 1)
  })

  it('scrolls by page increments and clamps to the transcript bounds', () => {
    const entries: TranscriptEntry[] = Array.from({ length: 8 }, (_, index) => ({
      id: index + 1,
      kind: 'assistant',
      body: `message ${index + 1}`,
    }))

    const page = getTranscriptPageScrollAmount(4)
    const firstPage = withTerminalWidth(60, () => scrollTranscriptOffset(entries, 0, page, 4))
    const secondPage = withTerminalWidth(60, () => scrollTranscriptOffset(entries, firstPage, page, 4))
    const backDown = withTerminalWidth(60, () => scrollTranscriptOffset(entries, secondPage, -page, 4))
    const bottom = withTerminalWidth(60, () => scrollTranscriptOffset(entries, backDown, -999, 4))

    assert.equal(page, 3)
    assert.equal(firstPage, 3)
    assert.equal(secondPage > firstPage, true)
    assert.equal(secondPage <= getTranscriptMaxScrollOffset(entries, 4), true)
    assert.equal(backDown, Math.max(0, secondPage - page))
    assert.equal(bottom, 0)
  })

  it('jumps to oldest and latest transcript positions', () => {
    const entries: TranscriptEntry[] = Array.from({ length: 6 }, (_, index) => ({
      id: index + 1,
      kind: 'assistant',
      body: `message ${index + 1}`,
    }))

    const top = withTerminalWidth(60, () => jumpTranscriptOffset(entries, 'top', 4))
    const bottom = withTerminalWidth(60, () => jumpTranscriptOffset(entries, 'bottom', 4))

    assert.equal(top, getTranscriptMaxScrollOffset(entries, 4))
    assert.equal(bottom, 0)
  })

  it('keeps users away from bottom when new transcript entries arrive', () => {
    const entries: TranscriptEntry[] = [
      { id: 1, kind: 'assistant', body: 'one' },
      { id: 2, kind: 'assistant', body: 'two' },
      { id: 3, kind: 'assistant', body: 'three' },
      { id: 4, kind: 'assistant', body: 'four' },
    ]
    const previousLineCount = withTerminalWidth(60, () => renderTranscriptLines(entries).length)
    const nextEntries = [
      ...entries,
      { id: 5, kind: 'assistant' as const, body: 'new message below' },
    ]
    const nextLineCount = withTerminalWidth(60, () => renderTranscriptLines(nextEntries).length)

    const preserved = preserveTranscriptScrollOffsetAfterChange({
      currentOffset: 2,
      previousLineCount,
      nextLineCount,
      maxOffset: getTranscriptMaxScrollOffset(nextEntries, 4),
    })

    assert.equal(preserved > 0, true)
    assert.equal(preserveTranscriptScrollOffsetAfterChange({
      currentOffset: 0,
      previousLineCount,
      nextLineCount,
      maxOffset: getTranscriptMaxScrollOffset(nextEntries, 4),
    }), 0)
  })

  it('preserves scroll lock when compact or progress entries are appended', () => {
    const entries: TranscriptEntry[] = [
      { id: 1, kind: 'assistant', body: 'one' },
      { id: 2, kind: 'assistant', body: 'two' },
      { id: 3, kind: 'assistant', body: 'three' },
      { id: 4, kind: 'assistant', body: 'four' },
    ]
    const previousLineCount = withTerminalWidth(60, () => renderTranscriptLines(entries).length)
    const withCompactAndProgress: TranscriptEntry[] = [
      ...entries,
      { id: 5, kind: 'assistant', body: 'Context auto-compressed: 12 messages summarized.' },
      { id: 6, kind: 'progress', body: 'Snipped earlier context: removed 5 messages.' },
    ]
    const nextLineCount = withTerminalWidth(60, () => renderTranscriptLines(withCompactAndProgress).length)
    const maxOffset = getTranscriptMaxScrollOffset(withCompactAndProgress, 4)

    const scrolledAway = preserveTranscriptScrollOffsetAfterChange({
      currentOffset: 2,
      previousLineCount,
      nextLineCount,
      maxOffset,
    })
    const atBottom = preserveTranscriptScrollOffsetAfterChange({
      currentOffset: 0,
      previousLineCount,
      nextLineCount,
      maxOffset,
    })

    assert.notEqual(scrolledAway, 0)
    assert.equal(atBottom, 0)
  })

  it('renders a discoverable transcript navigation hint while scrolled away from bottom', () => {
    const entries: TranscriptEntry[] = Array.from({ length: 5 }, (_, index) => ({
      id: index + 1,
      kind: 'assistant',
      body: `message ${index + 1}`,
    }))

    const rendered = withTerminalWidth(60, () => renderTranscript(entries, 2, 4))

    assert.match(rendered.replace(/\u001b\[[\d;]*[A-Za-z]/g, ''), /End to latest/)
  })

  it('preserves scroll offset using wrapped visual rows including CJK text', () => {
    const entries: TranscriptEntry[] = [
      { id: 1, kind: 'assistant', body: `你好${'长文本'.repeat(30)}` },
      { id: 2, kind: 'assistant', body: 'bottom' },
    ]
    const previousLineCount = withTerminalWidth(24, () => renderTranscriptLines(entries).length)
    const nextEntries = [
      ...entries,
      { id: 3, kind: 'assistant' as const, body: `新增${'内容'.repeat(20)}` },
    ]
    const nextLineCount = withTerminalWidth(24, () => renderTranscriptLines(nextEntries).length)
    const preserved = withTerminalWidth(24, () =>
      preserveTranscriptScrollOffsetAfterChange({
        currentOffset: 1,
        previousLineCount,
        nextLineCount,
        maxOffset: getTranscriptMaxScrollOffset(nextEntries, 4),
      }),
    )

    assert.equal(preserved > 1, true)
  })

  it('extracts text from a wrapped continuation row', () => {
    const entries = makeWrappedAssistantEntry()
    const selection: TranscriptSelection = {
      startLine: 4,
      startCol: 0,
      endLine: 4,
      endCol: 6,
    }

    const selected = withTerminalWidth(60, () => extractSelectedText(entries, selection))

    assert.equal(selected, 'BCDEFG')
  })
})
