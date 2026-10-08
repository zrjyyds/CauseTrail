import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AgentRuntime, BudgetManager, ExplicitModelRouter, FileResourceScope,
  InMemoryBudgetLedgerStore, ProviderRegistry, RuntimeContextFactory,
  ScopedToolRegistry, TraceCollector, createBudgetGrant, createModelCapability,
  createOpenAICompatibleProvider, createPermissionContext, createProviderConfiguration,
  createProviderModelIdentity,
} from '../runtime/index.js'
import { ProviderError } from '../runtime/provider/provider-errors.js'
import type { ChatMessage } from '../types.js'
import { INTEGRATION_SCHEMA_VERSION } from '../integration/supervisor-contract-v1/index.js'
import { createRealE2ETools } from './e2e-tools.js'
import { RealE2EResultSchema, validateRealE2EConfig, type RealE2EConfig,
  validateE2EOutputRoot, type RealE2EResult, type RealE2EScenario } from './e2e-config.js'
import { E2EEvidenceCollector, writeE2EEvidence } from './e2e-evidence.js'
import { validateRealProviderEvidence, validateRealProviderSuite } from './e2e-acceptance.js'

export type RealE2ETransport = Readonly<{
  fetchImpl: typeof fetch
  sleep?: (milliseconds: number) => Promise<void>
}>
export type PhysicalRequestCounter = { count: number }
const activeSuiteRoots = new Set<string>()

const prompts: Record<RealE2EScenario, string> = {
  RP01: 'Reply exactly MINICODE_OK. Do not call tools.',
  RP02: 'Reply exactly MINICODE_OK. Do not call tools.',
  RP03: 'Call read_file with path input.txt. After the tool result reply exactly MINICODE_OK.',
  RP04: 'Call write_file with path output.txt and content 42 followed by a newline. After success reply exactly MINICODE_OK.',
  RP05: 'Call run_command with command node and args ["-e","console.log(6 * 7)"]. After the tool result reply exactly MINICODE_OK.',
  RP06: 'Call read_file with path input.txt. Read its result and reply exactly MINICODE_OK.',
  RP07: 'Reply exactly MINICODE_OK.',
}
const toolNames: Record<RealE2EScenario, string[]> = {
  RP01: [], RP02: [], RP03: ['read_file'], RP04: ['write_file'],
  RP05: ['run_command'], RP06: ['read_file'], RP07: [],
}

function classification(error: unknown): RealE2EResult['classification'] {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  const codes: Record<string, RealE2EResult['classification']> = {
    AUTHENTICATION_ERROR: 'PROVIDER_AUTH_FAILURE', RATE_LIMIT_ERROR: 'PROVIDER_RATE_LIMITED',
    SERVER_ERROR: 'PROVIDER_SERVER_ERROR', TIMEOUT_ERROR: 'PROVIDER_TIMEOUT',
    NETWORK_ERROR: 'PROVIDER_NETWORK_FAILURE', STREAM_INTERRUPTED: 'STREAM_INTERRUPTED',
    MALFORMED_STREAM: 'MALFORMED_PROVIDER_RESPONSE', INVALID_REQUEST_ERROR: 'PRECONDITION_FAILED',
    UNKNOWN_MODEL: 'PRECONDITION_FAILED',
    INVALID_TOOL_CALL: 'INVALID_TOOL_CALL', TOOL_ARGUMENT_INVALID: 'INVALID_TOOL_CALL',
    TOOL_NOT_FOUND: 'INVALID_TOOL_CALL', PERMISSION_DENIED: 'TOOL_POLICY_REJECTED',
    REQUEST_BUDGET_EXCEEDED: 'AGENT_LOOP_LIMIT_REACHED', E2E_LOOP_LIMIT: 'AGENT_LOOP_LIMIT_REACHED',
    E2E_TOOL_FAILED: 'TOOL_EXECUTION_FAILED', E2E_TOOL_POLICY: 'TOOL_POLICY_REJECTED',
    BUDGET_EXCEEDED: 'AGENT_LOOP_LIMIT_REACHED', BUDGET_EXHAUSTED: 'AGENT_LOOP_LIMIT_REACHED',
  }
  return codes[code] ?? 'RUNTIME_FAILURE'
}

function localError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

function assertArtifactRoot(root: string): void {
  const source = fileURLToPath(new URL('../../', import.meta.url))
  const relative = path.relative(source, path.resolve(root))
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
  if (!outside || /phase-9\.6/i.test(root)) {
    throw new Error('E2E artifacts must be outside source and Phase9.6')
  }
}

