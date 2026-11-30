import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createOpenAIResponsesProvider, createProviderConfiguration, createModelCapability, createProviderModelRequest, createRuntimeInvocationIdentity } from '../src/runtime/index.js'
import { CONFIRMED_TRIAL_PROVIDERS, assertTrialWireEndpoint } from '../src/multi-agent/trial-provider-endpoints.js'
import { createTrialNetworkRoute } from '../src/multi-agent/trial-network-route.js'
import type { ResponsesProtocolEvent, ResponsesTerminalStructure } from '../src/real-agent/responses-stream.js'
import { SseStreamError } from '../src/real-agent/sse.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const nativeFetch = globalThis.fetch
const roles = ['SUPERVISOR', 'EXECUTOR'] as const
type Role = typeof roles[number]
export const limits = Object.freeze({ maximumPhysicalRequests: 2, perRole: 1, concurrency: 1, retries: 0, repairs: 0,
  requestTimeoutMs: 150000, maxOutputTokens: 512, maxWireBytes: 4096 })
const network = Object.freeze({ mode: 'HTTP_CONNECT' as const, proxyUrl: 'http://127.0.0.1:7897' })
const prompt = 'This is a read-only transport compatibility check. Return exactly: CauseTrail streaming compatibility OK. Do not propose tools, plans, code, or actions.'
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const identities = () => ({ taskId: `sse-task-${randomUUID()}`, runId: `sse-run-${randomUUID()}`,
  requests: { SUPERVISOR: randomUUID(), EXECUTOR: randomUUID() } })
type Identity = ReturnType<typeof identities>
export function observeNodeExit(directory: string, identity: Identity, mode: 'LIVE' | 'OFFLINE') {
  const filename = path.join(directory, `node-exit-${randomUUID()}.json`)
  process.once('exit', exitCode => {
    try { writeFileSync(filename, JSON.stringify({ taskId: identity.taskId, runId: identity.runId,
      requests: { SUPERVISOR: identity.requests.SUPERVISOR, EXECUTOR: identity.requests.EXECUTOR }, mode, pid: process.pid, exitCode,
      timestamp: new Date().toISOString(), source: 'NODE_PROCESS_EXIT_EVENT' }), { flag: 'wx' }) }
    catch { process.stderr.write('NODE_EXIT_EVIDENCE_WRITE_FAILED\n'); process.exitCode = 1 }
  })
  return filename
}
const frozen = () => ({ providers: CONFIRMED_TRIAL_PROVIDERS, limits, network, prompt, stream: true,
  scope: 'TRUSTED_MODEL_RESPONSE_ONLY_NO_PLAN_CANDIDATE_OR_CODING_COMPLETION' })

async function sourcePins() {
  const { execFileSync } = await import('node:child_process')
  const names = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'scripts', 'package.json', 'package-lock.json'],
    { cwd: root, encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean).sort()
  return Promise.all(names.map(async name => ({ path: name, sha256: digest(await readFile(path.join(root, name))) })))
}

export async function prepareTrial(directory: string) {
  await mkdir(directory, { recursive: false })
  const manifest = { ...identities(), ...frozen(), sourcePins: await sourcePins(), createdAt: new Date().toISOString() }
  await writeFile(path.join(directory, 'frozen-trial.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' })
  const escapedRoot = root.replaceAll("'", "''")
  const escapedDirectory = directory.replaceAll("'", "''")
  for (const mode of ['PRECHECK', 'LIVE']) {
    const launcher = `param([Parameter(Mandatory=$true)][string]$PreparationDirectory${mode === 'LIVE' ? ', [switch]$ApprovePaidTrial' : ''})\n$ErrorActionPreference = 'Stop'\nSet-Location -LiteralPath '${escapedRoot}'\n${mode === 'LIVE' ? "if (-not $ApprovePaidTrial) { throw 'LIVE_EXPLICIT_APPROVAL_REQUIRED' }\n" : ''}& '${escapedRoot}node_modules\\.bin\\tsx.cmd' 'scripts/prepare-real-streaming-trial.ts' --mode ${mode} --preparation $PreparationDirectory${mode === 'LIVE' ? ' --approve-paid-trial' : ''}\nif ($LASTEXITCODE -ne 0) { throw '${mode}_FAILED: inspect new evidence; no retries authorized' }\n`
    await writeFile(path.join(directory, `${mode}_CAUSETRAIL_STREAMING.ps1`), launcher, { flag: 'wx' })
  }
  await writeFile(path.join(directory, 'START_COMMANDS.txt'), `pwsh -NoProfile -File '${escapedDirectory}\\PRECHECK_CAUSETRAIL_STREAMING.ps1' -PreparationDirectory '${escapedDirectory}'\npwsh -NoProfile -File '${escapedDirectory}\\LIVE_CAUSETRAIL_STREAMING.ps1' -PreparationDirectory '${escapedDirectory}' -ApprovePaidTrial\n`, { flag: 'wx' })
  return manifest
}

