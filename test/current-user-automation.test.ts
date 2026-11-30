import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { sha } from '../src/multi-agent/current-user-authority.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectAutomaticCandidate, inspectAutomaticFinalCheckpoint } from '../src/multi-agent/docker-joint-automation.js'
import { currentUserAutomationSchema, runAutomationSchema, type CodingAutomationPolicy } from '../src/multi-agent/docker-joint-run-policy.js'
import type { TrialHumanPreview } from '../src/multi-agent/same-process-trial-launcher.js'
import type { IndependentCodingValidation } from '../src/multi-agent/independent-coding-validator-v1.js'

// Synthetic content only: no authority, Claim, Provider, container or installation.
const policy = currentUserAutomationSchema.parse({ schema: 'causetrail.current-user.automation.v1',
  taskId: 'USER_AUTOMATION_REVISION', runId: 'c'.repeat(32), baseHead: 'b'.repeat(40),
  initialSha256: sha('before'), runnerSha256: sha('runner'), testManifestDigest: 'a'.repeat(64),
  imageId: 'sha256:' + 'b'.repeat(64), candidatePath: 'src/ttl-cache.ts', candidateReview: 'FIXED_TTL_SCOPE_ONLY',
  checkpoint: 'TRUSTED_DOCKER_VALIDATOR_REQUIRED', maximumCandidates: 1, maximumUses: 1, automaticRetries: 0 })
function preview() {
  const task = { taskId: policy.taskId, runId: policy.runId, sourcePath: 'candidate/src/ttl-cache.ts',
    initialSource: 'before', runnerSha256: sha('runner') }, plan = { revision: 1 }
  const review = { task, plan, provenance: { kind: 'LIVE', successful: true, complete: true,
    taskId: task.taskId, runId: task.runId, providerId: 'trial-executor', modelId: 'deepseek-v4-pro-0813',
    taskDigest: sha256Canonical(task), planDigest: sha256Canonical(plan), candidateSha256: sha('after'),
    requestCount: 1, physicalRequestIds: ['synthetic-physical'], logicalRequestId: 'synthetic-logical',
    responseId: 'synthetic-response', responseSha256: 'c'.repeat(64) }, purpose: 'DOCKER_JOINT_E2E_V1',
    candidateSha256: sha('after'), initialSha256: sha('before'), sourcePath: task.sourcePath,
    runnerSha256: task.runnerSha256, before: 'before', after: 'after', diff: 'synthetic',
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
    configurationDigest: 'd'.repeat(64), workspacePath: '/synthetic/' + n })
  const log = { stdout: 'synthetic', stderr: '', stdoutSha256: sha('synthetic'), stderrSha256: sha('') }
  return { mode: 'DOCKER_JOINT_E2E_V1', acceptance: 'VALIDATOR_ACCEPTED', acceptanceScope: 'INDEPENDENT_TEST_EXECUTION_REQUIRED',
    execution: 'EXECUTION_COMPLETED', test: 'TEST_COMMAND_PASSED', trustedTestExecution: {
      mode: 'FORMAL', taskId: policy.taskId, runId: policy.runId, backend: 'docker', exitCode: 0,
      cleanupStatus: 'success', candidateSha256: sha('after'), testDefinitionDigest: policy.testManifestDigest,
      candidateIsolation: 'SEPARATE_DOCKER_CONTAINERS', stdoutSha256: log.stdoutSha256, stderrSha256: log.stderrSha256,
      dockerJoint: { imageId: policy.imageId, testManifestDigest: policy.testManifestDigest,
        controlRootCleanup: 'REMOVED', checks: 10, compile: phase('VALIDATOR_COMPILE', '1'),
        candidate: phase('VALIDATOR_CANDIDATE', '2'), logs: { compile: { ...log }, candidate: { ...log } } } } } as unknown as IndependentCodingValidation
}
test('new user Run reaches both shared content inspectors', () => {
  assert.equal(inspectAutomaticCandidate(policy, preview()).decision, 'APPROVE')
  assert.equal(inspectAutomaticFinalCheckpoint(policy, sha('after'), validation()).decision, 'APPROVE_CONTINUE')
})
test('new user inspector still rejects cross-Run preview and receipt', () => {
  const p = preview(); Object.assign(p.task, { runId: 'd'.repeat(32) })
  assert.throws(() => inspectAutomaticCandidate(policy, p), /RUN_AUTO_TASK_OR_BASE_REJECTED/)
  const v = validation(); Object.assign(v.trustedTestExecution!, { runId: 'd'.repeat(32) })
  assert.throws(() => inspectAutomaticFinalCheckpoint(policy, sha('after'), v), /RUN_AUTO_INDEPENDENT_VALIDATOR_REQUIRED/)
})
test('schema selection rejects unknown versions and preserves fixed old Run', () => {
  for (const schema of ['causetrail.unknown.automation.v1', 'causetrail.fixed-run.automation.v1']) {
    const p = { ...policy, schema } as CodingAutomationPolicy
    assert.throws(() => inspectAutomaticCandidate(p, preview()))
    assert.throws(() => inspectAutomaticFinalCheckpoint(p, sha('after'), validation()))
  }
  assert.throws(() => runAutomationSchema.parse(policy))
})
test('new user path cannot turn missing independent evidence into approval', () => {
  assert.throws(() => inspectAutomaticFinalCheckpoint(policy, sha('after'), { ...validation(), trustedTestExecution: undefined }))
  const v = validation(); Object.assign(v.trustedTestExecution!.dockerJoint!.candidate, { cleanupConfirmed: false })
  assert.throws(() => inspectAutomaticFinalCheckpoint(policy, sha('after'), v))
})
