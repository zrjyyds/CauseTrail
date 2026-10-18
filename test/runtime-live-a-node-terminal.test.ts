import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createLiveANodeTerminal, type LiveANodeTerminalIO } from '../src/multi-agent/live-a-node-terminal.js'
import { liveADisplayDigest } from '../src/multi-agent/live-a-local-consent.js'

function fixture() {
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false, readable: true, destroyed: false,
    resume() {}, pause() {}, setRawMode(value: boolean) { this.isRaw = value } })
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true, writable: true, destroyed: false,
    write(text: string, callback: (error?: Error | null) => void): boolean { chunks.push(text); queueMicrotask(() => callback()); return true } })
  const chunks: string[] = []; let terminations = 0
  const io: LiveANodeTerminalIO = { input, output, isatty: () => true }
  const terminal = createLiveANodeTerminal(io, () => { terminations++ })
  const signal = new AbortController()
  return { input, output, chunks, io, terminal, signal, terminations: () => terminations }
}

for (const ending of [['\n'], ['\r'], ['\r\n'], ['\r', '\n']] as const) {
  test(`terminal: one line ending ${JSON.stringify(ending)} stays valid until close`, async () => {
    const f = fixture(); await f.terminal.open(f.signal.signal); await f.terminal.present('disclosure', f.signal.signal)
    const reading = f.terminal.read(f.signal.signal)
    f.input.emit('data', 'valid' + ending[0])
    if (ending.length === 2) { await reading; f.input.emit('data', ending[1]) }
    assert.deepEqual(await reading, { kind: 'LINE', line: 'valid' })
    f.input.emit('data', Buffer.alloc(0))
    assert.equal(f.terminations(), 0); assert.equal(f.input.listenerCount('data'), 1)
    f.terminal.close(); f.input.emit('data', 'after normal close')
    assert.equal(f.terminations(), 0); assert.equal(f.input.isRaw, false)
    assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  })
}
for (const extra of ['EXTRA\r\n', '\n', '\r', '\nEXTRA\r\n', 'x'.repeat(513), '\u202e', '\x00'] as const) {
  test(`terminal: post-LINE input ${JSON.stringify(extra.slice(0, 16))} synchronously terminates once`, async () => {
    const f = fixture(); await f.terminal.open(f.signal.signal); await f.terminal.present('disclosure', f.signal.signal)
    const reading = f.terminal.read(f.signal.signal)
    f.input.emit('data', 'valid\r\n'); f.input.emit('data', extra)
    assert.equal(f.terminations(), 1)
    assert.deepEqual(await reading, { kind: 'LINE', line: 'valid' })
    f.input.emit('data', 'valid\r\n'); f.terminal.close(); f.terminal.close()
    assert.equal(f.terminations(), 1); assert.equal(f.input.isRaw, false)
    assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  })
}
test('terminal: a split CRLF permits exactly one trailing LF, not another line', async () => {
  const f = fixture(); await f.terminal.open(f.signal.signal); await f.terminal.present('disclosure', f.signal.signal)
  const reading = f.terminal.read(f.signal.signal)
  f.input.emit('data', 'valid\r'); assert.equal((await reading).kind, 'LINE')
  f.input.emit('data', '\n'); assert.equal(f.terminations(), 0)
  f.input.emit('data', '\n'); assert.equal(f.terminations(), 1)
  assert.equal(f.input.isRaw, false); assert.deepEqual(f.input.eventNames(), [])
})

