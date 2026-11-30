import { randomUUID } from 'node:crypto'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { ExecutionDomain } from '../runtime/execution-domain/index.js'
import { DiagnosticCapture } from '../web/diagnostic-capture.js'
import type { FailureSnapshot } from '../web/capture-records.js'
import { readApprovedCandidateApplicationReceipt, type ApprovedCandidateApplication } from './approved-candidate-application.js'
import type { CodingV2Request } from './coding-authorization-v2.js'

export function captureTrialStep(options: { outputsRoot: string; domain: ExecutionDomain; application: ApprovedCandidateApplication;
  hostRequest: CodingV2Request; stepId: string }) {
  const receipt = readApprovedCandidateApplicationReceipt(options.application)
  const { domain, hostRequest, stepId } = options
  const { digest, ...requestFields } = hostRequest
  if (receipt.domainAttemptId !== domain.record.execution_attempt_id || receipt.handoffDigest !== domain.handoff.contract_digest
    || receipt.hostRequestDigest !== digest || digest !== sha256Canonical(requestFields) || receipt.provenance.taskId !== domain.record.task_id
    || receipt.provenance.runId !== domain.record.run_id) throw new Error('TRIAL_DIAGNOSTIC_BINDING_REJECTED')
  const execution = { executionDomainId: domain.record.execution_domain_id, domainAttemptId: domain.record.execution_attempt_id,
    stepId, attemptId: receipt.attempts[stepId] }
  let sourceCount = 0
  const files = hostRequest.scope.files.map(file => {
    const write = file.access === 'WRITE'
    const id = write ? ++sourceCount === 1 ? 'source' : `source-${sourceCount}` : 'test'
    return { id, kind: write ? 'SOURCE' as const : 'TEST_SCRIPT' as const, relative: file.path,
      access: file.access, authorizedSha256: file.sha256 }
  })
  const capture = new DiagnosticCapture(options.outputsRoot, { taskId: domain.record.task_id, runId: domain.record.run_id }, {
    mode: receipt.provenance.kind === 'TEST_ONLY' ? 'OFFLINE_SSE_FIXTURE' : 'LIVE_TEST_ONLY', runKind: 'CODING_TRIAL', execution,
    versionScope: { source: 'APPROVED_TRIAL_HOST_REQUEST', hostRequestDigest: receipt.hostRequestDigest, files,
      executionPins: { programSha256: hostRequest.scope.command.programSha256, preloadSha256: hostRequest.scope.command.preloadSha256,
        nodeOptionsSha256: hostRequest.scope.command.nodeOptionsSha256 } },
    versionSources: { root: hostRequest.scope.workspace.root, files }, observeProcessExit: false })
  const identity = { taskId: domain.record.task_id, runId: domain.record.run_id, requestId: receipt.provenance.logicalRequestId,
    execution, role: 'EXECUTOR' as const, providerId: 'trial-executor', model: 'deepseek-v4-pro-0813', stage: 'TRUSTED_EXECUTION' as const }
  capture.observe({ ...identity, eventId: `step-start-${randomUUID()}`, phase: 'STAGE_OBSERVED' })
  return { finish(outcome: FailureSnapshot['outcome']) {
    if (outcome === 'SUCCEEDED' && domain.status !== 'COMPLETED') outcome = 'NOT_VERIFIED'
    capture.observe({ ...identity, eventId: `step-end-${randomUUID()}`,
      phase: outcome === 'FAILED' ? 'STAGE_REJECTED' : 'STAGE_OBSERVED',
      ...(outcome === 'FAILED' ? { code: 'RUN_FAILED' } : outcome === 'SUCCEEDED' ? { controlType: 'TASK_COMPLETED' as const } : {}) })
    const result = capture.finish(outcome)
    return { captureId: capture.manifest.captureId, execution, requestId: identity.requestId, outcome: result.snapshot.outcome,
      available: result.persisted && result.snapshot.bindingValid, hostRequestDigest: receipt.hostRequestDigest }
  } }
}
