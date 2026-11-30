import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { buildUnifiedDiff } from '../file-review.js'
import { sha256Canonical } from '../integration/supervisor-contract-v1/semantics.js'
import type { SingleStepRequest, WorkflowExecutionRequest } from './executor-single-step-bridge.js'
import type { CodingEvidenceIntegration } from './coding-execution-evidence.js'
import { assertCodingV2EvidenceAuthorityCurrent, codingPolicyWrites, readCodingV2EvidenceAuthorization } from './coding-execution-evidence.js'
import type { CodingV2Request, CodingV2Scope } from './coding-authorization-v2.js'
import { DOCKER_JOINT_CODING_BUDGET } from './docker-joint-time-limits.js'
import type { CandidateExecutionDispatch } from './trusted-candidate-execution.js'
import { assertTrialCandidateContent, assertTrialPlan, candidateContentSha, readTrialCandidateProvenance, trialWriteSteps, type TrialCandidate, type TrialCandidateProvenance,
  type TrialProposal, type TrialTask } from './real-model-coding-trial-v1.js'

export type CandidateApproval = Readonly<{ approvalId: string; reviewDigest: string; candidateSha256: string;
  decision: 'APPROVE'; reviewedBy: string }>
export type ApprovedCandidateApplication = Readonly<{ applicationId: string; approvalId: string }>
export type CandidateReviewRecord = Readonly<{ decision: 'APPROVE' | 'REJECT' | 'PENDING';
  reviewedBy: string; reviewDigest: string; candidateSha256: string; recordedAt: string }>
export type ApprovedCandidateApplicationReceipt = Readonly<{
  applicationId: string; approval: CandidateApproval; provenance: TrialCandidateProvenance
  hostRequestDigest: string; handoffDigest: string; domainAttemptId: string
  planRevision: number; attempts: Readonly<Record<string, string>>
}>
type Operation = Readonly<{ name: 'write_file' | 'run_command'; input: Readonly<Record<string, unknown>> }>
type ApplicationState = {
  request: WorkflowExecutionRequest; coding: CodingEvidenceIntegration
  hostRequest: CodingV2Request; dispatchId?: string
  operations: Readonly<Record<string, { attemptId: string; operation: Operation }>>
  consumed: Set<string>; check: () => void; receipt: ApprovedCandidateApplicationReceipt
}
const applications = new WeakMap<ApprovedCandidateApplication, ApplicationState>()
export type ApprovedCandidateDispatch = Readonly<{
  applicationId: string; approvalId: string; reviewDigest: string; candidateSha256: string
  hostRequestDigest: string; purpose: CodingV2Request['purpose']; runnerSha256: string; snapshotSha256: string
  sourceFile: string; candidateVersion: string; authorizationId: string; hostRequest: CodingV2Request
}>

