import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const { createContext, SourceTextModule, SyntheticModule } = vm

if (typeof SourceTextModule !== 'function') {
  test('CLI source in a capability-isolated VM (32 offline cases)', () => {
    const windows = process.platform === 'win32'
    const environment: Record<string, string> = { TSX_DISABLE_CACHE: '1',
      PATH: dirname(process.execPath) + (windows ? ';C:\\Windows\\System32;C:\\Windows' : ':/usr/bin:/bin') }
    if (windows) Object.assign(environment, { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe', TEMP: process.env.TEMP ?? 'C:\\Windows\\Temp',
      TMP: process.env.TEMP ?? 'C:\\Windows\\Temp' })
    const child = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '--import', 'tsx',
      '--test', fileURLToPath(import.meta.url)], { env: environment, encoding: 'utf8', timeout: 30000 })
    assert.equal(child.status, 0, child.stdout + child.stderr)
    assert.match(child.stdout, /# pass 32\b/)
  })
} else {

const sourceURL = new URL('../src/multi-agent/live-a-production-cli.ts', import.meta.url)
const source = readFileSync(sourceURL, 'utf8')
const path = fileURLToPath(sourceURL)
const secret = 'OFFLINE_FAKE_TOKEN_DO_NOT_PRINT'

// Closed module graph: no real process, core, entropy, terminal, credentials or network.
async function load(args: string[], options: { imported?: boolean; value?: unknown; throws?: boolean; writeThrows?: boolean } = {}) {
  let calls = 0, loads = 0, denied = 0
  const modes: string[] = [], output: string[] = []
  const deny = () => { denied++; throw Error('CAPABILITY_FORBIDDEN') }
  const fakeProcess = {
    argv: ['node', options.imported ? resolve('test/other-entry.ts') : path, ...args],
    exitCode: undefined as number | undefined,
    get env() { return deny() }, get stdin() { return deny() },
    stdout: { once(event: string, _listener: () => void) { assert.equal(event, 'error') },
      write(text: string) { if (options.writeThrows) throw Error(secret); output.push(text); return true } },
  }
  const start = async (mode: string) => {
    calls++; modes.push(mode)
    if (options.throws) throw Object.assign(Error(`https://user:${secret}@offline.invalid/`), { cause: secret, stack: secret })
    return Object.hasOwn(options, 'value') ? options.value : { status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' }
  }
  const context = createContext({ fetch: deny, crypto: { randomUUID: deny, getRandomValues: deny }, console: { log: deny, error: deny } })
  const synthetic = (exports: Record<string, unknown>) => new SyntheticModule(Object.keys(exports), function () {
    for (const [key, value] of Object.entries(exports)) this.setExport(key, value)
  }, { context })
  const module = new SourceTextModule(ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText, {
    context, initializeImportMeta: meta => { meta.url = sourceURL.href },
    importModuleDynamically: async specifier => {
      assert.equal(specifier, './live-a-production-entry.js')
      loads++
      const dependency = synthetic({ startLiveAProduction: start })
      await dependency.link(() => { throw Error('NO_TRANSITIVE_IMPORTS') })
      await dependency.evaluate()
      return dependency
    },
  })
  await module.link(specifier => {
    if (specifier === 'node:process') return synthetic({ default: fakeProcess })
    if (specifier === 'node:path') return synthetic({ resolve })
    if (specifier === 'node:url') return synthetic({ fileURLToPath })
    throw Error('UNEXPECTED_STATIC_IMPORT')
  })
  await module.evaluate()
  assert.equal(denied, 0)
  return { calls, loads, modes, output, exitCode: fakeProcess.exitCode }
}

function result(status = 'COMPLETED', native = true, physical = 1) {
  return {
    status, code: status === 'COMPLETED' ? 'LIVE_A_PROTOCOL_AND_PLAN_ACCEPTED' : 'LIVE_A_FAILED',
    observation: { authorization: { state: native ? 'CONSUMED' : 'CANCELLED', consumed: native },
      transport: { controlledCalls: native ? 1 : 0, nativeFetchInvoked: native },
      run: { license: { state: native ? 'CONSUMED' : 'REVOKED' } } },
    result: { planningValidated: status === 'COMPLETED', observation: { physicalSends: physical,
      transport: { responseBody: status === 'COMPLETED' ? 'SUCCEEDED' : 'FAILED',
        underlyingFetch: native ? 'FULFILLED' : 'NOT_CALLED', remote: 'REMOTE_COMPLETION_UNKNOWN' },
      accounting: 'BUDGET_SETTLEMENT_COMPLETED' } },
  }
}

for (const args of [[], ['LIVE_A_ONE_SHO'], ['PREFLIGHT_ONLY'], ['LIVE_A_ONE_SHOT', 'extra'],
  ['--help'], ['--mode', 'LIVE_A_ONE_SHOT'], ['LIVE_A_ONE_SHOT', '--skip-consent'], ['live_a_one_shot']]) {
  test(`CLI rejects ${JSON.stringify(args)} before loading production`, async () => {
    const seen = await load(args)
    assert.equal(seen.calls, 0); assert.equal(seen.loads, 0)
    assert.equal(seen.exitCode, 64)
    assert.equal(JSON.parse(seen.output[0]).classification, args.length ? 'CLI_ARGUMENT_REJECTED' : 'CLI_USAGE')
  })
}

test('ordinary import with a valid mode is inert', async () => {
  const seen = await load(['LIVE_A_ONE_SHOT'], { imported: true })
  assert.equal(seen.loads, 0); assert.equal(seen.calls, 0)
  assert.equal(seen.output.length, 0); assert.equal(seen.exitCode, undefined)
})

test('explicit foreground mode calls only the synthetic production export once', async () => {
  const seen = await load(['LIVE_A_ONE_SHOT'], { value: result() })
  assert.equal(seen.loads, 1); assert.equal(seen.calls, 1)
  assert.deepEqual(seen.modes, ['LIVE_A_ONE_SHOT'])
  assert.equal(seen.exitCode, 0)
  assert.equal(JSON.parse(seen.output[0]).remote, 'REMOTE_COMPLETION_UNKNOWN')
})

test('whitelist excludes secrets, unknown codes, arbitrary nested strings and toJSON', async () => {
  const value = Object.assign(result(), { code: secret, apiKey: secret, authorization: `Bearer ${secret}`,
    toJSON() { throw Error('WHOLE_RESULT_SERIALIZED') } })
  Object.assign(value.observation.authorization, { state: secret })
  Object.assign(value.result.observation.transport, { responseBody: secret, remote: secret })
  Object.defineProperty(value, 'privateData', { get() { throw Error('PRIVATE_FIELD_READ') } })
  const seen = await load(['LIVE_A_ONE_SHOT'], { value })
  const safe = JSON.parse(seen.output[0])
  assert.equal(safe.code, 'NOT_OBSERVED'); assert.equal(safe.consentState, 'NOT_OBSERVED')
  assert.equal(safe.responseBody, 'NOT_OBSERVED'); assert.equal(safe.remote, 'NOT_OBSERVED')
  assert.ok(!seen.output.join('').includes(secret))
  assert.deepEqual(Object.keys(safe).sort(), ['exitCode', 'classification', 'status', 'code', 'consentState',
    'approvalConsumed', 'licenseState', 'controlledCalls', 'nativeFetchInvoked', 'physicalSends', 'planningValidated',
    'responseBody', 'underlyingFetch', 'remote', 'accounting', 'failureStage', 'failureCause', 'httpStatus', 'planParseCause'].sort())
})

test('exception is fixed, sanitized and never retried', async () => {
  const seen = await load(['LIVE_A_ONE_SHOT'], { throws: true })
  assert.equal(seen.calls, 1); assert.equal(seen.loads, 1); assert.equal(seen.exitCode, 1)
  assert.deepEqual(JSON.parse(seen.output[0]), { exitCode: 1, classification: 'CLI_EXCEPTION',
    code: 'CLI_EXECUTION_FAILED', remote: 'UNKNOWN', nativeFetchInvoked: 'NOT_OBSERVED' })
  assert.ok(!seen.output.join('').includes(secret))
})

for (const [name, value, exitCode] of [
  ['success', result(), 0], ['observed pre-fetch cancellation', result('BLOCKED', false, 0), 2],
  ['failure after fetch', result('FAILED'), 1], ['blocked after fetch', result('BLOCKED'), 1],
  ['bare blocked with missing observation', { status: 'BLOCKED', code: 'LIVE_A_PRODUCTION_BLOCKED' }, 1],
  ['malformed result', null, 1], ['inconsistent success', { status: 'COMPLETED' }, 1],
] as const) test(`exit policy: ${name}`, async () => {
  const seen = await load(['LIVE_A_ONE_SHOT'], { value })
  assert.equal(seen.calls, 1); assert.equal(seen.exitCode, exitCode)
})

test('output failure causes neither retry nor raw error output', async () => {
  const seen = await load(['LIVE_A_ONE_SHOT'], { value: result(), writeThrows: true })
  assert.equal(seen.calls, 1); assert.equal(seen.output.length, 0); assert.equal(seen.exitCode, 1)
})

test('package script is local tsx; PowerShell only passes an exact positional mode', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts['live-a:production'], 'tsx src/multi-agent/live-a-production-cli.ts')
  assert.equal(pkg.scripts.dev, 'tsx src/index.ts')
  assert.equal(Object.keys(pkg.scripts).filter(key => /^(pre|post)live-a:production$/.test(key)).length, 0)
  assert.ok(!source.includes('process.env'))
  assert.ok(!source.includes('setRawMode'))
})

