import { randomUUID } from 'node:crypto'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { IndependentCodingSnapshot, IndependentCodingValidation } from './independent-coding-validator-v1.js'

export function createWindowsValidatorDeliveryGate() {
  let consumed = false, settled = false
  let resolve!: () => void, reject!: (error: Error) => void
  const completed = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
  void completed.catch(() => undefined)
  const fail = (error: Error) => { if (!settled) { settled = true; reject(error) } }
  return Object.freeze({ completed, fail,
    resultConsumed() { if (!settled) consumed = true },
    workerExited(exitCode: number | null) {
      if (settled) return
      if (!consumed || exitCode !== 0) { fail(new Error('WINDOWS_VALIDATOR_EXITED_WITHOUT_RESULT')); return }
      settled = true
      resolve()
    },
  })
}

export function createWindowsValidatorSession(snapshot: IndependentCodingSnapshot, expectedSid: string,
  options: Readonly<{ clock?: () => Date; validForMs?: number }> = {}) {
  const frozen = structuredClone(snapshot)
  const clock = options.clock ?? (() => new Date()), issuedAt = clock().getTime()
  const validForMs = options.validForMs ?? 25000
  if (!Number.isFinite(issuedAt) || !Number.isSafeInteger(validForMs) || validForMs < 1 || validForMs > 25000) {
    throw new Error('WINDOWS_VALIDATOR_SESSION_LEASE_REJECTED')
  }
  const authorizationExpiry = Date.parse(frozen.request.expiresAt)
  const expiresAt = Math.min(issuedAt + validForMs, Number.isFinite(authorizationExpiry) ? authorizationExpiry : Infinity)
  const binding = Object.freeze({ protocol: 'minicode-windows-validator-v1', requestId: randomUUID(),
    taskId: frozen.binding.taskId, runId: frozen.binding.runId, planDigest: frozen.binding.planDigest,
    evidenceDigest: sha256Canonical(frozen.artifacts), snapshotDigest: sha256Canonical(frozen),
    candidateSha256: frozen.policy?.expectedAfterSha256 ?? null,
    testDefinitionDigest: frozen.trustedTestDefinitionDigest ?? null,
    nonce: randomUUID(), issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString() })
  let requested = false, consumed = false, failed = false
  const requireCurrent = (sid: string) => {
    if (sid !== expectedSid || consumed || failed) throw new Error('WINDOWS_VALIDATOR_IDENTITY_OR_REPLAY_REJECTED')
    const now = clock().getTime()
    if (!Number.isFinite(now) || now < issuedAt || now >= expiresAt) throw new Error('WINDOWS_VALIDATOR_SESSION_EXPIRED')
  }
  return Object.freeze({
    binding,
    request(sid: string) {
      requireCurrent(sid)
      if (requested) throw new Error('WINDOWS_VALIDATOR_REQUEST_ALREADY_ISSUED')
      requested = true
      return structuredClone({ binding, snapshot: frozen })
    },
    consume(sid: string, message: unknown): IndependentCodingValidation {
      requireCurrent(sid)
      failed = true
      const value = message as { binding?: unknown; validation?: IndependentCodingValidation }
      if (!requested || !value || sha256Canonical(value.binding ?? null) !== sha256Canonical(binding)) {
        throw new Error('WINDOWS_VALIDATOR_RESULT_BINDING_REJECTED')
      }
      const result = value.validation
      const expectedScope = frozen.request.formal?.executionMode === 'WINDOWS_NATIVE'
        ? 'INDEPENDENT_TEST_EXECUTION_REQUIRED' : frozen.acceptanceScope ?? 'LEGACY_EVIDENCE_REVIEW'
      const expectedMode = frozen.request.formal ? frozen.request.formal.executionMode === 'WINDOWS_NATIVE_TEST_ONLY'
        ? 'WINDOWS_JOINT_TEST_ONLY_V1' : frozen.request.formal.executionMode === 'WINDOWS_NATIVE'
        ? 'FORMAL_WINDOWS_JOINT_V1' : 'FORMAL_PROTOCOL_OFFLINE' : 'OFFLINE_TEST_ONLY'
      if (!result || result.protocol !== 'minicode-independent-coding-validator-v1' || result.mode !== expectedMode
        || (result.acceptanceScope ?? 'LEGACY_EVIDENCE_REVIEW') !== expectedScope
        || (frozen.request.formal && result.evidenceDigest !== binding.evidenceDigest)
        || result.acceptance !== 'VALIDATOR_ACCEPTED' || result.execution !== 'EXECUTION_COMPLETED'
        || result.test !== 'TEST_COMMAND_PASSED' || result.reason !== 'FIXED_CRITERIA_AND_CURRENT_FILES_VERIFIED'
        || result.requestDigest !== frozen.request.digest || result.authorizationId !== frozen.authorization.payload.authorizationId) {
        throw new Error('WINDOWS_VALIDATOR_RESULT_REJECTED')
      }
      // This legacy wire protocol authenticates evidence delivery, not a test
      // execution source. A JSON receipt cannot transport the private capability.
      if (expectedScope === 'INDEPENDENT_TEST_EXECUTION_REQUIRED') {
        throw new Error('WINDOWS_VALIDATOR_INDEPENDENT_TEST_SOURCE_NOT_ACCEPTED')
      }
      consumed = true
      return Object.freeze(structuredClone(result))
    },
    fail() { failed = true },
  })
}
