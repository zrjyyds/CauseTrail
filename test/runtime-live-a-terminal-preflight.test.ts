import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { createLiveATerminalPreflight, type LocalTerminalPreflightDependencies,
  type TerminalPreflightMode } from '../src/multi-agent/live-a-terminal-preflight.js'

const turn = () => new Promise<void>(resolve => setImmediate(resolve))
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

for (const scenario of ['cancel-late-error', 'callback-failure-before-cancel', 'destroy-error-before-callback',
  'native-close-before-callback', 'cancel-backpressure-drain', 'permanent-pending']) {
  test(`strict native Writable through preflight: ${scenario}`, () => {
    const child = writableChild(scenario)
    assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, ''); assert.equal(child.stderr, '')
  })
}

function writableChild(scenario: string) {
  const script = `
    import assert from 'node:assert/strict'; import crypto from 'node:crypto';
    import { syncBuiltinESMExports } from 'node:module'; import { Writable } from 'node:stream';
    import { EventEmitter } from 'node:events';
    let denied = 0;
    crypto.randomBytes = crypto.randomUUID = () => { denied++; throw Error('NO_ENTROPY'); };
    syncBuiltinESMExports();
    Object.defineProperty(globalThis, 'fetch', { get() { denied++; throw Error('NO_FETCH_CAPTURE'); } });
    const originalEnv = process.env;
    process.env = new Proxy(originalEnv, { get(target, key) {
      if (key === 'MINICODE_SUPERVISOR_API_KEY' || key === 'MINI_CODE_HOME') { denied++; throw Error('NO_ENV'); }
      return target[key];
    } });
    const { createLiveATerminalPreflight } = await import(${JSON.stringify(new URL('../src/multi-agent/live-a-terminal-preflight.ts', import.meta.url).href)});
    const scenario = ${JSON.stringify(scenario)}, turn = () => new Promise(r => setImmediate(r));
    const order = [], timers = new Set(); let complete, paused = 0, notifyWrite;
    const writeReady = new Promise(resolve => { notifyWrite = resolve; });
    const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false,
      setRawMode(raw) { this.isRaw = raw; }, resume() {}, pause() { paused++; } });
    const output = Object.assign(new Writable({ highWaterMark: scenario === 'cancel-backpressure-drain' ? 1 : 16384,
      write(_chunk, _encoding, callback) { complete = callback; notifyWrite(); } }), { fd: 1, isTTY: true });
    const emit = output.emit.bind(output), write = output.write.bind(output);
    output.emit = (event, ...args) => { if (['error', 'close', 'drain'].includes(event)) order.push(event); return emit(event, ...args); };
    output.write = (text, callback) => write(text, error => { order.push('callback'); callback(error); });
    const session = createLiveATerminalPreflight({ terminalIO: { input, output, isatty: () => true }, time: () => 0,
      setTimer(callback) { timers.add(callback); return callback; }, clearTimer(handle) { timers.delete(handle); } });
    const running = session.run('LOCAL_TTY_TEST');
    await Promise.race([writeReady, running.then(value => { throw Error('WRITE_NOT_STARTED:' + value.code); })]);
    assert.equal(typeof complete, 'function');
    const sentinel = () => Error('PREFLIGHT_FAKE_SENSITIVE_WRITABLE');
    if (scenario === 'callback-failure-before-cancel') { complete(sentinel()); session.cancel(); }
    else if (scenario === 'destroy-error-before-callback') { output.destroy(sentinel()); await turn(); complete(sentinel()); }
    else if (scenario === 'native-close-before-callback') { output.destroy(); await turn(); complete(sentinel()); }
    else { session.cancel(); if (scenario !== 'permanent-pending') complete(scenario === 'cancel-late-error' ? sentinel() : undefined); }
    const value = await running; await turn();
    assert.notEqual(value.status, 'PASS'); assert.equal(value.checks.input, 'NOT_RUN');
    assert.ok(!JSON.stringify(value).includes('PREFLIGHT_FAKE_SENSITIVE_WRITABLE'));
    assert.equal(value.realPreflight.handles, 'NOT_RUN');
    if (scenario === 'callback-failure-before-cancel') assert.ok(order.indexOf('callback') < order.indexOf('error'));
    if (scenario === 'destroy-error-before-callback') assert.ok(order.indexOf('error') < order.indexOf('callback'));
    if (scenario === 'native-close-before-callback') assert.ok(order.indexOf('close') < order.indexOf('callback'));
    if (scenario === 'cancel-backpressure-drain') assert.ok(order.includes('drain'));
    for (let i = 0; i < 100; i++) { session.cancel(); session.dispose(); session.query(); }
    assert.equal((await session.run('LOCAL_TTY_TEST')).status, 'BLOCKED');
    assert.equal(input.isRaw, false); assert.equal(paused, 1); assert.equal(timers.size, 0); assert.equal(denied, 0);
    assert.deepEqual(input.eventNames(), []);
    if (scenario === 'permanent-pending') {
      for (const event of ['error', 'close', 'drain']) assert.equal(output.listenerCount(event), 1);
      assert.equal(output.eventNames().length, 3); assert.equal(output.destroyed, false);
    } else assert.deepEqual(output.eventNames(), []);
  `
  return spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
    new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
  { input: script, encoding: 'utf8', timeout: 15000, cwd: new URL('../', import.meta.url) })
}

