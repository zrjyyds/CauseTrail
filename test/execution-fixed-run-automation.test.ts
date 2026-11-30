import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, createPublicKey } from 'node:crypto'
import { realpathSync } from 'node:fs'
import os from 'node:os'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectAutomaticCandidate, inspectAutomaticFinalCheckpoint, inspectAutomaticBudget,
  createDockerJointAutomation, assertDockerJointAutomation, type DockerJointAutomation } from '../src/multi-agent/docker-joint-automation.js'
import { runAutomationSchema, type RunAutomationPolicy } from '../src/multi-agent/docker-joint-run-policy.js'
import type { TrialHumanPreview } from '../src/multi-agent/same-process-trial-launcher.js'
import type { TrialRunMetrics } from '../src/multi-agent/trial-token-budget.js'
import type { IndependentCodingValidation } from '../src/multi-agent/independent-coding-validator-v1.js'
import type { ProtectedDockerJointTaskAuthority } from '../src/multi-agent/controller-installation.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { createCheckpointDecision } from '../src/runtime/index.js'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'

const sha = (x: string) => createHash('sha256').update(x).digest('hex')
const taskId = 'CAUSETRAIL_DOCKER_JOINT_d5e0c188c9634e7e8b42f5a3c7757fca', runId = 'd5e0c188c9634e7e8b42f5a3c7757fca'
const policy: RunAutomationPolicy = { schema: 'causetrail.fixed-run.automation.v1', taskId, runId,
  baseHead: 'b7b35476e9584e65ca5fa935e1ef0001840f995b', initialSha256: sha('before'), runnerSha256: sha('runner'),
  testManifestDigest: 'a'.repeat(64), imageId: 'sha256:' + 'b'.repeat(64), candidatePath: 'src/ttl-cache.ts',
  candidateReview: 'FIXED_TTL_SCOPE_ONLY', checkpoint: 'TRUSTED_DOCKER_VALIDATOR_REQUIRED',
  maximumCandidates: 1, maximumUses: 1, automaticRetries: 0 }
