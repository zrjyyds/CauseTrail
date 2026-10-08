import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { resolveRealE2EConfig, validateRealE2EConfig, RealE2EResultSchema } from '../src/real-agent/e2e-config.js'
import { runRealProviderScenario, runRealProviderSuite } from '../src/real-agent/e2e-runner.js'
import { createInjectedE2ETransport, injectedChatResponse } from '../src/real-agent/e2e-fixtures.js'
import { validateRealProviderSuite } from '../src/real-agent/e2e-acceptance.js'

async function temporary<T>(callback: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'minicode-rp-test-'))
  try { return await callback(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

describe('REAL_PROVIDER_E2E_V1 governed offline wiring', () => {
  it('runs RP01-RP07, executes real tools, follows tool IDs and persists trace/budget evidence', async () => {
    await temporary(async outputRoot => {
      const results = await runRealProviderSuite({ config: resolveRealE2EConfig(['--offline']), outputRoot,
        transportForScenario: createInjectedE2ETransport })
      assert.deepEqual(results.map(r => r.scenario_id), ['RP01','RP02','RP03','RP04','RP05','RP06','RP07'])
      assert.ok(results.every(r => r.classification === 'PASS'))
      assert.ok(results.every(r => RealE2EResultSchema.safeParse(r).success && !r.network_allowed))
      assert.equal(results.reduce((n, r) => n + r.physical_attempt_count, 0), 8)
      assert.equal(results[2].observation_of?.[0], results[5].execution_id)
      for (const result of results.filter(r => !r.observation_of)) {
        assert.ok(Object.values(result.checks).every(Boolean))
        assert.equal(result.usage.source, 'ACTUAL')
        await assert.rejects(stat(result.workspace), /ENOENT/)
        const trace = (await readFile(result.trace_refs[0], 'utf8')).trim().split('\n').map(s => JSON.parse(s))
        const modelEvents = trace.filter(e => e.event_type === 'MODEL_RESPONDED')
        assert.equal(modelEvents.length, result.model_turn_count)
        assert.equal(new Set(modelEvents.map(e => e.provider_metadata.logical_request_id)).size, modelEvents.length)
        for (const event of modelEvents) {
          assert.equal(event.provider_model_identity.provider_id, 'volcengine-ark')
          assert.equal(event.execution_attempt_id, `attempt-${result.execution_id}`)
          assert.ok(event.provider_metadata.physical_attempts[0].physical_attempt_id)
          assert.equal(event.provider_metadata.physical_attempts[0].attempt_number, 1)
          assert.ok(event.provider_metadata.request_id)
          assert.equal(event.provider_metadata.usage.totalTokens, 12)
        }
        const ledger = JSON.parse(await readFile(result.trace_refs[1], 'utf8'))
        assert.equal(ledger.consumed.provider_attempts, result.physical_attempt_count)
        assert.equal(ledger.consumed.tool_calls, result.tool_call_count)
        assert.ok(ledger.reservations.every((r: { state: string }) => r.state === 'COMMITTED'))
      }
      const suiteRoot = path.dirname(path.dirname(results[0].trace_refs[0]))
      const acceptance = await validateRealProviderSuite(path.join(suiteRoot, 'suite.json'))
      assert.equal(acceptance.formal_acceptance, 'PASS', JSON.stringify(acceptance))
      assert.equal(acceptance.mode, 'INJECTED_OFFLINE')
      const scan = async (dir: string) => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name)
          if (entry.isDirectory()) await scan(file)
          else assert.ok(!(await readFile(file, 'utf8')).includes('MINICODE_TEST_SECRET_SENTINEL'))
        }
      }
      await scan(outputRoot)
    })
  })

  for (const [label, argumentsValue] of [
    ['parent traversal', { path: '../source/file.txt', content: 'x' }],
    ['absolute path', { path: path.resolve('package.json'), content: 'x' }],
    ['credential file', { path: '.env', content: 'x' }],
    ['missing field', { path: 'output.txt' }],
  ] as const) it(`rejects file ${label} before tool execution`, async () => {
    await temporary(async outputRoot => {
      const result = await runRealProviderScenario({ config: resolveRealE2EConfig(['--offline']),
        scenario: 'RP04', outputRoot, transport: { fetchImpl: async () => injectedChatResponse({ name: 'write_file', arguments: JSON.stringify(argumentsValue) }) } })
      assert.equal(result.classification, 'INVALID_TOOL_CALL')
      const trace = await readFile(result.trace_refs[0], 'utf8')
      assert.ok(!trace.includes('TOOL_COMPLETED'))
    })
  })

  for (const command of ['taskkill', 'kill', 'shutdown', 'reg', 'netsh', 'curl', 'powershell', 'npm', 'node -e process.env']) {
    it(`rejects unsafe shell command ${command}`, async () => {
      await temporary(async outputRoot => {
        const result = await runRealProviderScenario({ config: resolveRealE2EConfig(['--offline']), scenario: 'RP05', outputRoot,
          transport: { fetchImpl: async () => injectedChatResponse({ name: 'run_command', arguments: JSON.stringify({ command, args: ['--version'] }) }) } })
        assert.equal(result.classification, 'TOOL_POLICY_REJECTED')
        assert.ok(!(await readFile(result.trace_refs[0], 'utf8')).includes('TOOL_COMPLETED'))
      })
    })
  }

  it('enforces a shared physical request cap before dispatch', async () => {
    await temporary(async outputRoot => {
      let dispatched = 0
      const config = { ...resolveRealE2EConfig(['--offline']), maxPhysicalRequests: 1 }
      const result = await runRealProviderScenario({ config, scenario: 'RP06', outputRoot,
        transport: { fetchImpl: async () => { dispatched++; return injectedChatResponse({ name: 'read_file', arguments: '{"path":"input.txt"}' }) } } })
      assert.equal(dispatched, 1)
      assert.equal(result.classification, 'AGENT_LOOP_LIMIT_REACHED')
      assert.equal(result.physical_attempt_count, 1)
    })
  })

  it('bounds tool calls even when the model emits a larger batch', async () => {
    await temporary(async outputRoot => {
      const base = await injectedChatResponse({ name: 'write_file', arguments: '{"path":"output.txt","content":"42\\n"}' }).json()
      base.choices[0].message.tool_calls.push({ ...base.choices[0].message.tool_calls[0], id: 'call-second' })
      const result = await runRealProviderScenario({ config: { ...resolveRealE2EConfig(['--offline']), maxToolCalls: 1 }, scenario: 'RP04', outputRoot,
        transport: { fetchImpl: async () => new Response(JSON.stringify(base)) } })
      assert.equal(result.classification, 'AGENT_LOOP_LIMIT_REACHED')
      const trace = (await readFile(result.trace_refs[0], 'utf8')).split('\n').filter(Boolean).map(s => JSON.parse(s))
      assert.equal(trace.filter(e => e.event_type === 'TOOL_COMPLETED').length, 1)
    })
  })

  it('bounds model turns with no hidden completion retry', async () => {
    await temporary(async outputRoot => {
      let dispatched = 0
      const result = await runRealProviderScenario({ config: { ...resolveRealE2EConfig(['--offline']), maxModelTurns: 1 }, scenario: 'RP06', outputRoot,
        transport: { fetchImpl: async () => { dispatched++; return injectedChatResponse({ name: 'read_file', arguments: '{"path":"input.txt"}' }) } } })
      assert.equal(dispatched, 1)
      assert.equal(result.classification, 'AGENT_LOOP_LIMIT_REACHED')
    })
  })
})

