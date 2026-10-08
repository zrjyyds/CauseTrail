import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveRealE2EConfig } from '../src/real-agent/e2e-config.js'
import { runRealProviderSuite } from '../src/real-agent/e2e-runner.js'
import { createInjectedE2ETransport } from '../src/real-agent/e2e-fixtures.js'

try {
  const config = resolveRealE2EConfig(process.argv.slice(2))
  const outputRoot = path.resolve(fileURLToPath(new URL('../../outputs/phase-9.7-real-provider-e2e/runs', import.meta.url)))
  console.log(JSON.stringify({ provider: config.provider, model: config.model, base_url: config.baseUrl,
    mode: config.mode, network_allowed: config.allowNetwork,
    credential: config.credential ? 'PRESENT' : 'MISSING', request_cap: config.maxPhysicalRequests,
    turn_cap: config.maxModelTurns, tool_cap: config.maxToolCalls, max_tokens: config.maxTokens,
    tool_allowlist: ['read_file(input.txt/output.txt)', 'write_file(output.txt)', 'node -e console.log(6 * 7)'],
    workspace: 'unique fs.mkdtemp outside source, cleanup by marker', output_root: outputRoot }))
  const results = await runRealProviderSuite({ config, outputRoot,
    ...(config.mode === 'INJECTED' ? { transportForScenario: createInjectedE2ETransport } : {}) })
  for (const result of results) console.log(JSON.stringify({ scenario: result.scenario_id,
    classification: result.classification, mode: result.mode, physical_attempts: result.physical_attempt_count }))
  if (results.some(result => result.classification !== 'PASS')) process.exitCode = 1
} catch (error) {
  // Configuration errors contain no environment values or raw Provider payloads.
  const allowed = error instanceof Error && /^(LIVE_E2E_DISABLED|Invalid E2E|Injected E2E|SECRET_HYGIENE_FAILURE)/.test(error.message)
  console.error(allowed ? error.message : 'REAL_PROVIDER_E2E_FAILED: inspect safe evidence')
  process.exitCode = 1
}