for (const fault of ['input-pipe', 'output-pipe', 'input-fd', 'output-fd', 'native-not-tty', 'destroyed', 'closed', 'unreadable', 'unwritable', 'raw-failure'] as const) {
  test(`terminal: ${fault} cannot open an interactive session`, async () => {
    const f = fixture()
    if (fault === 'input-pipe') f.input.isTTY = false
    if (fault === 'output-pipe') f.output.isTTY = false
    if (fault === 'input-fd') f.input.fd = 3
    if (fault === 'output-fd') f.output.fd = 3
    if (fault === 'native-not-tty') Object.assign(f.io, { isatty: () => false })
    if (fault === 'destroyed') f.input.destroyed = true
    if (fault === 'closed') Object.assign(f.output, { closed: true })
    if (fault === 'unreadable') f.input.readable = false
    if (fault === 'unwritable') f.output.writable = false
    if (fault === 'raw-failure') f.input.setRawMode = () => { throw new Error('OFFLINE_PRIVATE_RAW_FAILURE') }
    assert.equal(await f.terminal.open(f.signal.signal), 'NON_INTERACTIVE')
    assert.equal((await f.terminal.present('data', f.signal.signal)).kind, 'FAILED')
    assert.equal((await f.terminal.read(f.signal.signal)).kind, 'CANCEL')
    assert.equal(f.chunks.length, 0); f.terminal.close()
    assert.equal(f.input.listenerCount('data'), 0)
  })
}
test('terminal: exact long ASCII disclosure is delivered without truncation before one input', async () => {
  const f = fixture(), text = 'A'.repeat(17000) + '\nConfirm once: sample\n'
  assert.equal(await f.terminal.open(f.signal.signal), 'INTERACTIVE')
  f.input.emit('data', 'prebuffered approval\n')
  assert.equal((await f.terminal.read(f.signal.signal)).kind, 'CANCEL')
  const receipt = await f.terminal.present(text, f.signal.signal)
  assert.deepEqual(receipt, { kind: 'DISPLAYED', digest: liveADisplayDigest(text), utf8Bytes: Buffer.byteLength(text) })
  assert.equal(f.chunks.join(''), text); assert.equal(f.chunks.length, 5)
  const read = f.terminal.read(f.signal.signal)
  f.input.emit('data', 'APPROVE '); f.input.emit('data', 'LIVE-A sample\r\n')
  assert.deepEqual(await read, { kind: 'LINE', line: 'APPROVE LIVE-A sample' })
  assert.equal((await f.terminal.read(f.signal.signal)).kind, 'CANCEL')
  f.terminal.close(); f.terminal.close(); assert.equal(f.input.isRaw, false)
  assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
})
for (const fault of ['ansi', 'bidi', 'carriage'] as const) test(`terminal: unescaped ${fault} cannot be presented`, async () => {
  const f = fixture(); await f.terminal.open(f.signal.signal)
  assert.equal((await f.terminal.present(fault === 'ansi' ? '\x1b[2J' : fault === 'bidi' ? '\u202e' : '\r', f.signal.signal)).kind, 'FAILED')
  assert.equal(f.chunks.length, 0); f.terminal.close()
})
test('terminal: backpressure requires both successful callback and drain', async () => {
  const f = fixture(); let callback!: () => void, settled = false
  f.output.write = (_text, cb) => { callback = cb; return false }
  await f.terminal.open(f.signal.signal)
  const result = f.terminal.present('whole body', f.signal.signal).then(value => { settled = true; return value })
  callback(); await Promise.resolve(); assert.equal(settled, false)
  f.output.emit('drain'); assert.equal((await result).kind, 'DISPLAYED')
  f.terminal.close(); assert.equal(f.output.listenerCount('drain'), 0)
})
for (const fault of ['throw', 'callback-error', 'stream-error', 'stream-close', 'abort', 'close-pending'] as const) test(`terminal: ${fault} cannot produce a display receipt`, async () => {
  const f = fixture(); let callback!: (error?: Error | null) => void
  f.output.write = (_text, cb) => { callback = cb; if (fault === 'throw') throw Error('OFFLINE_PRIVATE_WRITE'); return false }
  await f.terminal.open(f.signal.signal)
  const result = f.terminal.present('whole body', f.signal.signal)
  if (fault === 'callback-error') callback(Error('OFFLINE_PRIVATE_WRITE'))
  if (fault === 'stream-error') f.output.emit('error', Error('OFFLINE_PRIVATE_WRITE'))
  if (fault === 'stream-close') f.output.emit('close')
  if (fault === 'abort') f.signal.abort()
  if (fault === 'close-pending') f.terminal.close()
  assert.deepEqual(await result, { kind: 'FAILED' })
  assert.equal((await f.terminal.read(f.signal.signal)).kind, 'CANCEL')
  f.terminal.close()
  // Finish the simulated underlying lifecycle, independently of the failed UI.
  if (fault === 'callback-error') f.output.emit('error', Error('OFFLINE_PRIVATE_WRITE'))
  if (fault === 'stream-error') callback(Error('OFFLINE_PRIVATE_WRITE'))
  if (fault === 'stream-close' || fault === 'abort' || fault === 'close-pending') { callback(); f.output.emit('drain') }
  assert.deepEqual(f.output.eventNames(), [])
})
for (const fault of ['ctrl-c', 'ctrl-d', 'eof', 'input-close', 'input-error', 'abort', 'overflow', 'multiline', 'unicode'] as const) test(`terminal: ${fault} stops a pending read without later resurrection`, async () => {
  const f = fixture(); await f.terminal.open(f.signal.signal); await f.terminal.present('disclosure', f.signal.signal)
  const result = f.terminal.read(f.signal.signal)
  if (fault === 'ctrl-c') f.input.emit('data', '\x03')
  if (fault === 'ctrl-d') f.input.emit('data', '\x04')
  if (fault === 'eof') f.input.emit('end')
  if (fault === 'input-close') f.input.emit('close')
  if (fault === 'input-error') f.input.emit('error', Error('OFFLINE_PRIVATE_READ'))
  if (fault === 'abort') f.signal.abort()
  if (fault === 'overflow') f.input.emit('data', 'x'.repeat(513))
  if (fault === 'multiline') f.input.emit('data', 'approve\napprove\n')
  if (fault === 'unicode') f.input.emit('data', '\u202e')
  assert.equal((await result).kind, ['ctrl-d', 'eof'].includes(fault) ? 'EOF' : 'CANCEL')
  f.input.emit('data', 'late valid challenge\n'); assert.equal((await f.terminal.read(f.signal.signal)).kind, 'CANCEL')
  assert.equal(f.terminations(), 1); assert.equal(f.input.listenerCount('data'), 0)
})
test('terminal: cleanup is idempotent even if raw restoration and pause throw', async () => {
  const f = fixture(); await f.terminal.open(f.signal.signal)
  let calls = 0
  f.input.setRawMode = () => { calls++; throw Error('OFFLINE_CLOSE_ONLY') }
  f.input.pause = () => { throw Error('OFFLINE_CLOSE_ONLY') }
  assert.doesNotThrow(() => { f.terminal.close(); f.terminal.close() }); assert.equal(calls, 1)
  assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
})
test('terminal: loss of OS TTY after output cannot produce DISPLAYED', async () => {
  const f = fixture(); await f.terminal.open(f.signal.signal)
  Object.assign(f.io, { isatty: () => false })
  assert.equal((await f.terminal.present('whole body', f.signal.signal)).kind, 'FAILED')
})