export type RoleEvidence = {
  taskId: string; runId: string; requestId: string; role: Role; model: string; provider: string; mode: string
  physicalRequests: number; billing: string; httpStatus: number | null; contentType: string | null
  events: Record<string, number>; firstDelta: (ResponsesProtocolEvent & { timestamp: string }) | null
  terminal: string; responseIdSha256: string | null; usage: unknown; status: string; firstError: string | null
  deltaConsistency: string; finalOutputSha256: string | null; evidenceFailure: boolean
  failurePhase: string | null; rootCauseConfidence: string; rootCause: string; httpRequestSent: string
  terminalStructure: ResponsesTerminalStructure | null; validationCheckpoints: string[]
}

function errorCode(error: unknown): string {
  const allowed = new Set(['STREAM_TIMEOUT', 'STREAM_ABORTED', 'STREAM_INTERRUPTED', 'MALFORMED_STREAM', 'STREAM_LIMIT',
    'RESPONSES_STREAM_FAILED', 'RESPONSES_TERMINAL_MISSING', 'RESPONSES_MULTIPLE_TERMINALS', 'RESPONSES_USAGE_INVALID',
    'RESPONSES_ID_MODEL_INVALID', 'RESPONSES_DELTA_MISMATCH', 'RESPONSES_OUTPUT_INVALID', 'RESPONSES_EVENT_INVALID',
    'RESPONSES_ID_INVALID', 'RESPONSES_SEQUENCE_INVALID', 'RESPONSES_DELTA_INVALID', 'RESPONSES_SCHEMA_INVALID',
    'TRIAL_SSE_CONTENT_TYPE_REQUIRED', 'TRIAL_INCREMENTAL_DELTA_REQUIRED', 'TRIAL_REQUEST_DENIED', 'TRIAL_BUDGET_EXHAUSTED',
    'HTTP_ERROR', 'STREAM_TRANSPORT_FAILED'])
  for (const code of ['RESPONSES_MALFORMED_RESPONSE', 'RESPONSES_NOT_COMPLETED', 'RESPONSES_EMPTY_RESPONSE', 'INVALID_TOOL_CALL']) allowed.add(code)
  let current = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const value = current as { provider_code?: unknown; code?: unknown; message?: unknown; cause?: unknown }
    for (const code of [value.provider_code, value.code, value.message]) if (typeof code === 'string' && allowed.has(code)) return code
    current = value.cause
  }
  return 'STREAMING_REJECTED'
}

