import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { assertCurrentUserCredentialReadiness } from '../src/multi-agent/current-user-controller-entry.js'

const valid = { MINICODE_SUPERVISOR_API_KEY: 'synthetic-supervisor-only', MINICODE_EXECUTOR_API_KEY: 'synthetic-executor-only' }
test('readiness checks both exact header credentials without altering environment or returning secrets', () => {
  const environment = Object.freeze({ ...valid })
  assert.equal(assertCurrentUserCredentialReadiness(environment), undefined)
  assert.deepEqual(environment, valid)
})
test('missing and present-but-invalid Supervisor stop with stable nonsecret codes', () => {
  assert.throws(() => assertCurrentUserCredentialReadiness({ ...valid, MINICODE_SUPERVISOR_API_KEY: undefined }), /USER_SUPERVISOR_CREDENTIAL_MISSING/)
  for (const value of ['', ' synthetic', 'synthetic ', 'synthetic\n', 'synthetic\t', '\u975eASCII']) {
    assert.throws(() => assertCurrentUserCredentialReadiness({ ...valid, MINICODE_SUPERVISOR_API_KEY: value }),
      error => error instanceof Error && /^USER_SUPERVISOR_CREDENTIAL_(MISSING|FORMAT_REJECTED)$/.test(error.message))
  }
})
test('valid Supervisor cannot conceal invalid Executor; raw values stay unchanged', () => {
  const environment = Object.freeze({ ...valid, MINICODE_EXECUTOR_API_KEY: ' synthetic\r\n' })
  assert.throws(() => assertCurrentUserCredentialReadiness(environment), /USER_EXECUTOR_CREDENTIAL_FORMAT_REJECTED/)
  assert.equal(environment.MINICODE_EXECUTOR_API_KEY, ' synthetic\r\n')
})
