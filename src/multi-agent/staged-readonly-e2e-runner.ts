import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { ToolRegistry } from '../tool.js'
import { RuntimeContextFactory, ProviderRegistry, ExplicitModelRouter, FileResourceScope,
  createPermissionContext, createModelCapability, createProviderConfiguration, budgetGrantDigest,
  createBudgetUsage, BUDGET_USAGE_KEYS } from '../runtime/index.js'
import { OpenAIResponsesProvider } from '../runtime/provider/openai-responses-provider.js'
import { OpenAICompatibleProvider } from '../runtime/provider/openai-compatible-provider.js'
import { ProviderError } from '../runtime/provider/provider-errors.js'
import type { ProviderModelRequest } from '../runtime/provider/base-model-provider.js'
import type { AgentStep, ProviderRequestTelemetry } from '../types.js'
import type { ExecutionDomain } from '../runtime/execution-domain/index.js'
import { StaticTaskBudgetAllocation, StaticTaskBudgetError, type StaticTaskBudgetInput } from './static-task-budget-allocation.js'
import { PinnedReadonlyInput, ReadonlyInputError } from './pinned-readonly-input.js'
import { SupervisorPlanningService, type SupervisorPlanningInput, type SupervisorPlanningResult } from './supervisor-planning-service.js'
import { SupervisorHandoffBridge, type CandidateHandoff, type TrustedExecutionApprovalLookup } from './supervisor-handoff-bridge.js'
import { ExecutorSingleStepBridge, getSingleStepCheckpoint } from './executor-single-step-bridge.js'
import { SupervisorSemanticReviewService } from './supervisor-semantic-review-service.js'
import { SemanticReviewControlAdoptionBridge, type TrustedHumanConfirmationLookup,
  type SemanticReviewAdoptionRequest } from './semantic-review-control-adoption-bridge.js'
import { CheckpointControlDecisionBridge } from './checkpoint-control-decision-bridge.js'
import type { TrustedAuthorizationLookup } from './trusted-authorization-lookup.js'

export type ReadonlyE2EStage = 'LIVE-A' | 'LIVE-B' | 'LIVE-C'
type Role = 'supervisor' | 'executor'
export type OfflineProtocolRequest = Readonly<{ stage: ReadonlyE2EStage; role: Role; ordinal: number;
  url: string; body: Readonly<Record<string, unknown>>; signal?: AbortSignal }>
export type OfflineProtocolTransport = Readonly<{ kind: 'OFFLINE_RESPONSE_FIXTURE' }>
const sources = new WeakMap<OfflineProtocolTransport, (request: OfflineProtocolRequest) => Promise<Response>>()
/** Trusted test code returns local responses; no default HTTP client or credential is exposed. */
export function createOfflineProtocolTransport(source: (request: OfflineProtocolRequest) => Promise<Response>): OfflineProtocolTransport {
  const capability = Object.freeze({ kind: 'OFFLINE_RESPONSE_FIXTURE' as const })
  sources.set(capability, source)
  return capability
}
export type OfflineReadonlyControl = Readonly<{
  kind: 'OFFLINE_CONTROL_FIXTURE'
  approvals: TrustedExecutionApprovalLookup
  humans: TrustedHumanConfirmationLookup
  approve: (candidate: CandidateHandoff) => Promise<string | undefined>
  confirm: (request: SemanticReviewAdoptionRequest, bindingDigest: string, reviewDigest: string) => Promise<string | undefined>
  onDomain?: (domain: ExecutionDomain) => Promise<void>
}>
export type ReadonlyE2EInput = Readonly<{
  stage: ReadonlyE2EStage; taskId: string; runId: string; filename: string; expectedDigest: string
  transport?: OfflineProtocolTransport; control?: OfflineReadonlyControl
  clock?: () => Date
  signal?: AbortSignal
  allocation?: Pick<StaticTaskBudgetInput, 'taskCap' | 'supervisorAllocation' | 'executorAllocation'>
}>
type ProtocolObservation = Readonly<{ role: Role; ordinal: number; status: number; accepted: boolean;
  finishReason?: string; requestId?: string; usage?: Readonly<{ input: number; output: number; total: number }>; code?: string }>
