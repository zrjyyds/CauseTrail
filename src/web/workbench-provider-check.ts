import { createHash } from 'node:crypto'
import { ExplicitModelRouter } from '../runtime/provider/model-router.js'
import { createModelCapability } from '../runtime/provider/model-types.js'
import { createOpenAICompatibleProvider } from '../runtime/provider/openai-compatible-provider.js'
import { createOpenAIResponsesProvider } from '../runtime/provider/openai-responses-provider.js'
import type { ProviderConfiguration } from '../runtime/provider/provider-configuration-registry.js'
import { ProviderRegistry } from '../runtime/provider/provider-registry.js'
import { parseResponsesUsage } from '../real-agent/responses-usage.js'
import { workbenchRoles, type ResolvedWorkbenchRole, type WorkbenchRole, type WorkbenchRunView, type WorkbenchCheck } from './workbench-contract.js'

function fixture(selection: ResolvedWorkbenchRole): Response {
  const input = 1, output = 1
  const text = 'Adapter contract fixture'
  const response = selection.protocol === 'openai-responses'
    ? { id: 'response-fixture', status: 'completed', model: selection.model,
      usage: { input_tokens: input, output_tokens: output, total_tokens: input + output },
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] }
    : { id: 'chat-fixture', model: selection.model, usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }] }
  return Response.json(response)
}

/** Runs real Registry, Router and Adapter code against in-process fixtures only.
 * It has no credential resolver for saved keys and no live transport option. */
export async function verifyWorkbenchProviders({ run }: WorkbenchRunView,
  fixtureFor: (role: WorkbenchRole, selection: ResolvedWorkbenchRole) => Response = (_, selection) => fixture(selection)): Promise<WorkbenchCheck> {
  const result: WorkbenchCheck = { status: 'PASS_OFFLINE', modelRequests: 0, reservedTokens: 0,
    reportedTokens: 0, unresolvedTokens: 0, roles: [] }
  for (const role of workbenchRoles) {
    const selection = run.roles[role]
    const responses = selection.protocol === 'openai-responses'
    const model = { provider_id: selection.providerId, model_id: selection.model, model_version: 'workbench' }
    const providerConfiguration: ProviderConfiguration = {
      provider_id: selection.providerId, type: selection.protocol, base_url: selection.baseUrl,
      auth_reference: responses ? 'env:MINICODE_SUPERVISOR_API_KEY' : 'secret:workbench-fixture',
      models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false,
        tool_calling: false, vision: false, context_window: null }) }],
      options: { max_retries: 0, max_output_tokens: selection.maxOutputTokens, stream: false,
        ...responses ? {} : { chat_completions_path: new URL(selection.baseUrl).pathname.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions',
          chat_output_limit_parameter: selection.outputLimitParameter as 'max_tokens' | 'max_completion_tokens',
          ...(selection.temperature === null ? {} : { temperature: selection.temperature }) } },
    }
    const row: WorkbenchCheck['roles'][number] = { role, code: 'PROVIDER_PROTOCOL_ERROR' }
    result.roles.push(row)
    const reserve = selection.maxInputTokens + selection.maxOutputTokens
    result.reservedTokens += reserve
    if (reserve > selection.maxTotalTokens || result.reportedTokens + reserve > run.maxRunTokens) {
      row.code = 'RUN_BUDGET_EXCEEDED'
      result.status = 'FAILED'
      break
    }
    let sends = 0, verifiedUsage: ReturnType<typeof parseResponsesUsage>
    const fetchImpl: typeof fetch = async (target, init) => {
      if (++sends !== 1) throw new Error('WORKBENCH_RETRY_REJECTED')
      const body = String(init?.body ?? '')
      const wire = JSON.parse(body)
      const outputLimitKeys = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'].filter(key => Object.hasOwn(wire, key))
      if (String(target) !== selection.endpoint || init?.method !== 'POST' || wire.model !== selection.model
        || outputLimitKeys.length !== 1 || outputLimitKeys[0] !== selection.outputLimitParameter
        || wire[selection.outputLimitParameter] !== selection.maxOutputTokens
        || (selection.temperature !== null && wire.temperature !== selection.temperature)) {
        row.code = 'PROVIDER_REQUEST_CONTRACT_MISMATCH'
        throw new Error(row.code)
      }
      row.requestSha256 = createHash('sha256').update(body).digest('hex')
      const response = fixtureFor(role, selection)
      if (!response.ok) { row.code = 'PROVIDER_HTTP_ERROR'; throw new Error(row.code) }
      const raw = await response.text()
      let value: Record<string, unknown>
      try {
        value = JSON.parse(raw)
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
      } catch { throw new Error(row.code) }
      if (value.model !== selection.model) { row.code = 'PROVIDER_MODEL_MISMATCH'; throw new Error(row.code) }
      verifiedUsage = parseResponsesUsage(value.usage, selection.usageFormat)
      if (!verifiedUsage) { row.code = 'PROVIDER_USAGE_UNKNOWN'; throw new Error(row.code) }
      row.reportedOutputTokens = verifiedUsage.outputTokens
      if (verifiedUsage.outputTokens > selection.maxOutputTokens) { row.code = 'PROVIDER_OUTPUT_LIMIT_EXCEEDED'; throw new Error(row.code) }
      if (verifiedUsage.inputTokens > selection.maxInputTokens || verifiedUsage.totalTokens > selection.maxTotalTokens
        || result.reportedTokens + verifiedUsage.totalTokens > run.maxRunTokens) {
        row.code = 'PROVIDER_TOKEN_BUDGET_EXCEEDED'
        throw new Error(row.code)
      }
      return new Response(raw, { status: response.status, headers: { 'content-type': 'application/json' } })
    }
    const registry = new ProviderRegistry()
    try {
      const dependencies = { credentialResolver: () => 'OFFLINE_WORKBENCH_FIXTURE', fetchImpl }
      registry.registerProvider(responses ? createOpenAIResponsesProvider(providerConfiguration, dependencies)
        : createOpenAICompatibleProvider(providerConfiguration, dependencies))
      const router = new ExplicitModelRouter(registry, { supervisor: model, executor: model })
      const step = await router.request({ route: model, messages: [{ role: 'user', content: 'Validate the local Adapter contract.' }],
        invocation_identity: { task_id: run.taskId, run_id: run.runId, session_id: run.runId + '-provider-check', agent_id: role } })
      if (step.type !== 'assistant' || !verifiedUsage || step.usage?.totalTokens !== verifiedUsage.totalTokens) throw new Error(row.code)
      result.reportedTokens += verifiedUsage.totalTokens
      row.code = 'PROVIDER_USAGE_SETTLED'
    } catch {
      result.status = 'FAILED'
      if (verifiedUsage) result.reportedTokens += verifiedUsage.totalTokens
      else if (sends > 0) result.unresolvedTokens += reserve
      break
    } finally { await registry.dispose() }
  }
  return result
}
