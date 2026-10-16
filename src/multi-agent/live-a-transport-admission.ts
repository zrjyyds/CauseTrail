import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import { RuntimeContextFactory } from '../runtime/agent-context.js'
import { createBudgetUsage, budgetGrantDigest } from '../runtime/budget/index.js'
import { currentPhysicalAttemptReservation } from '../runtime/budget/physical-attempt-budget.js'
import { RuntimeInvocationPreDispatchError } from '../runtime/context/runtime-invocation-lifecycle.js'
import { ProviderRegistry } from '../runtime/provider/provider-registry.js'
import { ExplicitModelRouter } from '../runtime/provider/model-router.js'
import { createModelCapability } from '../runtime/provider/model-types.js'
import { createProviderConfiguration } from '../runtime/provider/provider-configuration-registry.js'
import { OpenAIResponsesProvider } from '../runtime/provider/openai-responses-provider.js'
import { ProviderError } from '../runtime/provider/provider-errors.js'
import type { ProviderCredentialResolver } from '../runtime/provider/provider-credentials.js'
import type { ProviderModelRequest } from '../runtime/provider/base-model-provider.js'
import type { ProviderRequestTelemetry } from '../types.js'
import { estimateMessagesTokens } from '../utils/token-estimator.js'
import { StaticTaskBudgetAllocation } from './static-task-budget-allocation.js'
import type { LiveAIntent, LiveAUserApproval, LiveAUserAuthorizationSource } from './live-a-user-authorization.js'
import { SupervisorPlanningService, supervisorPlanningMessages, type SupervisorPlanningInput,
  type SupervisorPlanBinding, type SupervisorPlanningResult, type PlanParseCause } from './supervisor-planning-service.js'
import { abortable, cancelWithoutWaiting, readLimitedBody, strictUsage, validateSupervisorRaw,
  requireResponse as requireCondition, ResponseGuardError } from './response-body-guard.js'

const URL_FIXED = 'https://yunbay.xyz/v1/responses'
const CREDENTIAL_REF = 'env:MINICODE_SUPERVISOR_API_KEY'
const MODEL = Object.freeze({ provider_id: 'live-a-supervisor-responses', model_id: 'gpt-6.1-sol', model_version: 'configured-unverified' })
const TASK_MS = 180_000, HTTP_MS = 20_000, SETTLEMENT_MS = 100, OUTPUT_TOKENS = 2048, INPUT_TOKENS = 16_000
type LicenseState = 'UNUSED' | 'CONSUMED' | 'REVOKED' | 'EXPIRED'
type FailureStage = 'PRE_SEND' | 'FETCH' | 'HTTP_STATUS' | 'RESPONSE_BODY' | 'RESPONSE_PROTOCOL' | 'SUPERVISOR_PLAN' | 'POST_RESPONSE'
type FailureCause = 'HTTP_TIMEOUT' | 'TASK_CANCELLED' | 'TASK_DEADLINE_EXCEEDED' | 'AUTHORIZATION_REVOKED' | 'TRANSPORT_FAILURE' | 'UNKNOWN'
type FailureDiagnostic = Readonly<{ stage: FailureStage; cause: FailureCause }>
type TransportObservation = {
  httpStatus: number | null
  localWait: 'NOT_STARTED' | 'PENDING' | 'LOCAL_WAIT_FINISHED'
  underlyingFetch: 'NOT_CALLED' | 'PENDING' | 'FULFILLED' | 'REJECTED' | 'THREW_SYNCHRONOUSLY'
  responseBody: 'NOT_STARTED' | 'PENDING' | 'SUCCEEDED' | 'FAILED'
  bodyFailure?: 'SIZE_LIMIT_EXCEEDED' | 'HTTP_TIMEOUT' | 'TASK_CANCELLED' | 'TASK_DEADLINE_EXCEEDED'
    | 'AUTHORIZATION_REVOKED' | 'PROCESSING_FAILED'
}
// One observer per physical call. No rejection object or text is retained in diagnostics.
function observeFetchSettlement(pending: Promise<Response>, transport: TransportObservation, signal: AbortSignal, rejected: (error: unknown) => void): void {
  void pending.then(response => {
    transport.underlyingFetch = 'FULFILLED'
    if (signal.aborted) cancelWithoutWaiting(() => response.body?.cancel() ?? Promise.resolve())
  }, error => { transport.underlyingFetch = 'REJECTED'; rejected(error) })
}
export type LiveACapability = Readonly<{
  kind: 'TRUSTED_LIVE_A_ONE_SHOT'; userAuthorizationId: string; taskId: string; runId: string
  stage: 'LIVE-A'; role: 'supervisor'; providerType: 'openai-responses'; providerId: string; model: string
  method: 'POST'; url: string; credentialRef: string; grantId: string; grantDigest: string
  requestConstraintsDigest: string; deadline: string; authorizationGeneration: number
}>
type HostDependencies = Readonly<{
  // No default fetch or environment resolver: only a separately authorized host can assemble this.
  dispatchFetch: typeof fetch; credentialResolver: ProviderCredentialResolver; clock?: () => Date
}>
type AdmissionRecord = {
  capability: LiveACapability; dependencies: HostDependencies; owner: StaticTaskBudgetAllocation
  input: SupervisorPlanningInput; bodyDigest: string; state: LicenseState; generation: number; started: boolean
  controller: AbortController; timer: ReturnType<typeof setTimeout>; code?: string
  transport: TransportObservation; modelCompleted: boolean; physicalSends: number; logicalRequestId?: string
  reservationId?: string; expectedReservationId?: string; telemetry?: ProviderRequestTelemetry; inputEstimate: number
  userAuthorization?: { assertCurrent: () => void; consume: () => void }
  exactBody?: string
  phase: FailureStage; failure?: FailureDiagnostic; diagnosticsSealed?: boolean; planParseCause?: PlanParseCause
}
const records = new WeakMap<LiveACapability, AdmissionRecord>()
const taskClaims = new Set<string>()
const authorizationClaims = new Set<string>()
const issueSchema = z.object({ userAuthorizationId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  taskId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/), runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/) }).strict()
const runSchema = z.object({ taskId: z.string(), runId: z.string(), capability: z.custom<LiveACapability>(value =>
  !!value && typeof value === 'object' && records.has(value as LiveACapability)), signal: z.instanceof(AbortSignal).optional() }).strict()