type RequestTrace = Readonly<{ role: Role; logicalRequestId: string; physicalAttemptIds: readonly string[]; reservationIds: readonly string[] }>
export type ReadonlyE2EResult = Readonly<{
  stage: ReadonlyE2EStage; taskId: string; runId: string; status: 'COMPLETED' | 'FAILED' | 'BLOCKED'; code: string
  configurationValidated: boolean; network: 'NETWORK_DISABLED'; protocolValidation: 'SIMULATED_ONLY'
  modelRequests: Readonly<{ supervisor: number; executor: number }>; toolCalls: number; fileDigestVerified: boolean
  checkpointApproved: boolean; deterministicValidation?: string; traceEventIds: readonly string[]
  requestTrace: readonly RequestTrace[]; protocol: readonly ProtocolObservation[]
  budget?: Awaited<ReturnType<StaticTaskBudgetAllocation['snapshot']>>
  realCostHardCap: 'NOT_SUPPORTED'; realDualModelE2E: 'NOT_VERIFIED'
}>
class RunnerStop extends Error { constructor(readonly code: string) { super(code) } }
function requireCondition(value: unknown, code: string): asserts value { if (!value) throw new RunnerStop(code) }
function abortable<T>(signal: AbortSignal | null | undefined, operation: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => { signal?.removeEventListener('abort', aborted); reject(new DOMException('Offline operation aborted', 'AbortError')) }
    if (signal?.aborted) { aborted(); return }
    signal?.addEventListener('abort', aborted, { once: true })
    Promise.resolve().then(() => { signal?.throwIfAborted(); return operation() }).then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', aborted))
  })
}
const MAX_RAW_RESPONSE_BODY_BYTES = 65_536
function cancelWithoutWaiting(cancel: () => Promise<unknown>): void {
  try { void cancel().catch(() => undefined) } catch { /* Cancellation is best effort, never another unbounded wait. */ }
}
async function readLimitedBody(response: Response, signal: AbortSignal, checkDeadline: () => void): Promise<Uint8Array<ArrayBuffer>> {
  requireCondition(response.body, 'RAW_RESPONSE_BODY_MISSING')
  const reader = response.body.getReader()
  const cancel = () => cancelWithoutWaiting(() => reader.cancel())
  signal.addEventListener('abort', cancel, { once: true })
  const bytes = new Uint8Array(MAX_RAW_RESPONSE_BODY_BYTES)
  let length = 0
  try {
    signal.throwIfAborted()
    for (;;) {
      checkDeadline()
      const chunk = await abortable(signal, () => reader.read())
      signal.throwIfAborted()
      checkDeadline()
      if (chunk.done) return bytes.subarray(0, length)
      requireCondition(chunk.value instanceof Uint8Array, 'RAW_RESPONSE_CHUNK_INVALID')
      requireCondition(chunk.value.byteLength <= MAX_RAW_RESPONSE_BODY_BYTES - length, 'RAW_RESPONSE_TOO_LARGE')
      bytes.set(chunk.value, length)
      length += chunk.value.byteLength
    }
  } catch (error) {
    if (!signal.aborted) cancel()
    if (error instanceof RunnerStop || signal.aborted) throw error
    throw new RunnerStop('RAW_RESPONSE_READ_FAILED')
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}
const supervisorModel = Object.freeze({ provider_id: 'readonly-supervisor-responses', model_id: 'gpt-6.1-sol', model_version: 'configured-unverified' })
const executorModel = Object.freeze({ provider_id: 'volcengine-ark', model_id: 'deepseek-v4-1-flash-260910', model_version: 'configured-unverified' })
const usageSchema = z.object({ input: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  output: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), total: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })
function strictUsage(data: Record<string, unknown>, role: Role) {
  const raw = data.usage as Record<string, unknown> | undefined
  const parsed = usageSchema.safeParse({ input: raw?.[role === 'supervisor' ? 'input_tokens' : 'prompt_tokens'],
    output: raw?.[role === 'supervisor' ? 'output_tokens' : 'completion_tokens'], total: raw?.total_tokens })
  requireCondition(parsed.success && parsed.data.total === parsed.data.input + parsed.data.output, 'RAW_USAGE_INVALID_OR_PARTIAL')
  return Object.freeze(parsed.data)
}
export function readonlyStageAllocation(stage: ReadonlyE2EStage) {
  const supervisorAllocation = createBudgetUsage({ turns: stage === 'LIVE-A' ? 1 : stage === 'LIVE-C' ? 2 : 0,
    provider_attempts: stage === 'LIVE-A' ? 1 : stage === 'LIVE-C' ? 2 : 0,
    input_tokens: stage === 'LIVE-B' ? 0 : 16000, output_tokens: stage === 'LIVE-B' ? 0 : 4096 })
  const executorAllocation = createBudgetUsage({ turns: stage === 'LIVE-A' ? 0 : 1,
    provider_attempts: stage === 'LIVE-A' ? 0 : 2, tool_calls: stage === 'LIVE-A' ? 0 : 1,
    input_tokens: stage === 'LIVE-A' ? 0 : 8000, output_tokens: stage === 'LIVE-A' ? 0 : 512 })
  // These model rounds do not automatically consume agent_attempts/revisions in existing Runtime.
  const taskCap = createBudgetUsage({ turns: supervisorAllocation.turns + executorAllocation.turns,
    provider_attempts: supervisorAllocation.provider_attempts + executorAllocation.provider_attempts,
    tool_calls: executorAllocation.tool_calls, input_tokens: supervisorAllocation.input_tokens + executorAllocation.input_tokens,
    output_tokens: supervisorAllocation.output_tokens + executorAllocation.output_tokens })
  return { taskCap, supervisorAllocation, executorAllocation }
}