function preview() {
  const task = { taskId, runId, sourcePath: 'D:\\fixture\\workspace\\src\\ttl-cache.ts', initialSource: 'before', runnerSha256: sha('runner') }
  const plan = { revision: 1 }, provenance = { kind: 'LIVE', successful: true, complete: true,
    taskId, runId, providerId: 'trial-executor', modelId: 'deepseek-v4-pro-0813', taskDigest: sha256Canonical(task),
    planDigest: sha256Canonical(plan), candidateSha256: sha('after'), requestCount: 1, physicalRequestIds: ['physical-1'],
    logicalRequestId: 'logical-1', responseId: 'response-1', responseSha256: 'c'.repeat(64) }
  const review = { task, plan, provenance, purpose: 'DOCKER_JOINT_E2E_V1', candidateSha256: sha('after'),
    initialSha256: sha('before'), sourcePath: task.sourcePath, runnerSha256: task.runnerSha256, before: 'before', after: 'after', diff: 'fixture',
    command: { program: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 5000, maxOutputBytes: 32768 },
    budget: { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0,
      maxProviderRequests: 0, maxFileBytes: 65536, maxDurationMs: 1200000 } }
  return { ...review, reviewDigest: sha256Canonical(review), codingAuthorization: 'NOT_ISSUED',
    supervisorModel: 'gpt-6.1-sol', executorModel: 'deepseek-v4-pro-0813', planSummary: plan,
    modelAccounting: {} } as unknown as TrialHumanPreview
}
function validation() {
  const phase = (role: string, n: string) => ({ role, physicalTransport: 'WSL_REAL_TEST_ONLY', imageId: policy.imageId,
    cleanupConfirmed: true, channelExitCode: 0, stderrSource: 'ZERO_OBSERVED', containerId: n.repeat(64),
    configurationDigest: 'd'.repeat(64), workspacePath: '/private/' + n })
  const log = { stdout: 'actual log bytes', stderr: '', stdoutSha256: sha('actual log bytes'), stderrSha256: sha('') }
  return { mode: 'DOCKER_JOINT_E2E_V1', acceptance: 'VALIDATOR_ACCEPTED', acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED',
    execution: 'EXECUTION_COMPLETED', test: 'TEST_COMMAND_PASSED', trustedTestExecution: {
      mode: 'FORMAL', taskId, runId, backend: 'docker', exitCode: 0, cleanupStatus: 'success', candidateSha256: sha('after'),
      testDefinitionDigest: policy.testManifestDigest, candidateIsolation: 'SEPARATE_DOCKER_CONTAINERS',
      stdoutSha256: log.stdoutSha256, stderrSha256: log.stderrSha256, dockerJoint: {
        imageId: policy.imageId, testManifestDigest: policy.testManifestDigest, controlRootCleanup: 'REMOVED', checks: 10,
        compile: phase('VALIDATOR_COMPILE', '1'), candidate: phase('VALIDATOR_CANDIDATE', '2'), logs: { compile: { ...log }, candidate: { ...log } },
      } } } as unknown as IndependentCodingValidation
}
it('content inspection accepts exact fixed scope; content alone cannot mint a protected capability', () => {
  assert.equal(inspectAutomaticCandidate(policy, preview()).decision, 'APPROVE')
  assert.throws(() => createDockerJointAutomation({ taskGrant: { automation: policy }, assertCurrent() {} } as unknown as ProtectedDockerJointTaskAuthority), /CONTROLLER_DOCKER_TASK_AUTHORITY_REQUIRED/)
  assert.throws(() => assertDockerJointAutomation({ reviewCandidate() {} } as unknown as DockerJointAutomation), /PROTECTED_TASK_CAPABILITY/)
})
for (const [name, mutation] of [
  ['wrong Run', (p: TrialHumanPreview) => { (p.task as { runId: string }).runId = 'wrong' }],
  ['source escape', (p: TrialHumanPreview) => { (p as { sourcePath: string }).sourcePath += '..\\outside' }],
  ['base changed', (p: TrialHumanPreview) => { (p as { before: string }).before = 'changed' }],
  ['runner changed', (p: TrialHumanPreview) => { (p as { runnerSha256: string }).runnerSha256 = 'f'.repeat(64) }],
  ['candidate mismatch', (p: TrialHumanPreview) => { (p as { after: string }).after = 'changed' }],
  ['incomplete provenance', (p: TrialHumanPreview) => { (p.provenance as { complete: boolean }).complete = false }],
  ['unknown response', (p: TrialHumanPreview) => { (p.provenance as { responseId: string }).responseId = '' }],
  ['wrong model', (p: TrialHumanPreview) => { (p as { executorModel: string }).executorModel = 'other' }],
  ['tampered review', (p: TrialHumanPreview) => { (p as { reviewDigest: string }).reviewDigest = '0'.repeat(64) }],
] as const) it('scope rejects ' + name, () => {
  const p = preview(); mutation(p); assert.throws(() => inspectAutomaticCandidate(policy, p))
})
it('signed automation schema rejects extra protected path and retry privileges', () => {
  assert.throws(() => runAutomationSchema.parse({ ...policy, candidatePath: '../Policy.json' }))
  assert.throws(() => runAutomationSchema.parse({ ...policy, automaticRetries: 1 }))
  assert.throws(() => runAutomationSchema.parse({ ...policy, validatorOverride: true }))
})
it('rehashed preview still cannot expand command, tools or file budget', () => {
  for (const attack of ['command', 'file-budget', 'tool-budget']) {
    const p = preview()
    if (attack === 'command') Object.assign(p.command, { program: 'untrusted.exe' })
    if (attack === 'file-budget') Object.assign(p.budget, { maxFileBytes: 65537 })
    if (attack === 'tool-budget') Object.assign(p.budget, { maxExecutions: 2 })
    const { modelAccounting: _m, supervisorModel: _s, executorModel: _e, codingAuthorization: _a,
      planSummary: _p, reviewDigest: _d, ...review } = p
    Object.assign(p, { reviewDigest: sha256Canonical(review) })
    assert.throws(() => inspectAutomaticCandidate(policy, p), /TOOLS_OR_BUDGET/)
  }
})
it('checkpoint content requires exact independent evidence, never PASS text', () => {
  assert.equal(inspectAutomaticFinalCheckpoint(policy, sha('after'), validation()).decision, 'APPROVE_CONTINUE')
  for (const changed of [
    { ...validation(), acceptance: 'NOT_ACCEPTED' }, { ...validation(), trustedTestExecution: undefined },
    { ...validation(), mode: 'OFFLINE_PROTOCOL' },
  ]) assert.throws(() => inspectAutomaticFinalCheckpoint(policy, sha('after'), changed as IndependentCodingValidation))
})
for (const name of ['candidate', 'tests', 'image', 'exit', 'log', 'stderr', 'transport', 'shared-container', 'cleanup']) {
  it('checkpoint rejects ' + name, () => {
    // Synthetic content tests only; no private execution authority is created.
    const v = validation(), r = v.trustedTestExecution!, d = r.dockerJoint!
    if (name === 'candidate') Object.assign(r, { candidateSha256: 'f'.repeat(64) })
    if (name === 'tests') Object.assign(d, { testManifestDigest: 'f'.repeat(64) })
    if (name === 'image') Object.assign(d, { imageId: 'sha256:' + 'f'.repeat(64) })
    if (name === 'exit') Object.assign(r, { exitCode: 19 })
    if (name === 'log') Object.assign(d.logs.compile, { stdout: 'tampered' })
    if (name === 'stderr') Object.assign(d.logs.candidate, { stderr: 'failure' })
    if (name === 'transport') Object.assign(d.compile, { physicalTransport: 'INJECTED_TEST_ONLY' })
    if (name === 'shared-container') Object.assign(d.candidate, { containerId: d.compile.containerId })
    if (name === 'cleanup') Object.assign(d.candidate, { cleanupConfirmed: false })
    assert.throws(() => inspectAutomaticFinalCheckpoint(policy, sha('after'), v))
  })
}
it('budget content rejects unknown usage, role failures and exceeded requests/time', () => {
  const role = (model: string, provider: string) => ({ model, provider, requests: 1, physicalSends: 1,
    failures: 0, pendingRequests: 0, unknownRequests: 0, accounting: 'REPORTED_USAGE' })
  const m = { taskId, runId, budgetVerified: true, status: 'RUNNING', firstError: null, awaitingHuman: false,
    unknownReservedTokens: 0, reservedTokens: 0, actualTokens: 100, activeExecutionDurationMs: 100,
    limits: { maxRunTokens: 221056, maxSupervisorRequests: 3, maxExecutorRequests: 8, maxAutomaticRetries: 0, maxRunDurationMs: 2700000 },
    roles: { SUPERVISOR: role('gpt-6.1-sol', 'trial-supervisor'), EXECUTOR: role('deepseek-v4-pro-0813', 'trial-executor') },
    tools: { failed: 0, timedOut: 0 }, resumeCount: 0, approvals: [] } as unknown as TrialRunMetrics
  inspectAutomaticBudget(policy, m)
  for (const change of [{ unknownReservedTokens: 1 }, { activeExecutionDurationMs: 2700000 }, { actualTokens: 221057 }, { resumeCount: 1 }]) {
    assert.throws(() => inspectAutomaticBudget(policy, { ...m, ...change }))
  }
  for (const change of [{ failures: 1 }, { requests: 9 }, { unknownRequests: 1 }]) {
    assert.throws(() => inspectAutomaticBudget(policy, { ...m, roles: { ...m.roles, EXECUTOR: { ...m.roles.EXECUTOR, ...change } } }))
  }
})