for (const scenario of ['import-only', 'default', 'invalid', 'invalid-case', 'success', 'long', 'wrong', 'not-tty',
  'signal', 'outer-timeout', 'cancel-immediate', 'cancel-native', 'cancel-adapter', 'load-error', 'signal-install-error', 'bad-receipt']) {
  test(`isolated official preflight: ${scenario}`, () => {
    const child = isolatedEntry(scenario)
    assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, ''); assert.equal(child.stderr, '')
  })
}
for (const [scenario, marker] of [['mutant-display', 'BAD_RECEIPT_ACCEPTED'], ['mutant-tty', 'NON_TTY_ACCEPTED'],
  ['mutant-network-import', 'IMPORT_GRAPH_FORBIDDEN']]) {
  test(`negative boundary sensitivity: ${scenario}`, () => {
    const child = isolatedEntry(scenario)
    assert.equal(child.error, undefined); assert.equal(child.status, 1)
    assert.equal(child.stdout, ''); assert.ok(child.stderr.includes(marker), child.stderr)
  })
}
for (const fault of ['ctrl-c', 'ctrl-d', 'eof', 'output-close', 'output-error']) {
  test(`isolated termination race: LINE then ${fault} blocks without production capabilities`, () => {
    const child = isolatedEntry(`race-${fault}`)
    assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout, ''); assert.equal(child.stderr, '')
  })
  test(`negative termination latch sensitivity: ${fault}`, () => {
    const child = isolatedEntry(`mutant-termination-${fault}`)
    assert.equal(child.error, undefined); assert.equal(child.status, 1)
    assert.equal(child.stdout, ''); assert.ok(child.stderr.includes('PREMATURE_PASS'), child.stderr)
    assert.ok(!child.stderr.includes('TERMINATION_MUTATION_NOT_INSTALLED'))
  })
}