for (const stage of ['before-read', 'during-read'] as const) test(`terminal: native TTY loss ${stage} rejects later correct text`, async () => {
  const f = fixture(); await f.terminal.open(f.signal.signal); await f.terminal.present('frozen', f.signal.signal)
  const reading = stage === 'during-read' ? f.terminal.read(f.signal.signal) : undefined
  Object.assign(f.io, { isatty: () => false })
  if (reading) f.input.emit('data', 'correct challenge\n')
  assert.equal((await (reading ?? f.terminal.read(f.signal.signal))).kind, 'CANCEL')
  assert.equal(f.terminations(), 1)
})
test('terminal: synchronous abort during raw setup cannot resume a closed input', async () => {
  const f = fixture(); let resumes = 0
  f.input.resume = () => { resumes++ }
  f.input.setRawMode = value => { f.input.isRaw = value; if (value) f.signal.abort() }
  assert.equal(await f.terminal.open(f.signal.signal), 'NON_INTERACTIVE'); assert.equal(resumes, 0)
  assert.equal(f.input.listenerCount('data'), 0)
})

// A real Node Writable emits its error event separately from write callback failure.
// Observe emit without adding an error listener that could conceal missing protection.
function runWritableLifecycleScenario(scenario: string) {
  const script = `
    import assert from 'node:assert/strict';
    import crypto from 'node:crypto';
    import { syncBuiltinESMExports } from 'node:module';
    import { Writable } from 'node:stream';
    import { EventEmitter } from 'node:events';
    import { createLiveANodeTerminal } from ${JSON.stringify(new URL('../src/multi-agent/live-a-node-terminal.ts', import.meta.url).href)};
    let sequence = 0;
    crypto.randomUUID = () => '60000000-0000-4000-8000-' + String(++sequence).padStart(12, '0');
    crypto.randomBytes = () => { throw Error('REAL_ENTROPY_FORBIDDEN'); }; syncBuiltinESMExports();
    const scenario = ${JSON.stringify(scenario)}, turn = () => new Promise(resolve => setImmediate(resolve));
    let complete, closes = 0;
    const order = [];
    const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false,
      setRawMode(value) { this.isRaw = value; }, resume() {}, pause() { closes++; } });
    const output = Object.assign(new Writable({ highWaterMark: scenario === 'cancel-backpressure-drain' ? 1 : 16384,
      write(_chunk, _encoding, callback) { complete = callback; } }), { fd: 1, isTTY: true });
    const emit = output.emit.bind(output), write = output.write.bind(output);
    output.emit = (event, ...args) => { if (['error', 'close', 'drain'].includes(event)) order.push(event); return emit(event, ...args); };
    output.write = (text, callback) => write(text, failure => { order.push('callback'); callback(failure); });
    const controller = new AbortController();
    if (scenario === 'governed-bootstrap') {
      const { createLiveAProductionBootstrap } = await import(${JSON.stringify(new URL('../src/multi-agent/live-a-production-bootstrap.ts', import.meta.url).href)});
      let reads = 0, sends = 0;
      const bootstrap = createLiveAProductionBootstrap({ terminalIO: { input, output, isatty: () => true },
        requestEntropy: done => done(null, new Uint8Array(32).fill(3)),
        time: { wallTime: () => Date.now(), monotonicTime: () => 0 },
        readSupervisorKey: () => { reads++; return 'OFFLINE_NOT_READ'; },
        fetchImpl: () => { sends++; throw Error('UNEXPECTED_FETCH'); }, subscribeTermination: () => () => {} });
      const running = bootstrap.run('LIVE_A_ONE_SHOT');
      while (!complete) await turn();
      bootstrap.cancel(); bootstrap.dispose(); bootstrap.dispose();
      assert.equal((await running).status, 'BLOCKED');
      complete(Error('OFFLINE_LATE_WRITABLE_SENTINEL')); await turn();
      assert.equal(reads, 0); assert.equal(sends, 0); assert.equal((await bootstrap.query()).authorization.consumed, false);
    } else {
      const terminal = createLiveANodeTerminal({ input, output, isatty: () => true }, () => {});
      await terminal.open(controller.signal);
      const pending = terminal.present('full disclosure', controller.signal);
      if (scenario === 'callback-failure-before-cancel') { complete(Error('OFFLINE_LATE_WRITABLE_SENTINEL')); controller.abort(); }
      else if (scenario === 'destroy-error-before-callback') {
        output.destroy(Error('OFFLINE_LATE_WRITABLE_SENTINEL')); await turn(); complete(Error('OFFLINE_LATE_WRITABLE_SENTINEL'));
      } else if (scenario === 'native-close-before-callback') { output.destroy(); await turn(); complete(Error('OFFLINE_LATE_WRITABLE_SENTINEL')); }
      else { controller.abort(); terminal.close(); terminal.close();
        complete(scenario === 'cancel-late-error' ? Error('OFFLINE_LATE_WRITABLE_SENTINEL') : undefined); }
      assert.deepEqual(await pending, { kind: 'FAILED' }); await turn();
      assert.equal((await terminal.read(controller.signal)).kind, 'CANCEL');
      assert.equal((await terminal.present('late', controller.signal)).kind, 'FAILED');
      if (scenario === 'callback-failure-before-cancel') assert.ok(order.indexOf('callback') < order.indexOf('error'));
      if (scenario === 'destroy-error-before-callback') assert.ok(order.indexOf('error') < order.indexOf('callback'));
      if (scenario === 'native-close-before-callback') assert.ok(order.indexOf('close') < order.indexOf('callback'));
      if (scenario === 'cancel-backpressure-drain') assert.ok(order.includes('drain'));
      terminal.close();
    }
    assert.equal(closes, 1); assert.equal(input.isRaw, false);
    assert.deepEqual(input.eventNames(), []); assert.deepEqual(output.eventNames(), []);
  `
  return spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
    new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
  { input: script, encoding: 'utf8', timeout: 15000, cwd: new URL('../', import.meta.url) })
}
for (const scenario of ['cancel-late-error', 'callback-failure-before-cancel', 'destroy-error-before-callback',
  'native-close-before-callback', 'cancel-late-success', 'cancel-backpressure-drain', 'governed-bootstrap'] as const) {
  test(`terminal: strict Node Writable ${scenario} contains late errors`, () => {
    const result = runWritableLifecycleScenario(scenario)
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, `child exit=${result.status}; Unhandled error event=${result.stderr.includes("Unhandled 'error' event")}; raw sentinel=${result.stderr.includes('OFFLINE_LATE_WRITABLE_SENTINEL')}; diagnostic=${result.stderr.replaceAll('OFFLINE_LATE_WRITABLE_SENTINEL', '[redacted]')}`)
    assert.equal(result.stdout, ''); assert.equal(result.stderr, '')
  })
}

