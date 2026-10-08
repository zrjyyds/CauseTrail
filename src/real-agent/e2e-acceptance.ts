import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { RuntimeEventSchema, type RuntimeEvent } from '../runtime/trace/runtime-event.js'
import { parseBudgetLedgerSnapshot } from '../runtime/budget/budget-ledger-store.js'
import { REAL_E2E_SCENARIOS, RealE2EResultSchema, type RealE2EResult } from './e2e-config.js'
import { RealE2EEvidenceSchema, evidenceHash, safeE2EValue, type RealE2EEvidence, type SafeE2EValue } from './e2e-evidence.js'

export type EvidenceLevel = 'INDEPENDENTLY_VERIFIABLE' | 'PARTIALLY_VERIFIABLE' | 'RUNNER_ASSERTION_ONLY' | 'NOT_VERIFIABLE'
export type ScenarioAcceptance = {
  scenario_id: string
  runner_status: string
  evidence_level: EvidenceLevel
  independent_verification: 'PASS' | 'FAIL' | 'UNVERIFIABLE'
  formal_acceptance: 'PASS' | 'BLOCKED'
  reason: string[]
  evidence_refs: string[]
}

async function safeRead(directory: string, name: string): Promise<string> {
  if (path.basename(name) !== name) throw new Error('EVIDENCE_PATH_INVALID')
  const root = await realpath(directory)
  if (path.relative(path.resolve(directory), root) !== '') throw new Error('EVIDENCE_LINK_REJECTED')
  const file = path.join(root, name)
  const info = await lstat(file)
  if (info.isSymbolicLink() || !info.isFile() || info.size > 1024 * 1024 || info.nlink !== 1) throw new Error('EVIDENCE_FILE_INVALID')
  return readFile(file, 'utf8')
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const retained = (value: SafeE2EValue | null): boolean => Boolean(value && value.status === 'RETAINED'
  && value.text !== null && value.sha256 === evidenceHash(value.text)
  && safeE2EValue(value.text).status === 'RETAINED')

function auditAccounting(result: RealE2EResult, events: RuntimeEvent[], ledger: ReturnType<typeof parseBudgetLedgerSnapshot>): string[] {
  const issues: string[] = []
  const require = (ok: boolean, reason: string) => { if (!ok) issues.push(reason) }
  require(events.length > 0 && new Set(events.map(e => e.event_id)).size === events.length
    && events.every((e, i) => e.sequence === i + 1 && e.run_id === result.execution_id), 'TRACE_IDENTITY_OR_ORDER')
  const responses = events.filter(e => e.event_type === 'MODEL_RESPONDED')
  const requested = events.filter(e => e.event_type === 'MODEL_REQUESTED')
  require(responses.length > 0 && responses.length === result.logical_request_count
    && responses.length === result.model_turn_count && requested.length === responses.length, 'LOGICAL_REQUEST_COUNT')
  const telemetry = responses.flatMap(e => e.provider_metadata ? [e.provider_metadata] : [])
  require(telemetry.length === responses.length && new Set(telemetry.map(t => t.logical_request_id)).size === telemetry.length,
    'LOGICAL_REQUEST_IDENTITY')
  const attempts = telemetry.flatMap(t => t.physical_attempts)
  require(attempts.length === result.physical_attempt_count && attempts.length <= 10
    && new Set(attempts.map(a => a.physical_attempt_id)).size === attempts.length, 'PHYSICAL_ATTEMPT_COUNT')
  require(telemetry.every(t => t.physical_attempts.length > 0 && t.physical_attempts.every((a, i) =>
    a.attempt_number === i + 1 && Boolean(a.completed_at) && Date.parse(a.completed_at!) >= Date.parse(a.started_at))
    && t.physical_attempts.at(-1)?.outcome === 'SUCCEEDED'
    && t.request_id === t.physical_attempts.at(-1)?.request_id), 'PHYSICAL_ATTEMPT_CORRELATION')
  require(same(result.request_ids, attempts.flatMap(a => a.request_id ? [a.request_id] : [])), 'REQUEST_ID_MISMATCH')
  const usage = telemetry.flatMap(t => t.usage ? [t.usage] : [])
  require(result.usage.source === (usage.length === 0 ? 'NOT_REPORTED' : usage.length === telemetry.length ? 'ACTUAL' : 'PARTIAL')
    && result.usage.input_tokens === (usage.length ? usage.reduce((n, u) => n + u.inputTokens, 0) : null)
    && result.usage.output_tokens === (usage.length ? usage.reduce((n, u) => n + u.outputTokens, 0) : null)
    && result.usage.total_tokens === (usage.length ? usage.reduce((n, u) => n + u.totalTokens, 0) : null), 'USAGE_CORRELATION')
  require(responses.every(e => e.status === 'SUCCEEDED' && e.execution_attempt_id === `attempt-${result.execution_id}`
    && e.agent_role === 'executor'
    && e.provider_model_identity?.provider_id === result.provider && e.provider_model_identity.model_id === result.model),
  'PROVIDER_INVOCATION_IDENTITY')
  const tools = events.filter(e => e.event_type === 'TOOL_CALLED')
  const completed = events.filter(e => e.event_type === 'TOOL_COMPLETED')
  require(tools.length === result.tool_call_count && tools.length === completed.length
    && tools.every(t => completed.some(c => c.tool_call_id === t.tool_call_id && c.tool_name === t.tool_name
      && c.sequence > t.sequence && c.status === 'SUCCEEDED')), 'TOOL_TRACE_CORRELATION')
  require(ledger.run_id === result.execution_id && ledger.reservations.every(r => r.state === 'COMMITTED')
    && Object.values(ledger.reserved).every(value => value === 0)
    && ledger.consumed.provider_attempts === attempts.length && ledger.consumed.tool_calls === tools.length,
  'BUDGET_SETTLEMENT')
  const modelReservations = ledger.reservations.filter(r => r.operation.kind === 'MODEL_REQUEST')
  const toolReservations = ledger.reservations.filter(r => r.operation.kind === 'TOOL_CALL')
  require(modelReservations.length === responses.length && toolReservations.length === tools.length, 'BUDGET_RESERVATION_COUNT')
  for (const reservation of ledger.reservations) {
    const reserve = events.filter(e => e.budget_metadata?.reservation_id === reservation.reservation_id
      && e.budget_metadata.action === 'RESERVED')
    const commit = events.filter(e => e.budget_metadata?.reservation_id === reservation.reservation_id
      && e.budget_metadata.action === 'COMMITTED')
    require(reserve.length === 1 && commit.length === 1 && reserve[0].sequence < commit[0].sequence
      && commit[0].budget_metadata?.operation_id === reservation.operation.operation_id
      && same(commit[0].budget_metadata.delta, reservation.actual), 'BUDGET_TRACE_LINK')
  }
  for (let i = 0; i < responses.length; i++) {
    const request = requested[i], response = responses[i]
    const reservations = events.filter(e => e.budget_metadata?.action === 'RESERVED'
      && e.sequence > request.sequence && e.sequence < response.sequence)
    require(reservations.length === 1 && modelReservations.some(r => r.reservation_id === reservations[0].budget_metadata?.reservation_id),
      'MODEL_BUDGET_LINK')
    const reservation = modelReservations.find(r => r.reservation_id === reservations[0]?.budget_metadata?.reservation_id)
    const usage = response.provider_metadata?.usage
    require(Boolean(reservation) && reservation?.actual?.provider_attempts === response.provider_metadata?.physical_attempts.length,
      'MODEL_BUDGET_ATTEMPTS')
    if (usage) require(reservation?.accounting_quality === 'ACTUAL' && reservation.actual?.input_tokens === usage.inputTokens
      && reservation.actual.output_tokens === usage.outputTokens, 'MODEL_BUDGET_USAGE')
  }
  return [...new Set(issues)]
}

function auditReceipt(receipt: RealE2EEvidence, result: RealE2EResult, events: RuntimeEvent[], criterion: string): string[] {
  const issues: string[] = []
  const require = (ok: boolean, reason: string) => { if (!ok) issues.push(reason) }
  require(receipt.execution_id === result.execution_id && receipt.scenario_id === result.scenario_id
    && receipt.evidence_id === `evidence-${result.execution_id}` && receipt.provider === result.provider
    && receipt.model === result.model && receipt.workspace === result.workspace, 'EVIDENCE_IDENTITY_MISMATCH')
  require(receipt.capture_failures === 0 && receipt.verification_result === 'CAPTURED'
    && receipt.sanitization_status === 'PASS', 'CAPTURE_INCOMPLETE_OR_REDACTED')
  require(same(receipt.source_event_refs, events.map(e => ({ event_id: e.event_id, sequence: e.sequence, event_type: e.event_type }))),
    'TRACE_REFERENCE_INVALID')
  const models = receipt.actual_observation.models
  const tools = receipt.actual_observation.tools
  const responses = events.filter(e => e.event_type === 'MODEL_RESPONDED')
  require(models.length === responses.length && models.length > 0, 'MODEL_RECEIPT_COUNT')
  models.forEach((model, i) => {
    const telemetry = responses[i]?.provider_metadata
    require(model.request_order < model.response_order && (i === 0 || models[i - 1].response_order < model.request_order), 'MODEL_ORDER')
    require(Boolean(telemetry) && model.logical_request_ref === telemetry?.logical_request_id
      && same(model.physical_attempt_refs, telemetry?.physical_attempts.map(a => a.physical_attempt_id))
      && same(model.request_ids, telemetry?.physical_attempts.flatMap(a => a.request_id ? [a.request_id] : []))
      && model.finish_reason === (telemetry?.finish_reason ?? null)
      && model.tool_calls.length === (telemetry?.tool_call_count ?? 0), 'RESPONSE_REQUEST_LINK')
    require(model.response_type === 'assistant' ? retained(model.text) : model.text === null && model.tool_calls.length > 0,
      'MODEL_CONTENT_MISSING')
  })
  const final = models.at(-1)
  require(final?.response_type === 'assistant' && retained(final.text) && final.text?.text?.trim() === 'MINICODE_OK'
    && final.finish_reason === 'stop', 'FINAL_COMPLETION_MISMATCH')
  const calls = models.flatMap(m => m.tool_calls)
  require(calls.length === tools.length && tools.length === result.tool_call_count
    && new Set(calls.map(c => c.tool_call_ref)).size === calls.length, 'TOOL_RECEIPT_COUNT')
  for (const tool of tools) {
    const model = models.find(m => m.tool_calls.some(c => same(c, {
      tool_call_ref: tool.tool_call_ref, tool_name: tool.tool_name,
      arguments: tool.arguments, argument_sha256: tool.argument_sha256,
    })))
    const start = events.find(e => e.event_type === 'TOOL_CALLED' && e.tool_call_id === tool.tool_call_ref && e.tool_name === tool.tool_name)
    const end = events.find(e => e.event_type === 'TOOL_COMPLETED' && e.tool_call_id === tool.tool_call_ref && e.tool_name === tool.tool_name)
    require(Boolean(model && start && end) && start!.agent_role === 'executor' && end!.agent_role === 'executor'
      && end!.status === 'SUCCEEDED' && start!.sequence < end!.sequence, 'TOOL_CALL_ID_MISMATCH')
    require(tool.arguments !== null && tool.argument_sha256 === evidenceHash(JSON.stringify(tool.arguments))
      && tool.schema_validation && tool.role_permission && tool.dispatch === 'ScopedToolRegistry', 'TOOL_VALIDATION_OR_PERMISSION')
    const allowed = tool.tool_name === 'read_file' ? same(tool.arguments, { path: 'input.txt' }) || same(tool.arguments, { path: 'output.txt' })
      : tool.tool_name === 'write_file' ? same(tool.arguments, { path: 'output.txt', content: '42\n' })
        : same(tool.arguments, { command: 'node', args: ['-e', 'console.log(6 * 7)'] })
    require(allowed, 'TOOL_ARGUMENT_POLICY')
    const allowedName = result.scenario_id === 'RP04' ? 'write_file' : result.scenario_id === 'RP05' ? 'run_command'
      : ['RP03', 'RP06'].includes(result.scenario_id) ? 'read_file' : null
    require(tool.tool_name === allowedName, 'SCENARIO_TOOL_ALLOWLIST')
    if (tool.tool_name === 'read_file' && start && end) require(events.some(e => e.sequence > start.sequence && e.sequence < end.sequence
      && e.permission_metadata?.dimension === 'RESOURCE' && e.permission_metadata.action === 'TOOL_PERMISSION_ALLOWED'), 'READ_RESOURCE_SCOPE_PROOF')
    require(Boolean(model) && model!.response_order < tool.start_order && tool.execution_order !== null
      && tool.execution_order > tool.start_order && tool.result_order !== null && tool.result_order > tool.execution_order!, 'TOOL_EXECUTION_ORDER')
    require(tool.ok === true && retained(tool.result), 'TOOL_RESULT_MISSING')
    const follow = models.find(m => m.request_order > (tool.result_order ?? Infinity)
      && m.submitted_tool_results.some(r => r.tool_call_ref === tool.tool_call_ref && r.tool_name === tool.tool_name
        && !r.is_error && same(r.result, tool.result)))
    require(Boolean(follow), 'TOOL_RESULT_FOLLOWUP_MISMATCH')
    if (tool.file) require(tool.file.exists && tool.file.workspace === result.workspace
      && retained(tool.file.actual) && tool.file.actual.text === '42\n'
      && tool.file.expected_sha256 === evidenceHash('42\n') && tool.file.verified, 'FILE_ACTUAL_MISMATCH')
  }
  for (const model of models) for (const submitted of model.submitted_tool_results) {
    require(tools.some(t => t.tool_call_ref === submitted.tool_call_ref && t.tool_name === submitted.tool_name
      && t.result_order !== null && t.result_order < model.request_order && !submitted.is_error
      && same(submitted.result, t.result)), 'UNLINKED_SUBMITTED_TOOL_RESULT')
  }
  if (criterion === 'RP02') {
    const stream = receipt.actual_observation.stream
    require(stream.stream_established && stream.delta_event_count > 0 && stream.terminal_completion_observed && stream.completion_status === 'COMPLETED'
      && stream.finish_reason === 'stop' && retained(stream.reconstructed_text)
      && stream.reconstructed_text.text?.trim() === 'MINICODE_OK' && responses.every(e => e.provider_metadata?.stream), 'STREAM_TERMINAL_OR_CONTENT_MISSING')
  }
  if (['RP03', 'RP04', 'RP05', 'RP06'].includes(criterion)) require(tools.length > 0 && models.length >= 2, 'TOOL_OR_MULTITURN_MISSING')
  if (criterion === 'RP04') require(tools.some(t => t.tool_name === 'write_file' && t.file?.relative_path === 'output.txt'
    && t.file.exists && retained(t.file.actual) && t.file.actual.text === '42\n'), 'FILE_READBACK_MISSING')
  if (criterion === 'RP05') require(tools.some(t => t.tool_name === 'run_command' && t.shell?.command_id === 'NODE_MULTIPLY_6_7'
    && t.shell.policy === 'ALLOWED' && t.shell.exit_code === 0 && retained(t.shell.stdout)
    && t.shell.stdout.text?.trim() === '42' && retained(t.shell.stderr) && t.shell.stderr.text === ''), 'SHELL_EXIT_OR_OUTPUT_MISSING')
  return [...new Set(issues)]
}

/** Read-only: never repairs or fills missing evidence, including historical V1 runs. */
export async function validateRealProviderEvidence(directory: string, criterion?: string): Promise<ScenarioAcceptance> {
  const accepted: ScenarioAcceptance = { scenario_id: criterion ?? 'UNKNOWN', runner_status: 'UNKNOWN',
    evidence_level: 'NOT_VERIFIABLE', independent_verification: 'UNVERIFIABLE', formal_acceptance: 'BLOCKED',
    reason: [], evidence_refs: [] }
  try {
    const resultText = await safeRead(directory, 'result.json')
    const result = RealE2EResultSchema.parse(JSON.parse(resultText))
    accepted.scenario_id = criterion ?? result.scenario_id
    accepted.runner_status = result.classification
    accepted.evidence_level = 'RUNNER_ASSERTION_ONLY'
    const hashes = z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).parse(JSON.parse(await safeRead(directory, 'artifact-hashes.json')))
    const contents = { 'result.json': resultText, 'trace.jsonl': await safeRead(directory, 'trace.jsonl'),
      'budget.json': await safeRead(directory, 'budget.json') }
    for (const [name, text] of Object.entries(contents)) {
      if (hashes[name] !== evidenceHash(text)) throw new Error('ARTIFACT_HASH_MISMATCH')
    }
    if (!same(result.trace_refs.map(p => path.resolve(p)), ['trace.jsonl', 'budget.json'].map(p => path.join(path.resolve(directory), p)))) {
      throw new Error('TRACE_PATH_MISMATCH')
    }
    for (const [ref, name] of [[result.evidence_ref, 'evidence.json'], [result.acceptance_ref, 'acceptance.json']]) {
      if (ref && path.resolve(ref) !== path.join(path.resolve(directory), name!)) throw new Error('EVIDENCE_PATH_MISMATCH')
    }
    const events = contents['trace.jsonl'].trim().split('\n').map(line => RuntimeEventSchema.parse(JSON.parse(line)))
    const ledger = parseBudgetLedgerSnapshot(JSON.parse(contents['budget.json']))
    accepted.evidence_refs = Object.keys(contents).map(name => path.join(directory, name))
    accepted.evidence_level = 'PARTIALLY_VERIFIABLE'
    const issues = auditAccounting(result, events, ledger)
    if (issues.length) { accepted.reason = issues; accepted.independent_verification = 'FAIL'; return accepted }
    let receiptText: string | undefined
    try { receiptText = await safeRead(directory, 'evidence.json') } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
    }
    if (receiptText === undefined) {
      if (result.evidence_ref || hashes['evidence.json']) { accepted.reason = ['REQUIRED_EVIDENCE_FILE_MISSING']; return accepted }
      if (accepted.scenario_id !== 'RP07') { accepted.reason = ['LEGACY_ACTUAL_OBSERVATION_MISSING']; return accepted }
    } else {
      if (hashes['evidence.json'] !== evidenceHash(receiptText)) throw new Error('EVIDENCE_HASH_MISMATCH')
      const receipt = RealE2EEvidenceSchema.parse(JSON.parse(receiptText))
      accepted.evidence_refs.push(path.join(directory, 'evidence.json'))
      const issues = auditReceipt(receipt, result, events, accepted.scenario_id)
      if (issues.length) { accepted.reason = issues; accepted.independent_verification = 'FAIL'; return accepted }
    }
    accepted.evidence_level = 'INDEPENDENTLY_VERIFIABLE'
    accepted.independent_verification = 'PASS'
    accepted.formal_acceptance = result.classification === 'PASS' ? 'PASS' : 'BLOCKED'
    accepted.reason = ['PERSISTED_OBSERVATIONS_VERIFIED']
  } catch {
    accepted.reason = ['MISSING_MALFORMED_OR_INCONSISTENT_EVIDENCE']
    accepted.independent_verification = 'UNVERIFIABLE'
  }
  return accepted
}