function controlPlan(input: SupervisorPlanningInput, issuedAt: string): Extract<SupervisorPlanningResult, { ok: true }> {
  return { ok: true, semanticReview: 'PENDING_REVIEW', executionAuthorized: false,
    binding: { identity: input.identity, baselineRevision: input.baselineRevision,
      baselineDigest: sha256Canonical({ objective: input.objective, constraints: input.requiredConstraints,
        acceptance: input.acceptanceBaseline, revision: input.baselineRevision }),
      authorityDigest: sha256Canonical({ tools: input.authorizedTools, resources: input.authorizedResources,
        maxSteps: input.maxSteps, maxStepAttempts: input.maxStepAttempts }), ...input.callBudget },
    plan: { schemaVersion: '1.0', planId: 'readonly-control-plan', objective: input.objective, assumptions: [],
      constraints: input.requiredConstraints, successCriteria: input.acceptanceBaseline, createdAt: issuedAt, revision: 1,
      steps: [{ id: 'read', title: 'Read approved file', description: 'Read the only approved input once', dependsOn: [],
        allowedTools: ['read_file'], expectedInputs: ['approved-input'], expectedOutputs: ['read observation'],
        successCriteria: [{ id: 'step-read', type: 'tool_called', target: 'read_file' }], maxAttempts: 1, optional: false }] },
    stepResources: [{ stepId: 'read', resourceIds: ['approved-input'] }],
    evidence: { purpose: 'INITIAL_PLAN', operationId: 'trusted-live-b-baseline', traceEventIds: [], reservationIds: [], validation: 'PASSED' } }
}