for (const order of ['cancel-callback-error', 'callback-cancel-error', 'error-callback', 'callback-error',
  'drain-error-callback', 'error-drain-callback', 'abort-error-callback', 'error-abort-callback',
  'close-error-callback', 'callback-close-error', 'cancel-close-callback-error', 'success-cancel-error-drain'] as const) {
  test(`terminal: write lifecycle ${order} never revives a cancelled display`, async () => {
    const f = fixture(); let callback!: (error?: Error | null) => void, restores = 0
    f.input.setRawMode = value => { f.input.isRaw = value; if (!value) restores++ }
    f.output.write = (_text, done) => { callback = done; return false }
    await f.terminal.open(f.signal.signal)
    const pending = f.terminal.present('full disclosure', f.signal.signal)
    for (const step of order.split('-')) {
      if (step === 'cancel') { f.terminal.close(); f.terminal.close() }
      if (step === 'abort') f.signal.abort()
      if (step === 'callback') callback(Error('OFFLINE_LIFECYCLE_ERROR'))
      if (step === 'success') callback()
      if (step === 'error') f.output.emit('error', Error('OFFLINE_LIFECYCLE_ERROR'))
      if (step === 'close') f.output.emit('close')
      if (step === 'drain') f.output.emit('drain')
    }
    assert.deepEqual(await pending, { kind: 'FAILED' })
    callback(); callback(Error('OFFLINE_DUPLICATE_CALLBACK'))
    f.input.emit('data', 'late correct confirmation\n'); f.terminal.close()
    assert.equal((await f.terminal.read(f.signal.signal)).kind, 'CANCEL')
    assert.equal((await f.terminal.present('again', f.signal.signal)).kind, 'FAILED')
    assert.equal(restores, 1); assert.ok(f.terminations() <= 1)
    assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  })
}
test('terminal: pending write retains only one bounded guard across repeated disposal', async () => {
  const f = fixture(); f.output.write = () => false
  await f.terminal.open(f.signal.signal)
  const pending = f.terminal.present('full disclosure', f.signal.signal)
  f.terminal.close(); assert.equal((await pending).kind, 'FAILED')
  for (let i = 0; i < 25; i++) { f.terminal.close(); f.signal.abort() }
  assert.deepEqual(f.input.eventNames(), [])
  for (const event of ['error', 'close', 'drain']) assert.equal(f.output.listenerCount(event), 1)
  f.output.emit('error', Error('OFFLINE_STILL_PENDING'))
  for (const event of ['error', 'close', 'drain']) assert.equal(f.output.listenerCount(event), 1)
  assert.equal((await f.terminal.read(f.signal.signal)).kind, 'CANCEL')
})
for (const order of ['drain-first', 'callback-first', 'synchronous'] as const) test(`terminal: successful ${order} write retires its own protection`, async () => {
  const f = fixture(); let callback!: () => void
  f.output.write = (_text, done) => {
    callback = done
    if (order === 'synchronous') { done(); f.output.emit('drain') }
    return false
  }
  await f.terminal.open(f.signal.signal)
  const pending = f.terminal.present('full disclosure', f.signal.signal)
  if (order === 'drain-first') { f.output.emit('drain'); callback() }
  if (order === 'callback-first') { callback(); f.output.emit('drain') }
  assert.equal((await pending).kind, 'DISPLAYED')
  assert.equal(f.output.listenerCount('error'), 1) // Only the active UI listener remains.
  assert.equal(f.output.listenerCount('close'), 1); assert.equal(f.output.listenerCount('drain'), 0)
  f.terminal.close(); assert.deepEqual(f.output.eventNames(), [])
})