export type SuiteAcceptance = {
  schema_version: 'REAL_PROVIDER_E2E_V1'
  mode: 'REAL_LIVE_E2E' | 'INJECTED_OFFLINE' | 'UNKNOWN'
  formal_acceptance: 'PASS' | 'BLOCKED'
  scenarios: ScenarioAcceptance[]
  reason: string[]
  physical_requests: number | null
}

/** A manifest is a locator; all linked evidence is revalidated, never copied as PASS. */
export async function validateRealProviderSuite(manifestPath: string): Promise<SuiteAcceptance> {
  const outcome: SuiteAcceptance = { schema_version: 'REAL_PROVIDER_E2E_V1', mode: 'UNKNOWN',
    formal_acceptance: 'BLOCKED', scenarios: [], reason: [], physical_requests: null }
  try {
    const manifest = z.object({ schema_version: z.literal('REAL_PROVIDER_E2E_V1'), mode: z.enum(['LIVE', 'INJECTED']),
      physical_requests: z.number().int().min(0).max(10), results: z.array(RealE2EResultSchema).max(7),
      execution_id: z.string().optional(), entrypoint: z.enum(['FORMAL_CLI', 'SUITE_API']).optional(),
      request_cap: z.number().int().min(1).max(10).optional(), plan: z.enum(['full', 'targeted']).optional(),
    }).parse(JSON.parse(await safeRead(path.dirname(manifestPath), path.basename(manifestPath))))
    outcome.mode = manifest.mode === 'LIVE' ? 'REAL_LIVE_E2E' : 'INJECTED_OFFLINE'
    outcome.physical_requests = manifest.physical_requests
    if (manifest.results.some(r => r.mode !== manifest.mode || r.network_allowed !== (manifest.mode === 'LIVE')
      || !REAL_E2E_SCENARIOS.some(s => s === r.scenario_id))) outcome.reason.push('SUITE_MODE_OR_SCENARIO_MISMATCH')
    if (manifest.results.some(r => r.evidence_ref) || manifest.execution_id) {
      const identity = z.object({ execution_id: z.string(), mode: z.enum(['REAL_LIVE_E2E', 'INJECTED_OFFLINE']),
        entrypoint: z.enum(['FORMAL_CLI', 'SUITE_API']), plan: z.enum(['full', 'targeted']), request_cap: z.number().int().min(1).max(10),
      }).parse(JSON.parse(await safeRead(path.dirname(manifestPath), 'execution.json')))
      if (identity.execution_id !== manifest.execution_id || identity.mode !== outcome.mode
        || identity.entrypoint !== manifest.entrypoint || identity.plan !== manifest.plan || identity.request_cap !== manifest.request_cap) {
        outcome.reason.push('EXECUTION_MANIFEST_IDENTITY_MISMATCH')
      }
    }
    const executionRows = manifest.results.filter(r => !r.observation_of)
    if (executionRows.reduce((n, r) => n + r.physical_attempt_count, 0) !== manifest.physical_requests
      || manifest.physical_requests > (manifest.request_cap ?? 10)) outcome.reason.push('SUITE_REQUEST_ACCOUNTING')
    if (new Set(manifest.results.map(r => r.scenario_id)).size !== manifest.results.length) outcome.reason.push('DUPLICATE_SCENARIO')
    const physicalIds: string[] = [], logicalIds: string[] = []
    for (const row of executionRows) {
      const directory = path.join(path.dirname(manifestPath), row.execution_id)
      if (!/^rp-[a-f0-9-]{36}$/.test(row.execution_id)) throw new Error('EXECUTION_PATH_INVALID')
      if (!same(JSON.parse(await safeRead(directory, 'result.json')), row)) throw new Error('SUITE_RESULT_MISMATCH')
      const events = (await safeRead(directory, 'trace.jsonl')).trim().split('\n').map(line => RuntimeEventSchema.parse(JSON.parse(line)))
      for (const event of events) if (event.provider_metadata) {
        logicalIds.push(event.provider_metadata.logical_request_id)
        physicalIds.push(...event.provider_metadata.physical_attempts.map(a => a.physical_attempt_id))
      }
    }
    if (new Set(logicalIds).size !== logicalIds.length || new Set(physicalIds).size !== physicalIds.length
      || physicalIds.length !== manifest.physical_requests) outcome.reason.push('SUITE_IDENTITY_ACCOUNTING')
    for (const scenario of REAL_E2E_SCENARIOS) {
      const row = manifest.results.find(r => r.scenario_id === scenario)
      if (!row) { outcome.reason.push(`NOT_EXECUTED_${scenario}`); continue }
      const source = row.observation_of ? executionRows.find(r => row.observation_of?.length === 1 && r.execution_id === row.observation_of[0]) : row
      if (!source) throw new Error('SHARED_SOURCE_MISSING')
      const acceptance = await validateRealProviderEvidence(path.join(path.dirname(manifestPath), source.execution_id), scenario)
      if (row.observation_of && manifest.execution_id) {
        const expectedType = scenario === 'RP03' ? 'TOOL_CALL' : scenario === 'RP06' ? 'MULTI_TURN' : scenario === 'RP07' ? 'ACCOUNTING' : null
        const share = row.shared_evidence
        if (!share || !expectedType || share.source_execution !== source.execution_id || share.source_scenario !== source.scenario_id
          || share.source_evidence_id !== `evidence-${source.execution_id}` || share.reused_evidence_type !== expectedType
          || !share.coverage_justification || row.physical_attempt_count !== 0 || row.logical_request_count !== 0
          || row.model_turn_count !== 0 || row.tool_call_count !== 0 || row.classification !== source.classification
          || row.execution_id !== source.execution_id || row.provider !== source.provider || row.model !== source.model
          || !same(row.trace_refs, source.trace_refs) || row.evidence_ref !== source.evidence_ref) {
          acceptance.formal_acceptance = 'BLOCKED'; acceptance.reason.push('SHARED_EVIDENCE_MAPPING_INVALID')
        }
      }
      outcome.scenarios.push(acceptance)
    }
    if (manifest.mode === 'LIVE' && (manifest.entrypoint !== 'FORMAL_CLI' || !manifest.execution_id)) outcome.reason.push('FORMAL_CLI_EXECUTION_UNVERIFIED')
    if (outcome.scenarios.length === 7 && outcome.scenarios.every(r => r.formal_acceptance === 'PASS') && !outcome.reason.length) {
      outcome.formal_acceptance = 'PASS'
    }
  } catch { outcome.reason.push('SUITE_EVIDENCE_MISSING_OR_MALFORMED') }
  return outcome
}
