import type { AgentRuntime } from '../runtime/agent-runtime.js'
import { ScopedToolRegistry, createPermissionContext } from '../runtime/permission/index.js'
import { ToolRegistry } from '../tool.js'
import { isOfflineDiagnosisProvider } from './supervisor-diagnosis-offline.js'
import { evaluateSupervisorDiagnosis, freezeDiagnosisInput, isRagDiagnosis, validateSupervisorDiagnosis,
  type DiagnosisTurnInput } from './supervisor-diagnosis-contract.js'
import { freezeRagDiagnosisInput } from './supervisor-diagnosis-rag-input.js'
import { diagnosisMessages } from './supervisor-diagnosis-prompt.js'
import { diagnosisSession } from './supervisor-diagnosis-session.js'

const used = new WeakSet<AgentRuntime>()
export async function runSupervisorDiagnosis(runtime: AgentRuntime, raw: DiagnosisTurnInput) {
  const fail = (code: string) => ({ ok: false as const, mode: 'DIAGNOSIS' as const, status: 'REJECTED' as const, code, executionAuthorized: false as const })
  let input: DiagnosisTurnInput
  try {
    input = isRagDiagnosis(raw) ? freezeRagDiagnosisInput(raw.t0, raw.payload.diagnosisId) : freezeDiagnosisInput(raw.t0, raw.payload.diagnosisId)
    if (input.inputDigest !== raw.inputDigest) return fail('DIAGNOSIS_INPUT_DIGEST_REJECTED')
  } catch { return fail('DIAGNOSIS_INPUT_UNAVAILABLE') }
  const session = diagnosisSession(runtime, input)
  if (isRagDiagnosis(input) && !session) return fail('DIAGNOSIS_RUNTIME_BINDING_REJECTED')
  if ((!session && (runtime.context.run.task_id !== input.payload.taskId || runtime.context.run.run_id !== input.payload.runId)) || runtime.context.identity.agent_role !== 'supervisor') return fail('DIAGNOSIS_RUNTIME_BINDING_REJECTED')
  try {
    const route = runtime.router?.routeForAgent('supervisor')
    if (!route || (session ? runtime.router!.select(route).provider !== session.provider : !isOfflineDiagnosisProvider(runtime.router!.select(route).provider))) return fail('DIAGNOSIS_LIVE_DISABLED')
  } catch { return fail('DIAGNOSIS_LIVE_DISABLED') }
  if (used.has(runtime)) return fail('DIAGNOSIS_RUNTIME_ALREADY_CONSUMED')
  used.add(runtime)
  if (!isRagDiagnosis(input) && !input.payload.applicable) return { ok: true as const, mode: 'DIAGNOSIS' as const, status: 'NOT_APPLICABLE' as const, code: 'SUCCESSFUL_TARGET_NO_DIAGNOSIS',
    executionAuthorized: false as const, inputDigest: input.inputDigest, baseEvaluation: input.baseEvaluation, modelRequests: 0 as const }
  const tools = new ScopedToolRegistry({ base: new ToolRegistry([]), context: runtime.context, trace: runtime.trace,
    permission: createPermissionContext({ agent_id: runtime.context.identity.agent_id, agent_role: 'supervisor', allowed_tools: [], policy_version: 'supervisor-diagnosis-read-only-v1' }) })
  let providerValid = false
  let usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null
  let validation: ReturnType<typeof validateSupervisorDiagnosis> = { ok: false, code: 'DIAGNOSIS_PROVIDER_REJECTED' }
  try {
    const messages = await runtime.runRoutedTurn({ tools, cwd: '.', maxSteps: 1, messages: diagnosisMessages(input) }, { operation_id: input.payload.diagnosisId })
    const final = messages.at(-1)
    if (!final || final.role !== 'assistant' || (!isRagDiagnosis(input) && (!final.providerUsage || final.usageStale)) || Buffer.byteLength(final.content) > 65536) {
      validation = { ok: false, code: 'DIAGNOSIS_FINAL_RESPONSE_REJECTED' }
    } else {
      providerValid = true
      if (final.providerUsage && !final.usageStale) usage = { inputTokens: final.providerUsage.inputTokens, outputTokens: final.providerUsage.outputTokens, totalTokens: final.providerUsage.totalTokens }
      try { validation = validateSupervisorDiagnosis(JSON.parse(final.content), input) }
      catch { validation = { ok: false, code: 'DIAGNOSIS_JSON_REJECTED' } }
    }
  } catch { validation = { ok: false, code: 'DIAGNOSIS_PROVIDER_REJECTED' } }
  return { ok: validation.ok, mode: 'DIAGNOSIS' as const, status: validation.ok ? session?.mode === 'LIVE' ? 'PASS_LIVE_CONTRACT' as const : 'PASS_OFFLINE_CONTRACT' as const : 'REJECTED' as const,
    code: validation.ok ? validation.conflict ? 'DIAGNOSIS_BOUNDARY_CONFLICT_REQUIRES_REVIEW' : 'DIAGNOSIS_CONTRACT_ACCEPTED' : validation.code,
    executionAuthorized: false as const, proofScope: isRagDiagnosis(input) ? 'HISTORICAL_RAG_SINGLE_QUERY_FUNCTIONAL' as const :
      session?.mode === 'LIVE' ? 'LIVE_KNOWN_CASE_FUNCTIONAL_NOT_BLIND' as const : 'OFFLINE_SIMULATED_KNOWN_CASE_NOT_BLIND' as const, inputDigest: input.inputDigest,
    validation, evaluationItems: evaluateSupervisorDiagnosis(input, validation, providerValid),
    ...(!isRagDiagnosis(input) ? { baseEvaluation: input.baseEvaluation, deterministic: input.diagnostic } : {}),
    usage, responseContract: providerValid ? 'VALIDATED' as const : 'NOT_VALIDATED' as const,
    repairStatus: 'NOT_RUN' as const, checkpointAuthority: 'NONE' as const }
}