/** Only offline capabilities exist. CLI flags/env/Booleans cannot enable actual transport. */
export async function runStagedReadonlyE2E(rawInput: ReadonlyE2EInput): Promise<ReadonlyE2EResult> {
  const raw = Object.freeze({ ...rawInput, control: rawInput.control && Object.freeze({ ...rawInput.control }),
    allocation: rawInput.allocation && structuredClone(rawInput.allocation) })
  const clock = raw.clock ?? (() => new Date()), stage = raw.stage
  let detachCancellation = () => {}
  const counts = { supervisor: 0, executor: 0 }
  let configurationValidated = false, toolCalls = 0, fileDigestVerified = false, checkpointApproved = false
  let deterministicValidation: string | undefined, protocolFailure: string | undefined, toolCallId: string | undefined, toolFailure: string | undefined
  let owner: StaticTaskBudgetAllocation | undefined, inputFile: PinnedReadonlyInput | undefined, domain: ExecutionDomain | undefined
  const observations: ProtocolObservation[] = [], requestTrace: RequestTrace[] = []
  const finish = async (status: ReadonlyE2EResult['status'], code: string): Promise<ReadonlyE2EResult> => Object.freeze({
    stage, taskId: raw.taskId, runId: raw.runId, status, code: protocolFailure ?? toolFailure ?? code, configurationValidated,
    network: 'NETWORK_DISABLED', protocolValidation: 'SIMULATED_ONLY', modelRequests: Object.freeze({ ...counts }),
    toolCalls, fileDigestVerified, checkpointApproved, deterministicValidation,
    traceEventIds: Object.freeze([...new Set([...(owner?.trace.read() ?? []), ...(domain?.trace.read() ?? [])].map(event => event.event_id))]),
    requestTrace: Object.freeze([...requestTrace]), protocol: Object.freeze([...observations]),
    ...(owner ? { budget: await owner.snapshot() } : {}), realCostHardCap: 'NOT_SUPPORTED', realDualModelE2E: 'NOT_VERIFIED' })
  try {
    requireCondition(['LIVE-A', 'LIVE-B', 'LIVE-C'].includes(stage), 'STAGE_REQUIRED')
    const source = raw.transport && sources.get(raw.transport)
    requireCondition(source, 'NETWORK_DISABLED')
    const injectedControl = raw.control
    requireCondition(stage === 'LIVE-A' || (injectedControl?.kind === 'OFFLINE_CONTROL_FIXTURE'
      && injectedControl.approvals.readCurrent && injectedControl.humans.readCurrent), 'TRUSTED_CONTROL_SOURCE_REQUIRED')
    const issuedAt = clock().toISOString(), deadline = new Date(Date.parse(issuedAt) + 180000).toISOString()
    const context = new RuntimeContextFactory({ namespace: 'readonly-e2e' }).create({ task_id: raw.taskId, run_id: raw.runId,
      session_id: `session-${randomUUID()}`, agent_id: 'readonly-supervisor', agent_role: 'supervisor' })
    const allocation = raw.allocation ?? readonlyStageAllocation(stage)
    owner = StaticTaskBudgetAllocation.create({ supervisorContext: context, executorId: 'readonly-executor',
      authorizationId: `readonly-${stage}`, issuedAt, deadline, taskCap: allocation.taskCap,
      supervisorAllocation: allocation.supervisorAllocation, executorAllocation: allocation.executorAllocation })
    const approved = readonlyStageAllocation(stage)
    for (const role of ['supervisorAllocation', 'executorAllocation'] as const) {
      for (const dimension of BUDGET_USAGE_KEYS) requireCondition(owner[role][dimension] <= approved[role][dimension], 'STAGE_BUDGET_TOO_LARGE')
    }
    let deadlineTerminated = false, explicitlyCancelled = false, cancellation: Promise<void> | undefined
    const activeControllers = new Set<AbortController>()
    const authorityAvailable = () => !deadlineTerminated && Number.isFinite(clock().getTime())
      && clock().getTime() < Date.parse(deadline)
      && (!domain || !['BLOCKED', 'CANCELLED', 'FAILED', 'COMPLETED'].includes(domain.status))
    const terminateAtDeadline = () => {
      deadlineTerminated = true
      for (const controller of activeControllers) controller.abort()
      // ExecutionDomain has no VALIDATING status; these are its legal cancellable states.
      if (domain && ['ADMITTED', 'RUNNING', 'WAITING_FOR_CHECKPOINT'].includes(domain.status)) {
        cancellation ??= domain.cancel().catch(() => undefined)
      }
    }
    const checkDeadline = () => {
      if (explicitlyCancelled || raw.signal?.aborted) throw new RunnerStop('TASK_CANCELLED')
      if (deadlineTerminated || !Number.isFinite(clock().getTime()) || clock().getTime() >= Date.parse(deadline)) {
        terminateAtDeadline()
        throw new RunnerStop('TASK_DEADLINE_EXCEEDED')
      }
    }
    const onCancel = () => { explicitlyCancelled = true; terminateAtDeadline() }
    raw.signal?.addEventListener('abort', onCancel, { once: true })
    detachCancellation = () => raw.signal?.removeEventListener('abort', onCancel)
    if (raw.signal?.aborted) onCancel()
    // Restricts existing authority; never creates approval or changes the owner's generation.
    // readCurrent remains synchronous and pure, including the final Checkpoint commit check.
    const scopedLookup = <T>(lookup: TrustedAuthorizationLookup<T>): TrustedAuthorizationLookup<T> => Object.assign(
      async (ref: string) => {
        checkDeadline()
        const value = await lookup(ref)
        checkDeadline()
        return authorityAvailable() ? value : undefined
      }, { readCurrent: (ref: string) => authorityAvailable() ? lookup.readCurrent?.(ref) : undefined })
    const control = injectedControl && Object.freeze({ ...injectedControl,
      approvals: scopedLookup(injectedControl.approvals), humans: scopedLookup(injectedControl.humans) })
    const bounded = async <T>(operation: () => Promise<T>): Promise<T> => {
      checkDeadline()
      const controller = new AbortController()
      // Active transport waits already reject on abort. Let their existing Runtime
      // settlement finish before taking the final budget snapshot.
      const abort = () => { if (!activeControllers.size) controller.abort() }
      raw.signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => { terminateAtDeadline(); abort() }, Date.parse(deadline) - clock().getTime())
      try {
        const result = await abortable(controller.signal, operation)
        checkDeadline()
        return result
      } catch (error) {
        if (controller.signal.aborted || deadlineTerminated) {
          terminateAtDeadline()
          await cancellation
          throw new RunnerStop(explicitlyCancelled ? 'TASK_CANCELLED' : 'TASK_DEADLINE_EXCEEDED')
        }
        throw error
      } finally { clearTimeout(timer); raw.signal?.removeEventListener('abort', abort) }
    }
    checkDeadline()
    inputFile = await PinnedReadonlyInput.create(raw.filename, raw.expectedDigest)
    const pinned = inputFile
    const observe = async (role: Role, request: ProviderModelRequest, send: () => Promise<AgentStep>) => {
      requireCondition(request.invocation_identity.task_id === raw.taskId && request.invocation_identity.run_id === raw.runId
        && request.request_identity?.logical_request_id, 'REQUEST_IDENTITY_MISMATCH')
      let telemetry: ProviderRequestTelemetry | undefined
      try { const step = await send(); telemetry = step.provider_telemetry; return step }
      catch (error) { if (error instanceof ProviderError) telemetry = error.telemetry; throw error }
      finally { requestTrace.push(Object.freeze({ role, logicalRequestId: request.request_identity.logical_request_id,
        physicalAttemptIds: Object.freeze(telemetry?.physical_attempts.map(attempt => attempt.physical_attempt_id) ?? []),
        reservationIds: Object.freeze(telemetry?.physical_attempts.flatMap(attempt => attempt.budget_reservation_id ? [attempt.budget_reservation_id] : []) ?? []) })) }
    }
    class ObservedResponses extends OpenAIResponsesProvider {
      override request(request: ProviderModelRequest) { return observe('supervisor', request, () => super.request(request)) }
    }
    class ObservedChat extends OpenAICompatibleProvider {
      override request(request: ProviderModelRequest) { return observe('executor', request, () => super.request(request)) }
    }
    const fetchFor = (role: Role): typeof fetch => async (url, init) => {
      checkDeadline()
      const expectedUrl = role === 'supervisor' ? 'https://yunbay.xyz/v1/responses' : 'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      requireCondition(String(url) === expectedUrl && init?.method === 'POST'
        && body.model === (role === 'supervisor' ? supervisorModel.model_id : executorModel.model_id), 'REQUEST_ROUTE_MISMATCH')
      const max = stage === 'LIVE-A' ? 1 : role === 'supervisor' && stage === 'LIVE-B' ? 0 : 2
      requireCondition(counts[role] < max, 'STAGE_REQUEST_LIMIT')
      const ordinal = ++counts[role]
      const controller = new AbortController(), signal = controller.signal
      const abort = () => controller.abort()
      init?.signal?.addEventListener('abort', abort, { once: true })
      activeControllers.add(controller)
      let response: Response | undefined
      let usage: ReturnType<typeof strictUsage> | undefined, finishReason: string | undefined
      let requestId: string | undefined
      try {
        if (init?.signal?.aborted) abort()
        response = await abortable(signal, async () => {
          const received = await source(Object.freeze({ stage, role, ordinal, url: expectedUrl, body, signal }))
          if (signal.aborted) { cancelWithoutWaiting(() => received.body?.cancel() ?? Promise.resolve()); signal.throwIfAborted() }
          return received
        })
        const rawId = response.headers.get('x-request-id') ?? response.headers.get('x-tt-logid')
        requestId = rawId && /^[A-Za-z0-9._:-]{1,128}$/.test(rawId) && !rawId.includes('MINICODE_OFFLINE') ? rawId : undefined
        requireCondition(response.ok, 'PROVIDER_HTTP_FAILURE')
        const bytes = await readLimitedBody(response, signal, checkDeadline)
        let text: string
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
        catch { throw new RunnerStop('RAW_RESPONSE_UTF8_INVALID') }
        const data = JSON.parse(text) as Record<string, unknown>
        requireCondition(data.model === undefined || data.model === (role === 'supervisor' ? supervisorModel.model_id : executorModel.model_id), 'RAW_MODEL_MISMATCH')
        usage = strictUsage(data, role)
        if (role === 'executor') {
          const choices = data.choices as { finish_reason?: string; message?: Record<string, unknown> }[] | undefined
          requireCondition(Array.isArray(choices) && choices.length === 1 && choices[0]?.message?.role === 'assistant', 'ARK_CHOICE_INVALID')
          const choice = choices[0], message = choice.message!
          finishReason = choice.finish_reason
          if (ordinal === 1) {
            requireCondition(finishReason === 'tool_calls', 'ARK_FINISH_REASON_INVALID')
            const calls = message.tool_calls as { id?: string; type?: string; function?: { name?: string; arguments?: string } }[] | undefined
            requireCondition(Array.isArray(calls) && calls.length === 1, 'ARK_TOOL_COUNT_INVALID')
            const call = calls[0]
            requireCondition(typeof call.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(call.id)
              && call.type === 'function' && call.function?.name === 'read_file' && typeof call.function.arguments === 'string', 'ARK_TOOL_IDENTITY_INVALID')
            const args = z.object({ path: z.literal(pinned.filename), offset: z.literal(0).optional(),
              limit: z.number().int().min(1024).max(20000).optional() }).strict().safeParse(JSON.parse(call.function.arguments))
            requireCondition(args.success, 'ARK_TOOL_ARGUMENTS_OUTSIDE_SCOPE')
            toolCallId = call.id
          } else {
            requireCondition(finishReason === 'stop' && (!message.tool_calls || (Array.isArray(message.tool_calls) && message.tool_calls.length === 0))
              && typeof message.content === 'string' && message.content.trim(), 'ARK_FINAL_RESPONSE_INVALID')
            const messages = body.messages as { role?: string; tool_call_id?: string }[] | undefined
            const results = messages?.filter(message => message.role === 'tool')
            requireCondition(results?.length === 1 && results[0].tool_call_id === toolCallId && toolCalls === 1, 'ARK_TOOL_RESULT_MISSING')
          }
        } else {
          finishReason = String(data.status)
          requireCondition(finishReason === 'completed', 'RESPONSES_NOT_COMPLETED')
          const output = z.array(z.union([
            z.object({ type: z.literal('reasoning') }).passthrough(),
            z.object({ type: z.literal('message'), role: z.literal('assistant').optional(), status: z.literal('completed').optional(),
              content: z.array(z.object({ type: z.literal('output_text'), text: z.string() }).passthrough()) }).passthrough(),
          ])).safeParse(data.output)
          requireCondition(output.success && data.error == null && data.incomplete_details == null, 'SUPERVISOR_TEXT_ONLY_INVALID')
          requireCondition(output.data.flatMap(item => item.type === 'message' ? item.content.map(part => part.text) : []).join('').trim(), 'SUPERVISOR_TEXT_EMPTY')
        }
        signal.throwIfAborted()
        checkDeadline()
        observations.push(Object.freeze({ role, ordinal, status: response.status, accepted: true, finishReason, requestId, usage }))
        return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers })
      } catch (error) {
        protocolFailure = error instanceof RunnerStop ? error.code : signal.aborted
          ? explicitlyCancelled ? 'TASK_CANCELLED' : deadlineTerminated ? 'TASK_DEADLINE_EXCEEDED' : 'RESPONSE_BODY_TIMEOUT'
          : 'RAW_PROTOCOL_INVALID'
        controller.abort()
        if (response?.body && !response.body.locked) cancelWithoutWaiting(() => response!.body!.cancel())
        observations.push(Object.freeze({ role, ordinal, status: response?.status ?? 0, accepted: false, finishReason, requestId, usage, code: protocolFailure }))
        throw new RunnerStop(protocolFailure)
      } finally {
        init?.signal?.removeEventListener('abort', abort)
        activeControllers.delete(controller)
      }
    }
    const registry = new ProviderRegistry()
    const beforeAttempt = (role: Role) => {
      checkDeadline()
      if (role === 'executor' && counts.executor === 1) requireCondition(toolCalls === 1 && fileDigestVerified && !toolFailure, 'TOOL_EVIDENCE_REQUIRED_BEFORE_NEXT_REQUEST')
    }
    const capabilities = (tools: boolean) => createModelCapability({ chat: true, stream: false, tool_calling: tools, vision: false, context_window: null })
    const resolver = (reference: string) => ['env:MINICODE_SUPERVISOR_API_KEY', 'env:MINICODE_SECOND_PROVIDER_API_KEY'].includes(reference)
      ? 'MINICODE_OFFLINE_PROTOCOL_SENTINEL' : undefined
    registry.registerProvider(new ObservedResponses(createProviderConfiguration({ provider_id: supervisorModel.provider_id,
      type: 'openai-responses', base_url: 'https://yunbay.xyz/v1', auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY',
      models: [{ identity: supervisorModel, capabilities: capabilities(false) }],
      options: { stream: false, max_retries: 0, request_timeout_ms: 20000, max_output_tokens: 2048 } }),
    { credentialResolver: resolver, fetchImpl: fetchFor('supervisor'), beforePhysicalAttempt: () => beforeAttempt('supervisor') }))
    registry.registerProvider(new ObservedChat(createProviderConfiguration({ provider_id: executorModel.provider_id,
      type: 'openai-compatible', base_url: 'https://ark.cn-beijing.volces.com/api/v3', auth_reference: 'env:MINICODE_SECOND_PROVIDER_API_KEY',
      models: [{ identity: executorModel, capabilities: capabilities(true) }], options: { stream: false, max_retries: 0,
        request_timeout_ms: 20000, max_output_tokens: 256, chat_completions_path: '/chat/completions' } }),
    { credentialResolver: resolver, fetchImpl: fetchFor('executor'), beforePhysicalAttempt: () => beforeAttempt('executor') }))
    const router = new ExplicitModelRouter(registry, { supervisor: supervisorModel, executor: executorModel })
    const runtime = await owner.supervisorRuntime(router)
    const baseline: SupervisorPlanningInput = { objective: 'Successfully read the one approved UTF-8 input file once',
      requiredConstraints: ['Read only the approved input', 'No writes, shell, other tools, next steps or task retries'],
      authorizedTools: ['read_file'], authorizedResources: [{ id: 'approved-input', target: pinned.filename }],
      acceptanceBaseline: [{ id: 'task-read', type: 'tool_called', target: 'read_file' }], baselineRevision: 1,
      identity: { task_id: context.run.task_id, run_id: context.run.run_id, session_id: context.run.session_id, agent_id: context.identity.agent_id },
      callBudget: { grantId: owner.supervisorGrant.grant_id, grantDigest: budgetGrantDigest(owner.supervisorGrant) }, maxSteps: 1, maxStepAttempts: 1 }
    const allocationOwner = owner
    const assertAccounting = async () => {
      const snapshot = await allocationOwner.snapshot()
      requireCondition(!snapshot.accountingExceeded.length && !snapshot.roleAccountingExceeded.supervisor.length
        && !snapshot.roleAccountingExceeded.executor.length, 'ACCOUNTING_EXCEEDED')
    }
    configurationValidated = true
    checkDeadline()
    const proposal = stage === 'LIVE-B' ? controlPlan(baseline, issuedAt) : await bounded(() => new SupervisorPlanningService(runtime).createPlan(baseline))
    await assertAccounting()
    requireCondition(proposal.ok, proposal.ok ? '' : proposal.code)
    requireCondition(proposal.plan.steps.length === 1, 'ONE_STEP_REQUIRED')
    if (stage === 'LIVE-A') return finish('COMPLETED', 'LIVE_A_SIMULATED_PROTOCOL_PASS')
    requireCondition(control, 'TRUSTED_CONTROL_SOURCE_REQUIRED')
    const scope = await FileResourceScope.create({ context, policy_version: 'readonly-e2e-v1', resolution_base: path.dirname(pinned.filename),
      allowed_roots: [], allowed_files: [pinned.filename] })
    let toolGuard: () => void = () => { throw new RunnerStop('TOOL_NOT_ADMITTED') }
    const pinnedTool = pinned.tool(digest => { fileDigestVerified = digest === raw.expectedDigest }, () => toolGuard())
    const authorization = new SupervisorHandoffBridge({ baseline, supervisorContext: context,
      parentPermission: createPermissionContext({ agent_id: context.identity.agent_id, agent_role: 'supervisor', allowed_tools: ['read_file'], policy_version: 'readonly-e2e-v1' }),
      parentResourceScope: scope, parentBudgetGrant: owner.supervisorGrant, executorBudgetGrant: owner.executorGrant,
      executorId: owner.executorId, executorModelIdentity: { routing_profile: 'readonly-ark' }, mandatoryCheckpoints: ['readonly-checkpoint'],
      checkpointReviewPolicy: [{ checkpointId: 'readonly-checkpoint', semanticReview: stage === 'LIVE-C' ? 'REQUIRED' : 'NOT_REQUIRED', adoption: 'HUMAN_REQUIRED' }],
      baseTools: new ToolRegistry([{ ...pinnedTool, run: async (input, context) => {
        toolGuard(); toolCalls++
        try { return await pinnedTool.run(input, context) }
        catch (error) { toolFailure = error instanceof ReadonlyInputError ? error.code : 'READ_TOOL_FAILED'; throw error }
      } }]),
      registry: owner.registry, lookupApproval: control.approvals, clock })
    const prepared = await authorization.createCandidate(proposal, { handoffId: `handoff-${randomUUID()}`, assignmentId: `assignment-${randomUUID()}` })
    requireCondition(prepared.ok, prepared.ok ? '' : prepared.code)
    const candidate = prepared.candidate
    const approvalRef = await bounded(() => control.approve(candidate))
    requireCondition(approvalRef, 'HANDOFF_APPROVAL_REQUIRED')
    const admission = await bounded(() => authorization.admitCandidate(candidate, approvalRef))
    requireCondition(admission.ok, admission.ok ? '' : admission.code)
    domain = owner.registry.getByHandoffId(candidate.handoff.handoff_id)
    requireCondition(domain, 'DOMAIN_MISSING')
    const executionDomain = domain, authorizeDispatch = authorization.createExecutionAuthorizationGuard(candidate, approvalRef, domain)
    toolGuard = () => { checkDeadline(); executionDomain.assertExecutionAllowed('pinned descriptor read'); authorizeDispatch() }
    await bounded(async () => { await control.onDomain?.(executionDomain) })
    checkDeadline()
    const result = await bounded(() => new ExecutorSingleStepBridge(authorization, router, { maxModelRounds: 2, maxToolCalls: 1 }).execute({ domain: executionDomain,
      candidate, approvalRef, stepId: proposal.plan.steps[0].id, attemptId: 'readonly-single-attempt', executorId: allocationOwner.executorId,
      budgetGrantId: allocationOwner.executorGrant.grant_id, budgetGrantDigest: budgetGrantDigest(allocationOwner.executorGrant) }))
    deterministicValidation = result.deterministicValidation
    await assertAccounting()
    requireCondition(result.ok && result.evidenceComplete && fileDigestVerified && toolCalls === 1, result.code)
    requireCondition(result.deterministicValidation === 'PASS', 'DETERMINISTIC_NOT_PASS')
    if (stage === 'LIVE-B') return finish('COMPLETED', 'LIVE_B_SIMULATED_PROTOCOL_PASS')
    const checkpoint = getSingleStepCheckpoint(result, domain, 'readonly-checkpoint')
    requireCondition(checkpoint, 'CHECKPOINT_MISSING')
    const reviews = new SupervisorSemanticReviewService(runtime, authorization, undefined, clock)
    checkDeadline()
    const review = await bounded(() => reviews.reviewCheckpoint({ domain: executionDomain, candidate, result, approvalRef, checkpointId: 'readonly-checkpoint',
      supervisorIdentity: baseline.identity, callBudget: baseline.callBudget }))
    await assertAccounting()
    requireCondition(review.ok && review.opinionAdmissible, review.code)
    const request: SemanticReviewAdoptionRequest = { domain, candidate, result, approvalRef, checkpointId: 'readonly-checkpoint', review }
    const binding = new CheckpointControlDecisionBridge(authorization, async () => undefined).binding(request)
    const verified = await bounded(() => reviews.lookupVerifiedReview(review, request))
    requireCondition(verified.ok, verified.ok ? '' : verified.code)
    const humanConfirmationRef = await bounded(() => control.confirm(request, sha256Canonical(binding), verified.reviewDigest))
    requireCondition(humanConfirmationRef, 'PENDING_HUMAN_CONFIRMATION')
    checkDeadline()
    const adopted = await bounded(() => new SemanticReviewControlAdoptionBridge(authorization, reviews, control.humans, clock).adopt({ ...request, humanConfirmationRef }))
    checkpointApproved = adopted.checkpointApproved
    requireCondition(adopted.ok && checkpointApproved && checkpoint.status === 'APPROVED', adopted.code)
    return finish('COMPLETED', 'LIVE_C_SIMULATED_SINGLE_STEP_PASS')
  } catch (error) {
    const code = error instanceof RunnerStop || error instanceof ReadonlyInputError || error instanceof StaticTaskBudgetError ? error.code : 'RUNNER_STOPPED'
    return finish(code === 'PENDING_HUMAN_CONFIRMATION' || code === 'HANDOFF_APPROVAL_REQUIRED'
      || !counts.supervisor && !counts.executor ? 'BLOCKED' : 'FAILED', code)
  } finally { detachCancellation(); await inputFile?.close() }
}
