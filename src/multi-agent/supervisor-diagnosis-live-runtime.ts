import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { TextDecoder } from 'node:util'
import { INTEGRATION_SCHEMA_VERSION } from '../integration/supervisor-contract-v1/index.js'
import { AgentRuntime, BudgetManager, ExplicitModelRouter, InMemoryBudgetLedgerStore, ProviderRegistry,
  RuntimeContextFactory, TraceCollector, createBudgetGrant, createBudgetUsage, createModelCapability, createProviderConfiguration } from '../runtime/index.js'
import { OpenAIResponsesProvider } from '../runtime/provider/openai-responses-provider.js'
import { createEnvironmentCredentialResolver } from '../runtime/provider/provider-credentials.js'
import { parseResponsesUsage } from '../real-agent/responses-usage.js'
import { projectObservation, type CapturedEvent } from '../web/capture-records.js'
import { projectionHash, referenceHash } from '../web/diagnostic-reference-input.js'
import { SupervisorPlanningService } from './supervisor-planning-service.js'
import { simulatedDiagnosisAnswer, type DiagnosisFixtureFault } from './supervisor-diagnosis-offline.js'
import { bindDiagnosisSession } from './supervisor-diagnosis-session.js'
import { checkPreparedDiagnosis, consumeDiagnosisAuthorization, isSafeDiagnosisAdvice, publishDiagnosisJson } from './supervisor-diagnosis-preparation.js'
import { publishRagDiagnosisBytes } from './supervisor-diagnosis-publication.js'
import { createTrialNetworkRoute } from './trial-network-route.js'
import { HistoryStore } from '../web/history-store.js'

const nativeDiagnosisFetch = globalThis.fetch
export type DiagnosisExecutionOptions = { mode: 'PRECHECK'; fault?: DiagnosisFixtureFault | 'SECRET_ECHO' | 'USAGE_MALFORMED' | 'OVER_PREVIOUS_LIMIT'; answer?: unknown; persistenceFault?: 'DISPATCH_WRITE' | 'RESULT_WRITE' | 'RAW_RESPONSE_WRITE' } | { mode: 'LIVE'; approveDigest: string }
async function boundedResponse(response: Response, maximumBytes: number) {
  if (!response.body) throw new Error('DIAGNOSIS_RESPONSE_MISSING')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const value = await reader.read()
      if (value.done) break
      size += value.value.byteLength
      if (size > maximumBytes) throw new Error('DIAGNOSIS_RESPONSE_SIZE_REJECTED')
      chunks.push(value.value)
    }
    return Buffer.concat(chunks)
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
}

function containsResponseSecret(text: string, credential: string | undefined) {
  const unescaped = text.replace(/\\u([a-f\d]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  return [text, unescaped].some(value => (credential && (value.includes(credential) || value.includes(JSON.stringify(credential).slice(1, -1))))
    || /\bBearer\s+[A-Za-z0-9_.~+\/=-]{6,}|\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,})|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:authorization|api[_ -]?key|password|private[_ -]?key|access[_ -]?token)["']?\s*[:=]\s*["']?[^\s"'{}\[\],\\]{4,}/i.test(value))
}

