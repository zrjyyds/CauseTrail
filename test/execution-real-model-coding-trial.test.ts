import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { createTrialProviders, createTrialPlanning, generateTrialCandidate, createTrialCandidateReview,
  inspectTrialConfiguration, readTrialCandidateProvenance, TRIAL_MODELS, type TrialRole, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { setupCodingFixture, codingFinalPending } from './coding-e2e-fixture.js'
import { createControlledCodingV2Completion } from '../src/multi-agent/coding-v2-completion-adapter.js'
import { createPublicKey } from 'node:crypto'
import { getSingleStepCodingEvidence } from '../src/multi-agent/executor-single-step-bridge.js'
import { createCheckpointDecision, runtimeInvocationIdentityFromAgentContext, OpenAIResponsesProvider,
  createOpenAIResponsesProvider, createProviderConfiguration, createModelCapability } from '../src/runtime/index.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { TTL_STARTER, TTL_REQUIREMENTS, createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'

const guardUri = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const fixtureCandidate = `export class TTLCache<K,V> {
  private readonly entries = new Map<K,{value:V;expires:number}>()
  constructor(private readonly clock:()=>number=Date.now){}
  set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
  has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
  get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
  delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
}
`

async function setup(options: { missingUsage?: boolean; httpFailure?: boolean; echoSecret?: boolean; badCandidate?: boolean;
  unsupportedPlan?: boolean; candidateInvalid?: boolean; candidateUsageExceeded?: boolean; claimDenied?: boolean;
  executorWire?: Record<string, unknown> } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'minicode-trial-preflight-'))
  const workspace = path.join(root, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  const runner = createTTLRunner(pathToFileURL(path.resolve('node_modules/typescript/lib/typescript.js')).href)
  await writeFile(path.join(workspace, 'src/ttl-cache.ts'), TTL_STARTER)
  await writeFile(path.join(workspace, 'check.mjs'), runner)
  const task: TrialTask = { taskId: `ttl-${path.basename(root)}`, runId: `run-${path.basename(root)}`, objective: 'Implement TTLCache',
    requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER, sourcePath: path.join(workspace, 'src/ttl-cache.ts'),
    runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: hash(runner) }
  const wires: { role: TrialRole; target: string; body: Record<string, any> }[] = [], claims: TrialRole[] = [], credentialReferences: string[] = []
  const configuration = CONFIRMED_TRIAL_PROVIDERS
  const transport = (role: TrialRole): typeof fetch => async (_url, init) => {
    const body = JSON.parse(String(init?.body)); wires.push({ role, target: String(_url), body })
    if (options.httpFailure) throw new Error('private network exception AUTH_SECRET_SENTINEL')
    if (role === 'EXECUTOR') return new Response(JSON.stringify({ model: TRIAL_MODELS.EXECUTOR, status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text',
        text: options.candidateInvalid ? 'not valid JSON' : JSON.stringify({ source: options.badCandidate ? fixtureCandidate.replace('this.clock()>=entry.expires', 'false') : fixtureCandidate }) }] }],
      usage: { input_tokens: 100, output_tokens: options.candidateUsageExceeded ? 5000 : 500,
        total_tokens: options.candidateUsageExceeded ? 5100 : 600 }, ...options.executorWire }))
    const prompt = body.input.find((value: { role: string }) => value.role === 'user')
    const contract = JSON.parse(typeof prompt.content === 'string' ? prompt.content : prompt.content[0].text)
    const envelope = { binding: contract.binding, plan: { schemaVersion: '1.0', planId: 'fixture-plan', objective: contract.task.objective,
      assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
      createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(id => ({ id,
        title: id === 'A' ? 'Implement TTLCache behavior' : 'Run pinned TypeScript behavior checks', description: 'Offline wire fixture, not autonomous planning',
        dependsOn: id === 'A' ? [] : ['A'], allowedTools: [options.unsupportedPlan ? 'read_file' : id === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: [], expectedOutputs: [], successCriteria: [{ id: `criterion-${id}`, type: 'custom_evaluator',
          target: id === 'A' ? 'coding:file-changed' : 'coding:test-passed' }], maxAttempts: 1, optional: false })) },
      stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }
    return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: options.echoSecret ? 'AUTH_SECRET_SENTINEL' : JSON.stringify(envelope) }] }],
      ...(options.missingUsage ? {} : { usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }) }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration,
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
    readCredential: reference => { credentialReferences.push(reference); return 'AUTH_SECRET_SENTINEL' }, claimRequest: role => {
      if (options.claimDenied) throw new Error('REQUEST_ALREADY_CLAIMED')
      assert.ok(!claims.includes(role)); claims.push(role)
    } })
  const planning = await createTrialPlanning(task, providers)
  return { root, workspace, task, providers, planning, wires, claims, configuration, credentialReferences }
}

