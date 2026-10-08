import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { REAL_E2E_OUTPUT_AREA, parseRealE2EOptions, resolveRealE2EConfig, validateE2EOutputRoot } from '../src/real-agent/e2e-config.js'
import { validateRealProviderSuite } from '../src/real-agent/e2e-acceptance.js'
import { runRealProviderSuite } from '../src/real-agent/e2e-runner.js'
import { createInjectedE2ETransport, injectedChatResponse } from '../src/real-agent/e2e-fixtures.js'

const sentinel = 'MINICODE_TEST_SECRET_SENTINEL'
const liveEnv = { MINICODE_REAL_E2E: '1', MINICODE_SECOND_PROVIDER_API_KEY: sentinel,
  MINICODE_SECOND_PROVIDER_MODEL: 'injected-model', MINICODE_SECOND_PROVIDER_BASE_URL: 'https://ark.cn-beijing.volces.com/api/v3' }
const liveArgs = ['--provider', 'volcengine-ark', '--model', 'injected-model', '--allow-network']
function cli(args: string[], overrides: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, ['--import', './test/offline-network-guard.mjs', '--import', 'tsx',
    'scripts/run-real-provider-e2e.ts', ...args], { encoding: 'utf8', timeout: 25000,
    env: { ...process.env, ...liveEnv, ...overrides } })
  assert.equal(result.error, undefined)
  assert.ok(!`${result.stdout}${result.stderr}`.includes(sentinel), 'Credential must never be printed')
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /DEFAULT_TEST_EXTERNAL_NETWORK|OFFLINE_NETWORK_GUARD_DENIED/)
  return result
}
async function controlled<T>(test: (root: string) => Promise<T>) {
  const parent = path.join(REAL_E2E_OUTPUT_AREA, 'targeted-repair-validation', 'cli-tests')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(path.join(parent, 'case-'))
  try { return await test(root) } finally { await rm(root, { recursive: true, force: true }) }
}