// The hook observes the real runtime graph. Mutations exist only in isolated memory.
function isolatedEntry(scenario: string) {
  const loader = String.raw`
    let port, scenario, prefix;
    export function initialize(data) { ({ port, scenario, prefix } = data); }
    export async function resolve(specifier, context, next) {
      if (context.parentURL?.includes('live-a-terminal-preflight') && specifier === 'node:process') {
        if (scenario === 'load-error') throw Error('OFFLINE_PRIVATE_IMPORT');
        if (scenario === 'cancel-native') { port.postMessage('WAIT'); await new Promise(r => port.once('message', r)); }
      }
      return next(specifier, context);
    }
    export async function load(url, context, next) {
      if (url.startsWith(prefix)) {
        if (/live-a-(?:production-|host-composition|controlled-transport|transport-admission)|static-task-budget|\/runtime\/|\/real-agent\/|\/index\.ts/.test(url)) throw Error('IMPORT_GRAPH_FORBIDDEN');
        if (scenario === 'cancel-adapter' && /live-a-node-terminal\.ts$/.test(url)) {
          port.postMessage('WAIT'); await new Promise(r => port.once('message', r));
        }
      }
      const result = await next(url, context);
      if (!url.startsWith(prefix)) return result;
      port.postMessage(url);
      let source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString();
      if (/live-a-terminal-preflight\.ts$/.test(url)) {
        if (scenario.startsWith('mutant-termination-')) {
          const before = source;
          source = source.replace(/if\s*\(terminalTerminated\)/, 'if(false)');
          if (source === before) throw Error('TERMINATION_MUTATION_NOT_INSTALLED');
        }
        if (scenario === 'mutant-network-import') source = "import './live-a-production-entry.js';\n" + source;
        if (scenario === 'mutant-display') {
          const before = source;
          source = source.replace(/receipt\.digest\s*!==\s*fixture\.digest/, 'false');
          if (source === before) throw Error('DIGEST_MUTATION_NOT_INSTALLED');
        }
      }
      if (/live-a-node-terminal\.ts$/.test(url)) {
        const previous = source;
        source = source.replace(/(function createLiveANodeTerminal\([^)]*\)\s*\{)/, '$1globalThis.__adapterCreates++;');
        if (previous === source) throw Error('ADAPTER_MONITOR_NOT_INSTALLED');
        const beforeRead = source;
        source = source.replace(/(read\(signal\)\s*\{)/, '$1globalThis.__adapterReads++;');
        if (beforeRead === source) throw Error('READ_MONITOR_NOT_INSTALLED');
        if (scenario === 'bad-receipt' || scenario === 'mutant-display') {
          const before = source;
          source = source.replace(/digest:\s*liveADisplayDigest\(text\)/, 'digest: "0".repeat(64)');
          if (source === before) throw Error('RECEIPT_MUTATION_NOT_INSTALLED');
        }
        if (scenario === 'mutant-tty') {
          const before = source;
          source = source.replace(/const interactive\s*=\s*\(\)\s*=>[\s\S]*?(?=;\s*const listen)/, 'const interactive = () => true');
          if (source === before) throw Error('TTY_MUTATION_NOT_INSTALLED');
        }
      }
      if (/live-a-local-consent\.ts$/.test(url)) {
        const before = source;
        source = source.replace(/(function createLiveALocalConsent\([^)]*\)\s*\{)/,
          '$1globalThis.__consentCalls++;throw Error("CONSENT_FACTORY_FORBIDDEN");');
        if (source === before) throw Error('CONSENT_MONITOR_NOT_INSTALLED');
      }
      return { ...result, source };
    }
  `
  const script = `
    import assert from 'node:assert/strict';
    import process from 'node:process';
    import crypto from 'node:crypto'; import tty from 'node:tty';
    import net from 'node:net'; import http from 'node:http'; import https from 'node:https'; import dns from 'node:dns';
    import { register, syncBuiltinESMExports } from 'node:module';
    import { MessageChannel } from 'node:worker_threads'; import { EventEmitter } from 'node:events';
    const scenario = ${JSON.stringify(scenario)}, loaded = [], timers = new Map(), signals = new EventEmitter();
    const counts = { handles: 0, tty: 0, raw: 0, writes: 0, pauses: 0, env: 0, entropy: 0, uuid: 0, fetch: 0, network: 0 };
    let view = '', entry, timerId = 0;
    globalThis.__adapterCreates = 0; globalThis.__adapterReads = 0; globalThis.__consentCalls = 0;
    crypto.randomBytes = () => { counts.entropy++; throw Error('ENTROPY_FORBIDDEN'); };
    crypto.randomUUID = () => { counts.uuid++; throw Error('UUID_FORBIDDEN'); };
    tty.isatty = () => { counts.tty++; return true; };
    const denyNetwork = () => { counts.network++; throw Error('NETWORK_FORBIDDEN'); };
    net.connect = net.createConnection = net.Socket.prototype.connect = denyNetwork;
    http.request = https.request = dns.lookup = dns.resolve = denyNetwork;
    syncBuiltinESMExports();
    const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: !['not-tty', 'mutant-tty'].includes(scenario), isRaw: false,
      setRawMode(value) { counts.raw++; this.isRaw = value; }, resume() {}, pause() { counts.pauses++; } });
    const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true, write(text, callback) {
      counts.writes++; view += text; queueMicrotask(() => callback());
      if (text.includes('Enter once:')) setImmediate(() => {
        if (scenario === 'signal') { signals.emit('SIGINT'); return; }
        if (scenario === 'outer-timeout') { timers.values().next().value(); return; }
        const line = view.match(/Enter once: (.*)\\n$/)[1];
        input.emit('data', (scenario === 'wrong' ? 'wrong' : line) + '\\n');
        if (scenario.startsWith('race-') || scenario.startsWith('mutant-termination-')) {
          assert.equal(globalThis.__adapterReads, 1);
          assert.equal(input.isRaw, true);
          const fault = scenario.replace(/^(race|mutant-termination)-/, '');
          if (fault === 'ctrl-c') input.emit('data', String.fromCharCode(3));
          if (fault === 'ctrl-d') input.emit('data', String.fromCharCode(4));
          if (fault === 'eof') input.emit('end');
          if (fault === 'output-close') output.emit('close');
          if (fault === 'output-error') output.emit('error', Error('OFFLINE_PRIVATE_TERMINATION'));
          assert.equal(input.isRaw, false);
        }
      });
      return true;
    } });
    for (const [name, handle] of [['stdin', input], ['stdout', output]]) Object.defineProperty(process, name,
      { configurable: true, get() { counts.handles++; return handle; } });
    process.env = new Proxy(Object.create(null), { get(_target, name) {
      if (name === 'MINICODE_SUPERVISOR_API_KEY' || name === 'MINI_CODE_HOME') { counts.env++; throw Error('ENV_FORBIDDEN'); }
      if (name === 'SystemRoot') return 'C:\\\\Windows'; return undefined;
    } });
    Object.defineProperty(globalThis, 'fetch', { configurable: true, get() { counts.fetch++; throw Error('FETCH_CAPTURE_FORBIDDEN'); } });
    const originalOn = process.on.bind(process), originalOff = process.off.bind(process);
    process.on = (name, listener) => {
      if (!['SIGINT', 'SIGTERM', 'SIGHUP'].includes(name)) return originalOn(name, listener);
      if (scenario === 'signal-install-error' && name === 'SIGTERM') throw Error('OFFLINE_PRIVATE_SIGNAL');
      return signals.on(name, listener);
    };
    process.off = (name, listener) => ['SIGINT', 'SIGTERM', 'SIGHUP'].includes(name) ? signals.off(name, listener) : originalOff(name, listener);
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms !== 120000) return set(callback, ms, ...args);
      const id = ++timerId; timers.set(id, callback); return id;
    };
    globalThis.clearTimeout = handle => { if (!timers.delete(handle)) clear(handle); };
    const channel = new MessageChannel(); channel.port1.on('message', message => {
      if (message === 'WAIT') { entry.cancelLiveATerminalPreflight(); channel.port1.postMessage('CONTINUE'); }
      else loaded.push(message);
    }); channel.port1.unref();
    register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), { parentURL: import.meta.url,
      data: { port: channel.port2, scenario, prefix: ${JSON.stringify(new URL('../src/', import.meta.url).href)} }, transferList: [channel.port2] });
    entry = await import(${JSON.stringify(new URL('../src/multi-agent/live-a-terminal-preflight.ts', import.meta.url).href)});
    assert.equal(entry.queryLiveATerminalPreflight().status, 'NOT_RUN');
    assert.deepEqual(Object.values(counts), Array(10).fill(0));
    let value;
    if (scenario === 'import-only') value = entry.queryLiveATerminalPreflight();
    else if (scenario === 'default') value = await entry.startLiveATerminalPreflight();
    else if (scenario === 'invalid') value = await entry.startLiveATerminalPreflight('LIVE_A_ONE_SHOT');
    else if (scenario === 'invalid-case') value = await entry.startLiveATerminalPreflight('LOCAL_TTY_TEST', 'arbitrary');
    else {
      const running = entry.startLiveATerminalPreflight('LOCAL_TTY_TEST', scenario === 'long' ? 'CASE-LONG' : 'CASE-01');
      assert.equal((await entry.startLiveATerminalPreflight('LOCAL_TTY_TEST')).status, 'BLOCKED');
      if (scenario === 'cancel-immediate') entry.cancelLiveATerminalPreflight();
      value = await running;
    }
    if (['import-only', 'default', 'invalid', 'invalid-case'].includes(scenario)) {
      assert.deepEqual(Object.values(counts), Array(10).fill(0)); assert.equal(timers.size, 0);
      assert.equal(value.status, ['import-only', 'default'].includes(scenario) ? 'NOT_RUN' : 'BLOCKED');
    } else if (scenario.startsWith('race-') || scenario.startsWith('mutant-termination-')) {
      assert.notEqual(value.status, 'PASS', 'PREMATURE_PASS');
      assert.equal(value.status, 'BLOCKED'); assert.equal(value.code, 'LOCAL_TERMINAL_ENDED');
      assert.equal(value.checks.input, 'BLOCKED');
      assert.ok(Object.values(value.checks).some(status => status !== 'PASS'));
      assert.equal(counts.env + counts.fetch + globalThis.__consentCalls, 0);
      assert.equal(globalThis.__adapterCreates, 1); assert.equal(globalThis.__adapterReads, 1);
    } else if (['not-tty', 'mutant-tty'].includes(scenario)) {
      assert.equal(value.status, 'BLOCKED', 'NON_TTY_ACCEPTED'); assert.equal(counts.writes, 0);
    } else if (['bad-receipt', 'mutant-display'].includes(scenario)) {
      assert.equal(value.status, 'FAIL', 'BAD_RECEIPT_ACCEPTED'); assert.equal(value.code, 'LOCAL_DISPLAY_INCOMPLETE');
      assert.equal(globalThis.__adapterReads, 0, 'INCOMPLETE_DISPLAY_READ_INPUT');
    } else if (scenario === 'outer-timeout') assert.equal(value.status, 'FAIL', 'OUTER_TIMEOUT_NOT_FAIL');
    else if (scenario === 'wrong') assert.equal(value.status, 'FAIL');
    else if (['signal', 'cancel-immediate', 'cancel-native', 'cancel-adapter', 'load-error', 'signal-install-error'].includes(scenario)) assert.equal(value.status, 'BLOCKED');
    else { assert.equal(value.status, 'PASS'); assert.equal(globalThis.__adapterCreates, 1); assert.equal(globalThis.__adapterReads, 1); }
    if (scenario === 'cancel-adapter') {
      await import(${JSON.stringify(new URL('../src/multi-agent/live-a-node-terminal.ts', import.meta.url).href)});
      assert.equal(globalThis.__adapterCreates, 0); assert.equal(counts.raw, 0);
    }
    if (['cancel-immediate', 'cancel-native', 'load-error'].includes(scenario)) assert.equal(counts.handles, 0);
    for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(loaded.some(url => /live-a-terminal-preflight\\.ts$/.test(url)));
    if (['import-only', 'default', 'invalid', 'invalid-case'].includes(scenario)) assert.equal(loaded.length, 1);
    assert.ok(!loaded.some(url => /production-|host-composition|transport-admission|controlled-transport|\\/runtime\\/|\\/real-agent\\/|\\/index\\.ts/.test(url)), 'FORBIDDEN_LOCAL_GRAPH');
    assert.equal(counts.env + counts.entropy + counts.uuid + counts.fetch + counts.network + globalThis.__consentCalls, 0);
    assert.equal(timers.size, 0); assert.deepEqual(signals.eventNames(), []); assert.deepEqual(input.eventNames(), []); assert.deepEqual(output.eventNames(), []);
    assert.equal(input.isRaw, false); assert.deepEqual(value.realPreflight, { handles: 'NOT_RUN', interaction: 'NOT_RUN', cleanup: 'NOT_RUN' });
    assert.ok(!JSON.stringify(value).includes('OFFLINE_PRIVATE'));
    entry.cancelLiveATerminalPreflight(); entry.cancelLiveATerminalPreflight();
    channel.port1.close();
  `
  return spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
    new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
  { input: script, encoding: 'utf8', timeout: 15000, cwd: new URL('../', import.meta.url) })
}
function fixture(options: { noInput?: boolean; line?: string; ending?: string; raw?: boolean } = {}) {
  const timers = new Map<number, () => void>(), chunks: string[] = []
  let notifyDisplay!: () => void
  const displayReady = new Promise<void>(resolve => { notifyDisplay = resolve })
  let sequence = 0, now = 0, clockCalls = 0, ttyCalls = 0, pauses = 0, rawCalls = 0
  const signal = new AbortController()
  const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: options.raw ?? false,
    readable: true, destroyed: false, pause() { pauses++ }, resume() {},
    setRawMode(value: boolean) { rawCalls++; this.isRaw = value } })
  const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true, writable: true, destroyed: false, closed: false,
    write(text: string, callback: (error?: Error | null) => void): boolean {
      chunks.push(text); queueMicrotask(() => callback())
      if (text.includes('Enter once:')) notifyDisplay()
      if (text.includes('Enter once:') && !options.noInput) setImmediate(() => {
        const expected = chunks.join('').match(/Enter once: (.*)\n$/)![1]
        input.emit('data', (options.line ?? expected) + (options.ending ?? '\n'))
      })
      return true
    } })
  const deps: LocalTerminalPreflightDependencies = { terminalIO: { input, output, isatty: () => { ttyCalls++; return true } },
    time: () => { clockCalls++; return now }, setTimer: (fn, ms) => { delays.push(ms); timers.set(++sequence, fn); return sequence },
    clearTimer: handle => { timers.delete(handle as number) }, signal: signal.signal }
  const delays: number[] = []
  const session = createLiveATerminalPreflight(deps)
  return { session, deps, input, output, signal, timers, chunks, delays, displayReady,
    view: () => chunks.join(''), clockCalls: () => clockCalls, ttyCalls: () => ttyCalls,
    pauses: () => pauses, rawCalls: () => rawCalls, setTime: (value: number) => { now = value },
    expire: () => { for (const fn of [...timers.values()]) fn() } }
}
async function displayed(f: ReturnType<typeof fixture>) {
  await f.displayReady
  assert.ok(f.view().includes('Enter once:'))
  await turn()
}
function clean(f: ReturnType<typeof fixture>, raw = false) {
  assert.equal(f.timers.size, 0); assert.equal(f.input.isRaw, raw)
  assert.deepEqual(f.input.eventNames(), []); assert.deepEqual(f.output.eventNames(), [])
  assert.equal(getEventListeners(f.signal.signal, 'abort').length, 0)
}