export async function executePreparedDiagnosis(directory: string, options: DiagnosisExecutionOptions) {
  const { manifest, input, config } = await checkPreparedDiagnosis(directory)
  const ragManifest = 'sample' in manifest ? manifest : null
  const publish = ragManifest ? (folder: string, name: string, value: unknown) => publishRagDiagnosisBytes(folder, name, Buffer.from(JSON.stringify(value, null, 2))) : publishDiagnosisJson
  const live = options.mode === 'LIVE'
  if (live && options.approveDigest !== manifest.frozenDigest) throw new Error('DIAGNOSIS_HUMAN_APPROVAL_REQUIRED')
  if (live && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error('DIAGNOSIS_TLS_REQUIRED')
  if (live) {
    const store = new HistoryStore(directory, '')
    const ready = await store.read(directory, 'precheck-ready.json')
    if (ready.frozenDigest !== manifest.frozenDigest || ready.status !== 'PASS_OFFLINE_CONTRACT' || ready.realModelRequests !== 0
      || !/^precheck-[a-f0-9-]{36}$/.test(ready.resultDirectory)) throw new Error('DIAGNOSIS_PRECHECK_REQUIRED')
    const precheck = await store.read(directory, `${ready.resultDirectory}/result.json`)
    if (projectionHash(precheck) !== ready.resultSha256 || precheck.frozenDigest !== manifest.frozenDigest || precheck.inputDigest !== manifest.inputDigest
      || precheck.status !== 'PASS_OFFLINE_CONTRACT' || precheck.mode !== 'OFFLINE_SIMULATED_PROVIDER' || precheck.state.realModelRequests !== 0) throw new Error('DIAGNOSIS_PRECHECK_REQUIRED')
  }
  const output = live ? path.join(directory, 'live-result') : path.join(directory, `precheck-${randomUUID()}`)
  if (live) await consumeDiagnosisAuthorization(directory, manifest, options.approveDigest)
  await mkdir(output)
  if (options.mode === 'PRECHECK' && options.persistenceFault) {
    const name = { DISPATCH_WRITE: 'dispatch.json', RESULT_WRITE: 'result.json', RAW_RESPONSE_WRITE: 'raw-response.bin' }[options.persistenceFault]
    await mkdir(path.join(output, name))
  }
  const state = { physicalRequests: 0, realModelRequests: 0, billing: live ? 'NOT_SENT' : 'NO_REAL_MODEL_OFFLINE', httpStatus: null as number | null,
    firstError: null as string | null, terminal: 'NOT_OBSERVED', modelMatches: null as boolean | null, responseIdSha256: null as string | null,
    usage: null as { inputTokens: number; outputTokens: number; totalTokens: number } | null, logicalRequestId: null as string | null, upstreamRequestIdSha256: null as string | null,
    wireInputDigest: null as string | null, postBodySha256: null as string | null, rawResponseSha256: null as string | null,
    sendOutcome: 'NOT_SENT', usageStatus: 'USAGE_UNKNOWN', usageTotalSource: null as string | null,
    reportedModelSha256: null as string | null, droppedObservations: 0, providerValidated: false }
  const observations: CapturedEvent[] = []
  let finished = false
  const exit = (exitCode: number) => {
    try { writeFileSync(path.join(output, 'node-exit.json'), JSON.stringify({ taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId,
      exitCode, resultPublished: finished, physicalRequests: state.physicalRequests, evidenceIntegrity: finished ? 'PUBLISHED' : 'INCOMPLETE', source: 'NODE_EXIT_OBSERVER' }), { flag: 'wx' }) }
    catch { process.stderr.write('DIAGNOSIS_EXIT_EVIDENCE_UNAVAILABLE\n') }
  }
  const controller = new AbortController()
  const stop = () => { state.firstError ??= 'DIAGNOSIS_OPERATOR_ABORT'; controller.abort() }
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  process.once('exit', exit)
  let route: Awaited<ReturnType<typeof createTrialNetworkRoute>> | undefined
  let provider: OpenAIResponsesProvider | undefined
  let secret: string | undefined
  const fault = options.mode === 'PRECHECK' ? options.fault ?? 'NONE' : 'NONE'
  const fail = (code: string): never => { state.firstError ??= code; throw new Error(code) }
  try {
    const model = { provider_id: config.providerId, model_id: config.model, model_version: 'diagnosis-frozen-v1' }
    provider = new OpenAIResponsesProvider(createProviderConfiguration({ provider_id: config.providerId, type: 'openai-responses', base_url: config.baseUrl,
      auth_reference: config.credentialRef, models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false, vision: false, context_window: null }) }],
      options: { stream: false, max_retries: 0, ...(config.maxOutputTokens === null ? {} : { max_output_tokens: config.maxOutputTokens }), request_timeout_ms: config.timeoutMs } }), {
      binding: 'SUPERVISOR_TEXT_ONLY',
      omitNonStreamingResponsesOutputLimit: ragManifest !== null,
      credentialResolver: reference => {
        if (reference !== config.credentialRef) return fail('DIAGNOSIS_CREDENTIAL_REFERENCE_REJECTED')
        secret = live ? createEnvironmentCredentialResolver()(reference) : 'OFFLINE_NON_SECRET_PLACEHOLDER'
        if (!secret || /[\x00-\x20\x7f]/.test(secret)) return fail('DIAGNOSIS_CREDENTIAL_UNAVAILABLE')
        return secret
      },
      onInternalTimeout: () => { state.firstError ??= 'DIAGNOSIS_TIMEOUT'; controller.abort() },
      onDiagnosticObservation: event => {
        try {
          const safe = projectObservation(event, observations.length + 1)
          if (safe.taskId !== manifest.taskId || safe.runId !== manifest.runId || safe.role !== 'SUPERVISOR'
            || state.logicalRequestId && safe.requestId !== state.logicalRequestId) { state.droppedObservations++; return }
          state.logicalRequestId ??= safe.requestId
          observations.push(safe)
        } catch { state.droppedObservations++ }
      },
      fetchImpl: async (target, init) => {
        const bodyText = String(init?.body)
        const body = JSON.parse(bodyText)
        const postBodySha256 = referenceHash(bodyText)
        if (String(target) !== config.endpoint || init?.method !== 'POST' || init.redirect !== 'error' || body.stream !== false || body.model !== config.model
          || (ragManifest ? postBodySha256 !== ragManifest.postBodySha256 : body.max_output_tokens !== config.maxOutputTokens) || !Array.isArray(body.tools) || body.tools.length
          || Buffer.byteLength(JSON.stringify(body.input)) > config.maxInputBytes || projectionHash(body.input) !== manifest.messagesSha256
          || state.physicalRequests !== 0 || controller.signal.aborted) return fail('DIAGNOSIS_WIRE_SCOPE_REJECTED')
        state.wireInputDigest = projectionHash(body.input)
        state.postBodySha256 = postBodySha256
        if (live) route = await createTrialNetworkRoute(nativeDiagnosisFetch, config.network)
        try { await publish(output, 'dispatch.json', { taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId,
          logicalRequestId: state.logicalRequestId, frozenDigest: manifest.frozenDigest, inputDigest: input.inputDigest, wireInputDigest: state.wireInputDigest,
          ...(ragManifest ? { postBodySha256, evidencePublication: 'INDEPENDENT_READBACK_REQUIRED_BEFORE_POST' } : {}),
          mode: live ? 'LIVE_MODEL_DIAGNOSIS' : 'OFFLINE_SIMULATED_PROVIDER', physicalRequests: 1,
          billing: live ? 'POSSIBLY_BILLED_DISPATCH_CLAIM_NOT_DELIVERY_PROOF' : 'NO_REAL_MODEL_OFFLINE', timestamp: new Date().toISOString() }) }
        catch { return fail('DIAGNOSIS_DISPATCH_EVIDENCE_WRITE_FAILED') }
        if (ragManifest && (controller.signal.aborted || init.signal?.aborted)) return fail('DIAGNOSIS_ABORTED_BEFORE_POST')
        state.physicalRequests = 1; state.realModelRequests = live ? 1 : 0
        state.billing = live ? 'POSSIBLY_BILLED_NO_RETRY' : 'NO_REAL_MODEL_OFFLINE'
        state.sendOutcome = 'UNKNOWN_AFTER_DISPATCH'
        const signal = AbortSignal.any([controller.signal, init?.signal ?? new AbortController().signal])
        let response: Response
        try {
          if (live) response = await route!.fetchImpl(target, { ...init, signal, headers: { ...Object.fromEntries(new Headers(init?.headers)), 'X-Client-Request-Id': manifest.requestId } })
          else {
            if (fault === 'TRANSPORT_ERROR') return fail('DIAGNOSIS_TRANSPORT_FAILED')
            if (fault === 'TIMEOUT') {
              await new Promise<void>((_resolve, reject) => {
                const timer = setTimeout(() => { state.firstError ??= 'DIAGNOSIS_TIMEOUT'; controller.abort() }, 15)
                signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('DIAGNOSIS_TIMEOUT')) }, { once: true })
              })
              return fail('DIAGNOSIS_TIMEOUT')
            }
            const answer = options.mode === 'PRECHECK' && options.answer !== undefined ? options.answer : simulatedDiagnosisAnswer(input)
            const text = fault === 'JSON_INVALID' ? '{' : JSON.stringify(fault === 'SCHEMA_INVALID' ? { plan: 'not-diagnosis' } : fault === 'SECRET_ECHO' ? { echoed: secret } : answer)
            const usage = fault === 'USAGE_INVALID' ? null : fault === 'USAGE_MALFORMED' ? { input_tokens: 7, output_tokens: 2, total_tokens: 42 }
              : fault === 'OVER_PREVIOUS_LIMIT' ? { input_tokens: 70000, output_tokens: 4097, total_tokens: 74097 } : { input_tokens: 2000, output_tokens: 500, total_tokens: 2500 }
            const fixture = { id: `resp-${randomUUID()}`, status: fault === 'TERMINAL_MISSING' ? undefined : fault === 'OUTPUT_INVALID' ? 'incomplete' : 'completed',
              model: fault === 'MODEL_INVALID' ? 'other-model' : config.model,
              usage, output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }] }
            response = new Response(ragManifest && fault === 'JSON_INVALID' ? '{' : JSON.stringify(fixture),
            { status: fault === 'HTTP_ERROR' ? 503 : 200, headers: { 'content-type': 'application/json' } })
          }
          state.httpStatus = response.status
          state.sendOutcome = 'HTTP_RESPONSE_RECEIVED'
          const upstreamId = ['x-request-id', 'request-id', 'openai-request-id'].map(name => response.headers.get(name)).find(Boolean)
          state.upstreamRequestIdSha256 = upstreamId ? referenceHash(upstreamId) : null
          if (!ragManifest && !response.ok) return fail('DIAGNOSIS_HTTP_REJECTED')
          const bytes = await boundedResponse(response, config.maxResponseBytes).catch(error => {
            if (ragManifest) return fail('DIAGNOSIS_RESPONSE_BODY_INCOMPLETE')
            throw error
          })
          const raw = bytes.toString('utf8')
          const responseEvidence = (retention: string) => publish(output, 'response-evidence.json', {
            requestId: manifest.requestId, frozenDigest: manifest.frozenDigest, postBodySha256, httpStatus: state.httpStatus,
            requestedModel: config.model, reportedModelMatches: state.modelMatches, reportedModelSha256: state.reportedModelSha256,
            upstreamRequestIdSha256: state.upstreamRequestIdSha256, bytes: bytes.length, retention,
            sha256: state.rawResponseSha256, usage: state.usage, usageStatus: state.usageStatus, usageTotalSource: state.usageTotalSource,
          }).catch(() => fail('DIAGNOSIS_RESPONSE_EVIDENCE_WRITE_FAILED'))
          if (ragManifest && containsResponseSecret(raw, secret)) {
            await responseEvidence('SECRET_REJECTED')
            return fail('DIAGNOSIS_UNSAFE_RESPONSE')
          }
          if (!ragManifest && secret && raw.includes(secret)) return fail('DIAGNOSIS_UNSAFE_RESPONSE')
          if (ragManifest) state.rawResponseSha256 = await publishRagDiagnosisBytes(output, 'raw-response.bin', bytes).catch(() => fail('DIAGNOSIS_RAW_RESPONSE_WRITE_FAILED'))
          let wire: Record<string, any> | null = null
          try { wire = JSON.parse(ragManifest ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : raw) } catch { /* Preserve raw evidence for invalid JSON. */ }
          if (ragManifest) {
            const usage = parseResponsesUsage(wire?.usage)
            if (usage) {
              state.usage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens }
              state.usageStatus = 'PROVIDER_REPORTED'
              state.usageTotalSource = usage.totalTokensSource ?? null
            }
            state.modelMatches = typeof wire?.model === 'string' ? wire.model === config.model : null
            state.reportedModelSha256 = typeof wire?.model === 'string' ? referenceHash(wire.model) : null
            await responseEvidence('RAW_BYTES_PUBLISHED')
            if (!response.ok) return fail('DIAGNOSIS_HTTP_REJECTED')
          }
          if (!wire || typeof wire !== 'object') return fail('DIAGNOSIS_RESPONSE_JSON_REJECTED')
          state.terminal = wire.status === 'completed' ? 'completed' : wire.status === 'incomplete' ? 'incomplete' : 'NOT_COMPLETED'
          if (wire.status !== 'completed' || wire.error != null || wire.incomplete_details != null || !Array.isArray(wire.output) || !wire.output.length) return fail('DIAGNOSIS_FINAL_RESPONSE_REJECTED')
          state.modelMatches = wire.model === config.model
          if (!state.modelMatches || typeof wire.id !== 'string' || !/^[\w.:-]{1,180}$/.test(wire.id)) return fail('DIAGNOSIS_MODEL_ID_REJECTED')
          state.responseIdSha256 = referenceHash(wire.id)
          if (config.maxOutputTokens !== null && config.maxInputTokens !== null) {
            const usage = wire.usage
            if (!usage || ![usage.input_tokens, usage.output_tokens, usage.total_tokens].every(value => Number.isSafeInteger(value) && value >= 0)
              || usage.total_tokens !== usage.input_tokens + usage.output_tokens || usage.total_tokens <= 0 || usage.output_tokens > config.maxOutputTokens || usage.input_tokens > config.maxInputTokens) return fail('DIAGNOSIS_USAGE_REJECTED')
            state.usage = { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, totalTokens: usage.total_tokens }
            state.usageStatus = 'PROVIDER_REPORTED'
            state.usageTotalSource = 'PROVIDER_REPORTED'
          }
          return new Response(ragManifest ? new Uint8Array(bytes) : raw, { status: 200, headers: { 'content-type': 'application/json' } })
        } catch { return fail(signal.aborted ? state.firstError ?? 'DIAGNOSIS_ABORTED' : state.firstError ?? 'DIAGNOSIS_TRANSPORT_FAILED') }
      },
    })
    const context = new RuntimeContextFactory({ namespace: manifest.diagnosisId }).create({ task_id: manifest.taskId, run_id: manifest.runId,
      session_id: `session-${manifest.requestId}`, agent_id: 'supervisor-diagnosis', agent_role: 'supervisor' })
    const trace = new TraceCollector(context.run)
    const limits = { max_turns: 1, max_tool_calls: 0,
      ...(config.maxOutputTokens === null || config.maxInputTokens === null ? {} : { max_input_tokens: config.maxInputTokens, max_output_tokens: config.maxOutputTokens }),
      max_provider_attempts: 1, max_agent_attempts: 1, max_revisions: 0 }
    const budget = await BudgetManager.create({ context, trace, store: new InMemoryBudgetLedgerStore(), budget_grant: createBudgetGrant({ schema_version: INTEGRATION_SCHEMA_VERSION,
      grant_id: `grant-${manifest.requestId}`, root_grant_id: `root-${manifest.requestId}`, allocation_sequence: 0, task_id: manifest.taskId, run_id: manifest.runId,
      scope: 'INITIAL_EXECUTION', revision_no: 0, issued_by: 'SUPERVISOR', accounting_owner: 'MINICODE_RUNTIME', issued_at: new Date().toISOString(), allocated_before: createBudgetUsage(), root_limits: limits, limits }) })
    const registry = new ProviderRegistry(); registry.registerProvider(provider)
    const runtime = new AgentRuntime(context, undefined, trace, budget, new ExplicitModelRouter(registry, { supervisor: model }))
    bindDiagnosisSession(runtime, { taskId: manifest.taskId, runId: manifest.runId, inputDigest: input.inputDigest, diagnosisId: manifest.diagnosisId, mode: live ? 'LIVE' : 'MOCK_PRECHECK', provider })
    const result = await new SupervisorPlanningService(runtime).diagnose(input)
    state.providerValidated = 'responseContract' in result && result.responseContract === 'VALIDATED'
    const adviceSafe = !('validation' in result && result.validation?.ok) || isSafeDiagnosisAdvice(result.validation.value)
    const accepted = result.ok && 'validation' in result && result.validation?.ok && !result.validation.conflict
      && isSafeDiagnosisAdvice(result.validation.value)
      && state.providerValidated && state.modelMatches === true && (ragManifest ? state.rawResponseSha256 !== null : state.usage !== null) && state.droppedObservations === 0
    if (!accepted) state.firstError ??= adviceSafe ? result.code : 'DIAGNOSIS_ADVICE_PROJECTION_REJECTED'
    const safeResult = adviceSafe ? result : { ...result, ok: false, status: 'REJECTED', code: 'DIAGNOSIS_ADVICE_PROJECTION_REJECTED',
      validation: { ok: false, code: 'DIAGNOSIS_ADVICE_PROJECTION_REJECTED' } }
    const record = { schemaVersion: 1, caseId: manifest.caseId, targetTaskId: manifest.targetTaskId, targetRunId: manifest.targetRunId,
      taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId, diagnosisId: manifest.diagnosisId,
      frozenDigest: manifest.frozenDigest, inputDigest: manifest.inputDigest, t0Sha256: manifest.t0Sha256,
      ...('sample' in manifest ? { sample: manifest.sample, provider: config.provider, model: config.model,
        endpoint: config.endpoint, wireInputFileSha256: manifest.wireInputFileSha256, proofScope: 'HISTORICAL_RAG_SINGLE_QUERY_FUNCTIONAL' } : {}),
      mode: live ? 'LIVE_MODEL_DIAGNOSIS' : 'OFFLINE_SIMULATED_PROVIDER', status: accepted ? live ? 'PASS_LIVE_MODEL_DIAGNOSIS' : 'PASS_OFFLINE_CONTRACT' : 'REJECTED',
      state, requestObservations: observations, result: { ...safeResult, ...('evaluationItems' in result && result.evaluationItems ? {
        evaluationItems: result.evaluationItems.map(item => ({ ...item, evaluationTarget: live ? 'SUPERVISOR_DIAGNOSIS_LIVE_FUNCTIONAL_CONTRACT' : 'SUPERVISOR_DIAGNOSIS_OFFLINE_PRECHECK',
          ...(!adviceSafe && item.criterionId === 'diagnosis-contract' ? { resultStatus: 'FAIL', observedResult: 'Unsafe advice projection rejected', numerator: 0 } : {}),
          ...(item.criterionId === 'diagnosis-root-accuracy' ? { unscorableReason: 'No independent root reference; known-case functional contracts do not establish root accuracy.' } : {}) })) } : {}) }, authority: 'NONE_READ_ONLY', rootAccuracy: 'NOT_SCORABLE', rootAccuracyDenominator: 0,
      toolsExecuted: 0, repairsExecuted: 0, checkpointAuthority: 'NONE', createdAt: new Date().toISOString() }
    try { await publish(output, 'result.json', record) }
    catch { return fail('DIAGNOSIS_RESULT_PUBLISH_FAILED') }
    finished = true
    if (!live && accepted) {
      try { await publish(directory, 'precheck-ready.json', { frozenDigest: manifest.frozenDigest, status: 'PASS_OFFLINE_CONTRACT', realModelRequests: 0,
        resultDirectory: path.basename(output), resultSha256: projectionHash(record) }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    return { status: record.status, directory: output, record }
  } catch {
    state.firstError ??= 'DIAGNOSIS_ENTRY_REJECTED'
    await publish(output, 'failure.json', { schemaVersion: 1, taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId,
      inputDigest: manifest.inputDigest, frozenDigest: manifest.frozenDigest, mode: live ? 'LIVE_MODEL_DIAGNOSIS' : 'OFFLINE_SIMULATED_PROVIDER',
      status: 'REJECTED', state, authority: 'NONE_READ_ONLY', rootAccuracy: 'NOT_SCORABLE' })
    return { status: 'REJECTED', directory: output, record: null }
  } finally {
    controller.abort(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop)
    process.removeListener('exit', exit)
    try { await publish(output, 'lifecycle-close.json', { taskId: manifest.taskId, runId: manifest.runId, requestId: manifest.requestId,
      resultPublished: finished, physicalRequests: state.physicalRequests, processExitCode: null, source: 'RUNTIME_LIFECYCLE_CLOSE_NOT_PROCESS_EXIT' }) }
    catch { process.stderr.write('DIAGNOSIS_CLOSE_EVIDENCE_UNAVAILABLE\n') }
    secret = undefined; await provider?.dispose(); route?.dispose()
  }
}