it('configuration never substitutes legacy model or credential; no network probing', () => {
  const inspection = inspectTrialConfiguration({ MINICODE_REAL_MODEL: 'gpt-5.5', MINICODE_REAL_API_KEY: 'DO_NOT_LOG' })
  assert.equal(inspection.ready, false)
  assert.equal(inspection.errors.length, 6)
  assert.ok(!JSON.stringify(inspection).includes('DO_NOT_LOG'))
})

it('separate real protocol adapters: Runtime planning -> candidate-only; no expected implementation or tests in model input', async t => {
  const app = await setup(); t.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.ok(proposal.ok, JSON.stringify(proposal))
  const candidate = await generateTrialCandidate(app.task, proposal, app.providers)
  assert.equal(candidate.source, fixtureCandidate)
  assert.deepEqual(app.wires.map(value => value.role), ['SUPERVISOR', 'EXECUTOR'])
  assert.equal(app.wires[0].body.model, TRIAL_MODELS.SUPERVISOR)
  assert.equal(app.wires[1].body.model, TRIAL_MODELS.EXECUTOR)
  assert.equal(app.wires[1].body.model, 'deepseek-v4-pro-0813')
  assert.equal(app.wires[1].target, 'https://www.codex2api.com/v1/responses')
  assert.equal(app.wires[1].body.max_output_tokens, 4096)
  assert.equal(app.wires[1].body.max_tokens, undefined)
  assert.equal(app.wires[1].body.stream, false)
  assert.ok(app.providers.routerFor('EXECUTOR').select(app.providers.modelFor('EXECUTOR')).provider instanceof OpenAIResponsesProvider)
  assert.deepEqual(app.credentialReferences, ['env:MINICODE_SUPERVISOR_API_KEY', 'env:MINICODE_EXECUTOR_API_KEY'])
  assert.equal(readTrialCandidateProvenance(app.providers, candidate, 'TEST_ONLY').modelId, 'deepseek-v4-pro-0813')
  assert.throws(() => readTrialCandidateProvenance(app.providers, candidate, 'LIVE'), /PROVENANCE/)
  assert.equal(await readFile(app.task.sourcePath, 'utf8'), TTL_STARTER)
  const prompts = JSON.stringify(app.wires)
  assert.ok(!prompts.includes('private readonly entries'))
  assert.ok(!prompts.includes('invalid ttl preserves value'))
  assert.ok(!prompts.includes(hash(fixtureCandidate)))
  assert.ok(!JSON.stringify(app.planning.trace.read()).includes('AUTH_SECRET_SENTINEL'))
  assert.deepEqual(app.claims, ['SUPERVISOR', 'EXECUTOR'])
  await assert.rejects(generateTrialCandidate(app.task, proposal, app.providers), /TRIAL_LOGICAL_LIMIT_OR_SCOPE/)
  assert.equal(app.wires.length, 2)
})

for (const [label, executorWire] of [
  ['incomplete', { status: 'incomplete' }], ['failed', { status: 'failed' }], ['cancelled', { status: 'cancelled' }],
  ['missing status', { status: undefined }], ['wrong model', { model: 'deepseek-v4-1-flash-260910' }],
  ['missing model', { model: undefined }], ['missing usage', { usage: undefined }],
  ['invalid usage', { usage: { input_tokens: -1, output_tokens: 500, total_tokens: 499 } }],
  ['chat usage', { usage: { prompt_tokens: 100, completion_tokens: 500, total_tokens: 600 } }],
  ['missing output', { output: [] }], ['partial output', { output: [{ type: 'message', role: 'assistant', status: 'incomplete',
    content: [{ type: 'output_text', text: '{"source":"partial"}' }] }] }],
  ['missing candidate', { output: [{ type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: '{}' }] }] }],
  ['provider error', { error: { code: 'TEST_ONLY' } }], ['incomplete details', { incomplete_details: { reason: 'max_output_tokens' } }],
] as const) it('Executor Responses rejects ' + label + ' without a candidate or write', async context => {
  const app = await setup({ executorWire }); context.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.ok(proposal.ok)
  await assert.rejects(generateTrialCandidate(app.task, proposal, app.providers))
  assert.deepEqual(app.claims, ['SUPERVISOR', 'EXECUTOR'])
  assert.equal(app.providers.snapshot().usage.EXECUTOR.physicalSends, 1)
  await assert.rejects(generateTrialCandidate(app.task, proposal, app.providers))
  assert.equal(app.wires.length, 2)
  assert.equal(await readFile(app.task.sourcePath, 'utf8'), TTL_STARTER)
})

