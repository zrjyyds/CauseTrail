import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import tls from 'node:tls'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { buildConnector } from 'undici'
import { observeTrialConnector, safeTrialNetworkFailure, trialNetworkFailureSchema } from '../src/multi-agent/trial-network-diagnostics.js'
import { createTrialNetworkRoute } from '../src/multi-agent/trial-network-route.js'
import { createTrialFailureEvidence, createTrialFailureTelemetry } from '../src/multi-agent/trial-failure-telemetry.js'
import { createTrialProviders } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'

const secret = 'TEST_ONLY_SECRET_PROMPT_AUTHORIZATION_MUST_NOT_ESCAPE'
const nativeError = (code: string, syscall?: string) => Object.assign(new Error(secret), { code, syscall, errno: -123 })
const wrapped = (cause: unknown) => new TypeError(secret, { cause })
const options = { hostname: 'network-test.invalid', protocol: 'https:', port: '443' }

for (const [code, syscall, stage] of [
  ['ENOTFOUND', 'getaddrinfo', 'DNS_LOOKUP'], ['ECONNREFUSED', 'connect', 'TCP_CONNECT'],
  ['CERT_HAS_EXPIRED', undefined, 'TLS_HANDSHAKE'],
  ['UND_ERR_CONNECT_TIMEOUT', undefined, 'CONNECT_DNS_TCP_OR_TLS'],
] as const) test('bounded native cause evidence: ' + code, () => {
  const result = safeTrialNetworkFailure(wrapped(nativeError(code, syscall)))
  assert.equal(result.firstUnderlyingCode, code); assert.equal(result.stage, stage)
  assert.equal(result.source, 'ERROR_CODE_ONLY'); assert.equal(result.route, null)
  assert.equal(result.tcpConnected, null); assert.equal(result.errors[0].errno, -123)
  assert.equal(JSON.stringify(result).includes(secret), false)
  trialNetworkFailureSchema.parse(result)
})

for (const stage of ['DNS_LOOKUP', 'TCP_CONNECT', 'TLS_HANDSHAKE', 'HTTP_WRITE_OR_RESPONSE_WAIT'] as const) {
  test('actual socket event observations distinguish ' + stage, () => {
    const socket = Object.assign(new EventEmitter(), { bytesWritten: 0 })
    let originalOptions: unknown, originalCallbackCalls = 0
    const connector = ((value, callback) => {
      originalOptions = value
      socket.once('error', error => callback(error, null))
      return socket
    }) as buildConnector.connector
    const instrumented = observeTrialConnector(connector)
    const originalReturn = instrumented(options, (...args) => { assert.ok(args[0]); originalCallbackCalls++ }) as unknown
    assert.equal(originalReturn, socket); assert.equal(originalOptions, options)
    if (stage !== 'DNS_LOOKUP') socket.emit('lookup', null, '192.0.2.1', 4, 'network-test.invalid')
    if (stage === 'TLS_HANDSHAKE' || stage === 'HTTP_WRITE_OR_RESPONSE_WAIT') socket.emit('connect')
    if (stage === 'HTTP_WRITE_OR_RESPONSE_WAIT') { socket.emit('secureConnect'); socket.bytesWritten = 123 }
    const failure = nativeError('UND_ERR_CONNECT_TIMEOUT')
    socket.emit('error', failure)
    const result = safeTrialNetworkFailure(wrapped(failure))
    assert.equal(result.stage, stage); assert.equal(result.source, 'SOCKET_OBSERVATION')
    assert.equal(result.route, 'DIRECT'); assert.equal(originalCallbackCalls, 1)
    assert.equal(result.requestBytesWritten, stage === 'HTTP_WRITE_OR_RESPONSE_WAIT')
  })
}

test('unknown errors, secret getters, cycles and aggregates fail without disclosure', () => {
  let getterCalls = 0
  const hostile: Record<string, unknown> = { message: secret, stack: secret, headers: { Authorization: secret }, body: secret }
  for (const key of ['code', 'errno', 'syscall']) Object.defineProperty(hostile, key, { get() { getterCalls++; throw Error(secret) } })
  hostile.cause = hostile
  hostile.errors = Array.from({ length: 100 }, () => ({ code: secret, message: secret }))
  const result = safeTrialNetworkFailure(hostile)
  assert.equal(getterCalls, 0); assert.equal(result.firstUnderlyingCode, null)
  assert.equal(result.stage, 'NOT_VERIFIED'); assert.equal(result.truncated, true)
  assert.equal(JSON.stringify(result).includes(secret), false)
  assert.equal(JSON.stringify(result).includes('Sha256'), false)
  assert.equal(JSON.stringify(result).includes('messageBytes'), false)
  const aggregate = safeTrialNetworkFailure(new AggregateError([nativeError('ECONNREFUSED', 'connect'), nativeError('ENETUNREACH', 'connect')], secret))
  assert.equal(aggregate.firstUnderlyingCode, 'ECONNREFUSED'); assert.equal(aggregate.errors.length, 2)
})