test('audited fixed transport, processing, HTTP, body and plan codes survive the whitelist', async () => {
  for (const code of ['LIVE_A_TRANSPORT_FAILED', 'LIVE_A_PROCESSING_FAILED', 'PROVIDER_HTTP_FAILURE',
    'RAW_RESPONSE_TOO_LARGE', 'RAW_RESPONSE_READ_FAILED', 'RAW_USAGE_INVALID_OR_PARTIAL', 'INVALID_PLAN_ENVELOPE']) {
    const value = Object.assign(result('FAILED'), { code })
    const seen = await load(['LIVE_A_ONE_SHOT'], { value })
    assert.equal(JSON.parse(seen.output[0]).code, code)
    assert.equal(seen.calls, 1)
  }
})

test('diagnostics permit only fixed scalars and never serialize nested private data', async () => {
  const value = result('FAILED')
  Object.assign(value.result.observation, { failure: { stage: secret, cause: secret,
    message: secret, stack: secret, headers: { authorization: secret }, prompt: secret, responseBody: secret,
    toJSON() { throw Error('PRIVATE_DIAGNOSTIC_SERIALIZED') } } })
  const seen = await load(['LIVE_A_ONE_SHOT'], { value })
  const safe = JSON.parse(seen.output[0])
  assert.equal(safe.failureStage, 'NOT_OBSERVED'); assert.equal(safe.failureCause, 'NOT_OBSERVED')
  assert.ok(!seen.output.join('').includes(secret))
})