const terminalFaults = ['ctrl-c', 'ctrl-d', 'eof', 'output-close', 'output-error'] as const
function terminateFixture(f: ReturnType<typeof fixture>, fault: typeof terminalFaults[number]) {
  if (fault === 'ctrl-c') f.input.emit('data', '\x03')
  if (fault === 'ctrl-d') f.input.emit('data', '\x04')
  if (fault === 'eof') f.input.emit('end')
  if (fault === 'output-close') f.output.emit('close')
  if (fault === 'output-error') f.output.emit('error', Error('OFFLINE_PRIVATE_TERMINATION'))
}
for (const fault of terminalFaults) {
  test(`termination race: LINE then ${fault} before continuation cannot PASS`, async () => {
    const f = fixture({ noInput: true })
    let settled = false
    const running = f.session.run('LOCAL_TTY_TEST').then(value => { settled = true; return value })
    await displayed(f)
    f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
    // LINE has resolved the adapter read; neither promise continuation has run.
    assert.equal(settled, false); assert.equal(f.session.query().code, 'LOCAL_IN_PROGRESS')
    terminateFixture(f, fault)
    assert.equal(f.input.isRaw, false); assert.equal(settled, false)
    const value = await running
    assert.notEqual(value.status, 'PASS', `PREMATURE_PASS:${fault}:${value.code}`)
    assert.equal(value.status, 'BLOCKED'); assert.equal(value.code, 'LOCAL_TERMINAL_ENDED')
    assert.notEqual(value.code, 'LOCAL_CASE_VERIFIED')
    assert.ok(Object.values(value.checks).some(status => status !== 'PASS'))
    assert.ok(!JSON.stringify(value).includes('OFFLINE_PRIVATE_TERMINATION'))
    assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED'); clean(f)
  })
}