test('terminal: active output admission rejects another input before raw or UI changes', async () => {
  const owner = fixture(), other = fixture(), external = () => {}
  let rawChanges = 0, resumes = 0, pauses = 0
  other.input.setRawMode = value => { rawChanges++; other.input.isRaw = value }
  other.input.resume = () => { resumes++ }; other.input.pause = () => { pauses++ }
  other.input.on('data', external); owner.output.on('error', external)
  assert.equal(await owner.terminal.open(owner.signal.signal), 'INTERACTIVE')
  const contender = createLiveANodeTerminal({ ...other.io, output: owner.output }, () => { throw Error('UNEXPECTED_TERMINATION') })
  assert.equal(await contender.open(other.signal.signal), 'NON_INTERACTIVE')
  assert.equal((await contender.present('must not write', other.signal.signal)).kind, 'FAILED')
  contender.close(); contender.close()
  assert.deepEqual({ rawChanges, resumes, pauses }, { rawChanges: 0, resumes: 0, pauses: 0 })
  assert.deepEqual(other.input.listeners('data'), [external])
  assert.equal(owner.output.listenerCount('error'), 2)
  assert.equal(owner.output.listenerCount('close'), 1)
  assert.equal((await owner.terminal.present('owner remains usable', owner.signal.signal)).kind, 'DISPLAYED')
  owner.terminal.close()
  assert.deepEqual(owner.output.listeners('error'), [external])
  const next = createLiveANodeTerminal({ ...other.io, output: owner.output }, () => {})
  assert.equal(await next.open(other.signal.signal), 'INTERACTIVE')
  next.close(); assert.equal(other.input.isRaw, false)
  assert.deepEqual(other.input.listeners('data'), [external])
})