async function execute(directory: string, identity: Identity, mode: 'LIVE' | 'OFFLINE', transport: typeof fetch,
  credentials: Record<Role, string>) {
  await mkdir(directory)
  let total = 0, active = false, evidenceBroken = false
  const results: RoleEvidence[] = []
  for (const role of roles) {
    if (evidenceBroken) throw new Error('EVIDENCE_SINK_FAILED_STOPPED')
    const fixed = CONFIRMED_TRIAL_PROVIDERS[role]
    const evidence: RoleEvidence = { taskId: identity.taskId, runId: identity.runId, requestId: identity.requests[role], role,
      model: fixed.model, provider: role === 'SUPERVISOR' ? 'Yunbay' : 'codex2api', mode, physicalRequests: 0,
      billing: 'NOT_ATTEMPTED', httpStatus: null, contentType: null, events: {}, firstDelta: null, terminal: 'NOT_VERIFIED',
      responseIdSha256: null, usage: null, status: 'NOT_VERIFIED', firstError: null, deltaConsistency: 'NOT_VERIFIED',
      finalOutputSha256: null, evidenceFailure: false, failurePhase: null, rootCauseConfidence: 'NOT_VERIFIED', rootCause: 'NOT_VERIFIED', httpRequestSent: 'NOT_VERIFIED',
      terminalStructure: null, validationCheckpoints: [] }
    let phase = 'REQUEST_PREPARATION'
    const journal = path.join(directory, `${role.toLowerCase()}-events.jsonl`)
    const record = (phase: string, fields: Record<string, unknown> = {}) => {
      try { appendFileSync(journal, JSON.stringify({ taskId: identity.taskId, runId: identity.runId, requestId: identity.requests[role],
        role, provider: fixed.providerId, model: fixed.model, pid: process.pid, timestamp: new Date().toISOString(), phase, ...fields }) + '\n', 'utf8') }
      catch { evidence.evidenceFailure = true; evidenceBroken = true }
    }
    let validated: Record<string, unknown> | undefined
    const model = { provider_id: fixed.providerId, model_id: fixed.model, model_version: 'frozen-streaming-trial' }
    const provider = createOpenAIResponsesProvider(createProviderConfiguration({ provider_id: fixed.providerId, type: 'openai-responses',
      base_url: fixed.baseUrl, auth_reference: fixed.credentialRef,
      models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: true, tool_calling: false, vision: false, context_window: null }) }],
      options: { stream: true, max_retries: 0, request_timeout_ms: limits.requestTimeoutMs, max_output_tokens: limits.maxOutputTokens } }), {
      binding: role === 'SUPERVISOR' ? 'SUPERVISOR_TEXT_ONLY' : 'EXECUTOR_TEXT_ONLY', credentialResolver: () => credentials[role],
      fetchImpl: async (target, init) => {
        assertTrialWireEndpoint(role, String(target))
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
        if (!body || body.model !== fixed.model || body.stream !== true || body.tools?.length !== 0
          || body.max_output_tokens !== limits.maxOutputTokens || init?.method !== 'POST'
          || Buffer.byteLength(String(init.body)) > limits.maxWireBytes || evidenceBroken) throw new Error('TRIAL_REQUEST_DENIED')
        if (active || total >= 2 || evidence.physicalRequests !== 0) throw new Error('TRIAL_BUDGET_EXHAUSTED')
        total++; evidence.physicalRequests++; active = true
        phase = 'HTTP_DISPATCH'
        evidence.billing = mode === 'LIVE' ? 'POSSIBLE_CHARGE_REQUEST_DISPATCH_ATTEMPTED' : 'OFFLINE_NO_MODEL_CHARGE'
        record('physical_dispatch_attempted', { physicalRequests: evidence.physicalRequests, billing: evidence.billing })
        if (evidenceBroken) throw new Error('EVIDENCE_SINK_FAILED_STOPPED')
        const response = await transport(target, { ...init, redirect: 'error' })
        evidence.httpRequestSent = 'YES_HTTP_RESPONSE_OBSERVED'
        phase = 'HTTP_HEADERS_VALIDATION'
        evidence.httpStatus = response.status
        evidence.contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream' ? 'text/event-stream' : 'NON_SSE_OR_MISSING'
        record('http_headers', { httpStatus: evidence.httpStatus, contentType: evidence.contentType })
        if (response.ok && evidence.contentType !== 'text/event-stream') {
          evidence.firstError = 'TRIAL_SSE_CONTENT_TYPE_REQUIRED'
          record('protocol_rejected', { firstError: evidence.firstError })
          await response.body?.cancel(); throw new SseStreamError('TRIAL_SSE_CONTENT_TYPE_REQUIRED', 'TRIAL_SSE_CONTENT_TYPE_REQUIRED')
        }
        phase = 'SSE_RECEIVE_AND_VALIDATION'
        return response
      },
      onProgress: event => {
        const code = errorCode({ code: event.code })
        if (event.phase === 'failed' && !evidence.firstError && code !== 'STREAMING_REJECTED') evidence.firstError = code
        record(`display_${event.phase}`, { code: event.code ?? null, receivedChars: event.receivedChars ?? null })
        if (event.receivedChars) process.stdout.write(`[${role}] delta characters=${event.receivedChars}\n`)
      },
      onProtocolEvent: event => {
        if (event.diagnostic) {
          if (event.terminalStructure) evidence.terminalStructure = structuredClone(event.terminalStructure)
          else evidence.validationCheckpoints.push(event.type)
          record('protocol_diagnostic', { ...event })
          return
        }
        if (event.type !== 'VALID_TEXT_DELTA') evidence.events[event.type] = (evidence.events[event.type] ?? 0) + 1
        else if ((event.deltaChars ?? 0) > 0 && !evidence.firstDelta) evidence.firstDelta = { ...event, timestamp: new Date().toISOString() }
        if (['response.completed', 'response.failed', 'response.incomplete', 'response.error', 'error'].includes(event.type)) evidence.terminal = event.type
        record('protocol_event', { ...event })
      },
      onValidatedResponse: response => { validated = response as Record<string, unknown> },
    })
    try {
      record('request_started')
      const step = await provider.request(createProviderModelRequest({ model, tools: [], stream: true,
        messages: [{ role: 'user', content: prompt }],
        invocation_identity: createRuntimeInvocationIdentity({ task_id: identity.taskId, run_id: identity.runId,
          session_id: identity.requests[role], agent_id: role.toLowerCase() }),
        request_identity: { logical_request_id: identity.requests[role] } }))
      phase = 'TRUSTED_MODEL_RESPONSE_VALIDATION'
      if (step.type !== 'assistant' || step.kind !== 'final' || !step.usage || !validated) throw new Error('STREAMING_REJECTED')
      evidence.responseIdSha256 = digest(String(validated.id))
      evidence.usage = step.usage.responsesRaw
      evidence.finalOutputSha256 = digest(step.content)
      evidence.deltaConsistency = 'FINAL_RESPONSE_AND_OBSERVED_PARTS_VALIDATED'
      if (!evidence.firstDelta) throw new Error('TRIAL_INCREMENTAL_DELTA_REQUIRED')
      evidence.status = evidenceBroken ? 'FAILED_EVIDENCE_PERSISTENCE' : 'PASS_STREAMING_COMPATIBILITY_ONLY'
      record('trusted_model_response_validated', { status: evidence.status, usage: evidence.usage })
    } catch (error) {
      evidence.status = 'FAILED'; evidence.firstError ??= errorCode(error)
      evidence.failurePhase = phase
      record('request_failed', { firstError: evidence.firstError, httpStatus: evidence.httpStatus,
        rootCauseConfidence: 'NOT_VERIFIED_PROVIDER_CAUSE', rerunAuthorized: false, shadowDiagnosis: 'CANDIDATE_ONLY_NOT_EXECUTED' })
    } finally {
      active = false
      await provider.dispose()
      await writeFile(path.join(directory, `${role.toLowerCase()}-result.json`), JSON.stringify(evidence, null, 2), { flag: 'wx' })
      results.push(evidence)
    }
  }
  const summary = { ...identity, mode, scope: frozen().scope, limits, physicalRequests: total, results,
    status: results.every(result => result.status === 'PASS_STREAMING_COMPATIBILITY_ONLY' && !result.evidenceFailure) ? 'PASS' : 'FAILED',
    realModelRequests: mode === 'LIVE' ? total : 0, toolsExecuted: 0, codingTaskCompleted: false, rerunAuthorized: false }
  await writeFile(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2), { flag: 'wx' })
  return summary
}