// Diagnostics never retain exception text/objects and never change execution authority.
function diagnose(record: AdmissionRecord, cause: FailureCause): void {
  if (record.diagnosticsSealed) return
  record.failure ??= Object.freeze({ stage: record.phase, cause })
}
function signalCause(record: AdmissionRecord, http?: AbortSignal | null): FailureCause | undefined {
  if (record.code === 'TASK_CANCELLED' || record.code === 'TASK_DEADLINE_EXCEEDED' || record.code === 'AUTHORIZATION_REVOKED') return record.code
  if (http?.aborted) return 'HTTP_TIMEOUT'
  return undefined
}
function rejectionCause(error: unknown): FailureCause {
  // AbortError alone has no reliable provenance. Never read message, stack or cause.
  try {
    if (error instanceof DOMException) return 'UNKNOWN'
    if (error instanceof Error) {
      const prototype = Object.getPrototypeOf(error)
      if (prototype !== Error.prototype && prototype !== TypeError.prototype) return 'UNKNOWN'
      const name = Object.getOwnPropertyDescriptor(error, 'name')
      if (name && (!('value' in name) || !['Error', 'TypeError'].includes(name.value))) return 'UNKNOWN'
      return 'TRANSPORT_FAILURE'
    }
  } catch { /* Untrusted objects cannot affect the transport outcome. */ }
  return 'UNKNOWN'
}
function terminate(record: AdmissionRecord, code: string, state?: 'REVOKED' | 'EXPIRED'): void {
  if (record.state === 'UNUSED' && state) record.state = state
  if (!record.code) record.code = code
  diagnose(record, signalCause(record) ?? 'UNKNOWN')
  record.controller.abort(new ResponseGuardError(record.code))
  clearTimeout(record.timer)
}
function check(record: AdmissionRecord, unused = false): void {
  const now = (record.dependencies.clock ?? (() => new Date()))().getTime()
  if (!Number.isFinite(now) || now >= Date.parse(record.capability.deadline)) terminate(record, 'TASK_DEADLINE_EXCEEDED', 'EXPIRED')
  requireCondition(records.get(record.capability) === record && record.generation === record.capability.authorizationGeneration
    && !record.controller.signal.aborted && (!unused || record.state === 'UNUSED'), 'NETWORK_DISABLED')
  record.userAuthorization?.assertCurrent()
}
function checkDestination(input: Parameters<typeof fetch>[0], init?: RequestInit): void {
  requireCondition(typeof input === 'string', 'LIVE_A_DESTINATION_REJECTED')
  const url = new URL(input)
  requireCondition(input === URL_FIXED && url.protocol === 'https:' && url.hostname === 'yunbay.xyz'
    && !url.port && url.pathname === '/v1/responses' && !url.username && !url.password && !url.search && !url.hash
    && init?.method === 'POST' && init.redirect === 'error', 'LIVE_A_DESTINATION_REJECTED')
}

/** Low-level trusted primitive retained for offline fixtures, not a user-consent activation API.
 * Real host assembly must use createAuthorizedLiveAHost and an authoritative consent source.
 * This factory is deliberately absent from the CLI and public barrel.
 * The host attests prior user authorization; this cannot defend against arbitrary hostile local code. */