for (const fault of terminalFaults) {
  test(`termination ordering: ${fault} before LINE and repeated close cannot revive`, async () => {
    const f = fixture({ noInput: true }), running = f.session.run('LOCAL_TTY_TEST')
    await displayed(f)
    terminateFixture(f, fault)
    f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
    // A closed adapter has removed its own listeners. Non-error late events are inert.
    for (let i = 0; i < 30; i++) {
      f.input.emit('end'); f.output.emit('close'); f.session.cancel(); f.session.dispose(); f.session.query()
    }
    const value = await running
    assert.equal(value.status, 'BLOCKED'); assert.notEqual(value.code, 'LOCAL_CASE_VERIFIED')
    assert.notEqual(value.checks.input, 'PASS'); clean(f)
    f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
    assert.equal(f.session.query(), value); assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED')
  })
}
for (const stop of ['cancel', 'dispose', 'abort', 'timeout', 'deadline'] as const) {
  test(`resolved LINE then ${stop} before continuation cannot commit success`, async () => {
    const f = fixture({ noInput: true }), running = f.session.run('LOCAL_TTY_TEST')
    await displayed(f); f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
    if (stop === 'cancel' || stop === 'dispose') { f.session[stop](); f.session[stop]() }
    if (stop === 'abort') f.signal.abort()
    if (stop === 'timeout') f.expire()
    if (stop === 'deadline') f.setTime(120000)
    const value = await running
    assert.equal(value.status, stop === 'timeout' || stop === 'deadline' ? 'FAIL' : 'BLOCKED')
    assert.equal(value.code, stop === 'timeout' || stop === 'deadline' ? 'LOCAL_TIMEOUT' : 'LOCAL_CANCELLED')
    assert.notEqual(value.checks.input, 'PASS'); clean(f)
  })
}
test('termination during final injected clock check is latched before success commit', async () => {
  const f = fixture({ noInput: true }); let terminateAtClock = false
  const session = createLiveATerminalPreflight({ ...f.deps, time: () => {
    if (terminateAtClock) { terminateAtClock = false; terminateFixture(f, 'ctrl-c') }
    return 0
  } })
  const running = session.run('LOCAL_TTY_TEST')
  await displayed(f); f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n'); terminateAtClock = true
  const value = await running
  assert.equal(value.status, 'BLOCKED'); assert.equal(value.code, 'LOCAL_TERMINAL_ENDED'); clean(f)
})
test('normal success closes locally once and ignores repeated disposal and stale timers', async () => {
  const f = fixture({ noInput: true }), raw = f.input.setRawMode
  let cleanupQueryCode = ''
  f.input.setRawMode = value => {
    raw.call(f.input, value)
    if (!value) { cleanupQueryCode = f.session.query().code; f.session.cancel(); f.session.dispose() }
  }
  const running = f.session.run('LOCAL_TTY_TEST')
  await displayed(f); const staleTimer = [...f.timers.values()][0]
  f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
  const value = await running
  assert.equal(value.status, 'PASS'); assert.equal(value.code, 'LOCAL_CASE_VERIFIED')
  assert.deepEqual(value.checks, { handles: 'PASS', display: 'PASS', input: 'PASS', cleanup: 'PASS' })
  assert.equal(cleanupQueryCode, 'LOCAL_IN_PROGRESS'); assert.equal(f.pauses(), 1); assert.equal(f.rawCalls(), 2)
  for (let i = 0; i < 30; i++) { staleTimer(); f.input.emit('end'); f.output.emit('close'); f.session.cancel(); f.session.dispose() }
  assert.equal(f.session.query(), value); assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED'); clean(f)
})