export async function runOfflineTrial(directory: string, transport: typeof fetch) {
  if (transport === nativeFetch) throw new Error('OFFLINE_EXPLICIT_FIXTURE_REQUIRED')
  return execute(directory, identities(), 'OFFLINE', transport, { SUPERVISOR: 'OFFLINE_SENTINEL', EXECUTOR: 'OFFLINE_SENTINEL' })
}

export async function localFixture() {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; stream: boolean }
      const text = 'CauseTrail streaming compatibility OK.'
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(frame({ type: 'response.created', response: { id: 'offline-response' } }))
      response.write(frame({ type: 'response.output_text.delta', delta: text, output_index: 0, content_index: 0 }))
      setTimeout(() => response.end(frame({ type: 'response.completed', response: { id: 'offline-response', model: input.model, status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 24, output_tokens: 8, total_tokens: 32 } } })), 10)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('FIXTURE_ADDRESS_INVALID')
  const transport: typeof fetch = (_target, init) => nativeFetch(`http://127.0.0.1:${address.port}/responses`, { ...init, headers: { 'Content-Type': 'application/json' } })
  return { transport, close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() }) }
}

async function cli(args: string[]) {
  if (args.length === 2 && args[0] === '--prepare') { await prepareTrial(path.resolve(args[1])); return }
  const mode = args[1], directory = args[3]
  if (args[0] !== '--mode' || args[2] !== '--preparation' || !directory || !['PRECHECK', 'LIVE'].includes(mode)
    || (mode === 'PRECHECK' ? args.length !== 4 : args.length !== 5 || args[4] !== '--approve-paid-trial')) throw new Error('EXPLICIT_MODE_AND_APPROVAL_REQUIRED')
  const preparation = path.resolve(directory)
  const manifest = JSON.parse(await readFile(path.join(preparation, 'frozen-trial.json'), 'utf8'))
  for (const [key, value] of Object.entries(frozen())) if (JSON.stringify(manifest[key]) !== JSON.stringify(value)) throw new Error('FROZEN_CONFIGURATION_CHANGED')
  if (JSON.stringify(manifest.sourcePins) !== JSON.stringify(await sourcePins())) throw new Error('SOURCE_PINS_CHANGED_REPREPARE_REQUIRED')
  if (mode === 'PRECHECK') {
    const fixture = await localFixture()
    try {
      const summary = await runOfflineTrial(path.join(preparation, `precheck-${randomUUID()}`), fixture.transport)
      observeNodeExit(preparation, summary, 'OFFLINE')
      if (summary.status !== 'PASS') throw new Error('OFFLINE_PRECHECK_FAILED')
      await writeFile(path.join(preparation, `precheck-pass-${randomUUID()}.json`), JSON.stringify({ manifestSha256: digest(JSON.stringify(manifest)), status: 'PASS' }), { flag: 'wx' })
    } finally { await fixture.close() }
    return
  }
  const { readdir } = await import('node:fs/promises')
  const passes = (await readdir(preparation)).filter(name => /^precheck-pass-[\w-]+\.json$/.test(name))
  let prechecked = false
  for (const name of passes) {
    const pass = JSON.parse(await readFile(path.join(preparation, name), 'utf8'))
    if (pass.status === 'PASS' && pass.manifestSha256 === digest(JSON.stringify(manifest))) prechecked = true
  }
  if (!prechecked) throw new Error('MATCHING_OFFLINE_PRECHECK_REQUIRED')
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('LOCAL_INTERACTIVE_TERMINAL_REQUIRED')
  console.log(JSON.stringify({ taskId: manifest.taskId, runId: manifest.runId, ...frozen(),
    risk: 'Up to two paid requests. Prices and monetary cap UNVERIFIED. Failure may still incur charges. No retry authorized.' }, null, 2))
  const phrase = `APPROVE PAID SSE ${manifest.taskId} ${manifest.runId} MAX2 NORETRY`
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let answer: string
  try { answer = await terminal.question(`Type exactly to authorize this run only:\n${phrase}\n> `) } finally { terminal.close() }
  if (answer !== phrase) throw new Error('LIVE_CONSENT_DENIED')
  const credentials = Object.fromEntries(roles.map(role => [role, process.env[`MINICODE_${role}_API_KEY`]?.trim()])) as Record<Role, string>
  if (roles.some(role => !credentials[role])) throw new Error('INDEPENDENT_CREDENTIAL_REFERENCES_REQUIRED')
  await writeFile(path.join(preparation, 'live-consent-consumed.json'), JSON.stringify({ taskId: manifest.taskId, runId: manifest.runId,
    approvedAt: new Date().toISOString(), manifestSha256: digest(JSON.stringify(manifest)), maximumPhysicalRequests: 2, rerunAuthorized: false }), { flag: 'wx' })
  observeNodeExit(preparation, { taskId: manifest.taskId, runId: manifest.runId, requests: manifest.requests }, 'LIVE')
  let route: Awaited<ReturnType<typeof createTrialNetworkRoute>>
  try { route = await createTrialNetworkRoute(nativeFetch, network) }
  catch {
    await writeFile(path.join(preparation, `live-startup-failure-${randomUUID()}.json`), JSON.stringify({
      taskId: manifest.taskId, runId: manifest.runId, phase: 'NETWORK_ROUTE_PREPARATION', firstError: 'NETWORK_ROUTE_REJECTED',
      physicalRequests: 0, billing: 'NOT_ATTEMPTED', rerunAuthorized: false, rootCause: 'NOT_VERIFIED' }), { flag: 'wx' })
    throw new Error('NETWORK_ROUTE_REJECTED')
  }
  try {
    const identity = { taskId: manifest.taskId, runId: manifest.runId, requests: manifest.requests }
    const summary = await execute(path.join(preparation, `live-${manifest.runId}`), identity, 'LIVE', route.fetchImpl, credentials)
    if (summary.status !== 'PASS') process.exitCode = 1
  } finally { route.dispose() }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  cli(process.argv.slice(2)).catch(error => {
    const allowed = ['EXPLICIT_MODE_AND_APPROVAL_REQUIRED', 'FROZEN_CONFIGURATION_CHANGED', 'SOURCE_PINS_CHANGED_REPREPARE_REQUIRED',
      'MATCHING_OFFLINE_PRECHECK_REQUIRED', 'LOCAL_INTERACTIVE_TERMINAL_REQUIRED', 'LIVE_CONSENT_DENIED',
      'INDEPENDENT_CREDENTIAL_REFERENCES_REQUIRED', 'NETWORK_ROUTE_REJECTED', 'OFFLINE_PRECHECK_FAILED']
    const code = error instanceof Error && allowed.includes(error.message) ? error.message : 'LOCAL_PREPARATION_OR_EVIDENCE_FAILURE'
    console.error(`CONTROLLED_STREAMING_ENTRY_REJECTED: ${code}; no retries authorized`)
    process.exitCode = 1
  })
}
