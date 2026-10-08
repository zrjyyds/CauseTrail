import path from 'node:path'
import { resolveRealE2EConfig, parseRealE2EOptions, validateE2EOutputRoot, REAL_E2E_OUTPUT_AREA } from '../src/real-agent/e2e-config.js'
import { runRealProviderSuite } from '../src/real-agent/e2e-runner.js'
import { createInjectedE2ETransport } from '../src/real-agent/e2e-fixtures.js'
import { validateRealProviderSuite } from '../src/real-agent/e2e-acceptance.js'

try {
  const args = process.argv.slice(2)
  const options = parseRealE2EOptions(args)
  const config = resolveRealE2EConfig(args)
  const outputRoot = await validateE2EOutputRoot(options.values.get('--output-root')
    ?? path.join(REAL_E2E_OUTPUT_AREA, config.mode === 'LIVE' ? 'live-executions' : 'runs'))
  const display = JSON.stringify({ provider: config.provider, model: config.model, base_url: config.baseUrl,
    mode: config.mode, network_allowed: config.allowNetwork,
    credential: config.credential ? 'PRESENT' : 'MISSING', request_cap: config.maxPhysicalRequests,
    turn_cap: config.maxModelTurns, tool_cap: config.maxToolCalls, max_tokens: config.maxTokens,
    tool_allowlist: ['read_file(input.txt/output.txt)', 'write_file(output.txt)', 'node -e console.log(6 * 7)'],
    workspace: 'unique fs.mkdtemp outside source, cleanup by marker', output_root: outputRoot,
    plan: options.plan, dry_run: options.dryRun, execution_status: options.dryRun ? 'PLAN_ONLY' : 'READY_NOT_EXECUTED' })
  if (config.credential && display.includes(config.credential)) throw new Error('SECRET_HYGIENE_FAILURE')
  console.log(display)
  if (!options.dryRun) {
    let root = ''
    const results = await runRealProviderSuite({ config, outputRoot, plan: options.plan, entrypoint: 'FORMAL_CLI',
      onExecutionRoot: value => { root = value; console.log(JSON.stringify({ execution_root: root })) },
      ...(config.mode === 'INJECTED' ? { transportForScenario: createInjectedE2ETransport } : {}) })
    for (const result of results) console.log(JSON.stringify({ scenario: result.scenario_id,
      classification: result.classification, mode: result.mode, physical_attempts: result.physical_attempt_count }))
    const acceptance = await validateRealProviderSuite(path.join(root, 'suite.json'))
    console.log(JSON.stringify({ mode: acceptance.mode, formal_acceptance: acceptance.formal_acceptance,
      physical_requests: acceptance.physical_requests, acceptance: path.join(root, 'acceptance.json') }))
    if (results.some(result => result.classification !== 'PASS') || acceptance.formal_acceptance !== 'PASS') process.exitCode = 1
  }
} catch (error) {
  // Configuration errors contain no environment values or raw Provider payloads.
  const allowed = error instanceof Error && /^(LIVE_E2E_DISABLED|Invalid E2E|Injected E2E|SECRET_HYGIENE_FAILURE|UNSUPPORTED_CLI_OPTION|INVALID_CLI_OPTION|E2E_OUTPUT_ROOT_INVALID)/.test(error.message)
  console.error(allowed ? error.message : 'REAL_PROVIDER_E2E_FAILED: inspect safe evidence')
  process.exitCode = 1
}
