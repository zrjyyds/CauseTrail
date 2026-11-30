import { randomUUID } from 'node:crypto'
import { INTEGRATION_SCHEMA_VERSION } from '../integration/supervisor-contract-v1/index.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry, RuntimeContextFactory, TraceCollector,
  createBudgetGrant, createBudgetUsage, createModelCapability, createProviderConfiguration } from '../runtime/index.js'
import { OpenAIResponsesProvider } from '../runtime/provider/openai-responses-provider.js'
import { isRagDiagnosis, type DiagnosisTurnInput, type SupervisorDiagnosisInput, type SupervisorDiagnosisOutput } from './supervisor-diagnosis-contract.js'
import { projectObservation, type CapturedEvent } from '../web/capture-records.js'

const offlineProviders = new WeakSet<OpenAIResponsesProvider>()
export const isOfflineDiagnosisProvider = (provider: unknown) => provider instanceof OpenAIResponsesProvider && offlineProviders.has(provider)
export function simulatedDiagnosisAnswer(input: DiagnosisTurnInput): SupervisorDiagnosisOutput {
  const { payload, inputDigest } = input
  if (isRagDiagnosis(input)) return {
    mode: 'DIAGNOSIS', schemaVersion: 1,
    binding: { diagnosisId: payload.diagnosisId, caseId: payload.caseId, taskId: payload.taskId, runId: payload.runId, inputDigest },
    observations: [{ evidenceId: 'rag-retrieval', field: 'retrievalLatency', value: 'UNKNOWN' }],
    firstFailure: { code: payload.firstDeterministicFailure, evidenceReferences: ['rag-retrieval'] },
    hypotheses: [], verificationSuggestions: [{ description: 'Record candidate chunk IDs before and after final truncation.',
      evidenceReferences: ['rag-retrieval', 'rag-source'] }], repairDirections: [],
    conclusion: { status: 'INSUFFICIENT_EVIDENCE', explanation: 'This archived query does not establish why a span was absent.',
      missingEvidence: ['Ordered candidate chunk IDs and drop reasons.'] },
  }
  return { mode: 'DIAGNOSIS', schemaVersion: 1,
    binding: { diagnosisId: payload.diagnosisId, caseId: payload.caseId, taskId: payload.taskId, runId: payload.runId, inputDigest,
      ...(input.t0.schemaVersion === 2 ? { execution: input.t0.execution } : {}) },
    observations: payload.applicable ? payload.evidence.flatMap(entry => Object.entries(entry.fields)
      .filter(([field]) => ['firstError', 'httpStatus', 'completedCount', 'outputShape', 'outputCount', 'firstDispatchError', 'reason'].includes(field))
      .map(([field, value]) => ({ evidenceId: entry.id, field, value }))).slice(0, 16) : [],
    firstFailure: { code: payload.firstDeterministicFailure, evidenceReferences: payload.applicable ? payload.evidence.map(entry => entry.id) : [] },
    hypotheses: [], verificationSuggestions: payload.applicable ? [{ description: 'Obtain the missing original contract evidence through a separately authorized review; do not infer responsibility from the wrapper.', evidenceReferences: payload.evidence.map(entry => entry.id) }] : [],
    repairDirections: [], conclusion: { status: payload.applicable ? 'INSUFFICIENT_EVIDENCE' : 'NOT_APPLICABLE',
      explanation: payload.applicable ? 'The recorded boundary does not establish a specific cause. Additional original evidence is needed.' : 'The selected role has an accepted Streaming result; no failure diagnosis is needed.',
      missingEvidence: payload.applicable ? ['Original input and output contract evidence at the recorded rejection boundary.'] : [] } }
}
export type DiagnosisFixtureFault = 'NONE' | 'TERMINAL_MISSING' | 'OUTPUT_INVALID' | 'MODEL_INVALID' | 'USAGE_INVALID' | 'JSON_INVALID' | 'HTTP_ERROR' | 'TRANSPORT_ERROR' | 'SCHEMA_INVALID' | 'TOOL_CALL_OUTPUT' | 'TIMEOUT'
export async function createOfflineDiagnosisRuntime(input: SupervisorDiagnosisInput, fixture: { fault?: DiagnosisFixtureFault; answer?: unknown } = {}) {
  const fault = fixture.fault ?? 'NONE'
  const stats = { physicalRequests: 0, droppedObservations: 0, contexts: [] as string[], requests: [] as CapturedEvent[] }
  const model = { provider_id: 'trial-supervisor', model_id: 'gpt-6.1-sol', model_version: 'offline-contract' }
  const configuration = createProviderConfiguration({ provider_id: model.provider_id, type: 'openai-responses', base_url: 'https://diagnosis-offline.invalid/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: true, tool_calling: false, vision: false, context_window: null, json_mode: false, structured_output: false }) }],
    options: { stream: true, max_retries: 0, request_timeout_ms: fault === 'TIMEOUT' ? 20 : 150000, max_output_tokens: 4096 } })
  const provider = new OpenAIResponsesProvider(configuration, { binding: 'SUPERVISOR_TEXT_ONLY', credentialResolver: () => 'OFFLINE_NON_SECRET_PLACEHOLDER',
    onDiagnosticObservation: event => {
      try { stats.requests.push(projectObservation(event, stats.requests.length + 1)) }
      catch { stats.droppedObservations++ }
    },
    fetchImpl: async (_url, init) => {
      stats.physicalRequests++
      const request = JSON.parse(String(init?.body))
      stats.contexts.push(JSON.stringify(request.input))
      if (request.tools.length || !request.stream || request.model !== model.model_id || stats.physicalRequests > 1) throw new Error('OFFLINE_FIXTURE_SCOPE')
      if (fault === 'TRANSPORT_ERROR') throw new Error('OFFLINE_TRANSPORT_REJECTED')
      if (fault === 'TIMEOUT') return new Promise<Response>((_resolve, reject) => {
        const aborted = () => reject(new DOMException('Offline fixture deadline', 'AbortError'))
        if (init?.signal?.aborted) aborted()
        else init?.signal?.addEventListener('abort', aborted, { once: true })
      })
      if (fault === 'HTTP_ERROR') return new Response('{}', { status: 503 })
      const answer = fixture.answer === undefined ? simulatedDiagnosisAnswer(input) : fixture.answer
      const text = fault === 'JSON_INVALID' ? '{' : JSON.stringify(fault === 'SCHEMA_INVALID' ? { unauthorizedPlan: true } : answer)
      const response = { id: `resp-${randomUUID()}`, status: 'completed', model: fault === 'MODEL_INVALID' ? 'wrong-model' : model.model_id,
        usage: fault === 'USAGE_INVALID' ? null : { input_tokens: 101, output_tokens: 103, total_tokens: 204 },
        output: fault === 'OUTPUT_INVALID' ? [] : fault === 'TOOL_CALL_OUTPUT' ? [{ type: 'function_call', name: 'run_command', arguments: '{}' }]
          : [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] }
      const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`
      const wire = frame({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text })
        + (fault === 'TERMINAL_MISSING' ? '' : frame({ type: 'response.completed', response }))
      return new Response(wire, { headers: { 'content-type': 'text/event-stream' } })
    } })
  offlineProviders.add(provider)
  const context = new RuntimeContextFactory({ namespace: `diagnosis-${randomUUID()}` }).create({ task_id: input.payload.taskId, run_id: input.payload.runId,
    session_id: `diagnosis-session-${randomUUID()}`, agent_id: 'supervisor-diagnosis', agent_role: 'supervisor' })
  const trace = new TraceCollector(context.run)
  const limits = { max_turns: 1, max_tool_calls: 0, max_input_tokens: 100000, max_output_tokens: 4096, max_provider_attempts: 1, max_agent_attempts: 1, max_revisions: 0 }
  const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: createBudgetGrant({
    schema_version: INTEGRATION_SCHEMA_VERSION, grant_id: `diagnosis-grant-${randomUUID()}`, root_grant_id: `diagnosis-root-${randomUUID()}`, allocation_sequence: 0,
    task_id: input.payload.taskId, run_id: input.payload.runId, scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME',
    issued_at: new Date().toISOString(), allocated_before: createBudgetUsage(), root_limits: limits, limits }) })
  const registry = new ProviderRegistry()
  registry.registerProvider(provider)
  const runtime = new AgentRuntime(context, undefined, trace, budget, new ExplicitModelRouter(registry, { supervisor: model }))
  return { runtime, provider, stats, input, fixtureScope: 'OFFLINE_SIMULATED_PROVIDER_NO_NETWORK' as const, dispose: () => provider.dispose() }
}