process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
for (const failure of ['', 'validator-rejected', 'checkpoint-gate-throws']) it('new post-validation callback: ' + (failure || 'continuous local protocol completion'), async t => {
  const initial = 'export function add(a: number,b: number){return a-b}\n', fixed = initial.replace('a-b', 'a+b')
  const runner = "const f=JSON.parse(process.env.MINICODE_CODING_FILES);const add=new Function(f['src/a.ts'].replaceAll(': number','').replace('export ','')+';return add')();if(add(2,3)!==5)throw Error('BAD');console.log('LOCAL_PROTOCOL_ONLY')"
  const app = await setupCodingFixture({ workspaceParent: realpathSync.native(os.tmpdir()),
    codingV2: { sourceFile: 'src/a.ts', initial, fixed, runner } }); t.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  const binding = { taskId: app.domain.context.run.task_id, runId: app.domain.context.run.run_id,
    domainAttemptId: app.domain.record.execution_attempt_id, planDigest: app.candidate.planDigest, planRevision: app.candidate.planRevision,
    handoffDigest: app.domain.handoff.contract_digest, approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  let pending: Awaited<ReturnType<typeof codingFinalPending>>['pending'], called = 0, validating = false
  const ref = 'post-validator-fixed-test'
  const completion = createControlledCodingV2Completion({ coordinator: app.coordinator, request: app.base, checkpointControl: app.control,
    validator: { request: app.v2Host.request, authorization: app.v2Authorization.signed,
      reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki), binding,
      testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
      integration: { authority: app.authority, policy: app.policy },
      readState: () => { if (validating && failure === 'validator-rejected') throw Error('SYNTHETIC_VALIDATOR_UNAVAILABLE'); return app.v2Host!.readState() } },
    beforeFinalCheckpoint: v => {
      called++; assert.equal(v.acceptance, 'VALIDATOR_ACCEPTED'); assert.ok(pending)
      assert.equal(app.records.has(ref), false)
      if (failure === 'checkpoint-gate-throws') throw Error('SYNTHETIC_AUTOMATIC_GATE_REJECTED')
      const b = app.control.binding({ ...app.base, result: pending.result, checkpointId: pending.checkpointId })
      app.records.set(ref, { binding: b, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
        issuedAt: app.now, expiresAt: new Date(Date.parse(app.now) + 60000).toISOString(),
        decision: createCheckpointDecision({ decision_id: ref, checkpoint_id: pending.checkpointId, validation_id: b.validationId,
          decision: 'APPROVE_CONTINUE', decided_by: app.candidate.handoff.source_agent_id, reason_code: 'POST_VALIDATOR_TEST_ONLY',
          logical_sequence: 3, causal_parent_ref: 'binding-' + sha256Canonical(b) }) })
    } })
  pending = (await codingFinalPending(app)).pending
  assert.ok(pending); assert.equal(app.records.has(ref), false)
  validating = true
  const result = await completion.complete(ref)
  assert.equal(result.status, failure ? 'NOT_COMPLETED' : 'TASK_COMPLETED', JSON.stringify(result))
  assert.equal(called, failure === 'validator-rejected' ? 0 : 1)
  assert.equal(app.coordinator.readCurrent().status === 'completed', !failure)
  assert.equal((await completion.complete(ref)).status, 'NOT_COMPLETED')
})