describe('Formal real-provider CLI: fail-closed offline contract', () => {
  it('recognizes only declared options and preserves existing offline configuration', () => {
    const parsed = parseRealE2EOptions(['--offline', '--provider', 'volcengine-ark', '--model', 'm',
      '--allow-network', '--output-root', 'root', '--plan', 'targeted', '--max-requests', '6', '--dry-run', '--preserve-workspace'])
    assert.equal(parsed.plan, 'targeted'); assert.equal(parsed.dryRun, true)
    assert.equal(parsed.values.get('--output-root'), 'root')
    assert.equal(resolveRealE2EConfig(['--offline', '--max-requests', '6']).maxPhysicalRequests, 6)
  })
  for (const args of [['--unknown'], ['--dry_run'], ['--model'], ['--model', '--offline'],
    ['--dry-run', '--dry-run'], ['--model', 'a', '--model', 'b'], ['--plan', 'invalid'], ['positional']]) {
    it(`rejects invalid option form ${args.join(' ')}`, () => {
      const result = cli([...liveArgs, ...args])
      assert.equal(result.status, 1)
      assert.match(result.stderr, /UNSUPPORTED_CLI_OPTION|INVALID_CLI_OPTION/)
      assert.equal(result.stdout, '')
    })
  }
  it('real dry-run with all live guards satisfied performs no calls, tools, writes or success records', async () => {
    await controlled(async root => {
      const target = path.join(root, 'not-created')
      const result = cli([...liveArgs, '--dry-run', '--output-root', target, '--plan', 'targeted'])
      assert.equal(result.status, 0, result.stderr)
      const plan = JSON.parse(result.stdout.trim())
      assert.equal(plan.dry_run, true); assert.equal(plan.execution_status, 'PLAN_ONLY')
      assert.equal(plan.request_cap, 10); assert.equal(plan.credential, 'PRESENT')
      assert.deepEqual(await readdir(root), [])
    })
  })
  for (const missing of ['opt-in', 'network', 'provider', 'model', 'credential'] as const) {
    it(`formal CLI denies missing ${missing} without external dispatch`, () => {
      const args = [...liveArgs]
      const env: NodeJS.ProcessEnv = {}
      if (missing === 'opt-in') env.MINICODE_REAL_E2E = ''
      if (missing === 'network') args.splice(args.indexOf('--allow-network'), 1)
      if (missing === 'provider') args.splice(args.indexOf('--provider'), 2)
      if (missing === 'model') { args.splice(args.indexOf('--model'), 2); env.MINICODE_SECOND_PROVIDER_MODEL = '' }
      if (missing === 'credential') env.MINICODE_SECOND_PROVIDER_API_KEY = ''
      const result = cli(args, env)
      assert.equal(result.status, 1); assert.match(result.stderr, /LIVE_E2E_DISABLED/)
      assert.equal(result.stdout, '')
    })
  }
  it('CLI rejects source, Phase9.6, outside area, relative and parent escape output paths', async () => {
    for (const output of [process.cwd(), path.resolve('../outputs/phase-9.6-reliability-evaluation'), tmpdir(),
      'relative', path.join(REAL_E2E_OUTPUT_AREA, 'runs') + '/../../escape']) {
      const result = cli(['--offline', '--dry-run', '--output-root', output])
      assert.equal(result.status, 1); assert.match(result.stderr, /E2E_OUTPUT_ROOT_INVALID/)
    }
  })
  it('rejects existing files, historical execution roots and their children', async () => {
    await controlled(async root => {
      const file = path.join(root, 'file')
      await writeFile(file, 'immutable')
      const historical = path.join(root, 'old')
      await mkdir(historical); await writeFile(path.join(historical, 'execution.json'), '{}')
      for (const output of [file, historical, path.join(historical, 'child'),
        path.join(REAL_E2E_OUTPUT_AREA, 'live-executions', 'live-ark-20261008T064044Z-31ef2d0c')]) {
        await assert.rejects(validateE2EOutputRoot(output), /E2E_OUTPUT_ROOT_INVALID/)
      }
      assert.equal(await readFile(file, 'utf8'), 'immutable')
    })
  })
  it('rejects a junction and descendants without following it for writes', async () => {
    await controlled(async root => {
      const link = path.join(root, 'link')
      await symlink(process.cwd(), link, 'junction')
      try {
        await assert.rejects(validateE2EOutputRoot(link), /E2E_OUTPUT_ROOT_INVALID/)
        await assert.rejects(validateE2EOutputRoot(path.join(link, 'child')), /E2E_OUTPUT_ROOT_INVALID/)
      } finally { await unlink(link) }
    })
  })
  it('official CLI targeted suite produces seven independent acceptances from six injected attempts', async () => {
    await controlled(async root => {
      const result = cli(['--offline', '--output-root', root, '--plan', 'targeted'])
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      const lines = result.stdout.trim().split('\n').map(line => JSON.parse(line))
      const suiteRoot = lines.find(line => line.execution_root).execution_root as string
      assert.equal(path.dirname(suiteRoot), root)
      const manifest = JSON.parse(await readFile(path.join(suiteRoot, 'suite.json'), 'utf8'))
      assert.equal(manifest.entrypoint, 'FORMAL_CLI'); assert.equal(manifest.plan, 'targeted')
      assert.equal(manifest.physical_requests, 6)
      assert.equal(manifest.results.find((r: {scenario_id: string}) => r.scenario_id === 'RP06').shared_evidence.source_scenario, 'RP04')
      const acceptance = await validateRealProviderSuite(path.join(suiteRoot, 'suite.json'))
      assert.equal(acceptance.formal_acceptance, 'PASS', JSON.stringify(acceptance))
      assert.equal(acceptance.mode, 'INJECTED_OFFLINE'); assert.equal(acceptance.scenarios.length, 7)
      assert.ok(acceptance.scenarios.every(r => r.evidence_level === 'INDEPENDENTLY_VERIFIABLE'))
      const old = await readFile(path.join(suiteRoot, 'suite.json'), 'utf8')
      assert.equal(cli(['--offline', '--output-root', suiteRoot]).status, 1)
      assert.equal(await readFile(path.join(suiteRoot, 'suite.json'), 'utf8'), old)
    })
  })
  it('CLI max-requests exhausts a shared suite budget and leaves later scenarios unexecuted', async () => {
    await controlled(async root => {
      const result = cli(['--offline', '--output-root', root, '--max-requests', '2'])
      assert.equal(result.status, 1)
      const suiteRoot = result.stdout.trim().split('\n').map(line => JSON.parse(line)).find(line => line.execution_root).execution_root
      const manifest = JSON.parse(await readFile(path.join(suiteRoot, 'suite.json'), 'utf8'))
      assert.equal(manifest.physical_requests, 2); assert.equal(manifest.request_cap, 2)
      assert.deepEqual(manifest.not_executed, ['RP04', 'RP05', 'RP06'])
      assert.equal((await validateRealProviderSuite(path.join(suiteRoot, 'suite.json'))).formal_acceptance, 'BLOCKED')
    })
  })
  it('Suite API counts retries and subsequent scenarios against the same cap', async () => {
    await controlled(async root => {
      let physical = 0
      let suiteRoot = ''
      await runRealProviderSuite({ config: { ...resolveRealE2EConfig(['--offline']), maxRetries: 1, maxPhysicalRequests: 3 },
        outputRoot: root, onExecutionRoot: value => { suiteRoot = value }, transportForScenario: scenario => {
          const base = createInjectedE2ETransport(scenario)
          return { sleep: async () => {}, fetchImpl: async (...args) => {
            physical++
            if (physical === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } })
            return scenario === 'RP01' ? injectedChatResponse() : base.fetchImpl(...args)
          } }
        } })
      assert.equal(physical, 3)
      const manifest = JSON.parse(await readFile(path.join(suiteRoot, 'suite.json'), 'utf8'))
      assert.equal(manifest.physical_requests, 3)
      assert.equal(manifest.results.find((r: { scenario_id: string }) => r.scenario_id === 'RP01').physical_attempt_count, 2)
      assert.deepEqual(manifest.not_executed, ['RP04', 'RP05', 'RP06'])
    })
  })
})
