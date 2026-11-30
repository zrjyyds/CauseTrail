import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { createHash, createPublicKey } from 'node:crypto'
import { access, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { it, type TestContext } from 'node:test'
import { createTrialProviders, generateTrialCandidate, readTrialCandidateProvenance, TRIAL_MODELS,
  type TrialCandidate, type TrialProposal, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { createApprovedCandidateAuthority, consumeApprovedCandidateOperation,
  assertApprovedCandidateDispatch,
  type CandidateApproval, type ApprovedCandidateApplication } from '../src/multi-agent/approved-candidate-application.js'
import { ExecutorSingleStepBridge, getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { createCheckpointDecision } from '../src/runtime/index.js'
import { createCodingEvidenceAuthority } from '../src/multi-agent/coding-execution-evidence.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { codingFinalPending, setupCodingFixture } from './coding-e2e-fixture.js'
import { offlineCandidateExecution } from './trusted-candidate-execution-fixture.js'
import { bindTrustedCandidateApplication, type CandidateExecutionDispatch } from '../src/multi-agent/trusted-candidate-execution.js'

process.env.MINICODE_P0_B_TEST_GUARD = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const initial = 'export function add(a: number, b: number): number { return a - b }\n'
const fixed = 'export function add(a: number, b: number): number { return a + b }\n'
const runner = "import assert from 'node:assert/strict'; const source=JSON.parse(process.env.MINICODE_CODING_FILES)['src/calculator.ts']; const add=new Function(source.replaceAll(': number','').replace('export ','')+';return add')(); assert.equal(add(2,3),5); console.log('REAL_APPROVED_CANDIDATE_TEST_PASSED')\n"
const hash = (source: string) => createHash('sha256').update(source).digest('hex')
const budget = { maxOperations: 2, maxMutations: 1, maxTestRuns: 1, maxExecutions: 1, maxRepairs: 0 as const,
  maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 as const }
const command = { program: process.execPath, args: ['check.mjs'] as [string], cwd: '.' as const, timeoutMs: 5000, maxOutputBytes: 8192 }

it('current approved dispatch binds source, snapshot, scope, Attempt and one execution before OS launch', async test => {
  let execution!: ReturnType<typeof offlineCandidateExecution>
  const state = await setup(test, '', workspace => {
    execution = offlineCandidateExecution(workspace)
    return { mode: 'TEST_ONLY_ISOLATED', adapter: execution.adapter }
  })
  const coding = { authority: state.app.authority, policy: state.app.policy }
  bindTrustedCandidateApplication(execution.adapter, state.application, coding)
  assert.throws(() => bindTrustedCandidateApplication(execution.adapter, state.application, coding), /ALREADY_BOUND/)
  await codingFinalPending(state.app)
  assert.equal(execution.dispatches.length, 1)
  const dispatch = execution.dispatches[0]!
  assert.equal(dispatch.approvedCandidate?.candidateSha256, hash(fixed))
  assert.equal(dispatch.approvedCandidate?.approvalId, state.approval.approvalId)
  assert.equal(dispatch.approvedCandidate?.hostRequestDigest, state.app.v2Host!.request.digest)
  assert.equal(assertApprovedCandidateDispatch(state.application, coding, dispatch).snapshotSha256,
    hash(dispatch.environment.MINICODE_CODING_FILES!))
  const attack = (change: Partial<CandidateExecutionDispatch>, expected: RegExp) => {
    const { requestDigest: _digest, ...payload } = { ...dispatch, ...change }
    const altered = { ...payload, requestDigest: sha256Canonical(payload) }
    assert.throws(() => assertApprovedCandidateDispatch(state.application, coding, altered), expected)
  }
  assert.throws(() => assertApprovedCandidateDispatch({ ...state.application }, coding, dispatch), /APPLICATION_CAPABILITY_REQUIRED/)
  attack({ binding: { ...dispatch.binding, runId: 'OTHER_RUN' } }, /BINDING_OR_REPLAY/)
  attack({ binding: { ...dispatch.binding, attemptId: 'OLD_ATTEMPT' } }, /BINDING_OR_REPLAY/)
  attack({ executionId: 'SECOND_EXECUTION' }, /BINDING_OR_REPLAY/)
  attack({ args: ['--input-type=module', '--eval', 'console.log("wrong runner")'] }, /COMMAND_MISMATCH/)
  attack({ environment: { ...dispatch.environment, MINICODE_CODING_FILES: JSON.stringify({ 'src/calculator.ts': initial, 'check.mjs': runner }) } }, /SNAPSHOT_MISMATCH/)
  attack({ approvedCandidate: { ...dispatch.approvedCandidate!, hostRequestDigest: '0'.repeat(64) } }, /AUTHORIZATION_MISMATCH/)
  assert.throws(() => assertApprovedCandidateDispatch(state.application, coding, { ...dispatch, requestDigest: '0'.repeat(64) }), /DIGEST_MISMATCH/)
  state.app.v2Host!.close()
  assert.throws(() => assertApprovedCandidateDispatch(state.application, coding, dispatch), /CODING_V2_/)
})
const configuration = { SUPERVISOR: { baseUrl: 'https://supervisor.invalid/v1', model: TRIAL_MODELS.SUPERVISOR,
  credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY' }, EXECUTOR: { baseUrl: 'https://executor.invalid/v1',
  model: TRIAL_MODELS.EXECUTOR, credentialRef: 'env:MINICODE_EXECUTOR_API_KEY' } }
function mockProviders(mutateMode = false) {
  const transport: typeof fetch = async (_target, init) => new Response(JSON.stringify({ id: 'TEST_ONLY-response',
    model: JSON.parse(String(init?.body)).model, status: 'completed',
    output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: JSON.stringify({ source: fixed }) }] }],
    usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 } }))
  const options: Parameters<typeof createTrialProviders>[0] = { mode: 'MOCK_PREFLIGHT', configuration,
    transports: { SUPERVISOR: transport, EXECUTOR: transport }, readCredential: () => 'TEST_ONLY-secret', claimRequest: () => undefined }
  const providers = createTrialProviders(options)
  if (mutateMode) Object.assign(options, { mode: 'EXPLICITLY_AUTHORIZED_LIVE' })
  return providers
}