test('real Undici route + native Fetch retain original cause before Provider wrapping, offline only', async context => {
  let connectorCalls = 0
  context.mock.method(tls, 'connect', () => {
    connectorCalls++
    const socket = Object.assign(new EventEmitter(), { bytesWritten: 0, destroyed: false,
      setKeepAlive() { return this }, setNoDelay() { return this }, destroy() { this.destroyed = true; return this } })
    queueMicrotask(() => {
      socket.emit('lookup', null, '192.0.2.1', 4, 'network-test.invalid')
      socket.emit('connect')
      socket.emit('error', nativeError('UND_ERR_CONNECT_TIMEOUT'))
    })
    return socket
  })
  const route = await createTrialNetworkRoute(globalThis.fetch, { mode: 'DIRECT' })
  context.after(() => route.dispose())
  const telemetry = createTrialFailureTelemetry()
  telemetry.begin('EXECUTOR'); telemetry.attempted('EXECUTOR'); telemetry.transport('EXECUTOR')
  try { await route.fetchImpl('https://network-test.invalid/v1/responses'); assert.fail('MUST_FAIL') }
  catch (error) { telemetry.fail('EXECUTOR', error) }
  const state = telemetry.snapshot().EXECUTOR
  assert.equal(state.category, 'PROVIDER_NETWORK_ERROR')
  assert.equal(state.networkFailure?.firstUnderlyingCode, 'UND_ERR_CONNECT_TIMEOUT')
  assert.equal(state.networkFailure?.stage, 'TLS_HANDSHAKE')
  assert.equal(state.networkFailure?.tcpConnected, true)
  assert.equal(state.requestDelivered, 'UNKNOWN'); assert.equal(state.httpStatus, null)
  assert.equal(connectorCalls, 1); assert.equal(state.physicalAttempts, 1)
})

test('proxy mode never infers a successful CONNECT and preserves the original rejection', async context => {
  const failure = wrapped(nativeError('ECONNREFUSED', 'connect'))
  const route = await createTrialNetworkRoute(async () => { throw failure }, { mode: 'HTTP_CONNECT', proxyUrl: 'http://127.0.0.1:7897' })
  context.after(() => route.dispose())
  await assert.rejects(route.fetchImpl('https://network-test.invalid'), error => error === failure)
  const result = safeTrialNetworkFailure(failure)
  assert.equal(result.route, 'HTTP_CONNECT'); assert.equal(result.source, 'ROUTE_ONLY')
  assert.equal(result.stage, 'NOT_VERIFIED'); assert.equal(result.tcpConnected, null)
})

test('production Trial Provider boundary persists redacted diagnostics, no paid request or Claim', async context => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'executor-network-offline-'))
  const writer = createTrialFailureEvidence(root, { taskDigest: 'a'.repeat(64), sourceSha256: 'b'.repeat(64), runnerSha256: 'c'.repeat(64) })
  const { createTrialPlanning } = await import('../src/multi-agent/real-model-coding-trial-v1.js')
  let sends = 0
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: async () => { sends++; throw wrapped(nativeError('UND_ERR_CONNECT_TIMEOUT')) },
      EXECUTOR: async () => { throw Error('EXECUTOR_MUST_NOT_RUN') } }, readCredential: () => 'TEST_ONLY_OFFLINE',
    claimRequest: () => undefined, observeTelemetry: state => writer.observe({ kind: 'TRIAL_PROVIDER_STATE', detail: state }) })
  context.after(() => providers.dispose())
  const planning = await createTrialPlanning({ taskId: 'TEST_ONLY_NETWORK', runId: 'TEST_ONLY_NETWORK_RUN', objective: 'TEST_ONLY',
    requirements: ['TEST_ONLY'], initialSource: 'export {}', sourcePath: 'TEST_ONLY/source.ts',
    runnerPath: 'TEST_ONLY/test.mjs', runnerSha256: 'd'.repeat(64) }, providers)
  const proposal = await planning.service.createPlan(planning.baseline)
  assert.equal(proposal.ok, false); assert.equal(sends, 1)
  const state = providers.snapshot().failureTelemetry.SUPERVISOR
  assert.equal(state.networkFailure?.firstUnderlyingCode, 'UND_ERR_CONNECT_TIMEOUT')
  assert.equal(state.networkFailure?.stage, 'CONNECT_DNS_TCP_OR_TLS')
  writer.finish('NOT_COMPLETED')
  const persisted = await readFile(path.join(root, 'failure-evidence', 'safe-events.jsonl'), 'utf8')
  assert.ok(persisted.includes('UND_ERR_CONNECT_TIMEOUT')); assert.equal(persisted.includes(secret), false)
  assert.equal(state.requestDelivered, 'UNKNOWN'); assert.equal(state.usage, null)
})

test('legacy frozen telemetry remains readable with absent networkFailure', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'executor-network-legacy-'))
  const writer = createTrialFailureEvidence(root, { taskDigest: 'a'.repeat(64), sourceSha256: 'b'.repeat(64), runnerSha256: 'c'.repeat(64) })
  const legacy: Partial<ReturnType<ReturnType<typeof createTrialFailureTelemetry>['snapshot']>['EXECUTOR']> = createTrialFailureTelemetry().snapshot().EXECUTOR
  delete legacy.networkFailure
  writer.observe({ kind: 'TRIAL_PROVIDER_STATE', detail: legacy })
  writer.finish('NOT_COMPLETED')
  const state = JSON.parse(await readFile(path.join(root, 'failure-evidence', 'executor-final.json'), 'utf8'))
  assert.equal(state.networkFailure, null)
})