test('HTTP status accepts only integer numbers without coercing or serializing objects', async () => {
  const hostile = { toJSON() { assert.fail('toJSON forbidden') }, valueOf() { assert.fail('coercion forbidden') }, toString() { assert.fail('conversion forbidden') } }
  for (const status of [undefined, null, '401', hostile, NaN, Infinity, 401.5, 99, 600, 0, 100, 599, 401]) {
    const value = result('FAILED')
    Object.assign(value.result.observation.transport, { httpStatus: status })
    const seen = await load(['LIVE_A_ONE_SHOT'], { value })
    assert.equal(JSON.parse(seen.output[0]).httpStatus,
      typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null)
    assert.equal(seen.calls, 1)
  }
})


test('plan parsing cause accepts only fixed primitive strings without coercion or serialization', async () => {
  const hostile = { toJSON() { assert.fail('toJSON forbidden') }, valueOf() { assert.fail('coercion forbidden') }, toString() { assert.fail('conversion forbidden') }, message: secret, stack: secret, cause: secret }
  for (const cause of ['MODEL_JSON_INVALID', 'ENVELOPE_SCHEMA_INVALID', 'TASKPLAN_PARSE_INVALID', 'UNKNOWN',
    undefined, null, secret, 'MODEL_JSON_INVALID_suffix', new String('MODEL_JSON_INVALID'), hostile, ['MODEL_JSON_INVALID'], 1]) {
    const value = Object.assign(result('FAILED'), { code: 'INVALID_PLAN_ENVELOPE' })
    Object.assign(value.result.observation, { planParseCause: cause })
    const seen = await load(['LIVE_A_ONE_SHOT'], { value }), safe = JSON.parse(seen.output[0])
    assert.equal(safe.planParseCause, typeof cause === 'string' && ['MODEL_JSON_INVALID', 'ENVELOPE_SCHEMA_INVALID', 'TASKPLAN_PARSE_INVALID', 'UNKNOWN'].includes(cause) ? cause : 'NOT_OBSERVED')
    assert.ok(!seen.output.join('').includes(secret)); assert.equal(seen.calls, 1)
  }
})