async function setup(test: TestContext, attack = '', candidateExecution?: NonNullable<Parameters<typeof setupCodingFixture>[0]>['candidateExecution']) {
  const providers = mockProviders()
  test.after(() => providers.dispose())
  let task!: TrialTask, proposal!: TrialProposal, candidate!: TrialCandidate
  let authority!: ReturnType<typeof createApprovedCandidateAuthority>, approval!: CandidateApproval
  let application!: ApprovedCandidateApplication
  let applicationBinding!: Parameters<ReturnType<typeof createApprovedCandidateAuthority>['bind']>[1]
  const app = await setupCodingFixture({ preserveWorkspace: !!process.env.MINICODE_CANDIDATE_EVIDENCE_ROOT,
    candidateExecution,
    registerCleanup: cleanup => test.after(cleanup),
    codingV2: { sourceFile: 'src/calculator.ts', initial, fixed,
    runner: runner + (attack === 'test failure' ? '\nprocess.exitCode=1\n' : '') },
    beforeCodingAuthorization: async prepared => {
      proposal = prepared.proposal
      task = { taskId: proposal.binding.identity.task_id, runId: proposal.binding.identity.run_id,
        objective: proposal.plan.objective, requirements: ['Return the sum; only the approved source file may change'],
        initialSource: prepared.initialSource, sourcePath: prepared.sourcePath, runnerPath: prepared.testPath,
        runnerSha256: hash(prepared.testSource) }
      candidate = await generateTrialCandidate(task, proposal, providers)
      authority = createApprovedCandidateAuthority({ task, proposal, providers, kind: 'TEST_ONLY', budget, command })
      const inspected = authority.preview(candidate)
      approval = authority.review(candidate, { decision: 'APPROVE', reviewedBy: 'trusted-offline-controller', reviewDigest: inspected.reviewDigest })!
    },
    bridgeFactory: input => {
      assert.ok(input.v2Host && input.coding)
      applicationBinding = { request: input.base, hostRequest: input.v2Host.request, coding: input.coding,
        attempts: { A: 'coding-attempt-A', B: 'coding-attempt-B' } }
      application = authority.bind(approval, applicationBinding)
      return new ExecutorSingleStepBridge(input.handoffBridge, input.router, undefined, input.coding, application)
    } })
  test.after(() => app.dispose())
  assert.ok(app.v2Host && app.v2Authorization)
  const binding = { taskId: task.taskId, runId: task.runId, domainAttemptId: app.domain.record.execution_attempt_id,
    planDigest: app.candidate.planDigest, planRevision: app.candidate.planRevision,
    handoffDigest: app.domain.handoff.contract_digest, approvalRef: app.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
  const completionOptions = { coordinator: app.coordinator, request: app.base,
    checkpointControl: app.control, validator: { request: app.v2Host.request,
      authorization: attack === 'validator rejection' ? { ...app.v2Authorization.signed, signature: 'A'.repeat(86) } : app.v2Authorization.signed,
      reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(app.v2Authorization.publicKeySpki),
      binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
      integration: { authority: app.authority, policy: app.policy }, readState: app.v2Host.readState } }
  const completion = attack === 'missing completion' ? undefined : createControlledCodingV2Completion(completionOptions)
  return { app, completion, providers, task, proposal, candidate, authority, approval, application, applicationBinding }
}

it('fixture setup failure still registers safe workspace cleanup', async test => {
  let workspaceRoot = ''
  const cleanups: (() => Promise<void>)[] = []
  await assert.rejects(setupCodingFixture({
    registerCleanup: cleanup => { cleanups.push(cleanup); test.after(cleanup) },
    beforeCodingAuthorization: async prepared => {
      workspaceRoot = prepared.workspaceRoot
      throw new Error('TEST_ONLY_FIXTURE_SETUP_FAILURE')
    },
  }), /TEST_ONLY_FIXTURE_SETUP_FAILURE/)
  assert.equal(cleanups.length, 1)
  assert.ok(workspaceRoot)
  await access(workspaceRoot)
  await cleanups[0]()
  await assert.rejects(access(workspaceRoot), { code: 'ENOENT' })
})

it('registered cleanup closes pinned files and shares one removal operation', async test => {
  const cleanups: (() => Promise<void>)[] = []
  const app = await setupCodingFixture({
    registerCleanup: cleanup => { cleanups.push(cleanup); test.after(cleanup) },
    codingV2: { sourceFile: 'src/calculator.ts', initial, fixed, runner },
  })
  test.after(() => app.dispose())
  assert.equal(cleanups.length, 1)
  await access(app.workspaceRoot)
  const firstCleanup = cleanups[0]()
  assert.equal(cleanups[0](), firstCleanup)
  await Promise.all([firstCleanup, app.dispose()])
  await assert.rejects(access(app.workspaceRoot), { code: 'ENOENT' })
})

it('TEST_ONLY provider response produces bound provenance, not a LIVE claim', async test => {
  const state = await setup(test)
  const provenance = readTrialCandidateProvenance(state.providers, state.candidate, 'TEST_ONLY')
  assert.equal(provenance.kind, 'TEST_ONLY')
  assert.equal(provenance.requestCount, 1)
  assert.equal(provenance.responseId, 'TEST_ONLY-response')
  assert.equal(provenance.candidateSha256, hash(fixed))
  assert.equal(provenance.usage.totalTokens, 140)
  assert.equal(provenance.handoffBinding, 'DEFERRED_TO_APPROVED_APPLICATION')
  assert.throws(() => readTrialCandidateProvenance(state.providers, state.candidate, 'LIVE'), /PROVENANCE_NOT_TRUSTED/)
  assert.throws(() => readTrialCandidateProvenance({}, state.candidate, 'TEST_ONLY'), /PROVIDER_AUTHORITY_REQUIRED/)
  assert.equal(state.app.v2Host!.readState().operations, 0)
})

it('approved Host dispatch uses the branded TEST_ONLY route and records OFFLINE_MOCK, not Windows proof', async test => {
  let fixture!: ReturnType<typeof offlineCandidateExecution>
  const { app } = await setup(test, '', root => {
    fixture = offlineCandidateExecution(root)
    return { mode: 'TEST_ONLY_ISOLATED', adapter: fixture.adapter }
  })
  const pending = (await codingFinalPending(app)).pending!
  const artifact = getSingleStepCodingEvidence(pending.result, app.domain).find(item => item.kind === 'TEST_COMMAND')!
  assert.equal(artifact.candidateExecution?.proof, 'OFFLINE_MOCK')
  assert.equal(artifact.candidateExecution?.bindingDigest, sha256Canonical(artifact.binding))
  assert.equal(fixture.dispatches.length, 1)
  assert.equal(JSON.parse(fixture.dispatches[0].environment.MINICODE_CODING_FILES!)['src/calculator.ts'], fixed)
  assert.deepEqual(Object.keys(fixture.dispatches[0].environment).filter(key => /secret|credential|authorization|approval/i.test(key)), [])
  assert.match(artifact.stdout, /OFFLINE_MOCK_NO_CANDIDATE_EXECUTION/)
})

it('selected isolation without a trusted adapter fails instead of falling back to execFile', async test => {
  await assert.rejects(setup(test, '', () => ({ mode: 'TEST_ONLY_ISOLATED' })), /TRUSTED_EXECUTION_ADAPTER_REQUIRED/)
})

for (const attack of ['', 'validator rejection', 'checkpoint rejection', 'test failure']) {
  it('approved local application: ' + (attack || 'real tools and mandatory completion, zero local model requests'), async test => {
    const { app, providers, completion, authority, approval, application, applicationBinding } = await setup(test, attack)
    assert.ok(completion)
    const providerBefore = providers.snapshot()
    if (attack === 'test failure') {
      await app.coordinator.run()
      const first = app.coordinator.readCurrent().pending!
      await app.approve(first.result, first.checkpointId)
      const failed = await app.coordinator.run()
      assert.notEqual(failed.status, 'completed')
      assert.equal(app.calls.test, 1)
      assert.equal((await completion.complete('no-success')).status, 'NOT_COMPLETED')
      assert.throws(() => authority.bind(approval, applicationBinding), /CONSUMED/)
      assert.throws(() => consumeApprovedCandidateOperation(application, app.request('B'), applicationBinding.coding), /REPLAY|CLOSED/)
      const evidence = { TEST_ONLY: true, failed, hostState: app.v2Host!.readState(), providerBefore,
        providerAfter: providers.snapshot(), currentSource: await app.source(), ledger: await app.domain.budget.getLedgerSnapshot() }
      if (process.env.MINICODE_CANDIDATE_EVIDENCE_ROOT) await writeFile(path.join(process.env.MINICODE_CANDIDATE_EVIDENCE_ROOT,
        'application-test-failure.json'), JSON.stringify(evidence, null, 2))
      test.diagnostic(JSON.stringify(evidence))
    } else {
      const pending = (await codingFinalPending(app)).pending!
      const artifacts = getSingleStepCodingEvidence(pending.result, app.domain)
      assert.deepEqual(artifacts.map(item => item.kind), ['FILE_CHANGE', 'TEST_COMMAND'])
      assert.equal(artifacts[0].kind === 'FILE_CHANGE' && artifacts[0].after?.sha256, hash(fixed))
      const testArtifact = artifacts.find(item => item.kind === 'TEST_COMMAND')!
      assert.equal(testArtifact.exitCode, 0)
      assert.equal(testArtifact.executionOutcome, 'RETURNED')
      assert.equal(testArtifact.timedOut, false)
      assert.match(testArtifact.stdout, /REAL_APPROVED_CANDIDATE_TEST_PASSED/)
      assert.equal(pending.result.evidence!.requests.length, 0)
      assert.equal(pending.result.evidence!.approvedCandidateApplication?.approval.approvalId, approval.approvalId)
      assert.equal(pending.result.evidence!.approvedCandidateApplication?.provenance.kind, 'TEST_ONLY')
      assert.equal(app.domain.trace.read().filter(event => event.event_type === 'MODEL_REQUESTED').length, 0)
      assert.equal(app.requests.length, 0)
      const decisionRef = 'approved-application-final'
      const binding = app.control.binding({ ...app.base, result: pending.result, checkpointId: pending.checkpointId })
      app.records.set(decisionRef, { binding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
        issuedAt: app.now, expiresAt: new Date(Date.parse(app.now) + 60000).toISOString(),
        decision: createCheckpointDecision({ decision_id: decisionRef, checkpoint_id: pending.checkpointId,
          validation_id: binding.validationId, decision: attack === 'checkpoint rejection' ? 'ESCALATE' : 'APPROVE_CONTINUE',
          decided_by: app.candidate.handoff.source_agent_id, reason_code: 'TEST_ONLY_APPROVED_CANDIDATE', logical_sequence: 3,
          causal_parent_ref: `binding-${sha256Canonical(binding)}` }) })
      const result = await completion.complete(decisionRef)
      if (!attack) {
        assert.equal(result.status, 'TASK_COMPLETED', JSON.stringify(result))
        assert.equal(result.approval?.validation.acceptance, 'VALIDATOR_ACCEPTED')
        assert.equal(result.approval?.checkpoint, 'CHECKPOINT_APPROVED')
        assert.equal(app.domain.status, 'COMPLETED')
        assert.equal(app.coordinator.readCurrent().status, 'completed')
        assert.equal(await app.source(), fixed)
      } else {
        assert.equal(result.status, 'NOT_COMPLETED')
        assert.notEqual(app.domain.status, 'COMPLETED')
        assert.notEqual(app.coordinator.readCurrent().status, 'completed')
      }
      assert.equal((await completion.complete(decisionRef)).status, 'NOT_COMPLETED')
      const evidence = { TEST_ONLY: true, artifacts, result, hostState: app.v2Host!.readState(), providerBefore,
        providerAfter: providers.snapshot(), ledger: await app.domain.budget.getLedgerSnapshot() }
      if (process.env.MINICODE_CANDIDATE_EVIDENCE_ROOT) await writeFile(path.join(process.env.MINICODE_CANDIDATE_EVIDENCE_ROOT,
        `application-${attack.replaceAll(' ', '-') || 'success'}.json`), JSON.stringify(evidence, null, 2))
      test.diagnostic(JSON.stringify(evidence))
    }
    assert.deepEqual(providers.snapshot(), providerBefore)
    assert.equal(providers.snapshot().usage.EXECUTOR.requests, 1)
    assert.equal(app.v2Host!.readState().operations, 2)
    assert.equal(app.v2Host!.readState().mutations, 1)
    assert.equal(app.v2Host!.readState().executions, 1)
    const ledger = await app.domain.budget.getLedgerSnapshot()
    assert.equal(ledger.reservations.filter(item => item.operation.kind === 'MODEL_REQUEST').length, 0)
    assert.equal(ledger.reservations.filter(item => item.operation.kind === 'TURN').length, 0)
    assert.throws(() => authority.bind(approval, applicationBinding), /CONSUMED/)
  })
}

for (const attack of ['missing approval', 'JSON approval', 'self-issued approval', 'replayed approval', 'changed content',
  'changed task', 'changed run', 'changed plan', 'forged provider root', 'mock as live', 'path expansion', 'command expansion',
  'budget expansion', 'policy expansion', 'forged application', 'replayed operation', 'wrong attempt']) {
  it('rejects ' + attack + ' before unauthorized tool dispatch', async test => {
    const state = await setup(test), { app, providers, task, proposal, candidate, applicationBinding } = state
    const root = createApprovedCandidateAuthority({ task, proposal, providers, kind: 'TEST_ONLY', budget, command })
    const approve = () => root.review(candidate, { decision: 'APPROVE', reviewedBy: 'trusted-controller',
      reviewDigest: root.preview(candidate).reviewDigest })!
    if (attack === 'missing approval') assert.throws(() => root.bind({} as CandidateApproval, applicationBinding), /APPROVAL_REQUIRED/)
    if (attack === 'JSON approval') assert.throws(() => root.bind(JSON.parse(JSON.stringify(approve())), applicationBinding), /APPROVAL_REQUIRED/)
    if (attack === 'self-issued approval') assert.throws(() => state.authority.bind(approve(), applicationBinding), /APPROVAL_REQUIRED/)
    if (attack === 'replayed approval') assert.throws(() => state.authority.bind(state.approval, applicationBinding), /CONSUMED/)
    if (attack === 'changed content') assert.throws(() => root.preview({ ...candidate, source: initial }), /PROVENANCE_NOT_TRUSTED/)
    if (attack.startsWith('changed ') && attack !== 'changed content') {
      const wrongTask = { ...task, ...(attack === 'changed task' ? { taskId: 'other' } : attack === 'changed run' ? { runId: 'other' } : {}) }
      const wrongPlan = attack === 'changed plan' ? { ...proposal, plan: { ...proposal.plan, revision: 2 } } : proposal
      const other = createApprovedCandidateAuthority({ task: wrongTask, proposal: wrongPlan, providers, kind: 'TEST_ONLY', budget, command })
      assert.throws(() => other.preview(candidate), /TASK_BINDING/)
    }
    if (attack === 'forged provider root') {
      const other = createApprovedCandidateAuthority({ task, proposal, providers: { provenanceFor: () => ({ kind: 'LIVE' }) }, kind: 'LIVE', budget, command })
      assert.throws(() => other.preview(candidate), /PROVIDER_AUTHORITY_REQUIRED/)
    }
    if (attack === 'mock as live') {
      const other = createApprovedCandidateAuthority({ task, proposal, providers, kind: 'LIVE', budget, command })
      assert.throws(() => other.preview(candidate), /PROVENANCE_NOT_TRUSTED/)
    }
    if (['path expansion', 'command expansion', 'budget expansion', 'policy expansion'].includes(attack)) {
      const token = approve(), hostRequest = structuredClone(applicationBinding.hostRequest)
      const coding = { ...applicationBinding.coding, policy: structuredClone(applicationBinding.coding.policy) }
      if (attack === 'path expansion') hostRequest.scope.files.push({ path: 'extra.ts', access: 'WRITE', sha256: hash(initial) })
      if (attack === 'command expansion') hostRequest.scope.command.args = ['other.mjs']
      if (attack === 'budget expansion') hostRequest.scope.budget.maxOperations++
      if (attack === 'policy expansion') coding.policy = { ...coding.policy, expectedAfterSha256: hash(initial) }
      assert.throws(() => root.bind(token, { ...applicationBinding, hostRequest, coding }), /SCOPE_MISMATCH/)
      assert.throws(() => root.bind(token, applicationBinding), /CONSUMED/)
    }
    if (attack === 'forged application') assert.throws(() => consumeApprovedCandidateOperation(JSON.parse(JSON.stringify(state.application)),
      app.request('A'), applicationBinding.coding), /CAPABILITY_REQUIRED/)
    if (attack === 'forged application') {
      const token = approve()
      assert.throws(() => root.bind(token, { ...applicationBinding,
        coding: { ...applicationBinding.coding, authority: createCodingEvidenceAuthority() } }), /V2_EVIDENCE_AUTHORITY_REQUIRED/)
      assert.throws(() => root.bind(token, applicationBinding), /CONSUMED/)
    }
    if (attack === 'replayed operation') {
      consumeApprovedCandidateOperation(state.application, app.request('A'), applicationBinding.coding)
      assert.throws(() => consumeApprovedCandidateOperation(state.application, app.request('A'), applicationBinding.coding), /REPLAY/)
    }
    if (attack === 'wrong attempt') assert.throws(() => consumeApprovedCandidateOperation(state.application,
      app.request('A', { attemptId: 'unapproved-attempt' }), applicationBinding.coding), /BINDING_OR_REPLAY/)
    assert.equal(app.v2Host!.readState().operations, 0)
    assert.equal(await app.source(), initial)
    assert.notEqual(app.coordinator.readCurrent().status, 'completed')
  })
}

it('LIVE transport cannot use a test substitute, and fabricated responses cannot mint provenance', async test => {
  const providers = mockProviders()
  test.after(() => providers.dispose())
  assert.throws(() => createTrialProviders({ mode: 'EXPLICITLY_AUTHORIZED_LIVE', configuration,
    transports: { SUPERVISOR: async () => new Response('{}'), EXECUTOR: async () => new Response('{}') },
    readCredential: () => undefined, claimRequest: () => undefined }), /LIVE_PROVENANCE_REQUIRES_NATIVE_TRANSPORT/)
  assert.throws(() => providers.recordCandidate({ type: 'assistant', content: JSON.stringify({ source: fixed }) },
    {} as TrialTask, {} as TrialProposal, fixed), /PROVIDER_RESPONSE_REQUIRED/)
  const live = createTrialProviders({ mode: 'EXPLICITLY_AUTHORIZED_LIVE', configuration,
    transports: { SUPERVISOR: globalThis.fetch, EXECUTOR: globalThis.fetch },
    readCredential: () => undefined, claimRequest: () => { throw new Error('NO_LIVE_DISPATCH_ALLOWED') } })
  test.after(() => live.dispose())
  assert.throws(() => live.recordCandidate({ type: 'assistant', content: JSON.stringify({ source: fixed }) },
    {} as TrialTask, {} as TrialProposal, fixed), /PROVIDER_RESPONSE_REQUIRED/)
  assert.equal(live.snapshot().usage.EXECUTOR.requests, 0)
  assert.equal(live.snapshot().usage.EXECUTOR.physicalSends, 0)
})

it('approved application cannot start without the mandatory Completion Adapter', async test => {
  const { app } = await setup(test, 'missing completion')
  const result = await app.coordinator.run()
  assert.notEqual(result.status, 'completed')
  assert.equal(app.v2Host!.readState().operations, 0)
  assert.equal(await app.source(), initial)
})

it('reject and pending decisions do not issue approvals; approval is not reissued', async test => {
  const { app, providers, task, proposal, candidate, authority } = await setup(test)
  const root = createApprovedCandidateAuthority({ task, proposal, providers, kind: 'TEST_ONLY', budget, command })
  const reviewDigest = root.preview(candidate).reviewDigest
  assert.equal(root.review(candidate, { decision: 'PENDING', reviewedBy: 'controller', reviewDigest }), undefined)
  assert.equal(root.review(candidate, { decision: 'REJECT', reviewedBy: 'controller', reviewDigest }), undefined)
  assert.deepEqual(root.readReviews().map(record => record.decision), ['PENDING', 'REJECT'])
  assert.throws(() => root.review(candidate, { decision: 'APPROVE', reviewedBy: 'controller', reviewDigest }), /REVIEW_REQUIRED/)
  assert.throws(() => authority.review(candidate, { decision: 'APPROVE', reviewedBy: 'controller',
    reviewDigest: authority.preview(candidate).reviewDigest }), /REVIEW_REQUIRED/)
  assert.equal(app.v2Host!.readState().operations, 0)
})

it('changing caller options cannot relabel TEST_ONLY provenance as LIVE', async test => {
  const { task, proposal } = await setup(test)
  const providers = mockProviders(true)
  test.after(() => providers.dispose())
  const candidate = await generateTrialCandidate(task, proposal, providers)
  const provenance = providers.provenanceFor(candidate, 'TEST_ONLY')
  assert.equal(providers.snapshot().mode, 'MOCK_PREFLIGHT')
  assert.ok(Object.isFrozen(candidate))
  assert.ok(Object.isFrozen(provenance))
  assert.throws(() => Object.assign(candidate, { source: initial }), TypeError)
  assert.throws(() => Object.assign(provenance, { kind: 'LIVE' }), TypeError)
  assert.throws(() => providers.provenanceFor(candidate, 'LIVE'), /PROVENANCE_NOT_TRUSTED/)
})

it('ordinary Executor still rejects missing physical provider evidence', async test => {
  const app = await setupCodingFixture({ codingV2: { sourceFile: 'src/calculator.ts', initial, fixed, runner } })
  test.after(() => app.dispose())
  const request = app.provider.request.bind(app.provider)
  app.provider.request = async input => {
    const result = await request(input)
    return { ...result, provider_telemetry: { ...result.provider_telemetry!, physical_attempts: [] } }
  }
  const result = await app.bridge.execute(app.request('A'))
  assert.equal(result.evidenceComplete, false)
  assert.equal(result.code, 'STEP_EVIDENCE_INCOMPLETE')
  assert.notEqual(app.coordinator.readCurrent().status, 'completed')
})