export function createTrustedLiveAHost(dependencies: HostDependencies) {
  // A consent-governed dependency bundle must never silently select the legacy primitive.
  requireCondition(!('authorizationSource' in dependencies), 'LIVE_A_USE_AUTHORIZED_HOST')
  const owned = new WeakSet<LiveACapability>()
  const hostDependencies = Object.freeze({ ...dependencies })
  requireCondition(typeof dependencies.dispatchFetch === 'function' && typeof dependencies.credentialResolver === 'function', 'NETWORK_DISABLED')
  return Object.freeze({
    issue(raw: z.input<typeof issueSchema>): LiveACapability {
      const input = issueSchema.parse(raw)
      const claim = sha256Canonical([input.taskId, input.runId])
      requireCondition(!taskClaims.has(claim) && !authorizationClaims.has(input.userAuthorizationId), 'LIVE_A_AUTHORIZATION_ALREADY_ISSUED')
      const issuedAt = (hostDependencies.clock ?? (() => new Date()))().toISOString()
      const deadline = new Date(Date.parse(issuedAt) + TASK_MS).toISOString()
      const context = new RuntimeContextFactory({ namespace: 'live-a-admission' }).create({ task_id: input.taskId, run_id: input.runId,
        session_id: `session-${randomUUID()}`, agent_id: 'live-a-supervisor', agent_role: 'supervisor' })
      const allocation = createBudgetUsage({ turns: 1, provider_attempts: 1, input_tokens: INPUT_TOKENS, output_tokens: OUTPUT_TOKENS })
      const owner = StaticTaskBudgetAllocation.create({ supervisorContext: context, executorId: 'unallocated-live-a-executor',
        authorizationId: input.userAuthorizationId, issuedAt, deadline, taskCap: allocation,
        supervisorAllocation: allocation, executorAllocation: createBudgetUsage() })
      const baseline: SupervisorPlanningInput = { objective: 'Propose one text-only acknowledgement step; do not execute it',
        requiredConstraints: ['No tools, file access, delegation, execution or additional requests'], authorizedTools: [], authorizedResources: [],
        acceptanceBaseline: [{ id: 'ack', type: 'text_contains', expected: 'ACK' }], baselineRevision: 1,
        identity: { task_id: input.taskId, run_id: input.runId, session_id: context.run.session_id, agent_id: context.identity.agent_id },
        callBudget: { grantId: owner.supervisorGrant.grant_id, grantDigest: budgetGrantDigest(owner.supervisorGrant) }, maxSteps: 1, maxStepAttempts: 1 }
      const binding: SupervisorPlanBinding = { identity: baseline.identity, baselineRevision: 1,
        baselineDigest: sha256Canonical({ objective: baseline.objective, constraints: baseline.requiredConstraints,
          acceptance: baseline.acceptanceBaseline, revision: 1 }),
        authorityDigest: sha256Canonical({ tools: [], resources: [], maxSteps: 1, maxStepAttempts: 1 }), ...baseline.callBudget }
      const messages = supervisorPlanningMessages(baseline, binding)
      const inputEstimate = estimateMessagesTokens(messages)
      requireCondition(inputEstimate <= INPUT_TOKENS, 'LIVE_A_INPUT_ESTIMATE_EXCEEDED')
      const bodyDigest = sha256Canonical({ model: MODEL.model_id, input: messages, tools: [], stream: false, max_output_tokens: OUTPUT_TOKENS })
      const capability: LiveACapability = Object.freeze({ kind: 'TRUSTED_LIVE_A_ONE_SHOT', ...input,
        stage: 'LIVE-A', role: 'supervisor', providerType: 'openai-responses', providerId: MODEL.provider_id, model: MODEL.model_id,
        method: 'POST', url: URL_FIXED, credentialRef: CREDENTIAL_REF, grantId: owner.supervisorGrant.grant_id,
        grantDigest: budgetGrantDigest(owner.supervisorGrant), requestConstraintsDigest: bodyDigest, deadline, authorizationGeneration: 1 })
      const record: AdmissionRecord = { capability, dependencies: hostDependencies, owner, input: baseline, bodyDigest,
        state: 'UNUSED', phase: 'PRE_SEND', generation: 1, started: false, controller: new AbortController(),
        timer: setTimeout(() => terminate(record, 'TASK_DEADLINE_EXCEEDED', 'EXPIRED'), TASK_MS),
        transport: { httpStatus: null, localWait: 'NOT_STARTED', underlyingFetch: 'NOT_CALLED', responseBody: 'NOT_STARTED' },
        modelCompleted: false, physicalSends: 0, inputEstimate }
      record.timer.unref()
      records.set(capability, record); owned.add(capability); taskClaims.add(claim); authorizationClaims.add(input.userAuthorizationId)
      return capability
    },
    revoke(capability: LiveACapability): void {
      requireCondition(owned.has(capability), 'NETWORK_DISABLED')
      const record = records.get(capability)!
      record.generation++
      terminate(record, 'AUTHORIZATION_REVOKED', 'REVOKED')
    },
    inspect(capability: LiveACapability) {
      requireCondition(owned.has(capability), 'NETWORK_DISABLED')
      const record = records.get(capability)!
      try { check(record) } catch { /* Report irreversible terminal state without restoring authority. */ }
      return Object.freeze({ state: record.state, generation: record.generation, terminated: record.controller.signal.aborted })
    },
    async query(taskId: string, runId: string, capability: LiveACapability) {
      requireCondition(owned.has(capability) && capability.taskId === taskId && capability.runId === runId, 'NETWORK_DISABLED')
      return observation(records.get(capability)!)
    },
  })
}

