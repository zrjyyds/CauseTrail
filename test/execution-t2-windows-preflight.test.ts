import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { setupCodingFixture } from './coding-e2e-fixture.js'

test('T2 fixture keeps custom Attempt IDs and command timeout in the Host scope', async context => {
  const app = await setupCodingFixture({ commandTimeoutMs: 15000, attemptIds: { A: 't2-test-A', B: 't2-test-B' },
    registerCleanup: cleanup => context.after(cleanup),
    codingV2: { sourceFile: 'input/calculator.mjs', initial: 'export const value = 0\n', fixed: 'export const value = 1\n',
      runner: 'throw new Error("MUST_NOT_EXECUTE_IN_PREFLIGHT")\n' } })
  assert.equal(app.request('A').attemptId, 't2-test-A')
  assert.equal(app.request('B').attemptId, 't2-test-B')
  assert.equal(app.v2Host!.request.scope.command.timeoutMs, 15000)
  assert.equal(app.v2Host!.request.scope.command.program, process.execPath)
  assert.equal(app.calls.test, 0)
})

test('T2 fixture defaults remain unchanged without new trusted options', async context => {
  const app = await setupCodingFixture({ registerCleanup: cleanup => context.after(cleanup) })
  assert.equal(app.request('A').attemptId, 'coding-attempt-A')
  assert.equal(app.request('B').attemptId, 'coding-attempt-B')
})

test('T2 preflight registers cleanup before an intentional preparation failure', async context => {
  let cleanup: (() => Promise<void>) | undefined
  let workspace = ''
  await assert.rejects(setupCodingFixture({ registerCleanup: value => { cleanup = value; context.after(value) },
    beforeCodingAuthorization: async input => { workspace = input.workspaceRoot; throw new Error('T2_EXPECTED_PREPARATION_FAILURE') } }),
  /T2_EXPECTED_PREPARATION_FAILURE/)
  assert.ok(cleanup)
  const first = cleanup()
  assert.equal(first, cleanup())
  await first
  assert.equal(existsSync(workspace), false)
})

test('T2 Windows supervisor source retains credential and external-token gates (static only)', () => {
  const source = readFileSync(new URL('../scripts/t2-trusted-execution-supervisor.ps1', import.meta.url), 'utf8')
  assert.match(source, /ORDINARY_CONTROLLERRUN_REQUIRED/)
  assert.match(source, /\$childInfo\.Password = \$credential\.Password/)
  assert.doesNotMatch(source, /PasswordInClearText|ConvertFrom-SecureString|GetNetworkCredential|savecred|netonly/i)
  assert.ok(source.indexOf('Require-CandidateToken $token') < source.indexOf("Reply 'OBSERVED'"))
  assert.match(source, /nativeSuspendedCreation = \$false/)
  assert.match(source, /\$candidateJobAssigned -and \$remainingBefore -ne 0/)
  assert.match(source, /-not \$candidateJobAssigned -and -not \$candidate.HasExited/)
})

test('T2 fixed bootstrap gates the Broker descendant before sending its allow frame (static only)', () => {
  const source = readFileSync(new URL('../scripts/t2-candidate-bootstrap.mjs', import.meta.url), 'utf8')
  assert.ok(source.indexOf("const dispatch = JSON.parse(await line())") < source.indexOf("fs.writeFileSync(path.join('data'"))
  assert.ok(source.indexOf("assert.equal(await line(), 'T2_DESCENDANT_TOKEN_VERIFIED')") < source.indexOf("probe.stdin.end("))
  assert.match(source, /TRUSTED_ASSET_WRITE_NOT_DENIED/)
  assert.match(source, /TRUSTED_CONTROL_WRITE_NOT_DENIED/)
  assert.match(source, /OS_ACCESS_DENIED_5/)
})

test('T2 Broker probe accepts only actual Windows access-denied, not a timeout (static only)', () => {
  const source = readFileSync(new URL('../scripts/t2-broker-probe.ps1', import.meta.url), 'utf8')
  assert.match(source, /\[MiniCodeTestPipe\]::Client/)
  assert.ok(source.includes("'^PIPE_(CONNECT_DENIED|UNAVAILABLE):5$'"))
  assert.match(source, /exit 23/)
})