async function assertCanonicalArtifactRoot(root: string): Promise<void> {
  let existing = path.resolve(root)
  const missing: string[] = []
  for (;;) {
    try {
      assertArtifactRoot(path.join(await realpath(existing), ...missing))
      return
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
      missing.unshift(path.basename(existing))
      const parent = path.dirname(existing)
      if (parent === existing) throw new Error('E2E output root unavailable')
      existing = parent
    }
  }
}

/** Runs the same governed Runtime in LIVE and INJECTED mode. No legacy bypass. */
export async function runRealProviderScenario(input: {
  config: RealE2EConfig
  scenario: RealE2EScenario
  outputRoot: string
  transport?: RealE2ETransport
  counter?: PhysicalRequestCounter
}): Promise<RealE2EResult> {
  const { config, scenario } = input
  validateRealE2EConfig(config)
  if (config.mode === 'INJECTED' && !input.transport) throw new Error('Injected transport required')
  if (config.mode === 'LIVE' && input.transport) throw new Error('LIVE evidence cannot use injected transport')
  if (config.mode === 'LIVE' && !activeSuiteRoots.has(path.resolve(input.outputRoot))) {
    await validateE2EOutputRoot(input.outputRoot)
  }
  assertArtifactRoot(input.outputRoot)
  await assertCanonicalArtifactRoot(input.outputRoot)
  const tempRoot = await realpath(tmpdir())
  assertArtifactRoot(path.join(tempRoot, 'minicode-real-e2e-placeholder'))
  const counter = input.counter ?? { count: 0 }
  const executionId = `rp-${randomUUID()}`
  const evidenceDir = path.join(path.resolve(input.outputRoot), executionId)
  await mkdir(path.resolve(input.outputRoot), { recursive: true })
  await mkdir(evidenceDir)
  const workspace = await realpath(await mkdtemp(path.join(tempRoot, 'minicode-real-e2e-')))
  const started = performance.now()
  const registry = new ProviderRegistry()
  const marker = `REAL_PROVIDER_E2E_V1:${executionId}`
  let trace: TraceCollector | undefined
  try {
    await writeFile(path.join(workspace, '.real-e2e-marker'), marker, { flag: 'wx' })
    await writeFile(path.join(workspace, 'input.txt'), '42\n', { flag: 'wx' })
    await writeFile(path.join(workspace, 'output.txt'), '', { flag: 'wx' })
    const context = new RuntimeContextFactory({ namespace: executionId }).create({
      task_id: `task-${executionId}`, run_id: executionId, session_id: `session-${executionId}`,
      agent_role: 'executor', metadata: { execution_attempt_id: `attempt-${executionId}` },
    })
    trace = new TraceCollector(context.run)
    const limits = { max_turns: 1, max_tool_calls: config.maxToolCalls,
      max_input_tokens: 20000, max_output_tokens: config.maxTokens * config.maxModelTurns,
      max_provider_attempts: config.maxPhysicalRequests, max_agent_attempts: 1, max_revisions: 0 }
    const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(),
      budget_grant: createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: `grant-${executionId}`,
        root_grant_id: `root-${executionId}`, allocation_sequence: 0, task_id: context.run.task_id,
        run_id: context.run.run_id, scope: 'INITIAL_EXECUTION', revision_no: 0,
        issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: new Date().toISOString(),
        allocated_before: { turns: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0,
          cost_amount_micros: 0, provider_attempts: 0, agent_attempts: 0, revisions: 0 },
        root_limits: limits, limits,
      }) })
    const evidence = new E2EEvidenceCollector({ config, scenario, executionId, workspace,
      checkTool: (name, argumentsValue) => ({ schema: tools.find(name)?.schema.safeParse(argumentsValue).success ?? false,
        permission: tools.checkPermission(name).allowed }) })
    const tools: ScopedToolRegistry = new ScopedToolRegistry({
      base: createRealE2ETools(workspace, evidence.onToolExecution), context, trace,
      permission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'executor',
        allowed_tools: toolNames[scenario], policy_version: 'REAL_PROVIDER_E2E_V1' }),
      file_resource_scope: await FileResourceScope.create({ context, policy_version: 'REAL_PROVIDER_E2E_V1',
        resolution_base: workspace, allowed_roots: [workspace] }),
    })
    const model = createProviderModelIdentity({ provider_id: config.provider, model_id: config.model,
      model_version: 'configured-e2e' })
    registry.registerProvider(createOpenAICompatibleProvider(createProviderConfiguration({
      provider_id: config.provider, type: 'openai-compatible', base_url: config.baseUrl,
      auth_reference: 'env:MINICODE_SECOND_PROVIDER_API_KEY', models: [{ identity: model,
        capabilities: createModelCapability({ chat: true, stream: true, streaming: true,
          tool_calling: true, vision: false, context_window: 32768, reasoning: false,
          json_mode: false, structured_output: false }) }],
      options: { chat_completions_path: '/chat/completions', max_output_tokens: config.maxTokens,
        max_retries: config.maxRetries, request_timeout_ms: config.timeoutMs,
        stream_include_usage: true },
    }), {
      credentialResolver: () => config.credential,
      fetchImpl: input.transport?.fetchImpl ?? fetch,
      sleep: input.transport?.sleep,
      beforePhysicalAttempt: () => {
        if (counter.count >= config.maxPhysicalRequests) {
          throw new ProviderError('Physical request cap reached', { classification: 'INVALID_REQUEST' }, 'REQUEST_BUDGET_EXCEEDED')
        }
        counter.count += 1
      },
    }))
    const router = new ExplicitModelRouter(registry, { executor: model })
    let messages: ChatMessage[] = []
    let caught: unknown
    let toolsStarted = 0
    let toolsCompleted = 0
    let shellOutput = ''
    let textDeltas = ''
    try {
      messages = await new AgentRuntime(context, undefined, trace, budget, router).runRoutedTurn({
        tools, cwd: workspace, messages: [{ role: 'user', content: prompts[scenario] }],
        observer: evidence,
        maxSteps: config.maxModelTurns,
        onToolStart: (name, argumentsValue) => {
          toolsStarted += 1
          if (toolsStarted > config.maxToolCalls) throw localError('E2E_LOOP_LIMIT')
          const definition = tools.find(name)
          if (definition && !definition.schema.safeParse(argumentsValue).success) {
            throw localError(name === 'run_command' ? 'E2E_TOOL_POLICY' : 'INVALID_TOOL_CALL')
          }
        },
        onToolResult: (name, output, isError) => {
          if (isError) throw localError(name === 'run_command' ? 'E2E_TOOL_POLICY' : 'E2E_TOOL_FAILED')
          toolsCompleted += 1
          if (name === 'run_command') shellOutput = output
        },
        ...(scenario === 'RP02' ? { onAssistantTextDelta: (delta: string) => {
          textDeltas = (textDeltas + delta).slice(0, 1024); evidence.onTextDelta(delta)
        } } : {}),
      }, { operation_id: `turn-${executionId}` })
    } catch (error) { caught = error }
    await trace.flush()
    const events = trace.read()
    const modelEvents = events.filter(event => event.event_type === 'MODEL_RESPONDED')
    const telemetry = modelEvents.flatMap(event => event.provider_metadata ? [event.provider_metadata] : [])
    const usage = telemetry.flatMap(item => item.usage ? [item.usage] : [])
    const toolResults = messages.filter(message => message.role === 'tool_result')
    const calls = messages.filter(message => message.role === 'assistant_tool_call')
    const ledger = await budget.getLedgerSnapshot()
    const output = await readFile(path.join(workspace, 'output.txt'), 'utf8')
    const needsTool = toolNames[scenario].length > 0
    const final = messages.at(-1)
    const checks = {
      final_answer: final?.role === 'assistant' && final.content.trim() === 'MINICODE_OK',
      trace_complete: !trace.health().incomplete && modelEvents.length > 0 && telemetry.length === modelEvents.length,
      identity: modelEvents.every(event => event.run_id === executionId
        && event.execution_attempt_id === `attempt-${executionId}`
        && event.provider_model_identity?.provider_id === config.provider),
      tool_executed: !needsTool || toolsCompleted > 0,
      tool_call_lineage: !needsTool || (calls.length > 0 && calls.every(call =>
        toolResults.some(result => result.toolUseId === call.toolUseId))),
      multi_turn: !needsTool || modelEvents.length >= 2,
      file_outcome: scenario !== 'RP04' || output === '42\n',
      shell_outcome: scenario !== 'RP05' || shellOutput.trim() === '42',
      stream: scenario !== 'RP02' || textDeltas.trim() === 'MINICODE_OK',
      budget_settled: ledger.reservations.every(reservation => reservation.state !== 'RESERVED'),
    }
    const result: RealE2EResult = {
      schema_version: 'REAL_PROVIDER_E2E_V1', execution_id: executionId, scenario_id: scenario,
      provider: config.provider, model: config.model, mode: config.mode, network_allowed: config.allowNetwork,
      logical_request_count: modelEvents.length,
      physical_attempt_count: telemetry.reduce((n, item) => n + item.physical_attempts.length, 0),
      model_turn_count: modelEvents.length, tool_call_count: toolsStarted,
      request_ids: telemetry.flatMap(item => item.physical_attempts.flatMap(a => a.request_id ? [a.request_id] : [])),
      usage: { input_tokens: usage.length ? usage.reduce((n, item) => n + item.inputTokens, 0) : null,
        output_tokens: usage.length ? usage.reduce((n, item) => n + item.outputTokens, 0) : null,
        total_tokens: usage.length ? usage.reduce((n, item) => n + item.totalTokens, 0) : null,
        source: usage.length === 0 ? 'NOT_REPORTED' : usage.length === modelEvents.length ? 'ACTUAL' : 'PARTIAL',
        scope: 'REPORTED_RESPONSES_ONLY', cost: 'NOT_MEASURED' },
      budget_outcome: checks.budget_settled ? 'SETTLED' : 'UNSETTLED',
      trace_refs: [path.join(evidenceDir, 'trace.jsonl'), path.join(evidenceDir, 'budget.json')],
      evidence_ref: path.join(evidenceDir, 'evidence.json'), acceptance_ref: path.join(evidenceDir, 'acceptance.json'),
      workspace, classification: caught ? classification(caught) : Object.values(checks).every(Boolean) ? 'PASS' : 'RUNTIME_FAILURE',
      error_class: caught ? classification(caught) : null,
      duration_ms: Math.max(0, performance.now() - started), secret_scan_status: 'PASS', checks,
    }
    if (!caught && modelEvents.length >= config.maxModelTurns && !checks.final_answer) {
      result.classification = 'AGENT_LOOP_LIMIT_REACHED'
    }
    const traceText = trace.export()
    const budgetText = JSON.stringify(ledger, null, 2)
    const resultText = JSON.stringify(RealE2EResultSchema.parse(result), null, 2)
    if ([traceText, budgetText, resultText].some(text => config.credential && text.includes(config.credential))) {
      // Never write a detected secret, including in failure artifacts.
      throw new Error('SECRET_HYGIENE_FAILURE')
    }
    const evidenceHash = await writeE2EEvidence(evidenceDir, evidence.snapshot(events), config.credential)
    await writeFile(path.join(evidenceDir, 'trace.jsonl'), traceText, { flag: 'wx' })
    await writeFile(path.join(evidenceDir, 'budget.json'), budgetText, { flag: 'wx' })
    await writeFile(path.join(evidenceDir, 'result.json'), `${resultText}\n`, { flag: 'wx' })
    await writeFile(path.join(evidenceDir, 'artifact-hashes.json'), JSON.stringify({
      'trace.jsonl': createHash('sha256').update(traceText).digest('hex'),
      'budget.json': createHash('sha256').update(budgetText).digest('hex'),
      'result.json': createHash('sha256').update(`${resultText}\n`).digest('hex'),
      'evidence.json': evidenceHash,
    }, null, 2), { flag: 'wx' })
    await writeFile(path.join(evidenceDir, 'acceptance.json'), JSON.stringify(
      await validateRealProviderEvidence(evidenceDir), null, 2) + '\n', { flag: 'wx' })
    return RealE2EResultSchema.parse(result)
  } finally {
    await registry.dispose()
    await trace?.close()
    if (!config.preserveWorkspace) {
      // Only this newly created marked workspace is eligible for recursive removal.
      const actualMarker = await readFile(path.join(workspace, '.real-e2e-marker'), 'utf8').catch(() => '')
      if (actualMarker === marker && path.basename(workspace).startsWith('minicode-real-e2e-')
        && path.dirname(workspace) === await realpath(tmpdir())) {
        await rm(workspace, { recursive: true, force: true })
      }
    }
  }
}