it('Executor Responses binding keeps credentials isolated and Supervisor configuration unchanged', async context => {
  assert.deepEqual(CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR, {
    providerId: 'trial-supervisor', model: 'gpt-6.1-sol', baseUrl: 'https://yunbay.xyz/v1', protocol: 'openai-responses',
    allowedEndpoint: 'https://yunbay.xyz/v1/responses', credentialRef: 'env:MINICODE_SUPERVISOR_API_KEY',
    capabilityStatus: 'CAPABILITY_UNVERIFIED', capabilityEvidence: 'USER_CONFIRMED_CONFIGURATION_ONLY',
    requestTimeoutMs: 150000, maxPhysicalAttempts: 1, maxOutputTokens: 4096,
  })
  const model = { provider_id: 'trial-executor', model_id: TRIAL_MODELS.EXECUTOR, model_version: 'TEST_ONLY' }
  const configuration = createProviderConfiguration({ provider_id: model.provider_id, type: 'openai-responses',
    base_url: CONFIRMED_TRIAL_PROVIDERS.EXECUTOR.baseUrl, auth_reference: 'env:MINICODE_EXECUTOR_API_KEY',
    models: [{ identity: model, capabilities: createModelCapability({ chat: true, stream: false, tool_calling: false,
      vision: false, context_window: null }) }] })
  assert.throws(() => createOpenAIResponsesProvider(configuration), /credential reference/)
  assert.throws(() => createOpenAIResponsesProvider({ ...configuration, auth_reference: 'env:MINICODE_SUPERVISOR_API_KEY' },
    { binding: 'EXECUTOR_TEXT_ONLY' }), /credential reference/)
  assert.throws(() => createOpenAIResponsesProvider({ ...configuration, auth_reference: 'env:TOKENROUTER_API_KEY' },
    { binding: 'EXECUTOR_TEXT_ONLY' }), /credential reference/)
  const provider = createOpenAIResponsesProvider(configuration, { binding: 'EXECUTOR_TEXT_ONLY' })
  context.after(() => provider.dispose())
})