async function observation(record: AdmissionRecord) {
  const ledger = await (await record.owner.supervisorBudget()).getLedgerSnapshot()
  const modelRecords = ledger.reservations.filter(item => item.operation.kind === 'MODEL_REQUEST')
  const settled = record.modelCompleted && modelRecords.length <= 1
    && modelRecords.every(item => item.state !== 'RESERVED')
    && ledger.reservations.every(item => item.state !== 'RESERVED')
    && (!record.physicalSends || (modelRecords.length === 1 && modelRecords[0].state === 'COMMITTED'))
  return Object.freeze({ taskId: record.capability.taskId, runId: record.capability.runId,
    grantId: record.capability.grantId, grantDigest: record.capability.grantDigest, ledgerId: ledger.ledger_id,
    logicalRequestId: record.logicalRequestId, reservationIds: Object.freeze(modelRecords.map(item => item.reservation_id)),
    modelOperationIds: Object.freeze(modelRecords.map(item => item.operation.operation_id)),
    physicalAttemptIds: Object.freeze(record.telemetry?.physical_attempts.map(item => item.physical_attempt_id) ?? []),
    physicalAttemptReservationId: record.reservationId,
    physicalSends: record.physicalSends, inputEstimate: record.inputEstimate,
    ...(record.failure ? { failure: record.failure } : {}),
    ...(record.planParseCause ? { planParseCause: record.planParseCause } : {}),
    // Copy scalar observations: late Fetch settlement cannot mutate a returned snapshot.
    transport: Object.freeze({ ...record.transport, remote: 'REMOTE_COMPLETION_UNKNOWN' as const }),
    model: record.modelCompleted ? 'MODEL_PROCESSING_COMPLETED' as const : 'MODEL_PROCESSING_PENDING' as const,
    accounting: settled ? 'BUDGET_SETTLEMENT_COMPLETED' as const : 'ACCOUNTING_UNCERTAIN' as const,
    snapshotKind: 'OBSERVATION_AT_QUERY_TIME' as const, ledger,
    traceEventIds: Object.freeze(record.owner.trace.read().map(event => event.event_id)),
    cost: 'NOT_MEASURED' as const, realCostHardCap: 'NOT_SUPPORTED' as const })
}

export type LiveAObservation = Awaited<ReturnType<typeof observation>>
export type LiveAResult = Readonly<{ status: 'COMPLETED' | 'FAILED' | 'BLOCKED'; code: string;
  network: 'NETWORK_DISABLED' | 'HOST_TRANSPORT_ONLY'; planningValidated: boolean; observation?: LiveAObservation }>

async function waitForProcessing(processing: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { await Promise.race([processing.catch(() => undefined), new Promise<void>(resolve => { timer = setTimeout(resolve, SETTLEMENT_MS) })]) }
  finally { clearTimeout(timer) }
}