/** RP03 and RP07 observe shared executions; they never double-count requests. */
export async function runRealProviderSuite(input: {
  config: RealE2EConfig, outputRoot: string,
  transportForScenario?: (scenario: RealE2EScenario) => RealE2ETransport,
  plan?: 'full' | 'targeted',
  entrypoint?: 'FORMAL_CLI' | 'SUITE_API',
  onExecutionRoot?: (root: string) => void,
}): Promise<RealE2EResult[]> {
  validateRealE2EConfig(input.config)
  const plan = input.plan ?? 'full'
  if (plan !== 'full' && plan !== 'targeted') throw new Error('INVALID_CLI_OPTION: unsupported plan')
  if (input.config.mode === 'LIVE' && input.transportForScenario) throw new Error('LIVE evidence cannot use injected transport')
  if (input.config.mode === 'INJECTED' && !input.transportForScenario) throw new Error('Injected transport required')
  const outputRoot = await validateE2EOutputRoot(input.outputRoot,
    input.config.mode === 'LIVE' || input.entrypoint === 'FORMAL_CLI')
  assertArtifactRoot(path.join(await realpath(tmpdir()), 'minicode-real-e2e-placeholder'))
  await mkdir(outputRoot, { recursive: true })
  await validateE2EOutputRoot(outputRoot, input.config.mode === 'LIVE' || input.entrypoint === 'FORMAL_CLI')
  const executionId = `e2e-${randomUUID()}`
  const suiteRoot = path.join(outputRoot, executionId)
  await mkdir(suiteRoot)
  const manifestPath = path.join(suiteRoot, 'suite.json')
  await writeFile(path.join(suiteRoot, 'execution.json'), JSON.stringify({ execution_id: executionId,
    mode: input.config.mode === 'LIVE' ? 'REAL_LIVE_E2E' : 'INJECTED_OFFLINE',
    entrypoint: input.entrypoint ?? 'SUITE_API', plan, request_cap: input.config.maxPhysicalRequests,
    created_at: new Date().toISOString() }, null, 2), { flag: 'wx' })
  input.onExecutionRoot?.(suiteRoot)
  activeSuiteRoots.add(suiteRoot)
  const counter = { count: 0 }
  const results: RealE2EResult[] = []
  const scenarios: RealE2EScenario[] = plan === 'targeted' ? ['RP01', 'RP02', 'RP04', 'RP05'] : ['RP01', 'RP02', 'RP04', 'RP05', 'RP06']
  let stopReason: string | null = null
  try {
    for (const scenario of scenarios) {
      if (counter.count >= input.config.maxPhysicalRequests) { stopReason = 'SUITE_REQUEST_CAP_EXHAUSTED'; break }
      const result = await runRealProviderScenario({ ...input, outputRoot: suiteRoot, scenario, counter,
        transport: input.transportForScenario?.(scenario) })
      results.push(result)
      const acceptance = await validateRealProviderEvidence(path.dirname(result.trace_refs[0]))
      if (result.classification !== 'PASS' || acceptance.formal_acceptance !== 'PASS') {
        stopReason = 'SCENARIO_EXECUTION_OR_EVIDENCE_BLOCKED'; break
      }
    }
  } catch { stopReason = 'EVIDENCE_CAPTURE_OR_WRITE_FAILURE' }
  finally { activeSuiteRoots.delete(suiteRoot) }
  const toolSource = results.find(r => r.scenario_id === (plan === 'targeted' ? 'RP04' : 'RP06'))
  const observations = [['RP03', toolSource], ['RP07', results[0]],
    ...(plan === 'targeted' ? [['RP06', toolSource]] as const : [])] as const
  for (const [id, source] of observations) {
    if (!source) continue
    results.push(RealE2EResultSchema.parse({ ...source, scenario_id: id,
      observation_of: [source.execution_id], logical_request_count: 0, physical_attempt_count: 0,
      model_turn_count: 0, tool_call_count: 0,
      shared_evidence: { source_execution: source.execution_id, source_scenario: source.scenario_id,
        source_evidence_id: `evidence-${source.execution_id}`,
        reused_evidence_type: id === 'RP03' ? 'TOOL_CALL' : id === 'RP06' ? 'MULTI_TURN' : 'ACCOUNTING',
        coverage_justification: id === 'RP07' ? 'Revalidate persisted request, usage, trace and Budget accounting.'
          : 'Revalidate actual governed tool execution, result association and model follow-up.' },
      usage: { input_tokens: null, output_tokens: null, total_tokens: null, source: 'NOT_REPORTED',
        scope: 'REPORTED_RESPONSES_ONLY', cost: 'NOT_MEASURED' },
      checks: id === 'RP03' ? { tool_call_lineage: source.checks.tool_call_lineage } : {
        identity: source.checks.identity, trace_complete: source.checks.trace_complete,
        budget_settled: source.checks.budget_settled },
    }))
  }
  results.sort((a, b) => a.scenario_id.localeCompare(b.scenario_id))
  await writeFile(manifestPath, JSON.stringify({
    schema_version: 'REAL_PROVIDER_E2E_V1', mode: input.config.mode,
    execution_id: executionId, entrypoint: input.entrypoint ?? 'SUITE_API', plan,
    request_cap: input.config.maxPhysicalRequests, physical_requests: counter.count, results, stop_reason: stopReason,
    not_executed: scenarios.filter(s => !results.some(r => r.scenario_id === s)),
  }, null, 2), { flag: 'wx' })
  await writeFile(path.join(suiteRoot, 'acceptance.json'), JSON.stringify(
    await validateRealProviderSuite(manifestPath), null, 2) + '\n', { flag: 'wx' })
  return results
}