for (const badCandidate of [false, true]) it('candidate approval -> real Host -> Completion Adapter: ' + (badCandidate ? 'test failure holds completion' : 'TTLCache task completed'), async t => {
  const app = await setup({ badCandidate }); t.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.ok(proposal.ok)
  const candidate = await generateTrialCandidate(app.task, proposal, app.providers)
  const review = createTrialCandidateReview(app.task, proposal, candidate)
  let commits = 0
  const commit = async (approved: typeof candidate) => {
    commits++
    process.env.MINICODE_P0_B_TEST_GUARD = guardUri
    const fixture = await setupCodingFixture({ codingV2: { sourceFile: 'src/ttl-cache.ts', initial: TTL_STARTER,
      fixed: approved.source, runner: await readFile(app.task.runnerPath, 'utf8') } })
    assert.ok(fixture.v2Host && fixture.v2Authorization)
    const binding = { taskId: fixture.context.run.task_id, runId: fixture.context.run.run_id,
      domainAttemptId: fixture.domain.record.execution_attempt_id, planDigest: fixture.candidate.planDigest,
      planRevision: fixture.candidate.planRevision, handoffDigest: fixture.domain.handoff.contract_digest,
      approvalRef: fixture.base.approvalRef, stepId: 'A', attemptId: 'coding-attempt-A' }
    const completion = createControlledCodingV2Completion({ coordinator: fixture.coordinator, request: fixture.base,
      checkpointControl: fixture.control, validator: { request: fixture.v2Host.request, authorization: fixture.v2Authorization.signed,
        reviewerKeyId: 'offline-coding-v2-reviewer', reviewerPublicKey: createPublicKey(fixture.v2Authorization.publicKeySpki),
        binding, testBinding: { ...binding, stepId: 'B', attemptId: 'coding-attempt-B' },
        integration: { authority: fixture.authority, policy: fixture.policy }, readState: fixture.v2Host.readState } })
    if (badCandidate) {
      const first = await fixture.coordinator.run()
      assert.notEqual(first.status, 'completed')
      assert.ok(first.pending)
      assert.equal(first.pending.result.deterministicValidation, 'PASS')
      await fixture.approve(first.pending.result, first.pending.checkpointId)
      const second = await fixture.coordinator.run()
      const failed = second.steps.find(value => value.stepId === 'B')?.result
      assert.ok(failed)
      const command = getSingleStepCodingEvidence(failed, fixture.domain).find(value => value.kind === 'TEST_COMMAND')
      assert.equal(command?.kind, 'TEST_COMMAND')
      if (command?.kind === 'TEST_COMMAND') assert.equal(command.exitCode, 1)
      assert.equal(fixture.v2Host.readState().executions, 1)
      const result = await completion.complete('no-final-approval')
      const observed = { ...result, coordinator: fixture.coordinator.readCurrent(), domainStatus: fixture.domain.status,
        evidence: getSingleStepCodingEvidence(failed, fixture.domain), separateFixturePlan: true, hostState: fixture.v2Host.readState() }
      await fixture.dispose()
      return observed
    }
    const pending = (await codingFinalPending(fixture)).pending!
    const decisionRef = 'trial-fixture-final'
    const decisionBinding = fixture.control.binding({ ...fixture.base, result: pending.result, checkpointId: pending.checkpointId })
    fixture.records.set(decisionRef, { binding: decisionBinding, source: 'OFFLINE_CONTROL_FIXTURE', role: 'supervisor', revoked: false,
      issuedAt: fixture.now, expiresAt: fixture.v2Host.request.expiresAt, decision: createCheckpointDecision({
        decision_id: decisionRef, checkpoint_id: pending.checkpointId, validation_id: decisionBinding.validationId,
        decision: 'APPROVE_CONTINUE', decided_by: fixture.candidate.handoff.source_agent_id, reason_code: 'OFFLINE_TRIAL_PREFLIGHT',
        logical_sequence: 3, causal_parent_ref: `binding-${sha256Canonical(decisionBinding)}` }) })
    const result = await completion.complete(decisionRef)
    assert.equal(fixture.v2Host.readState().operations, 2)
    assert.equal(fixture.v2Host.readState().mutations, 1)
    assert.equal(fixture.v2Host.readState().executions, 1)
    assert.equal(await fixture.source(), approved.source)
    assert.equal(hash(await readFile(fixture.testPath)), fixture.policy.testFiles[0].sha256)
    const observed = { ...result, coordinator: fixture.coordinator.readCurrent(), domainStatus: fixture.domain.status,
      evidence: getSingleStepCodingEvidence(pending.result, fixture.domain), separateFixturePlan: true, hostState: fixture.v2Host.readState() }
    await fixture.dispose()
    return observed
  }
  await assert.rejects(review.approveAndCommit({ decision: 'APPROVE', reviewDigest: 'forged', reviewedBy: 'offline-trusted-fixture' }, commit), /APPROVAL_REQUIRED/)
  assert.equal(commits, 0)
  const result = await review.approveAndCommit({ decision: 'APPROVE', reviewDigest: review.reviewDigest, reviewedBy: 'offline-trusted-fixture' }, commit)
  assert.equal(result.status, badCandidate ? 'NOT_COMPLETED' : 'TASK_COMPLETED', JSON.stringify(result))
  assert.equal(commits, 1)
  if (!badCandidate) {
    assert.equal(result.domainStatus, 'COMPLETED')
    assert.equal(result.coordinator?.status, 'completed')
    assert.equal(result.approval?.checkpoint, 'CHECKPOINT_APPROVED')
    assert.equal(result.approval?.validation.acceptance, 'VALIDATOR_ACCEPTED')
  } else assert.notEqual(result.coordinator?.status, 'completed')
  assert.equal(hash(await readFile(app.task.runnerPath)), app.task.runnerSha256)
  await assert.rejects(review.approveAndCommit({ decision: 'APPROVE', reviewDigest: review.reviewDigest, reviewedBy: 'offline-trusted-fixture' }, commit), /APPROVAL_REQUIRED/)
  await writeFile(path.join(app.root, 'mock-preflight-evidence.json'), JSON.stringify({ ...result, providerAccounting: app.providers.snapshot(), realApiRequests: 0 }, null, 2))
  t.diagnostic(`MOCK_PREFLIGHT_EVIDENCE=${path.join(app.root, 'mock-preflight-evidence.json')}`)
})