export function assertApprovedCandidateDispatch(application: ApprovedCandidateApplication,
  coding: CodingEvidenceIntegration, dispatch: CandidateExecutionDispatch): ApprovedCandidateDispatch {
  assertApprovedCandidateApplication(application, coding)
  const state = applications.get(application)!, receipt = state.receipt, scope = state.hostRequest.scope
  const request = state.request, policy = state.coding.policy
  const binding = { taskId: scope.taskId, runId: scope.runId, domainAttemptId: receipt.domainAttemptId,
    planDigest: scope.planDigest, planRevision: receipt.planRevision, handoffDigest: receipt.handoffDigest,
    approvalRef: request.approvalRef, stepId: 'B', attemptId: receipt.attempts.B }
  requireCandidate(Object.keys(state.operations).every(stepId => state.consumed.has(stepId))
    && (!state.dispatchId || state.dispatchId === dispatch.executionId)
    && sha256Canonical(dispatch.binding) === sha256Canonical(binding)
    && dispatch.bindingDigest === sha256Canonical(binding), 'APPROVED_DISPATCH_BINDING_OR_REPLAY')
  requireCandidate(dispatch.command === scope.command.program && dispatch.workingDirectory === scope.workspace.root
    && dispatch.timeoutMs === scope.command.timeoutMs && dispatch.maxOutputBytes === scope.command.maxOutputBytes
    && dispatch.args.length === 3 && dispatch.args[0] === '--input-type=module' && dispatch.args[1] === '--eval'
    && hash(dispatch.args[2]!) === scope.command.runnerSha256, 'APPROVED_DISPATCH_COMMAND_MISMATCH')
  const encoded = dispatch.environment.MINICODE_CODING_FILES
  requireCandidate(typeof encoded === 'string', 'APPROVED_DISPATCH_SNAPSHOT_REQUIRED')
  let files: Record<string, unknown>
  try { files = JSON.parse(encoded) } catch { throw new Error('APPROVED_DISPATCH_SNAPSHOT_INVALID') }
  const writes = new Map(codingPolicyWrites(policy).map(file => [file.path, file.afterSha256]))
  requireCandidate(files && typeof files === 'object' && !Array.isArray(files)
    && sha256Canonical(Object.keys(files).sort()) === sha256Canonical(scope.files.map(file => file.path).sort())
    && scope.files.every(file => typeof files[file.path] === 'string'
      && hash(files[file.path] as string) === (writes.get(file.path) ?? file.sha256)),
  'APPROVED_DISPATCH_SNAPSHOT_MISMATCH')
  const { requestDigest, ...payload } = dispatch
  requireCandidate(requestDigest === sha256Canonical(payload), 'APPROVED_DISPATCH_DIGEST_MISMATCH')
  const approved = Object.freeze({ applicationId: receipt.applicationId, approvalId: receipt.approval.approvalId,
    reviewDigest: receipt.approval.reviewDigest, candidateSha256: receipt.approval.candidateSha256,
    hostRequestDigest: receipt.hostRequestDigest, purpose: state.hostRequest.purpose,
    runnerSha256: scope.command.runnerSha256, snapshotSha256: hash(encoded), sourceFile: policy.targetPath,
    candidateVersion: receipt.applicationId, authorizationId: readCodingV2EvidenceAuthorization(coding.authority, receipt.hostRequestDigest),
    hostRequest: state.hostRequest })
  requireCandidate(dispatch.approvedCandidate === undefined
    || sha256Canonical(dispatch.approvedCandidate) === sha256Canonical(approved), 'APPROVED_DISPATCH_AUTHORIZATION_MISMATCH')
  state.dispatchId = dispatch.executionId
  return approved
}
export function readApprovedCandidateApplicationReceipt(application: ApprovedCandidateApplication): ApprovedCandidateApplicationReceipt {
  const state = applications.get(application)
  if (!state) throw new Error('APPROVED_APPLICATION_CAPABILITY_REQUIRED')
  return state.receipt
}
const hash = (source: string) => createHash('sha256').update(source).digest('hex')
function requireCandidate(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code)
}
function freeze<Value>(value: Value): Value {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value) }
  return value
}

export function assertApprovedCandidateApplication(application: ApprovedCandidateApplication, coding?: CodingEvidenceIntegration): void {
  const state = applications.get(application)
  requireCandidate(state && coding && state.coding.authority === coding.authority
    && sha256Canonical(state.coding.policy) === sha256Canonical(coding.policy), 'APPROVED_APPLICATION_CAPABILITY_REQUIRED')
  state.check()
}

export function consumeApprovedCandidateOperation(application: ApprovedCandidateApplication,
  request: SingleStepRequest, coding?: CodingEvidenceIntegration): Operation {
  assertApprovedCandidateApplication(application, coding)
  const state = applications.get(application)!, pinned = state.request
  const operation = state.operations[request.stepId]
  requireCandidate(operation && !state.consumed.has(request.stepId) && operation.attemptId === request.attemptId
    && request.domain === pinned.domain && request.candidate === pinned.candidate
    && request.approvalRef === pinned.approvalRef && request.executorId === pinned.executorId
    && request.budgetGrantId === pinned.budgetGrantId && request.budgetGrantDigest === pinned.budgetGrantDigest,
  'APPROVED_APPLICATION_BINDING_OR_REPLAY')
  state.consumed.add(request.stepId)
  return operation.operation
}

