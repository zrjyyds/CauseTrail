import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// Execute the actual entry source with synthetic native modules, retaining the real Root.
// No production stdin/stdout getter, process.env, randomBytes, isatty or Fetch is invoked.
function runNativeBindingScenario(mode: string, corruption?: 'url' | 'header', proxy?: string) {
  const script = `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { EventEmitter } from 'node:events';
      import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
      import ts from 'typescript';
      import { createHash } from 'node:crypto';
      import { mock } from 'node:test';
      import { createLiveAProductionBootstrap } from ${JSON.stringify(new URL('../src/multi-agent/live-a-production-bootstrap.ts', import.meta.url).href)};
      const mode = ${JSON.stringify(mode)};
      let view = '', handles = 0, ttyCalls = 0, entropyCalls = 0, keyReads = 0, sends = 0, nativeCalls = 0;
      let entry, rejectLate, bootstrapLoads = 0, proxyReads = 0, proxyCreated = 0, proxyDestroyed = 0;
      const proxy = ${JSON.stringify(proxy ?? null)}, dispatcher = { destroy() {
        proxyDestroyed++;
        if (mode === 'cleanup-throw') throw Error('OFFLINE_ENTRY_PRIVATE');
        return mode === 'cleanup-reject' ? Promise.reject(Error('OFFLINE_ENTRY_PRIVATE')) : Promise.resolve();
      } };
      const calls = [], displayKeyReads = [], credentialNames = [], keyDisclosure = [], entropySizes = [], ttyFDs = [];
      const corruption = ${JSON.stringify(corruption ?? null)};
      const signals = new EventEmitter();
      const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: mode !== 'input-pipe', isRaw: false,
        setRawMode(value) { this.isRaw = value; }, resume() {}, pause() {} });
      const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: mode !== 'output-pipe', write(text, cb) {
        view += text;
        displayKeyReads.push(keyReads);
        queueMicrotask(() => {
          const failure = mode === 'write-error' ? Error('OFFLINE_ENTRY_PRIVATE') : undefined;
          cb(failure); if (failure) queueMicrotask(() => output.emit('error', failure));
        });
        if (view.endsWith('\\n') && view.includes('Confirm once:')) setImmediate(() => {
          if (mode === 'signal') { signals.emit('SIGINT'); return; }
          input.emit('data', (mode === 'wrong-confirmation' ? 'true' : view.match(/Confirm once: (.*)\\n$/)[1]) + '\\n');
        });
        return true;
      } });
      const environment = new Proxy({}, { get(_target, name) {
        if (name === 'MINICODE_LIVE_A_PROXY_URL') { proxyReads++; return proxy ?? undefined; }
        keyReads++; credentialNames.push(name); keyDisclosure.push(view.includes('Confirm once:'));
        return mode === 'missing-key' ? undefined : mode === 'invalid-key' ? 'bad\\r\\n' : mode === 'unicode-key' ? '\\u0100key' : 'OFFLINE_ENTRY_KEY';
      } });
      const fakeProcess = {
        get stdin() { handles++; return input; }, get stdout() { handles++; return output; },
        get env() { return environment; }, hrtime: { bigint: () => 0n },
        on: (event, listener) => signals.on(event, listener), off: (event, listener) => signals.off(event, listener)
      };
      function response(init) {
        const payload = JSON.parse(init.body), { task, binding } = JSON.parse(payload.input[1].content);
        const plan = { schemaVersion: '1.0', planId: 'entry-offline-plan', objective: task.objective, assumptions: [],
          constraints: task.requiredConstraints, successCriteria: task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
          steps: [{ id: 'ack', title: 'Acknowledge', description: 'ACK', dependsOn: [], allowedTools: ['none'], expectedInputs: [],
            expectedOutputs: ['ACK'], successCriteria: [], maxAttempts: 1, optional: false }] };
        if (mode === 'http-403') return new Response('OFFLINE_ENTRY_PRIVATE', { status: 403 });
        if (mode === 'json-fail') return new Response('{');
        if (mode === 'plan-fail') plan.steps = [];
        return new Response(JSON.stringify({ model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: JSON.stringify({ binding, plan, stepResources: [{ stepId: 'ack', resourceIds: [] }] }) }] }],
          usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200 } }));
      }
      const fakeFetch = (url, init) => {
        assert.equal(proxyDestroyed, 0, 'DISPATCHER_DESTROYED_BEFORE_REQUEST');
        nativeCalls++; sends++;
        calls.push({ url: corruption === 'url' ? 'https://offline-wrong.invalid/' : url,
          init: corruption === 'header' ? { ...init, headers: { 'content-type': 'application/json' } } : init,
          readsAtCall: keyReads, abortedAtCall: init.signal?.aborted });
        if (mode === 'fetch-throw') throw Error('OFFLINE_ENTRY_PRIVATE');
        if (mode === 'fetch-reject') return Promise.reject(Error('OFFLINE_ENTRY_PRIVATE'));
        if (mode === 'http-timeout') return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('OFFLINE_ENTRY_PRIVATE', 'AbortError')), { once: true });
          queueMicrotask(() => mock.timers.tick(20000));
        });
        if (mode === 'pending-cancel') { entry.cancelLiveAProduction(); return new Promise((_resolve, reject) => { rejectLate = reject; }); }
        return Promise.resolve(response(init));
      };
      const context = createContext({ fetch: mode === 'missing-fetch' ? undefined : fakeFetch, URL });
      const modules = {
        'node:process': { default: fakeProcess },
        'node:crypto': { randomBytes(size, callback) { entropyCalls++; entropySizes.push(size);
          if (mode === 'entropy-error') callback(Error('OFFLINE_ENTRY_PRIVATE')); else callback(null, new Uint8Array(32).fill(37)); } },
        'node:tty': { isatty(fd) { ttyCalls++; ttyFDs.push(fd); return mode !== 'native-not-tty'; } },
        'undici': { ProxyAgent: class { constructor(options) {
          proxyCreated++; assert.equal(options.uri, proxy);
          if (mode === 'cancel-proxy') entry.cancelLiveAProduction();
          return dispatcher;
        } } },
        './live-a-production-bootstrap.js': { createLiveAProductionBootstrap }
      };
      const code = ts.transpileModule(readFileSync(new URL(${JSON.stringify(new URL('../src/multi-agent/live-a-production-entry.ts', import.meta.url).href)}), 'utf8'),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
      const synthetic = specifier => {
        const exports = modules[specifier]; assert.ok(exports, 'unexpected production dependency: ' + specifier);
        return new SyntheticModule(Object.keys(exports), function () { for (const [key, value] of Object.entries(exports)) this.setExport(key, value); }, { context });
      };
      const module = new SourceTextModule(code, { context, importModuleDynamically: async specifier => {
        if (specifier === './live-a-loopback-proxy.js') {
          const source = readFileSync(new URL(${JSON.stringify(new URL('../src/multi-agent/live-a-loopback-proxy.ts', import.meta.url).href)}), 'utf8');
          const helper = new SourceTextModule(ts.transpileModule(source, { compilerOptions: {
            target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText, { context,
            importModuleDynamically: async name => { const dep = synthetic(name); await dep.link(() => { throw Error('TRANSITIVE_IMPORT'); }); await dep.evaluate(); return dep; } });
          await helper.link(synthetic); await helper.evaluate(); return helper;
        }
        if (specifier === './live-a-production-bootstrap.js') bootstrapLoads++;
        const loaded = synthetic(specifier); await loaded.link(() => { throw Error('UNEXPECTED_SYNTHETIC_IMPORT'); });
        await loaded.evaluate(); return loaded;
      } });
      await module.link(synthetic);
      await module.evaluate(); entry = module.namespace;
      assert.equal(handles + ttyCalls + entropyCalls + keyReads + sends, 0, 'import must be inert');
      assert.deepEqual(Object.keys(entry).sort(), ['cancelLiveAProduction', 'queryLiveAProduction', 'startLiveAProduction']);
      assert.equal(await entry.queryLiveAProduction(), undefined); entry.cancelLiveAProduction();
      if (mode === 'import-only') { /* No execution, zero native binding reads. */ }
      else if (mode === 'default') { assert.equal((await entry.startLiveAProduction()).status, 'PREFLIGHT_ONLY'); assert.equal(handles, 0); }
      else if (mode === 'invalid-mode') { assert.equal((await entry.startLiveAProduction({ approved: true })).status, 'BLOCKED'); assert.equal(handles, 0); }
      else {
        if (mode === 'http-timeout') mock.timers.enable({ apis: ['setTimeout'] });
        const result = await entry.startLiveAProduction('LIVE_A_ONE_SHOT');
        if (mode === 'http-timeout') mock.timers.reset();
        // All boundary assertions run AFTER production returns, outside its catch.
        for (const { url, init, readsAtCall, abortedAtCall } of calls) {
          assert.equal(url, 'https://yunbay.xyz/v1/responses', 'FETCH_URL_MISMATCH');
          assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'error');
          assert.deepEqual(Object.keys(init.headers).sort(), ['authorization', 'content-type'], 'FETCH_HEADER_WHITELIST_MISMATCH');
          assert.ok(init.headers.authorization === 'Bearer OFFLINE_ENTRY_KEY', 'FETCH_CREDENTIAL_HEADER_MISMATCH');
          assert.equal(init.headers['content-type'], 'application/json');
          assert.ok(init.signal instanceof AbortSignal); assert.equal(abortedAtCall, false); assert.equal(readsAtCall, 1);
          const disclosure = JSON.parse(view.slice(view.indexOf('{'), view.lastIndexOf('\\nConfirm once:')));
          assert.equal(init.body, disclosure.exactRequestBody);
          assert.equal(createHash('sha256').update(init.body).digest('hex'), disclosure.intent.requestPayloadDigest);
          const payload = JSON.parse(init.body); assert.equal(payload.model, 'gpt-6.1-sol');
          assert.deepEqual(payload.tools, []); assert.equal(payload.stream, false); assert.equal(payload.max_output_tokens, 2048);
        }
        const dispatched = ['success', 'fetch-throw', 'fetch-reject', 'pending-cancel', 'http-403', 'json-fail', 'plan-fail', 'http-timeout', 'cleanup-throw', 'cleanup-reject'].includes(mode);
        assert.equal(result.status, ['success', 'cleanup-throw', 'cleanup-reject'].includes(mode) ? 'COMPLETED' : dispatched ? 'FAILED' : 'BLOCKED');
        assert.equal(sends, dispatched ? 1 : 0);
        assert.equal(keyReads, dispatched || ['missing-key', 'invalid-key', 'unicode-key'].includes(mode) ? 1 : 0);
        if (dispatched) {
          for (const call of calls) {
            assert.equal(call.init.dispatcher, proxy ? dispatcher : undefined);
            assert.deepEqual(Object.keys(call.init).sort(), ['method', 'body', 'redirect', 'headers', 'signal', ...(proxy ? ['dispatcher'] : [])].sort());
          }
          const q = await entry.queryLiveAProduction(); assert.equal(q.authorization.consumed, true); assert.equal(q.run.license.state, 'CONSUMED');
          const reservation = q.run.observation.ledger.reservations.find(item => item.operation.kind === 'MODEL_REQUEST');
          assert.equal(q.run.observation.physicalAttemptReservationId, reservation.reservation_id);
          assert.equal(q.run.observation.ledger.consumed.provider_attempts, 1);
        }
        assert.equal((await entry.startLiveAProduction('LIVE_A_ONE_SHOT')).status, 'BLOCKED');
        assert.equal(sends, dispatched ? 1 : 0); assert.equal(calls.length, sends);
        assert.ok(!JSON.stringify(result).includes('OFFLINE_ENTRY_KEY')); assert.ok(!JSON.stringify(result).includes('OFFLINE_ENTRY_PRIVATE'));
        if (proxy) assert.ok(!JSON.stringify(result).includes(proxy));
        if (mode === 'invalid-proxy') assert.equal(handles + ttyCalls + entropyCalls + keyReads + sends + proxyCreated, 0);
        if (mode === 'cancel-proxy') assert.equal(handles + ttyCalls + entropyCalls + keyReads + sends, 0);
        if (rejectLate) { rejectLate(Error('OFFLINE_ENTRY_PRIVATE')); await new Promise(resolve => setImmediate(resolve)); }
      }
      assert.ok(displayKeyReads.every(count => count === 0));
      assert.deepEqual(credentialNames, keyReads ? ['MINICODE_SUPERVISOR_API_KEY'] : []);
      assert.ok(keyDisclosure.every(Boolean)); assert.ok(ttyFDs.every(fd => fd === 0 || fd === 1));
      assert.deepEqual(entropySizes, entropyCalls ? [32] : []);
      assert.equal(proxyCreated, proxy && !['import-only', 'default', 'invalid-mode', 'missing-fetch', 'invalid-proxy'].includes(mode) ? 1 : 0);
      assert.equal(proxyDestroyed, proxyCreated);
      assert.equal(proxyReads, ['import-only', 'default', 'invalid-mode', 'missing-fetch'].includes(mode) ? 0 : 1);
      assert.equal(bootstrapLoads, ['import-only', 'default', 'invalid-mode'].includes(mode) ? 0 : 1);
      entry.cancelLiveAProduction(); entry.cancelLiveAProduction();
      assert.equal(nativeCalls, sends); assert.deepEqual(signals.eventNames(), []);
      assert.deepEqual(input.eventNames(), []); assert.deepEqual(output.eventNames(), []);
      await new Promise(resolve => setImmediate(resolve));
    `
  return spawnSync(process.execPath, ['--unhandled-rejections=strict', '--no-warnings', '--experimental-vm-modules',
      '--import', new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
    { input: script, encoding: 'utf8', timeout: 15000, cwd: new URL('../', import.meta.url) })
}

for (const mode of ['import-only', 'default', 'invalid-mode', 'input-pipe', 'output-pipe', 'native-not-tty',
  'success', 'wrong-confirmation', 'missing-key', 'invalid-key', 'unicode-key', 'entropy-error', 'write-error',
  'fetch-throw', 'fetch-reject', 'pending-cancel', 'signal', 'missing-fetch'] as const) {
  test(`entry: isolated native binding ${mode} remains governed and never uses real system capabilities`, () => {
    const result = runNativeBindingScenario(mode)
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, `isolated ${mode} must pass: ${result.stderr}`)
    assert.equal(result.stdout, ''); assert.equal(result.stderr, '')
  })
}
for (const mode of ['success', 'http-403', 'fetch-throw', 'fetch-reject', 'pending-cancel', 'http-timeout',
  'json-fail', 'plan-fail', 'wrong-confirmation', 'entropy-error', 'input-pipe', 'cleanup-throw', 'cleanup-reject', 'cancel-proxy'] as const) {
  test(`entry: private loopback proxy ${mode} preserves approval, one-shot dispatch and cleanup`, () => {
    const result = runNativeBindingScenario(mode, undefined, 'http://127.0.0.1:8181')
    assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, ''); assert.equal(result.stderr, '')
  })
}
test('entry: invalid proxy fails before terminal, entropy, key or native dispatch', () => {
  const result = runNativeBindingScenario('invalid-proxy', undefined, 'http://user:PRIVATE@remote.invalid:8181')
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, ''); assert.equal(result.stderr, '')
})
for (const corruption of ['url', 'header'] as const) test(`entry: post-execution assertions detect corrupted ${corruption} even for Fetch throw`, () => {
  const result = runNativeBindingScenario('fetch-throw', corruption)
  assert.equal(result.error, undefined); assert.equal(result.status, 1)
  assert.match(result.stderr, corruption === 'url' ? /FETCH_URL_MISMATCH/ : /FETCH_HEADER_WHITELIST_MISMATCH/)
  assert.equal(result.stdout, '')
  assert.ok(!result.stderr.includes('OFFLINE_ENTRY_KEY')); assert.ok(!result.stderr.includes('OFFLINE_ENTRY_PRIVATE'))
})
test('entry: source uses a literal Supervisor variable and no executable CLI/bootstrap side effect', () => {
  const source = readFileSync(new URL('../src/multi-agent/live-a-production-entry.ts', import.meta.url), 'utf8')
  assert.equal((source.match(/process\.env\./g) ?? []).length, 2)
  assert.match(source, /process\.env\.MINICODE_SUPERVISOR_API_KEY/)
  assert.match(source, /process\.env\.MINICODE_LIVE_A_PROXY_URL/)
  assert.ok(!/process\.argv|from ['\"][^'\"]*(?:index|probe)|requireProviderCredential|createEnvironmentCredentialResolver/.test(source))
})

// Monitor BEFORE importing the actual entry and its actual transitive graph.
// The loader observes local modules and instruments only Root construction in memory.
for (const mode of ['import-only', 'default', 'invalid-mode', 'cancel-load', 'live'] as const) {
  test(`entry: actual transitive graph ${mode} owns all native side effects`, () => {
    // Node loader hooks run in another isolate; communicate through a transferred port.
    const loader = `
      let port, prefix;
      export function initialize(data) { port = data.port; prefix = data.prefix; }
      export async function load(url, context, nextLoad) {
        const result = await nextLoad(url, context);
        if (url.startsWith(prefix)) {
          port.postMessage(url);
          if (/live-a-host-composition\\.(?:ts|js)$/.test(url)) {
            const source = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString();
            const instrumented = source.replace(/(function createLiveAHostComposition\\([^)]*\\)\\s*\\{)/,
              '$1globalThis.__offlineRootCreations = (globalThis.__offlineRootCreations || 0) + 1;');
            if (source === instrumented) throw Error('ROOT_MONITOR_NOT_INSTALLED');
            return { ...result, source: instrumented };
          }
        }
        return result;
      }
    `
    const script = `
      import assert from 'node:assert/strict';
      import process from 'node:process';
      import crypto from 'node:crypto';
      import tty from 'node:tty';
      import { register, syncBuiltinESMExports } from 'node:module';
      import { MessageChannel } from 'node:worker_threads';
      import { EventEmitter } from 'node:events';
      const mode = ${JSON.stringify(mode)}, loaded = [], signals = new EventEmitter(), calls = [];
      const counts = { uuid: 0, home: 0, entropy: 0, tty: 0, handles: 0, key: 0, capture: 0 };
      let view = '', atKey = [];
      globalThis.__offlineRootCreations = 0;
      crypto.randomUUID = () => '40000000-0000-4000-8000-' + String(++counts.uuid).padStart(12, '0');
      crypto.randomBytes = (size, callback) => { counts.entropy++; callback(null, new Uint8Array(size).fill(29)); };
      tty.isatty = () => { counts.tty++; return true; };
      syncBuiltinESMExports();
      const input = Object.assign(new EventEmitter(), { fd: 0, isTTY: true, isRaw: false,
        setRawMode(value) { this.isRaw = value; }, resume() {}, pause() {} });
      const output = Object.assign(new EventEmitter(), { fd: 1, isTTY: true, write(text, callback) {
        view += text; queueMicrotask(() => callback());
        if (view.includes('Confirm once:') && view.endsWith('\\n')) setImmediate(() => input.emit('data', view.match(/Confirm once: (.*)\\n$/)[1] + '\\n'));
        return true;
      } });
      for (const [name, handle] of [['stdin', input], ['stdout', output]]) Object.defineProperty(process, name,
        { configurable: true, get() { counts.handles++; return handle; } });
      process.env = new Proxy(Object.create(null), { get(_target, name) {
        if (name === 'MINI_CODE_HOME') counts.home++;
        if (name === 'MINICODE_SUPERVISOR_API_KEY') { counts.key++; atKey.push(view.includes('Confirm once:')); return 'OFFLINE_GRAPH_KEY'; }
        if (name === 'SystemRoot') return 'C:\\\\Windows';
        return undefined;
      } });
      const originalOn = process.on.bind(process), originalOff = process.off.bind(process);
      process.on = (name, fn) => ['SIGINT', 'SIGTERM', 'SIGHUP'].includes(name) ? signals.on(name, fn) : originalOn(name, fn);
      process.off = (name, fn) => ['SIGINT', 'SIGTERM', 'SIGHUP'].includes(name) ? signals.off(name, fn) : originalOff(name, fn);
      Object.defineProperty(globalThis, 'fetch', { configurable: true, get() {
        counts.capture++; return (url, init) => { calls.push({ url, init }); return Promise.reject(Error('OFFLINE_GRAPH_TRANSPORT')); };
      } });
      const channel = new MessageChannel();
      channel.port1.on('message', url => loaded.push(url)); channel.port1.unref();
      register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}), {
        parentURL: import.meta.url, data: { port: channel.port2, prefix: ${JSON.stringify(new URL('../src/', import.meta.url).href)} }, transferList: [channel.port2] });
      const entry = await import(${JSON.stringify(new URL('../src/multi-agent/live-a-production-entry.ts', import.meta.url).href)});
      let result;
      if (mode === 'cancel-load') {
        const running = entry.startLiveAProduction('LIVE_A_ONE_SHOT'); entry.cancelLiveAProduction(); result = await running;
      } else result = mode === 'import-only' ? undefined : await entry.startLiveAProduction(mode === 'live' ? 'LIVE_A_ONE_SHOT' : mode === 'default' ? undefined : { approved: true });
      await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
      assert.ok(loaded.some(url => /live-a-production-entry\\.ts$/.test(url)));
      if (mode === 'cancel-load') {
        assert.equal(result.status, 'BLOCKED'); assert.equal(globalThis.__offlineRootCreations, 0);
        for (const name of ['entropy', 'tty', 'handles', 'key', 'capture']) assert.equal(counts[name], 0);
        assert.equal(calls.length, 0);
      } else if (mode !== 'live') {
        assert.deepEqual(counts, { uuid: 0, home: 0, entropy: 0, tty: 0, handles: 0, key: 0, capture: 0 });
        assert.equal(globalThis.__offlineRootCreations, 0); assert.equal(calls.length, 0);
        assert.ok(!loaded.some(url => /live-a-(?:production-bootstrap|host-composition|transport-admission)|\\/(?:config|agent-loop)\\.ts/.test(url)));
        if (result) assert.equal(result.status, mode === 'default' ? 'PREFLIGHT_ONLY' : 'BLOCKED');
      } else {
        assert.equal(result.status, 'FAILED'); assert.equal(globalThis.__offlineRootCreations, 1);
        assert.equal(counts.entropy, 1); assert.equal(counts.key, 1); assert.equal(counts.handles, 2); assert.equal(counts.capture, 1);
        assert.deepEqual(atKey, [true]); assert.equal(calls.length, 1);
        const { url, init } = calls[0];
        assert.equal(url, 'https://yunbay.xyz/v1/responses'); assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'error');
        assert.deepEqual(Object.keys(init.headers).sort(), ['authorization', 'content-type']);
        assert.ok(init.headers.authorization === 'Bearer OFFLINE_GRAPH_KEY', 'GRAPH_CREDENTIAL_HEADER_MISMATCH'); assert.equal(init.headers['content-type'], 'application/json');
        assert.ok(init.signal instanceof AbortSignal);
        const disclosure = JSON.parse(view.slice(view.indexOf('{'), view.lastIndexOf('\\nConfirm once:')));
        assert.equal(init.body, disclosure.exactRequestBody); assert.equal(JSON.parse(init.body).model, 'gpt-6.1-sol');
        const q = await entry.queryLiveAProduction(); assert.equal(q.authorization.consumed, true); assert.equal(q.run.license.state, 'CONSUMED');
        assert.equal(q.run.observation.ledger.consumed.provider_attempts, 1);
        assert.equal((await entry.startLiveAProduction('LIVE_A_ONE_SHOT')).status, 'BLOCKED'); assert.equal(calls.length, 1);
      }
      entry.cancelLiveAProduction(); assert.deepEqual(signals.eventNames(), []);
      assert.ok(!loaded.some(url => /\\/src\\/index\\.ts$|\\/scripts\\//.test(url)));
      channel.port1.close();
    `
    const result = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--import',
      new URL('./offline-network-guard.mjs', import.meta.url).href, '--import', 'tsx', '--input-type=module', '-'],
    { input: script, encoding: 'utf8', timeout: 15000, cwd: new URL('../', import.meta.url) })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, ''); assert.equal(result.stderr, '')
  })
}