test('P2 isolation: throwing parse diagnostic getter preserves the trusted summary', async () => {
  const value = result('FAILED')
  Object.assign(value, { code: 'INVALID_PLAN_ENVELOPE' })
  Object.assign(value.result.observation.transport, { httpStatus: 200 })
  Object.assign(value.result.observation, { failure: { stage: 'SUPERVISOR_PLAN', cause: 'UNKNOWN' } })
  const expected = JSON.parse((await load(['LIVE_A_ONE_SHOT'], { value })).output[0])
  let reads = 0
  Object.defineProperty(value.result.observation, 'planParseCause', { get() { reads++; throw Object.assign(Error(secret), { stack: secret, cause: secret }) } })
  const seen = await load(['LIVE_A_ONE_SHOT'], { value })
  assert.deepEqual(JSON.parse(seen.output[0]), expected)
  assert.equal(expected.code, 'INVALID_PLAN_ENVELOPE'); assert.equal(expected.status, 'FAILED')
  assert.equal(expected.httpStatus, 200); assert.equal(expected.failureStage, 'SUPERVISOR_PLAN')
  assert.equal(expected.planParseCause, 'NOT_OBSERVED'); assert.equal(reads, 1)
  assert.ok(!seen.output.join('').includes(secret)); assert.equal(seen.calls, 1)
})

for (const kind of ['proxy', 'toString', 'valueOf', 'toJSON', 'side-effect'] as const) test('P2 isolation: CLI ' + kind, async () => {
  const value = result('FAILED')
  Object.assign(value, { code: 'INVALID_PLAN_ENVELOPE' })
  Object.assign(value.result.observation.transport, { httpStatus: 200 })
  Object.assign(value.result.observation, { failure: { stage: 'SUPERVISOR_PLAN', cause: 'UNKNOWN' } })
  const expected = JSON.parse((await load(['LIVE_A_ONE_SHOT'], { value })).output[0])
  let reads = 0, conversions = 0, subsequentReads = 0
  if (kind === 'proxy') value.result.observation = new Proxy(value.result.observation, { get(target, key, receiver) {
    if (key === 'planParseCause') { reads++; throw Error(secret) }
    return Reflect.get(target, key, receiver)
  } })
  else if (kind === 'side-effect') Object.defineProperty(value.result.observation, 'planParseCause', { get() {
    reads++
    for (const key of ['transport', 'failure']) Object.defineProperty(value.result.observation, key, { get() { subsequentReads++; throw Error(secret) } })
    Object.defineProperty(value, 'code', { get() { subsequentReads++; throw Error(secret) } })
    return 'MODEL_JSON_INVALID'
  } })
  else Object.assign(value.result.observation, { planParseCause: { [kind]() { conversions++; throw Error(secret) } } })
  const seen = await load(['LIVE_A_ONE_SHOT'], { value }), safe = JSON.parse(seen.output[0])
  assert.deepEqual(safe, { ...expected, planParseCause: kind === 'side-effect' ? 'MODEL_JSON_INVALID' : 'NOT_OBSERVED' })
  assert.equal(reads, ['proxy', 'side-effect'].includes(kind) ? 1 : 0)
  assert.equal(conversions, 0); assert.equal(subsequentReads, 0); assert.equal(seen.calls, 1)
  assert.ok(!seen.output.join('').includes(secret))
})

test('P2 isolation: authoritative getter failure still uses the CLI safety fallback', async () => {
  const value = result('FAILED')
  let diagnosticReads = 0
  Object.defineProperty(value.result.observation, 'planParseCause', { get() { diagnosticReads++; return 'UNKNOWN' } })
  Object.defineProperty(value, 'code', { get() { throw Error(secret) } })
  const seen = await load(['LIVE_A_ONE_SHOT'], { value })
  assert.equal(JSON.parse(seen.output[0]).classification, 'CLI_EXCEPTION')
  assert.equal(diagnosticReads, 0); assert.equal(seen.calls, 1); assert.ok(!seen.output.join('').includes(secret))
})

}