/** No default transport/credential path exists. Only host-issued capabilities reach composition. */
export async function runLiveAOneShot(raw: Readonly<{ taskId: string; runId: string; capability?: LiveACapability; signal?: AbortSignal }>): Promise<LiveAResult> {
  const parsed = runSchema.safeParse(raw)
  if (!parsed.success) return Object.freeze({ status: 'BLOCKED', code: 'NETWORK_DISABLED', network: 'NETWORK_DISABLED', planningValidated: false })
  const { capability, signal: external } = parsed.data
  const record = records.get(capability)!
  try {
    check(record, true)
    requireCondition(capability.taskId === parsed.data.taskId && capability.runId === parsed.data.runId && !record.started, 'NETWORK_DISABLED')
  } catch { return Object.freeze({ status: 'BLOCKED', code: 'NETWORK_DISABLED', network: 'NETWORK_DISABLED', planningValidated: false }) }
  record.started = true
  const cancel = () => terminate(record, 'TASK_CANCELLED', 'REVOKED')
  external?.addEventListener('abort', cancel, { once: true })
  if (external?.aborted) cancel()
  let credential: string | undefined
  let failure: string | undefined
  const preDispatchFailure = (code: string): never => {
    failure = code
    throw new RuntimeInvocationPreDispatchError(record.input.identity, code)
  }
  const fetchBounded: typeof fetch = async (url, init) => {
    const transport = record.transport
    transport.localWait = 'PENDING'
    const controller = new AbortController()
    const abort = () => { diagnose(record, signalCause(record, init?.signal) ?? 'UNKNOWN'); controller.abort() }
    const taskSignal = record.controller.signal
    init?.signal?.addEventListener('abort', abort, { once: true })
    taskSignal.addEventListener('abort', abort, { once: true })
    let response: Response | undefined
    try {
      // No await from the final authority check through the actual transport invocation.
      try {
        check(record, true); checkDestination(url, init)
        requireCondition(!init?.signal?.aborted && !taskSignal.aborted, 'LIVE_A_CANCELLED_BEFORE_SEND')
        requireCondition(typeof init?.body === 'string' && sha256Canonical(JSON.parse(init.body)) === record.bodyDigest, 'LIVE_A_PAYLOAD_REJECTED')
        requireCondition(record.exactBody === undefined || init.body === record.exactBody, 'LIVE_A_BODY_BYTES_REJECTED')
        const headers = new Headers(init?.headers)
        let headerCount = 0
        headers.forEach(() => { headerCount++ })
        requireCondition(credential && headers.get('authorization') === `Bearer ${credential}`
          && headers.get('content-type') === 'application/json' && headerCount === 2, 'LIVE_A_HEADERS_REJECTED')
        const reservation = currentPhysicalAttemptReservation()
        requireCondition(reservation && reservation === record.expectedReservationId && record.logicalRequestId
          && !record.reservationId && capability.grantId === record.owner.supervisorGrant.grant_id
          && capability.grantDigest === budgetGrantDigest(record.owner.supervisorGrant), 'LIVE_A_PHYSICAL_ADMISSION_REQUIRED')
        record.userAuthorization?.consume()
        record.reservationId = reservation
      } catch (error) { preDispatchFailure(error instanceof ResponseGuardError ? error.code : 'LIVE_A_REQUEST_REJECTED') }
      record.state = 'CONSUMED'
      record.physicalSends++
      transport.underlyingFetch = 'PENDING'
      let pending: Promise<Response>
      record.phase = 'FETCH'
      try {
        pending = record.dependencies.dispatchFetch(URL_FIXED, { method: 'POST', body: init!.body,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${credential!}` }, redirect: 'error', signal: controller.signal })
      } catch (error) { transport.underlyingFetch = 'THREW_SYNCHRONOUSLY'; diagnose(record, signalCause(record, init?.signal) ?? rejectionCause(error)); throw error }
      // Fulfillment means headers are available, not body completion or remote termination.
      observeFetchSettlement(pending, transport, controller.signal, error => { diagnose(record, signalCause(record, init?.signal) ?? rejectionCause(error)) })
      response = await abortable(controller.signal, async () => {
        const received = await pending
        if (controller.signal.aborted) { cancelWithoutWaiting(() => received.body?.cancel() ?? Promise.resolve()); controller.signal.throwIfAborted() }
        return received
      })
      record.phase = 'HTTP_STATUS'
      const status = response.status
      transport.httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
      requireCondition(response.ok && !response.redirected, 'PROVIDER_HTTP_FAILURE')
      record.phase = 'RESPONSE_BODY'
      transport.responseBody = 'PENDING'
      const bytes = await readLimitedBody(response, controller.signal, () => check(record))
      record.phase = 'RESPONSE_PROTOCOL'
      let data: Record<string, unknown>
      try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Record<string, unknown> }
      catch { throw new ResponseGuardError('RAW_RESPONSE_ENCODING_OR_JSON_INVALID') }
      requireCondition(data && typeof data === 'object' && !Array.isArray(data) && data.model === MODEL.model_id, 'RAW_MODEL_MISMATCH')
      strictUsage(data, 'supervisor'); validateSupervisorRaw(data)
      controller.signal.throwIfAborted(); check(record)
      const headers = new Headers(response.headers)
      headers.delete('content-length'); headers.delete('content-encoding')
      const boundedResponse = new Response(bytes, { status: response.status, statusText: response.statusText, headers })
      // Includes bounded reading, UTF-8/JSON and raw protocol validation, before Adapter parsing.
      transport.responseBody = 'SUCCEEDED'
      record.phase = 'POST_RESPONSE'
      return boundedResponse
    } catch (error) {
      diagnose(record, signalCause(record, init?.signal) ?? (record.phase === 'FETCH' ? rejectionCause(error) : 'UNKNOWN'))
      if (transport.responseBody === 'PENDING') {
        transport.responseBody = 'FAILED'
        transport.bodyFailure = record.code === 'TASK_CANCELLED' || record.code === 'TASK_DEADLINE_EXCEEDED'
          || record.code === 'AUTHORIZATION_REVOKED' ? record.code
          : init?.signal?.aborted ? 'HTTP_TIMEOUT'
            : error instanceof ResponseGuardError && error.code === 'RAW_RESPONSE_TOO_LARGE' ? 'SIZE_LIMIT_EXCEEDED' : 'PROCESSING_FAILED'
      }
      controller.abort()
      if (response?.body && !response.body.locked) cancelWithoutWaiting(() => response!.body!.cancel())
      if (error instanceof RuntimeInvocationPreDispatchError && record.physicalSends === 0) throw error
      failure = record.code ?? (error instanceof ResponseGuardError ? error.code : init?.signal?.aborted ? 'HTTP_TIMEOUT' : 'LIVE_A_TRANSPORT_FAILED')
      throw new ResponseGuardError(failure)
    } finally {
      transport.localWait = 'LOCAL_WAIT_FINISHED'
      init?.signal?.removeEventListener('abort', abort)
      taskSignal.removeEventListener('abort', abort)
    }
  }
  class ObservedSupervisor extends OpenAIResponsesProvider {
    override async request(request: ProviderModelRequest) {
      try {
        check(record, true)
        requireCondition(!record.logicalRequestId && request.request_identity?.logical_request_id
          && sha256Canonical(request.invocation_identity) === sha256Canonical(record.input.identity)
          && sha256Canonical(request.model) === sha256Canonical(MODEL) && !request.tools.length
          && sha256Canonical(request.messages) === sha256Canonical(supervisorPlanningMessages(record.input, bindingFor(record))), 'LIVE_A_REQUEST_IDENTITY_REJECTED')
      } catch { return preDispatchFailure('LIVE_A_REQUEST_IDENTITY_REJECTED') }
      record.logicalRequestId = request.request_identity!.logical_request_id
      try {
        const ledger = await (await record.owner.supervisorBudget()).getLedgerSnapshot()
        check(record, true)
        const reservations = ledger.reservations.filter(item => item.operation.kind === 'MODEL_REQUEST')
        requireCondition(ledger.grant_id === capability.grantId && ledger.grant_digest === capability.grantDigest
          && reservations.length === 1 && reservations[0].state === 'RESERVED', 'LIVE_A_BUDGET_BINDING_REJECTED')
        record.expectedReservationId = reservations[0].reservation_id
      } catch { return preDispatchFailure('LIVE_A_BUDGET_BINDING_REJECTED') }
      try { const step = await super.request(request); record.telemetry = step.provider_telemetry; return step }
      catch (error) { if (error instanceof ProviderError) record.telemetry = error.telemetry; throw error }
    }
  }
  const processing = (async (): Promise<SupervisorPlanningResult> => {
    check(record, true)
    const registry = new ProviderRegistry()
    registry.registerProvider(new ObservedSupervisor(createProviderConfiguration({ provider_id: MODEL.provider_id,
      type: 'openai-responses', base_url: 'https://yunbay.xyz/v1', auth_reference: CREDENTIAL_REF,
      models: [{ identity: MODEL, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
      options: { stream: false, max_retries: 0, request_timeout_ms: HTTP_MS, max_output_tokens: OUTPUT_TOKENS } }), {
      fetchImpl: fetchBounded,
      credentialResolver: reference => {
        check(record, true)
        checkDestination(capability.url, { method: capability.method, redirect: 'error' })
        requireCondition(reference === CREDENTIAL_REF && record.logicalRequestId, 'LIVE_A_CREDENTIAL_REJECTED')
        try { credential = record.dependencies.credentialResolver(reference)?.trim() || undefined }
        catch { return preDispatchFailure('LIVE_A_CREDENTIAL_UNAVAILABLE') }
        check(record, true)
        return credential
      },
    }))
    const router = new ExplicitModelRouter(registry, { supervisor: MODEL })
    const runtime = await record.owner.supervisorRuntime(router)
    check(record, true)
    return new SupervisorPlanningService(runtime).createPlan(record.input)
  })().finally(() => { record.modelCompleted = true; credential = undefined })
  let planningSucceeded = false
  let planningFailureCode: string | undefined
  try {
    const result = await abortable(record.controller.signal, () => processing)
    check(record)
    if (result.ok) planningSucceeded = true
    else {
      // Snapshot authoritative fields before reading optional, potentially hostile diagnostics.
      const stage = result.stage, code = result.code
      planningFailureCode = code
      if (['PARSE', 'VALIDATION', 'BINDING'].includes(stage)) record.phase = 'SUPERVISOR_PLAN'
      if (!record.diagnosticsSealed && !record.failure && stage === 'PARSE' && code === 'INVALID_PLAN_ENVELOPE') {
        let cause: unknown
        try { cause = result.planParseCause } catch { /* Diagnostic access cannot change the planning outcome. */ }
        // A diagnostic accessor may synchronously cancel the session. Preserve that first failure.
        if (!record.diagnosticsSealed && !record.failure && !record.controller.signal.aborted) {
          record.planParseCause = cause === 'MODEL_JSON_INVALID' || cause === 'ENVELOPE_SCHEMA_INVALID'
            || cause === 'TASKPLAN_PARSE_INVALID' ? cause : 'UNKNOWN'
        }
      }
      diagnose(record, 'UNKNOWN')
    }
  } catch { diagnose(record, signalCause(record) ?? 'UNKNOWN'); failure = record.code ?? failure ?? 'LIVE_A_PROCESSING_FAILED' }
  finally {
    await waitForProcessing(processing)
  }
  let observed: LiveAObservation
  try {
    observed = await observation(record)
    if (external?.aborted) cancel()
    try { check(record) } catch { failure = record.code ?? failure ?? 'LIVE_A_AUTHORIZATION_TERMINATED' }
  } finally {
    external?.removeEventListener('abort', cancel)
    clearTimeout(record.timer)
  }
  const exceeded = observed.ledger.consumed.input_tokens > INPUT_TOKENS || observed.ledger.consumed.output_tokens > OUTPUT_TOKENS
  const success = planningSucceeded && !failure && !record.controller.signal.aborted && !exceeded
  if (!success && record.state === 'UNUSED') terminate(record, failure ?? 'LIVE_A_NOT_DISPATCHED', 'REVOKED')
  // Final checks may first diagnose a failure after the ledger snapshot was captured.
  if (record.failure && observed.failure !== record.failure) observed = Object.freeze({ ...observed, failure: record.failure })
  record.diagnosticsSealed = true
  return Object.freeze({ status: success ? 'COMPLETED' : record.physicalSends ? 'FAILED' : 'BLOCKED',
    code: success ? 'LIVE_A_PROTOCOL_AND_PLAN_ACCEPTED' : failure ?? (exceeded ? 'ACCOUNTING_EXCEEDED' : planningFailureCode ?? 'LIVE_A_FAILED'),
    network: record.physicalSends ? 'HOST_TRANSPORT_ONLY' : 'NETWORK_DISABLED', planningValidated: success, observation: observed })
}

function bindingFor(record: AdmissionRecord): SupervisorPlanBinding {
  const input = record.input
  return { identity: input.identity, baselineRevision: input.baselineRevision,
    baselineDigest: sha256Canonical({ objective: input.objective, constraints: input.requiredConstraints, acceptance: input.acceptanceBaseline, revision: input.baselineRevision }),
    authorityDigest: sha256Canonical({ tools: input.authorizedTools, resources: input.authorizedResources, maxSteps: input.maxSteps, maxStepAttempts: input.maxStepAttempts }), ...input.callBudget }
}

const approvalSchema = z.object({ authorizationId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  intentId: z.string(), taskId: z.string(), runId: z.string(), intentDigest: z.string(),
  authorizationGeneration: z.number().int().positive(), approvalState: z.enum(['APPROVED', 'REVOKED']),
  approvedScope: z.string(), approvedAt: z.string().datetime(), expiresAt: z.string().datetime(),
  consumedState: z.enum(['UNUSED', 'CONSUMED']) }).strict()
const blockedActivation = (): LiveAResult => Object.freeze({ status: 'BLOCKED', code: 'NETWORK_DISABLED',
  network: 'NETWORK_DISABLED', planningValidated: false })
const bodyBytesDigest = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex')

export type LiveAIntentDisclosure = Readonly<{
  intent: LiveAIntent
  completePrompt: readonly Readonly<{ role: string; content: string }>[]
  exactRequestBody: string; inputTokenEstimate: number; authorizationExpiry: string; costWarning: string
}>

/** Consent-governed host assembly. No UI, environment resolver, default Fetch, or approval writer.
 * Only this host's opaque intents can activate its private low-level capabilities. Ordinary
 * callers cannot inject receipts, change dependencies or obtain the low-level issue primitive.
 * Local code allowed to construct other trusted hosts remains outside this authority boundary.
 */
export function createAuthorizedLiveAHost(dependencies: HostDependencies & { authorizationSource: LiveAUserAuthorizationSource }) {
  const source = dependencies.authorizationSource
  requireCondition(source && typeof source.readCurrent === 'function' && typeof source.consume === 'function'
    && typeof source.subscribe === 'function', 'LIVE_A_AUTHORITY_REQUIRED')
  const read = source.readCurrent.bind(source), consume = source.consume.bind(source), subscribe = source.subscribe.bind(source)
  const clock = dependencies.clock ?? (() => new Date())
  const low = createTrustedLiveAHost({ dispatchFetch: dependencies.dispatchFetch,
    credentialResolver: dependencies.credentialResolver, clock: dependencies.clock })
  type Prepared = { intent: LiveAIntent; capability: LiveACapability; record: AdmissionRecord; activated: boolean
    consumed: boolean; consumption: 'NOT_ATTEMPTED' | 'UNKNOWN' | 'CONSUMED'
    terminal: boolean; approval?: LiveAUserApproval; assertCurrent: () => void }
  const prepared = new WeakMap<LiveAIntent, Prepared>()
  const owned = (intent: LiveAIntent): Prepared => {
    const item = intent && typeof intent === 'object' ? prepared.get(intent) : undefined
    requireCondition(item, 'NETWORK_DISABLED')
    return item
  }
  return Object.freeze({
    prepareLiveAIntent(): LiveAIntent {
      const intentId = `intent-${randomUUID()}`
      const capability = low.issue({ userAuthorizationId: intentId, taskId: `task-${randomUUID()}`, runId: `run-${randomUUID()}` })
      const record = records.get(capability)!
      const messages = supervisorPlanningMessages(record.input, bindingFor(record))
      // Matches the existing Responses adapter's JSON.stringify payload, including property order.
      const body = JSON.stringify({ model: MODEL.model_id, input: messages, tools: [], stream: false, max_output_tokens: OUTPUT_TOKENS })
      const fields = { intentId, taskId: capability.taskId, runId: capability.runId, stage: 'LIVE-A' as const, role: 'supervisor' as const,
        providerType: 'openai-responses' as const, model: 'gpt-6.1-sol' as const, method: 'POST' as const, url: URL_FIXED, credentialRef: CREDENTIAL_REF,
        completePromptDigest: sha256Canonical(messages), requestPayloadDigest: bodyBytesDigest(body),
        requestConstraintsDigest: capability.requestConstraintsDigest, budgetGrantId: capability.grantId, budgetGrantDigest: capability.grantDigest,
        maxLogicalRequests: 1 as const, maxPhysicalSends: 1 as const, maxInputTokens: 16000 as const, maxOutputTokens: 2048 as const,
        httpTimeoutMs: 20000 as const, httpRetries: 0 as const, taskRetries: 0 as const, allowedTools: Object.freeze([]) as readonly [],
        absoluteDeadline: capability.deadline, authorizationGeneration: 1 }
      const intent: LiveAIntent = Object.freeze({ ...fields, intentDigest: sha256Canonical(fields) })
      const item: Prepared = { intent, capability, record, activated: false, consumed: false, consumption: 'NOT_ATTEMPTED', terminal: false,
        assertCurrent: () => {
          try {
            const now = clock().getTime()
            requireCondition(item.activated && !item.terminal && Number.isFinite(now) && now < Date.parse(intent.absoluteDeadline), 'LIVE_A_USER_AUTHORIZATION_INVALID')
            const current = approvalSchema.parse(read(intentId))
            requireCondition(current.intentId === intentId && current.taskId === intent.taskId && current.runId === intent.runId
              && current.intentDigest === intent.intentDigest && current.approvedScope === intent.intentDigest
              && current.authorizationGeneration === intent.authorizationGeneration && current.approvalState === 'APPROVED'
              && Date.parse(current.approvedAt) <= now && Date.parse(current.expiresAt) > now
              && Date.parse(current.expiresAt) <= Date.parse(intent.absoluteDeadline)
              && Date.parse(current.approvedAt) < Date.parse(current.expiresAt)
              && current.consumedState === (item.consumed ? 'CONSUMED' : 'UNUSED'), 'LIVE_A_USER_AUTHORIZATION_INVALID')
            if (item.approval) {
              requireCondition(sha256Canonical(current) === sha256Canonical({ ...item.approval,
                consumedState: item.consumed ? 'CONSUMED' : 'UNUSED' }), 'LIVE_A_USER_AUTHORIZATION_CHANGED')
            } else item.approval = Object.freeze(current)
          } catch {
            item.terminal = true
            terminate(record, 'AUTHORIZATION_REVOKED', 'REVOKED')
            throw new ResponseGuardError('LIVE_A_USER_AUTHORIZATION_INVALID')
          }
        } }
      record.exactBody = body
      record.userAuthorization = Object.freeze({ assertCurrent: item.assertCurrent, consume: () => {
        item.assertCurrent()
        requireCondition(!item.consumed && item.approval, 'LIVE_A_USER_AUTHORIZATION_CONSUMED')
        // The trusted authority performs a synchronous compare-and-consume; no await or
        // caller callbacks may intervene before the existing license consumption/dispatch.
        item.consumption = 'UNKNOWN'
        try { requireCondition(consume(item.approval) === true, 'LIVE_A_USER_AUTHORIZATION_CONSUME_FAILED') }
        catch {
          item.terminal = true; terminate(record, 'AUTHORIZATION_REVOKED', 'REVOKED')
          throw new ResponseGuardError('LIVE_A_USER_AUTHORIZATION_CONSUME_FAILED')
        }
        item.consumed = true
        item.consumption = 'CONSUMED'
        item.assertCurrent()
      } })
      prepared.set(intent, item)
      return intent
    },
    describeLiveAIntent(intent: LiveAIntent): LiveAIntentDisclosure {
      const item = owned(intent), body = item.record.exactBody!
      requireCondition(bodyBytesDigest(body) === intent.requestPayloadDigest
        && sha256Canonical(JSON.parse(body)) === intent.requestConstraintsDigest, 'LIVE_A_DISCLOSURE_INVALID')
      // Read the original bytes; never regenerate the prompt or serialize another request.
      const input = JSON.parse(body).input as { role: string; content: string }[]
      const completePrompt = Object.freeze(input.map(message => Object.freeze({ role: message.role, content: message.content })))
      requireCondition(sha256Canonical(completePrompt) === intent.completePromptDigest, 'LIVE_A_DISCLOSURE_INVALID')
      return Object.freeze({ intent, completePrompt, exactRequestBody: body, inputTokenEstimate: item.record.inputEstimate,
        authorizationExpiry: intent.absoluteDeadline,
        costWarning: 'A real API request may incur charges. No exact monetary hard cap. Input tokens are estimated.' })
    },
    // Synchronous assertions for the owning composition, not new issuance or consumption APIs.
    assertLiveACredentialAccess(intent: LiveAIntent): void {
      const item = owned(intent), record = item.record
      check(record, true)
      requireCondition(item.activated && record.started && record.logicalRequestId && record.expectedReservationId,
        'LIVE_A_CREDENTIAL_REJECTED')
    },
    assertConsumedLiveADispatch(intent: LiveAIntent): void {
      const item = owned(intent), record = item.record
      check(record)
      requireCondition(item.activated && item.consumed && record.state === 'CONSUMED' && record.physicalSends === 1
        && record.reservationId && record.reservationId === currentPhysicalAttemptReservation()
        && record.reservationId === record.expectedReservationId, 'LIVE_A_PHYSICAL_ADMISSION_REQUIRED')
    },
    async activateApprovedLiveA(raw: Readonly<{ intent: LiveAIntent; signal?: AbortSignal }>): Promise<LiveAResult> {
      const parsed = z.object({ intent: z.custom<LiveAIntent>(value => !!value && typeof value === 'object' && prepared.has(value as LiveAIntent)),
        signal: z.instanceof(AbortSignal).optional() }).strict().safeParse(raw)
      if (!parsed.success) return blockedActivation()
      const item = owned(parsed.data.intent)
      if (item.activated || item.terminal) return blockedActivation()
      item.activated = true
      let detach: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined
      try {
        item.assertCurrent()
        detach = subscribe(item.intent.intentId, () => { try { item.assertCurrent() } catch { /* Already terminal and aborted. */ } })
        requireCondition(typeof detach === 'function', 'LIVE_A_AUTHORITY_SUBSCRIPTION_REQUIRED')
        item.assertCurrent()
        timer = setTimeout(() => { item.terminal = true; terminate(item.record, 'AUTHORIZATION_REVOKED', 'EXPIRED') },
          Date.parse(item.approval!.expiresAt) - clock().getTime())
        return await runLiveAOneShot({ taskId: item.intent.taskId, runId: item.intent.runId, capability: item.capability, signal: parsed.data.signal })
      } catch {
        item.terminal = true; terminate(item.record, 'AUTHORIZATION_REVOKED', 'REVOKED')
        return blockedActivation()
      } finally {
        clearTimeout(timer)
        try { detach?.() } catch { /* Disposer errors cannot restore consumed authority. */ }
      }
    },
    revoke(intent: LiveAIntent): void {
      const item = owned(intent)
      item.terminal = true
      low.revoke(item.capability)
    },
    async query(intent: LiveAIntent) {
      const item = owned(intent)
      if (item.activated) { try { item.assertCurrent() } catch { /* Report terminal facts. */ } }
      return Object.freeze({ intent, userAuthorization: Object.freeze({
        state: item.terminal ? 'TERMINATED' as const : item.consumed ? 'CONSUMED' as const : item.activated ? 'ACTIVE' as const : 'UNCONFIRMED' as const,
        consumption: item.consumption,
        authorizationId: item.approval?.authorizationId, generation: item.approval?.authorizationGeneration }),
      license: Object.freeze({ state: item.record.state, generation: item.record.generation,
        terminated: item.record.controller.signal.aborted }), observation: await low.query(intent.taskId, intent.runId, item.capability) })
    },
  })
}