describe('Explicit live guards', () => {
  it('rejects source checkout as artifact root before writing anything', async () => {
    await assert.rejects(runRealProviderScenario({ config: resolveRealE2EConfig(['--offline']),
      scenario: 'RP01', outputRoot: path.resolve('forbidden-e2e-output'),
      transport: createInjectedE2ETransport('RP01') }), /outside source/)
    await assert.rejects(stat(path.resolve('forbidden-e2e-output')), /ENOENT/)
  })
  it('rejects a source-local TMP configuration before creating a workspace', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/run-real-provider-e2e.ts', '--offline'], {
      encoding: 'utf8', timeout: 15000,
      env: { ...process.env, TSX_DISABLE_CACHE: '1', TMP: process.cwd(), TEMP: process.cwd(), TMPDIR: process.cwd() },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /REAL_PROVIDER_E2E_FAILED/)
  })
  const env = { MINICODE_REAL_E2E: '1', MINICODE_SECOND_PROVIDER_API_KEY: 'fake-live-credential',
    MINICODE_SECOND_PROVIDER_MODEL: 'model', MINICODE_SECOND_PROVIDER_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3' }
  for (const missing of ['opt-in', 'network', 'provider', 'model', 'credential'] as const) {
    it(`denies live mode without ${missing}`, () => {
      const copy = { ...env }
      const args = ['--provider', 'volcengine-ark', '--allow-network']
      if (missing === 'opt-in') copy.MINICODE_REAL_E2E = ''
      if (missing === 'network') args.pop()
      if (missing === 'provider') args.splice(0, 2)
      if (missing === 'model') copy.MINICODE_SECOND_PROVIDER_MODEL = ''
      if (missing === 'credential') copy.MINICODE_SECOND_PROVIDER_API_KEY = ''
      assert.throws(() => resolveRealE2EConfig(args, copy), /LIVE_E2E_DISABLED/)
    })
  }
  it('only validates live configuration; performs no request', () => {
    const config = resolveRealE2EConfig(['--provider', 'volcengine-ark', '--allow-network'], env)
    assert.equal(config.mode, 'LIVE')
    assert.throws(() => validateRealE2EConfig({ ...config, maxPhysicalRequests: 11 }), /bound/)
    assert.throws(() => validateRealE2EConfig({ ...config, baseUrl: 'https://key@ark.cn-beijing.volces.com/api/v3' }), /endpoint/)
    assert.throws(() => validateRealE2EConfig({ ...config, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3?key=secret' }), /endpoint/)
  })
  it('default explicit command cannot access network or print credential', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/run-real-provider-e2e.ts'], {
      encoding: 'utf8', env: { ...process.env, ...env }, timeout: 15000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /LIVE_E2E_DISABLED/)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(env.MINICODE_SECOND_PROVIDER_API_KEY))
  })
})