for (const completion of ['callback-drain', 'drain-callback', 'callback-error', 'error-callback',
  'callback-native-close', 'native-close-callback', 'callback-generic-close-drain'] as const) {
  test(`terminal: pending output admission waits for ${completion} completion evidence`, async () => {
    const f = fixture(), outsider = () => {}, other = fixture()
    let callback!: (failure?: Error | null) => void, writes = 0
    const successfulWrite = f.output.write
    f.output.write = (_text, done) => { callback = done; writes++; return false }
    for (const event of ['error', 'close', 'drain']) f.output.on(event, outsider)
    assert.equal(await f.terminal.open(f.signal.signal), 'INTERACTIVE')
    const pending = f.terminal.present('cancelled disclosure', f.signal.signal)
    f.signal.abort(); f.terminal.close(); f.terminal.close()
    assert.equal((await pending).kind, 'FAILED')
    const assertBlocked = async () => {
      const before = other.input.isRaw
      const contender = createLiveANodeTerminal({ ...other.io, output: f.output }, () => {})
      assert.equal(await contender.open(other.signal.signal), 'NON_INTERACTIVE')
      contender.close(); contender.close()
      assert.equal(other.input.isRaw, before); assert.deepEqual(other.input.eventNames(), [])
      assert.equal(writes, 1)
      for (const event of ['error', 'close', 'drain']) assert.equal(f.output.listenerCount(event), 2)
    }
    await assertBlocked()
    if (completion.startsWith('callback-')) callback(completion === 'callback-error' ? Error('OFFLINE_LATE_ERROR') : undefined)
    else if (completion === 'drain-callback') f.output.emit('drain')
    else if (completion === 'error-callback') f.output.emit('error', Error('OFFLINE_LATE_ERROR'))
    else { Object.assign(f.output, { closed: true }); f.output.emit('close') }
    await assertBlocked()
    if (completion.endsWith('-drain')) {
      if (completion === 'callback-generic-close-drain') { f.output.emit('close'); await assertBlocked() }
      f.output.emit('drain')
    } else if (completion === 'callback-error') f.output.emit('error', Error('OFFLINE_LATE_ERROR'))
    else if (completion === 'callback-native-close') { Object.assign(f.output, { closed: true }); f.output.emit('close') }
    else callback(completion === 'error-callback' || completion === 'native-close-callback' ? Error('OFFLINE_LATE_ERROR') : undefined)
    for (const event of ['error', 'close', 'drain']) assert.deepEqual(f.output.listeners(event), [outsider])
    f.output.write = successfulWrite
    const next = createLiveANodeTerminal({ ...other.io, output: f.output }, () => {})
    if (completion.includes('native-close')) {
      assert.equal(await next.open(other.signal.signal), 'NON_INTERACTIVE')
      assert.equal((await next.present('closed output', other.signal.signal)).kind, 'FAILED')
    } else {
      assert.equal(await next.open(other.signal.signal), 'INTERACTIVE')
      assert.equal((await next.present('next disclosure', other.signal.signal)).kind, 'DISPLAYED')
    }
    next.close(); next.close()
    assert.deepEqual(other.input.eventNames(), []); assert.equal(other.input.isRaw, false)
    for (const event of ['error', 'close', 'drain']) assert.deepEqual(f.output.listeners(event), [outsider])
  })
}

test('terminal: synchronous rejected write releases output admission for a fresh terminal', async () => {
  const f = fixture(), other = fixture(), write = f.output.write
  f.output.write = () => { throw Error('OFFLINE_SYNCHRONOUS_WRITE_VALIDATION') }
  await f.terminal.open(f.signal.signal)
  assert.equal((await f.terminal.present('reject', f.signal.signal)).kind, 'FAILED')
  f.terminal.close(); f.terminal.close()
  assert.deepEqual(f.output.eventNames(), [])
  f.output.write = write
  const next = createLiveANodeTerminal({ ...other.io, output: f.output }, () => {})
  assert.equal(await next.open(other.signal.signal), 'INTERACTIVE')
  assert.equal((await next.present('accepted', other.signal.signal)).kind, 'DISPLAYED')
  next.close(); assert.deepEqual(f.output.eventNames(), [])
})