test('preflight: default factory run and query acquire no terminal or timing capability', async () => {
  const f = fixture()
  assert.equal(f.session.query().status, 'NOT_RUN'); assert.equal((await f.session.run()).status, 'NOT_RUN')
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED')
  assert.equal(f.clockCalls(), 0); assert.equal(f.ttyCalls(), 0); assert.equal(f.rawCalls(), 0)
  assert.equal(f.view(), ''); assert.equal(f.delays.length, 0); clean(f)
})
for (const mode of ['LIVE_A_ONE_SHOT', '--yes', 'APPROVED=true', '{"approved":true}', '', true, null]) {
  test(`preflight: invalid mode ${JSON.stringify(mode)} is inert`, async () => {
    const f = fixture(); assert.equal((await f.session.run(mode as TerminalPreflightMode)).status, 'BLOCKED')
    assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED')
    assert.equal(f.clockCalls() + f.ttyCalls() + f.rawCalls(), 0); assert.equal(f.view(), ''); clean(f)
  })
}
for (const name of ['fetchImpl', 'credentialResolver', 'authorizationSource', 'hostFactory', 'endpoint', 'approved', 'allowNetwork']) {
  test(`preflight: factory rejects extra ${name} capability`, () => {
    const f = fixture()
    assert.throws(() => createLiveATerminalPreflight({ ...f.deps, [name]: () => {} }), /DEPENDENCIES_REQUIRED/)
    assert.equal(f.clockCalls() + f.ttyCalls(), 0)
  })
}
test('preflight: invalid case consumes the session without acquiring local capabilities', async () => {
  const f = fixture()
  assert.equal((await f.session.run('LOCAL_TTY_TEST', 'unknown' as 'CASE-01')).status, 'BLOCKED')
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED')
  assert.equal(f.clockCalls() + f.ttyCalls() + f.rawCalls(), 0); clean(f)
})
test('preflight: synchronous timer cancellation prevents adapter acquisition', async () => {
  const f = fixture()
  const session = createLiveATerminalPreflight({ ...f.deps, setTimer(callback, milliseconds) {
    callback(); return f.deps.setTimer(callback, milliseconds)
  } })
  const value = await session.run('LOCAL_TTY_TEST')
  assert.equal(value.status, 'FAIL'); assert.equal(value.code, 'LOCAL_TIMEOUT')
  assert.equal(f.ttyCalls() + f.rawCalls(), 0); clean(f)
})
test('preflight: timer cleanup failure cannot be reported as PASS or expose raw errors', async () => {
  const f = fixture()
  const session = createLiveATerminalPreflight({ ...f.deps, clearTimer(handle) {
    f.deps.clearTimer(handle); throw Error('OFFLINE_PRIVATE_TIMER')
  } })
  const value = await session.run('LOCAL_TTY_TEST')
  assert.equal(value.status, 'FAIL'); assert.equal(value.checks.cleanup, 'FAIL')
  assert.ok(!JSON.stringify(value).includes('OFFLINE_PRIVATE_TIMER')); clean(f)
})
for (const caseId of ['CASE-01', 'CASE-LONG'] as const) test(`preflight: ${caseId} uses real adapter with exact ASCII disclosure and one input`, async () => {
  const f = fixture(), value = await f.session.run('LOCAL_TTY_TEST', caseId), view = f.view()
  assert.equal(value.status, 'PASS'); assert.deepEqual(value.checks, { handles: 'PASS', display: 'PASS', input: 'PASS', cleanup: 'PASS' })
  assert.match(view, /^PREFLIGHT TEST ONLY \\u2014 NOT LIVE-A AUTHORIZATION\n/)
  assert.ok(!/[^\x20-\x7e\n]/.test(view)); assert.ok(!view.includes('APPROVE LIVE-A'))
  assert.ok(view.endsWith(`Enter once: PREFLIGHT CHECK ONLY ${caseId}\n`))
  assert.equal(value.display!.digest, sha(view)); assert.equal(value.display!.utf8Bytes, Buffer.byteLength(view))
  assert.equal(Number(view.match(/TOTAL_UTF8_BYTES (\d+)/)![1]), Buffer.byteLength(view))
  const payload = view.slice(0, view.indexOf('END LOCAL PREFLIGHT\n'))
  assert.equal(value.display!.payloadDigest, sha(payload)); assert.ok(view.includes(`PAYLOAD_SHA256 ${sha(payload)}`))
  assert.deepEqual(value.realPreflight, { handles: 'NOT_RUN', interaction: 'NOT_RUN', cleanup: 'NOT_RUN' })
  assert.equal(value.scope, 'LOCAL_TEST_ONLY'); assert.equal(f.pauses(), 1); assert.deepEqual(f.delays, [120000])
  if (caseId === 'CASE-LONG') {
    assert.equal(payload.length, 20480); assert.equal(f.chunks.length, 6)
    for (let i = 0; i < 5; i++) { assert.equal(f.chunks[i].length, 4096); assert.ok(f.chunks[i].includes(`BLOCK ${i + 1} OF 5 OFFSET ${i * 4096}`)) }
    const numbers = [...payload.matchAll(/LINE (\d{4})/g)].map(item => Number(item[1]))
    assert.deepEqual(numbers, Array.from({ length: 150 }, (_, i) => i + 1))
  } else assert.equal(f.chunks.length, 1)
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED'); clean(f)
})
for (const ending of ['\n', '\r', '\r\n']) test(`preflight: single ${JSON.stringify(ending)} line ending`, async () => {
  const f = fixture({ ending }); assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'PASS'); clean(f)
})
for (const line of ['wrong', '', 'APPROVE LIVE-A fake fake', 'PREFLIGHT CHECK ONLY CASE-LONG']) test(`preflight: wrong test line ${JSON.stringify(line)} fails`, async () => {
  const f = fixture({ line }), value = await f.session.run('LOCAL_TTY_TEST')
  assert.equal(value.status, 'FAIL'); assert.equal(value.code, 'LOCAL_INPUT_MISMATCH'); assert.equal(value.checks.input, 'FAIL')
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED'); clean(f)
})
for (const fault of ['input-pipe', 'output-redirect', 'fd-input', 'fd-output', 'isatty', 'destroyed-input',
  'destroyed-output', 'closed-output', 'unreadable', 'unwritable', 'raw-unavailable', 'raw-throw'] as const) {
  test(`preflight: ${fault} has no successful handle evidence`, async () => {
    const f = fixture()
    if (fault === 'input-pipe') f.input.isTTY = false
    if (fault === 'output-redirect') f.output.isTTY = false
    if (fault === 'fd-input') f.input.fd = 3
    if (fault === 'fd-output') f.output.fd = 3
    if (fault === 'isatty') Object.assign(f.deps.terminalIO, { isatty: () => false })
    if (fault === 'destroyed-input') f.input.destroyed = true
    if (fault === 'destroyed-output') f.output.destroyed = true
    if (fault === 'closed-output') f.output.closed = true
    if (fault === 'unreadable') f.input.readable = false
    if (fault === 'unwritable') f.output.writable = false
    if (fault === 'raw-unavailable') Object.assign(f.input, { setRawMode: undefined })
    if (fault === 'raw-throw') f.input.setRawMode = () => { throw Error('OFFLINE_PREFLIGHT_PRIVATE') }
    const value = await f.session.run('LOCAL_TTY_TEST')
    assert.equal(value.status, 'BLOCKED'); assert.equal(value.checks.handles, 'BLOCKED')
    assert.equal(value.checks.display, 'NOT_RUN'); assert.equal(value.checks.input, 'NOT_RUN'); assert.equal(f.view(), '')
    assert.ok(!JSON.stringify(value).includes('OFFLINE_PREFLIGHT_PRIVATE')); clean(f)
  })
}