export function createApprovedCandidateAuthority(options: Readonly<{
  task: TrialTask; proposal: TrialProposal; providers: object; kind: TrialCandidateProvenance['kind']
  purpose?: 'DOCKER_JOINT_E2E_V1'
  budget: CodingV2Scope['budget']; command: Readonly<{ program: string; args: [string]; cwd: '.';
    timeoutMs: number; maxOutputBytes: number }>
}>) {
  const task = freeze(structuredClone(options.task)), proposal = freeze(structuredClone(options.proposal))
  const budget = freeze(structuredClone(options.budget)), command = freeze(structuredClone(options.command))
  const providers = options.providers, kind = options.kind
  const dockerJoint = options.purpose === 'DOCKER_JOINT_E2E_V1'
  const writes = trialWriteSteps(task)
  if (task.manifest !== undefined) assertTrialPlan(proposal, task)
  requireCandidate((kind === 'LIVE' || kind === 'TEST_ONLY') && budget.maxOperations === writes.length + 1
    && budget.maxMutations === writes.length && budget.maxTestRuns === 1 && budget.maxExecutions === 1
    && budget.maxRepairs === 0 && budget.maxProviderRequests === 0
    && budget.maxDurationMs <= (dockerJoint && kind === 'LIVE' ? DOCKER_JOINT_CODING_BUDGET.maxDurationMs : 60000),
  'APPROVED_APPLICATION_FIXED_BUDGET_REQUIRED')
  const approvals = new WeakMap<CandidateApproval, { candidate: TrialCandidate; used: boolean }>()
  const decided = new WeakSet<TrialCandidate>()
  const reviews: CandidateReviewRecord[] = []
  const preview = (candidate: TrialCandidate) => {
    assertTrialCandidateContent(task, candidate)
    const provenance = readTrialCandidateProvenance(providers, candidate, kind)
    requireCandidate(provenance.taskId === task.taskId && provenance.runId === task.runId
      && candidate.taskDigest === sha256Canonical(task) && candidate.planDigest === sha256Canonical(proposal.plan)
      && candidateContentSha(candidate.source, candidate.files) === candidate.sha256, 'APPROVED_CANDIDATE_TASK_BINDING')
      const review = { task, plan: proposal.plan, provenance, ...(dockerJoint ? { purpose: options.purpose } : {}), candidateSha256: candidate.sha256,
      initialSha256: hash(task.initialSource), sourcePath: task.sourcePath, runnerSha256: task.runnerSha256,
      before: task.initialSource, after: candidate.source,
      ...(candidate.files ? { files: candidate.files } : {}),
      diff: candidate.files ? writes.map(file => buildUnifiedDiff(file.path, file.initial, candidate.files![file.path])).join('\n')
        : buildUnifiedDiff(path.basename(task.sourcePath), task.initialSource, candidate.source), command, budget }
    return freeze({ ...review, reviewDigest: sha256Canonical(review) })
  }
  return Object.freeze({ preview,
    assertApprovalCurrent(approval: CandidateApproval, candidate: TrialCandidate): void {
      const issued = approvals.get(approval), inspected = preview(candidate)
      requireCandidate(issued && !issued.used && issued.candidate === candidate
        && approval.reviewDigest === inspected.reviewDigest && approval.candidateSha256 === candidate.sha256,
      'CANDIDATE_APPROVAL_REQUIRED_OR_CONSUMED')
    },
    readReviews: (): readonly CandidateReviewRecord[] => Object.freeze([...reviews]),
    review(candidate: TrialCandidate, decision: Readonly<{ decision: 'APPROVE' | 'REJECT' | 'PENDING';
      reviewedBy: string; reviewDigest: string }>): CandidateApproval | undefined {
      const inspected = preview(candidate)
      requireCandidate(!decided.has(candidate) && decision.reviewDigest === inspected.reviewDigest
        && !!decision.reviewedBy.trim() && ['APPROVE', 'REJECT', 'PENDING'].includes(decision.decision), 'CANDIDATE_REVIEW_REQUIRED')
      reviews.push(Object.freeze({ ...decision, candidateSha256: candidate.sha256, recordedAt: new Date().toISOString() }))
      if (decision.decision !== 'PENDING') decided.add(candidate)
      if (decision.decision !== 'APPROVE') return undefined
      const approval = Object.freeze({ approvalId: `candidate-approval-${randomUUID()}`,
        reviewDigest: inspected.reviewDigest, candidateSha256: candidate.sha256, decision: 'APPROVE' as const,
        reviewedBy: decision.reviewedBy })
      approvals.set(approval, { candidate, used: false })
      return approval
    },
    bind(approval: CandidateApproval, binding: Readonly<{ request: WorkflowExecutionRequest;
      hostRequest: CodingV2Request; coding: CodingEvidenceIntegration; attempts: Readonly<Record<string, string>> }>): ApprovedCandidateApplication {
      const approved = approvals.get(approval)
      requireCandidate(approved && !approved.used, 'CANDIDATE_APPROVAL_REQUIRED_OR_CONSUMED')
      approved.used = true
      const candidate = approved.candidate, inspected = preview(candidate)
      const request = Object.freeze({ ...binding.request }), host = freeze(structuredClone(binding.hostRequest))
      const codingAuthority = binding.coding.authority
      const scope = host.scope, policy = freeze(structuredClone(binding.coding.policy))
      const root = path.resolve(path.dirname(task.runnerPath)), relative = path.relative(root, task.sourcePath).split(path.sep).join('/')
      const expectedFiles = [...writes.map(file => ({ path: file.path, access: 'WRITE', sha256: hash(file.initial) })),
        { path: command.args[0], access: 'READ', sha256: task.runnerSha256 }]
      const expectedWrites = writes.map(file => ({ path: file.path, stepId: file.id, beforeSha256: hash(file.initial),
        afterSha256: hash(candidate.files?.[file.path] ?? candidate.source) }))
      requireCandidate(approval.reviewDigest === inspected.reviewDigest && scope.taskId === task.taskId && scope.runId === task.runId
        && request.domain.context.run.task_id === task.taskId && request.domain.context.run.run_id === task.runId
        && request.candidate.planDigest === sha256Canonical(proposal.plan)
        && sha256Canonical(request.candidate.plan) === sha256Canonical(proposal.plan)
        && scope.planDigest === request.candidate.planDigest && scope.planRevision === request.candidate.planRevision
        && scope.workspace.root === root && path.resolve(task.runnerPath) === path.join(root, command.args[0])
        && sha256Canonical(scope.files) === sha256Canonical(expectedFiles)
        && (dockerJoint ? host.purpose === 'DOCKER_JOINT_E2E_V1' && scope.budget.maxDurationMs <= budget.maxDurationMs
          && sha256Canonical({ ...scope.budget, maxDurationMs: budget.maxDurationMs }) === sha256Canonical(budget)
          : sha256Canonical(scope.budget) === sha256Canonical(budget))
        && sha256Canonical([...scope.tools].sort()) === sha256Canonical(['read_file', 'run_command', 'write_file'])
        && scope.command.program === command.program && sha256Canonical(scope.command.args) === sha256Canonical(command.args)
        && scope.command.cwd === command.cwd && scope.command.timeoutMs === command.timeoutMs
        && scope.command.maxOutputBytes === command.maxOutputBytes && scope.command.runnerSha256 === task.runnerSha256
        && policy.workspaceRoot === root && policy.targetPath === relative
        && policy.expectedBeforeSha256 === hash(task.initialSource)
        && policy.expectedAfterSha256 === (expectedWrites.find(file => file.path === relative)?.afterSha256)
        && (candidate.files
          ? policy.candidateSha256 === candidate.sha256 && sha256Canonical(policy.writes) === sha256Canonical(expectedWrites)
          : policy.writes === undefined && policy.candidateSha256 === undefined)
        && sha256Canonical(policy.testCommand) === sha256Canonical({ command: command.program, args: command.args, cwd: command.cwd })
        && sha256Canonical(policy.testFiles) === sha256Canonical([{ path: command.args[0], sha256: task.runnerSha256 }]),
      'APPROVED_APPLICATION_SCOPE_MISMATCH')
      assertCodingV2EvidenceAuthorityCurrent(codingAuthority, host.digest)
      const contextDigest = sha256Canonical({ handoff: request.domain.handoff.contract_digest,
        candidateHandoff: request.candidate.handoff, approvalRef: request.approvalRef,
        domainAttemptId: request.domain.record.execution_attempt_id })
      const application = Object.freeze({ applicationId: `approved-application-${randomUUID()}`, approvalId: approval.approvalId })
      applications.set(application, { request, hostRequest: host, coding: { authority: codingAuthority, policy }, consumed: new Set(),
        receipt: freeze({ applicationId: application.applicationId, approval, provenance: inspected.provenance,
          hostRequestDigest: host.digest, handoffDigest: request.domain.handoff.contract_digest,
          domainAttemptId: request.domain.record.execution_attempt_id, planRevision: request.candidate.planRevision,
          attempts: { ...binding.attempts } }),
        operations: freeze({ ...Object.fromEntries(writes.map(file => [file.id, { attemptId: binding.attempts[file.id],
          operation: { name: 'write_file' as const, input: { path: file.path, content: candidate.files?.[file.path] ?? candidate.source } } }])),
          B: { attemptId: binding.attempts.B,
          operation: { name: 'run_command' as const, input: { command: command.program, args: [...command.args], cwd: command.cwd } } } }),
        check: () => {
          preview(candidate)
          assertCodingV2EvidenceAuthorityCurrent(codingAuthority, host.digest)
          requireCandidate(contextDigest === sha256Canonical({ handoff: request.domain.handoff.contract_digest,
            candidateHandoff: request.candidate.handoff, approvalRef: request.approvalRef,
            domainAttemptId: request.domain.record.execution_attempt_id }), 'APPROVED_APPLICATION_CONTEXT_CHANGED')
        } })
      return application
    },
  })
}