for (const scenario of ['missingUsage', 'httpFailure', 'echoSecret', 'unsupportedPlan'] as const) it('fail closed, no fallback or automatic retry: ' + scenario, async t => {
  const app = await setup({ [scenario]: true }); t.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.equal(proposal.ok, false)
  assert.equal(app.wires.length, 1)
  assert.equal(app.providers.snapshot().usage.EXECUTOR.requests, 0)
  assert.ok(!JSON.stringify(proposal).includes('AUTH_SECRET_SENTINEL'))
  assert.equal(await readFile(app.task.sourcePath, 'utf8'), TTL_STARTER)
})

it('parallel calls cannot spend the same role budget twice', async t => {
  const app = await setup(); t.after(() => app.providers.dispose())
  const results = await Promise.all([app.planning.service.createPlan(app.planning.baseline), app.planning.service.createPlan(app.planning.baseline)])
  assert.equal(results.filter(value => value.ok).length, 1)
  assert.equal(app.wires.length, 1)
})

it('offline composition refuses default native fetch', async t => {
  const app = await setup(); t.after(() => app.providers.dispose())
  assert.throws(() => createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: app.configuration,
    transports: { SUPERVISOR: globalThis.fetch, EXECUTOR: globalThis.fetch }, readCredential: () => undefined, claimRequest: () => undefined }), /OFFLINE_TRANSPORT/)
})

for (const scenario of ['candidateInvalid', 'candidateUsageExceeded'] as const) it('candidate rejection never writes source or signs: ' + scenario, async t => {
  const app = await setup({ [scenario]: true }); t.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.ok(proposal.ok)
  await assert.rejects(generateTrialCandidate(app.task, proposal, app.providers))
  assert.equal(await readFile(app.task.sourcePath, 'utf8'), TTL_STARTER)
  assert.equal(app.wires.length, 2)
})

it('a failed persistent-claim callback prevents physical transport', async t => {
  const app = await setup({ claimDenied: true }); t.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.equal(proposal.ok, false)
  assert.equal(app.wires.length, 0)
})

it('cross-task candidate approval and replay after commit failure are rejected', async t => {
  const app = await setup(); t.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.ok(proposal.ok)
  const candidate = await generateTrialCandidate(app.task, proposal, app.providers)
  assert.throws(() => createTrialCandidateReview({ ...app.task, taskId: 'other-task' }, proposal, candidate), /CANDIDATE_BINDING/)
  const review = createTrialCandidateReview(app.task, proposal, candidate)
  const approval = { decision: 'APPROVE' as const, reviewDigest: review.reviewDigest, reviewedBy: 'trusted-offline-controller' }
  await assert.rejects(review.approveAndCommit(approval, async () => { throw new Error('CHECKPOINT_DENIED') }), /CHECKPOINT_DENIED/)
  await assert.rejects(review.approveAndCommit(approval, async () => 'must not be called'), /APPROVAL_REQUIRED/)
})

it('streaming cannot bypass the shared request admission', async t => {
  const app = await setup(); t.after(() => app.providers.dispose())
  await assert.rejects(async () => {
    for await (const _event of app.providers.routerFor('SUPERVISOR').stream({ route: app.providers.modelFor('SUPERVISOR'),
      messages: [{ role: 'user', content: 'No streaming allowed' }], tools: [],
      invocation_identity: runtimeInvocationIdentityFromAgentContext(app.planning.context) })) {
      assert.fail('No stream events expected')
    }
  })
  assert.equal(app.wires.length, 0)
})

it('oversized candidate input is rejected before any Executor transport', async t => {
  const app = await setup(); t.after(() => app.providers.dispose())
  const proposal = await app.planning.service.createPlan(app.planning.baseline)
  assert.ok(proposal.ok)
  await assert.rejects(generateTrialCandidate({ ...app.task, initialSource: ' '.repeat(17000) }, proposal, app.providers), /TRIAL_LOGICAL_LIMIT_OR_SCOPE/)
  assert.equal(app.wires.length, 1)
  assert.equal(app.providers.snapshot().usage.EXECUTOR.physicalSends, 0)
})