for (const stop of ['cancel', 'dispose', 'abort', 'timeout'] as const) test(`preflight: ${stop} bounds a pending read and removes its own resources`, async () => {
  const f = fixture({ noInput: true }), running = f.session.run('LOCAL_TTY_TEST')
  await displayed(f)
  if (stop === 'cancel') f.session.cancel()
  if (stop === 'dispose') f.session.dispose()
  if (stop === 'abort') f.signal.abort()
  if (stop === 'timeout') f.expire()
  const value = await running
  assert.equal(value.status, stop === 'timeout' ? 'FAIL' : 'BLOCKED')
  for (let i = 0; i < 30; i++) { f.session.cancel(); f.session.dispose(); f.session.query() }
  f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED'); assert.equal(f.pauses(), 1); clean(f)
})
for (const stop of ['cancel', 'dispose', 'abort'] as const) test(`preflight: ${stop} before start never touches IO`, async () => {
  const f = fixture()
  if (stop === 'abort') f.signal.abort(); else f.session[stop]()
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED')
  assert.equal(f.ttyCalls() + f.rawCalls(), 0); assert.equal(f.view(), ''); clean(f)
})
test('preflight: concurrent and synchronous reentrant run cannot create a second adapter', async () => {
  const f = fixture({ noInput: true }), raw = f.input.setRawMode
  let reentrant: ReturnType<typeof f.session.run> | undefined
  f.input.setRawMode = value => { raw.call(f.input, value); if (value) reentrant = f.session.run('LOCAL_TTY_TEST') }
  const running = f.session.run('LOCAL_TTY_TEST')
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED')
  await displayed(f); assert.equal((await reentrant!).status, 'BLOCKED')
  f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
  assert.equal((await running).status, 'PASS'); assert.equal(f.rawCalls(), 2); clean(f)
})
for (const mode of ['callback-pending', 'drain-pending', 'write-throw', 'callback-error', 'stream-error', 'stream-close'] as const) {
  test(`preflight: ${mode} cannot finish disclosure or read input`, async () => {
    const f = fixture({ noInput: true }); let callback!: (error?: Error | null) => void
    let notify!: () => void
    const writeReady = new Promise<void>(resolve => { notify = resolve })
    f.output.write = (text, done) => { f.chunks.push(text); callback = done; notify(); if (mode === 'write-throw') throw Error('OFFLINE_PRIVATE_WRITE'); return false }
    const running = f.session.run('LOCAL_TTY_TEST')
    await writeReady
    assert.equal(typeof callback, 'function')
    if (mode === 'drain-pending') callback()
    if (mode === 'callback-error') callback(Error('OFFLINE_PRIVATE_WRITE'))
    if (mode === 'stream-error') f.output.emit('error', Error('OFFLINE_PRIVATE_WRITE'))
    if (mode === 'stream-close') f.output.emit('close')
    if (mode === 'callback-pending' || mode === 'drain-pending') f.expire()
    const value = await running
    assert.equal(value.status, 'FAIL'); assert.equal(value.checks.input, 'NOT_RUN')
    assert.ok(!JSON.stringify(value).includes('OFFLINE_PRIVATE_WRITE'))
    if (mode === 'callback-error') f.output.emit('error', Error('OFFLINE_PRIVATE_WRITE'))
    if (mode === 'stream-error') callback(Error('OFFLINE_PRIVATE_WRITE'))
    if (mode === 'stream-close' || mode === 'callback-pending' || mode === 'drain-pending') { callback(); f.output.emit('drain') }
    callback(); clean(f)
  })
}
test('preflight: permanently pending write retains only the existing finite guard after repeated disposal', async () => {
  const f = fixture({ noInput: true }); let entered = false
  let notify!: () => void
  const writeReady = new Promise<void>(resolve => { notify = resolve })
  f.output.write = () => { entered = true; notify(); return false }
  const running = f.session.run('LOCAL_TTY_TEST')
  await writeReady
  assert.equal(entered, true); f.session.cancel(); assert.equal((await running).status, 'BLOCKED')
  for (let i = 0; i < 100; i++) { f.session.dispose(); f.session.cancel(); f.session.query() }
  for (const event of ['error', 'close', 'drain']) assert.equal(f.output.listenerCount(event), 1)
  assert.equal(f.input.listenerCount('data'), 0); assert.equal(f.timers.size, 0)
  assert.equal(f.pauses(), 1); assert.equal(f.input.isRaw, false)
  assert.equal(getEventListeners(f.signal.signal, 'abort').length, 0)
})
for (const order of ['callback-first', 'drain-first', 'synchronous'] as const) test(`preflight: ${order} backpressure waits for both facts`, async () => {
  const f = fixture({ noInput: true }); let callback!: () => void
  let notify!: () => void
  const writeReady = new Promise<void>(resolve => { notify = resolve })
  f.output.write = (text, done) => { f.chunks.push(text); callback = done; notify()
    if (order === 'synchronous') { done(); done(); f.output.emit('drain') }
    return false }
  const running = f.session.run('LOCAL_TTY_TEST')
  await writeReady
  if (order === 'callback-first') { callback(); await turn(); f.output.emit('drain') }
  if (order === 'drain-first') { f.output.emit('drain'); await turn(); callback() }
  await turn(); f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
  assert.equal((await running).status, 'PASS'); callback(); clean(f)
})
test('preflight: tracked raw true is restored without destroying an existing foreign listener', async () => {
  const f = fixture({ raw: true }), foreign = () => {}
  f.input.on('data', foreign)
  assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'PASS')
  assert.deepEqual(f.input.listeners('data'), [foreign]); f.input.off('data', foreign); clean(f, true)
})
test('preflight: failed raw restoration is reported as cleanup FAIL, never as PASS', async () => {
  const f = fixture(), raw = f.input.setRawMode
  f.input.setRawMode = value => { if (!value) throw Error('OFFLINE_PRIVATE_RESTORE'); raw.call(f.input, value) }
  const value = await f.session.run('LOCAL_TTY_TEST')
  assert.equal(value.status, 'FAIL'); assert.equal(value.code, 'LOCAL_CLEANUP_FAILED'); assert.equal(value.checks.cleanup, 'FAIL')
  assert.ok(!JSON.stringify(value).includes('OFFLINE_PRIVATE_RESTORE')); clean(f, true)
})
for (const clock of ['nonfinite', 'backwards', 'deadline'] as const) test(`preflight: ${clock} local clock fails without a new deadline`, async () => {
  const f = fixture({ noInput: true })
  if (clock === 'nonfinite') f.setTime(NaN)
  const running = f.session.run('LOCAL_TTY_TEST')
  if (clock !== 'nonfinite') { await displayed(f); f.setTime(clock === 'backwards' ? -1 : 120000); f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n') }
  const value = await running; assert.equal(value.status, 'FAIL')
  assert.equal(value.code, clock === 'deadline' ? 'LOCAL_TIMEOUT' : 'LOCAL_CLOCK_INVALID'); clean(f)
})
test('preflight: immutable result and query contain no terminal or production capability', async () => {
  const f = fixture(), value = await f.session.run('LOCAL_TTY_TEST')
  assert.equal(value, f.session.query()); assert.deepEqual(Object.keys(f.session).sort(), ['cancel', 'dispose', 'query', 'run'])
  assert.ok(Object.isFrozen(value)); assert.ok(Object.isFrozen(value.checks)); assert.ok(Object.isFrozen(value.display))
  assert.ok(Object.isFrozen(value.realPreflight)); assert.ok(Object.isFrozen(value.instructions)); assert.ok(Object.isFrozen(value.limitations))
  assert.ok(!/authorizationId|intentId|grant_id|reservation_id|credentialResolver|fetchImpl/.test(JSON.stringify(value)))
  assert.throws(() => { (value.checks as { input: string }).input = 'OTHER' }, TypeError)
  assert.deepEqual(value.realPreflight, { handles: 'NOT_RUN', interaction: 'NOT_RUN', cleanup: 'NOT_RUN' }); clean(f)
})
test('preflight: early input during disclosure is discarded until a new complete input', async () => {
  const f = fixture({ noInput: true }), write = f.output.write
  f.output.write = (text, done) => { f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n'); return write(text, done) }
  let done = false
  const running = f.session.run('LOCAL_TTY_TEST').then(value => { done = true; return value })
  await displayed(f); assert.equal(done, false)
  f.input.emit('data', 'PREFLIGHT '); f.input.emit('data', 'CHECK ONLY CASE-01\r\n')
  assert.equal((await running).status, 'PASS'); clean(f)
})
for (const fault of ['multiline', 'overflow', 'unicode', 'ctrl-c', 'ctrl-d', 'eof', 'input-close', 'input-error', 'output-close', 'output-error'] as const) {
  test(`preflight: ${fault} ends input without revival or raw error text`, async () => {
    const f = fixture({ noInput: true }), running = f.session.run('LOCAL_TTY_TEST')
    await displayed(f)
    if (fault === 'multiline') f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\r\nSECOND\r\n')
    if (fault === 'overflow') f.input.emit('data', 'x'.repeat(513))
    if (fault === 'unicode') f.input.emit('data', '\u202e')
    if (fault === 'ctrl-c') f.input.emit('data', '\x03')
    if (fault === 'ctrl-d') f.input.emit('data', '\x04')
    if (fault === 'eof') f.input.emit('end')
    if (fault === 'input-close') f.input.emit('close')
    if (fault === 'input-error') f.input.emit('error', Error('OFFLINE_PREFLIGHT_PRIVATE'))
    if (fault === 'output-close') f.output.emit('close')
    if (fault === 'output-error') f.output.emit('error', Error('OFFLINE_PREFLIGHT_PRIVATE'))
    const value = await running; assert.equal(value.status, 'BLOCKED'); assert.equal(value.checks.input, 'BLOCKED')
    f.input.emit('data', 'PREFLIGHT CHECK ONLY CASE-01\n')
    assert.equal((await f.session.run('LOCAL_TTY_TEST')).status, 'BLOCKED')
    assert.ok(!JSON.stringify(value).includes('OFFLINE_PREFLIGHT_PRIVATE')); clean(f)
  })
}
