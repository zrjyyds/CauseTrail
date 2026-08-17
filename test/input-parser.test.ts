import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SLASH_COMMANDS, findMatchingSlashCommands, formatSlashCommands } from '../src/cli-commands.js'
import { parseInputChunk } from '../src/tui/input-parser.js'

describe('parseInputChunk multiline paste', () => {
  it('does not emit submit keys for pasted newlines and preserves the full text', () => {
    const pasted = 'test1\r\ntest2\r\ntest3\r\ntest4\r\ntest5'
    const result = parseInputChunk('', pasted)

    assert.equal(result.rest, '')
    assert.equal(
      result.events.some(
        event => event.kind === 'key' && event.name === 'return',
      ),
      false,
    )
    assert.equal(
      result.events
        .filter((event): event is Extract<(typeof result.events)[number], { kind: 'text' }> =>
          event.kind === 'text',
        )
        .map(event => event.text)
        .join(''),
      'test1\ntest2\ntest3\ntest4\ntest5',
    )
  })
})

describe('parseInputChunk transcript navigation keys', () => {
  it('parses PageUp PageDown Home End and mouse wheel events', () => {
    const result = parseInputChunk('', '\u001b[5~\u001b[6~\u001b[H\u001b[F\u001b[<64;1;1M\u001b[<65;1;1M')

    assert.deepEqual(result.events, [
      { kind: 'key', name: 'pageup', ctrl: false, meta: false },
      { kind: 'key', name: 'pagedown', ctrl: false, meta: false },
      { kind: 'key', name: 'home', ctrl: false, meta: false },
      { kind: 'key', name: 'end', ctrl: false, meta: false },
      { kind: 'wheel', direction: 'up' },
      { kind: 'wheel', direction: 'down' },
    ])
  })

  it('parses Windows Terminal SGR wheel sequences with modifier bits', () => {
    const result = parseInputChunk('', '\u001b[<68;12;8M\u001b[<69;12;8M')

    assert.deepEqual(result.events, [
      { kind: 'wheel', direction: 'up' },
      { kind: 'wheel', direction: 'down' },
    ])
    assert.equal(result.rest, '')
  })

})

describe('slash commands', () => {
  it('registers /collapse', () => {
    assert.ok(SLASH_COMMANDS.some(command => command.usage === '/collapse'))
    assert.ok(findMatchingSlashCommands('/coll').includes('/collapse'))
  })

  it('documents transcript navigation shortcuts in help output', () => {
    const help = SLASH_COMMANDS.map(command => command.usage).join('\n')
    assert.ok(help.includes('/help'))
    assert.match(formatSlashCommands(), /PageUp\/PageDown/)
  })
})
