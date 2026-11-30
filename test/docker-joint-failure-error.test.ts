import './offline-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { it } from 'node:test'
import { safeTrialFailureError } from '../src/multi-agent/trial-failure-telemetry.js'

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

it('system errno survives unknown path-bearing messages without retaining paths or commands', () => {
  const message = 'ENOENT: no such file or directory, open C:\\secret\\token.json'
  const error = Object.assign(new Error(message), { code: 'ENOENT', errno: -4058, syscall: 'open',
    path: 'C:\\secret\\token.json', command: 'synthetic private command', token: 'synthetic-secret-token' })
  const result = safeTrialFailureError(error), detail = result.details[0]
  assert.equal(result.error, 'ENOENT'); assert.equal(result.firstUnderlyingError, 'ENOENT')
  assert.equal(detail.code, 'ENOENT'); assert.equal(detail.errno, -4058); assert.equal(detail.syscall, 'open')
  assert.equal(detail.messageSha256, sha(message)); assert.equal(detail.messageBytes, Buffer.byteLength(message))
  for (const text of ['C:\\secret', 'token.json', 'synthetic private command', 'synthetic-secret-token', 'stack']) {
    assert.equal(JSON.stringify(result).includes(text), false)
  }
})

it('first cause remains primary when execution and cleanup are aggregated', () => {
  const underlying = Object.assign(new Error('permission denied at synthetic private path'), { code: 'EACCES', errno: -13, syscall: 'mkdir' })
  const error = new AggregateError([new Error('DOCKER_JOINT_PREPARATION_FAILED', { cause: underlying }),
    new Error('DOCKER_JOINT_CONTROLLER_CLEANUP_UNCONFIRMED')], 'DOCKER_JOINT_CONTROLLER_EXECUTION_AND_CLEANUP_FAILED')
  const result = safeTrialFailureError(error)
  assert.equal(result.error, 'DOCKER_JOINT_CONTROLLER_EXECUTION_AND_CLEANUP_FAILED')
  assert.equal(result.firstUnderlyingError, 'EACCES')
  assert.deepEqual(result.errorChain, ['DOCKER_JOINT_CONTROLLER_EXECUTION_AND_CLEANUP_FAILED',
    'DOCKER_JOINT_PREPARATION_FAILED', 'EACCES', 'DOCKER_JOINT_CONTROLLER_CLEANUP_UNCONFIRMED'])
  assert.equal(result.formalAcceptance, 'NOT_VERIFIED'); assert.equal(result.status, 'NOT_COMPLETED')
})

it('raw stderr is represented by bytes and SHA256 while exit and HTTP status remain numeric', () => {
  for (const stderr of ['Authorization: Bearer synthetic-secret', Buffer.from('password=synthetic-secret')]) {
    const error = Object.assign(new Error('synthetic unknown message'), { stderr, exitCode: 7, status: 7,
      httpStatus: 503, statusCode: 503, signal: 'SIGTERM', syscall: 'spawn private-command', code: 'EXFILTRATED_SYNTHETIC_SECRET' })
    const result = safeTrialFailureError(error), detail = result.details[0]
    assert.equal(detail.stderrSha256, sha(stderr)); assert.equal(detail.stderrBytes, Buffer.byteLength(stderr))
    assert.equal(detail.exitCode, 7); assert.equal(detail.status, 7); assert.equal(detail.httpStatus, 503)
    assert.equal(detail.signal, 'SIGTERM'); assert.equal(detail.syscall, undefined)
    assert.equal(JSON.stringify(result).includes('synthetic-secret'), false)
    assert.equal(JSON.stringify(result).includes('synthetic unknown message'), false)
    assert.equal(JSON.stringify(result).includes('EXFILTRATED_SYNTHETIC_SECRET'), false)
  }
})

it('Bridge stderr cause preserves existing stream hash and final exit without copying arbitrary metadata', () => {
  const diagnostic = { streamSource: 'MIXED_WSL_PROCESS_STDERR_NOT_ATTRIBUTED', bytes: 27, sha256: sha('private mixed stderr'),
    exitCode: 7, streamClosed: true, arbitrary: 'synthetic-secret', stderrText: 'private mixed stderr' }
  const result = safeTrialFailureError(new Error('BRIDGE_CLEANUP_NOT_CONFIRMED', {
    cause: new Error('BRIDGE_WORKER_STDERR_REJECTED', { cause: diagnostic }) }))
  assert.equal(result.firstUnderlyingError, 'BRIDGE_WORKER_STDERR_REJECTED')
  assert.deepEqual(result.details.at(-1), { relation: 'CAUSE', exitCode: 7, bytes: 27,
    sha256: diagnostic.sha256, streamClosed: true, streamSource: diagnostic.streamSource })
  assert.equal(JSON.stringify(result).includes('private mixed stderr'), false)
  assert.equal(JSON.stringify(result).includes('synthetic-secret'), false)
})

it('preflight first CLI failure preserves existing bounded metadata without copying its raw observed error', () => {
  const result = safeTrialFailureError(new Error('BRIDGE_ACCESS_PREREQUISITES_REJECTED', { cause: {
    firstCliFailure: { operation: 'context', exitCode: 1, stderrBytes: 12, stderrTextSha256: sha('private error'),
      timedOut: false, observedFirstError: 'private error', args: ['synthetic-secret'] },
  } }))
  assert.equal(result.details.at(-1)?.stderrTextSha256, sha('private error'))
  assert.equal(result.details.at(-1)?.operation, 'context')
  assert.equal(JSON.stringify(result).includes('private error'), false)
  assert.equal(JSON.stringify(result).includes('synthetic-secret'), false)
})

it('getters are never called and cyclic, deep or oversized diagnostics are bounded', () => {
  let getterCalls = 0
  const error = new Error('DOCKER_JOINT_PREPARATION_FAILED')
  for (const key of ['message', 'code', 'cause', 'stderr', 'status', 'toJSON']) Object.defineProperty(error, key, {
    configurable: true, get() { getterCalls++; throw new Error('SYNTHETIC_GETTER_MUST_NOT_RUN') },
  })
  safeTrialFailureError(error)
  assert.equal(getterCalls, 0)
  const cycle = new Error('BRIDGE_WORKER_FAILED'); Object.defineProperty(cycle, 'cause', { value: cycle })
  assert.equal(safeTrialFailureError(cycle).truncated, true)
  let deep: Error = new Error('BRIDGE_WORKER_FAILED')
  for (let count = 0; count < 20; count++) deep = new Error('DOCKER_JOINT_PREPARATION_FAILED', { cause: deep })
  const result = safeTrialFailureError(deep)
  assert.equal(result.truncated, true); assert.ok(result.errorChain.length <= 9)
  const wide = safeTrialFailureError(new AggregateError(Array.from({ length: 100 }, () => new Error('BRIDGE_WORKER_FAILED')),
    'DOCKER_JOINT_PREPARATION_FAILED'))
  assert.equal(wide.truncated, true); assert.ok(wide.details.length <= 32)
  const large = safeTrialFailureError(new Error('s'.repeat(1024 * 1024 + 1)))
  assert.equal(large.details[0].messageHashStatus, 'OMITTED_SIZE_LIMIT')
  assert.equal(large.details[0].messageSha256, undefined)
})
