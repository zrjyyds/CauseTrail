import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { createTrialProviders, TRIAL_MODELS, TRIAL_LIMITS, type TrialTask, type TrialRole } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS, assertTrialWireEndpoint, confirmedTrialEnvironment } from '../src/multi-agent/trial-provider-endpoints.js'
import { runTestOnlySameProcessTrial, runSameProcessLiveTrial, type TrialHumanPreview, type TrialLauncherOptions } from '../src/multi-agent/same-process-trial-launcher.js'
import { offlineCandidateExecution } from './trusted-candidate-execution-fixture.js'
import { TTL_STARTER, TTL_REQUIREMENTS, createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { inspectProviderReadiness } from '../src/multi-agent/real-model-provider-readiness.js'
import { tokenFixture, signTokenExtension } from './trial-token-budget-fixture.js'
import { createTestOnlyBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { readTrialResumePoint } from '../src/multi-agent/trial-run-lifecycle.js'

const hash = (source: string) => createHash('sha256').update(source).digest('hex')
const guard = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const candidateSource = `export class TTLCache<K,V> {
  private readonly entries = new Map<K,{value:V;expires:number}>()
  constructor(private readonly clock:()=>number=Date.now){}
  set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
  has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
  get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
  delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
}
`

async function setup(test: TestContext, mode = '', trailing = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'same-process-trial-')), workspace = path.join(root, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  const runner = createTTLRunner(pathToFileURL(path.resolve('node_modules/typescript/lib/typescript.js')).href)
    + (mode === 'test failure' ? '\nprocess.exitCode=1\n' : '')
  const task: TrialTask = { taskId: `task-${path.basename(root)}`, runId: `run-${path.basename(root)}`, objective: 'Implement generic TTLCache',
    requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER, sourcePath: path.join(workspace, 'src/ttl-cache.ts'),
    runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: hash(runner),
    ...(mode === 'token v2' ? { runBudgetMode: 'TOKEN_V2' as const, modelTimeoutMs: 1000 } : {}) }
  await writeFile(task.sourcePath, TTL_STARTER); await writeFile(task.runnerPath, runner)
  await writeFile(path.join(root, 'task.json'), JSON.stringify(task))
  await writeFile(path.join(root, 'freeze.json'), JSON.stringify({ taskDigest: sha256Canonical(task),
    sourceSha256: hash(TTL_STARTER), runnerSha256: hash(runner) }))
  const wires: { role: TrialRole; target: string; method: string | undefined; body: Record<string, any>; redirect: RequestRedirect | undefined }[] = []
  const transport = (role: TrialRole): typeof fetch => async (target, init) => {
    const body = JSON.parse(String(init?.body)); wires.push({ role, target: String(target), method: init?.method, body, redirect: init?.redirect })
    if (mode === 'redirect') return new Response('{}', { status: 302, headers: { location: 'https://unapproved.invalid' } })
    if (role === 'EXECUTOR') return new Response(JSON.stringify({ id: 'TEST_ONLY-deepseek-response',
      model: mode === 'wrong response model' ? 'wrong-model' : TRIAL_MODELS.EXECUTOR,
      status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: JSON.stringify({ source: candidateSource }) }] }],
      usage: mode === 'incomplete usage' ? { input_tokens: 100 } : { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }))
    const prompt = body.input.find((item: { role: string }) => item.role === 'user')
    const contract = JSON.parse(typeof prompt.content === 'string' ? prompt.content : prompt.content[0].text)
    const plan = { schemaVersion: '1.0', planId: 'TEST_ONLY-ttl-plan', objective: contract.task.objective,
      assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
      createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(id => ({ id, title: `TTL ${id}`,
        description: 'Explicit TEST_ONLY wire plan', dependsOn: id === 'A' ? [] : ['A'],
        allowedTools: [mode === 'invalid plan' ? 'unknown_tool' : id === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: [], expectedOutputs: [], maxAttempts: 1, optional: false,
        successCriteria: [{ id: `criterion-${id}`, type: 'custom_evaluator', target: id === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) }
    return new Response(JSON.stringify({ id: 'TEST_ONLY-gpt-response', model: TRIAL_MODELS.SUPERVISOR, status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify({
        binding: contract.binding, plan, stepResources: [{ stepId: 'A', resourceIds: ['file:source'] },
          { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }) }] }],
      usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }))
  }
  const configuration = { SUPERVISOR: { ...CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR,
    baseUrl: CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.baseUrl + (trailing ? '/' : '') },
  EXECUTOR: { ...CONFIRMED_TRIAL_PROVIDERS.EXECUTOR,
    baseUrl: CONFIRMED_TRIAL_PROVIDERS.EXECUTOR.baseUrl + (trailing ? '/' : '') } }
  const tokenGrant = mode === 'token v2' ? tokenFixture({ maxExecutorRequests: 1 }).grant : undefined
  if (tokenGrant) {
    Object.assign(tokenGrant, { taskId: task.taskId, runId: task.runId, taskDigest: sha256Canonical(task),
      attempts: { A: task.runId + '-attempt-A', B: task.runId + '-attempt-B' } })
    for (const entry of Object.values(tokenGrant.roles)) Object.assign(entry, { usageFormat: 'RESPONSES', maxWireBytes: 32000, maxInputTokens: 48000, maxOutputTokens: 4096, contextWindowTokens: 65536 })
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration,
    ...(tokenGrant ? { boundedConsent: createTestOnlyBoundedTrialConsent(task, tokenGrant), liveTask: task,
      onBudgetExtension: async request => signTokenExtension(tokenGrant, request),
      readResumePoint: async () => readTrialResumePoint(task, sha256Canonical(task), providers.runBudget!.snapshot().resumePoint!) } : {}),
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
    readCredential: () => 'TEST_ONLY-secret-sentinel', claimRequest: () => undefined })
  test.after(() => providers.dispose())
  const events: string[] = []
  const execution = offlineCandidateExecution(workspace, launched => mode === 'test failure' ? {
    ...launched, result: launched.result.then(result => ({ ...result, exitCode: 1 })),
    process: { ...launched.process, exited: Promise.resolve({ pid: 4242, exitCode: 1, terminated: true, cause: 'NATURAL' as const }) },
  } : launched)
  const authorization = { kind: 'TEST_ONLY_TRIAL_AUTHORIZATION', taskDigest: sha256Canonical(task),
    configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS), models: TRIAL_MODELS, limits: TRIAL_LIMITS,
    riskAcceptance: 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST', confirmedBy: 'TEST_ONLY-controller',
    expiresAt: new Date(Date.now() + 3600000).toISOString() }
  const run = (reviewCandidate: (preview: TrialHumanPreview) => Promise<unknown>,
    candidateExecution: TrialLauncherOptions['candidateExecution'] = { mode: 'TEST_ONLY_ISOLATED', adapter: execution.adapter },
    checkpointDecision?: TrialLauncherOptions['checkpointDecision']) => runTestOnlySameProcessTrial({ root, authorization,
    candidateExecution,
    nodeOptions: `--import=${guard}`, providers, reviewCandidate, observe: event => events.push(event.kind),
    checkpointDecision: checkpointDecision ?? (phase => {
      if (phase === 'TASK_FINAL' && mode === 'validator rejection') writeFileSync(task.sourcePath, candidateSource + '\n// TEST_ONLY external mutation\n')
      return phase === 'TASK_FINAL' && mode === 'checkpoint rejection' ? 'ESCALATE' : 'APPROVE_CONTINUE'
    }) })
  return { root, task, providers, wires, events, authorization, run, execution }
}
const confirm = async (preview: TrialHumanPreview) => ({ decision: 'APPROVE', reviewDigest: preview.reviewDigest,
  candidateSha256: preview.candidateSha256, confirmedBy: 'TEST_ONLY-controller' })

it('token v2 same Run: human revision, request-cap pause, signed extension, tools, Validator, Checkpoint and Coordinator OFFLINE', async test => {
  const app = await setup(test, 'token v2')
  let reviews = 0
  const result = await app.run(async preview => ++reviews === 1 ? { ...await confirm(preview), decision: 'REVISE', feedback: 'Review boundary expiration and retain the same interface.' } : confirm(preview))
  assert.equal(result.status, 'TASK_COMPLETED', JSON.stringify(result))
  const metrics = result.providerAccounting.runMetrics!
  assert.equal(reviews, 2); assert.equal(app.wires.length, 3)
  assert.equal(metrics.runId, app.task.runId); assert.equal(metrics.actualTokens, 1800)
  assert.equal(metrics.resumeCount, 1); assert.equal(metrics.approvals.length, 1)
  assert.equal(metrics.tools.calls, 2); assert.equal(metrics.tools.succeeded, 2)
  assert.equal(metrics.acceptance.validator, 'ACCEPTED'); assert.equal(metrics.acceptance.checkpoint, 'ACCEPTED')
  assert.equal(metrics.acceptance.coordinator, 'TASK_COMPLETED'); assert.equal(metrics.acceptance.sourceSha256, hash(candidateSource))
  assert.equal(app.execution.dispatches.length, 1)
  assert.equal(metrics.requests.filter(item => item.role === 'EXECUTOR').length, 2)
  assert.equal(metrics.status, 'COMPLETED')
})

for (const decision of ['approve', 'reject', 'missing', 'failed'] as const) {
  it(`joint integration asynchronous Checkpoint waits and fails closed: ${decision}`, async test => {
    const app = await setup(test)
    const phases: string[] = []
    const settled: string[] = []
    const result = await app.run(confirm, undefined, async phase => {
      phases.push(phase)
      assert.ok(!app.events.includes('TASK_COMPLETED'))
      await new Promise(resolve => setTimeout(resolve, 10))
      settled.push(phase)
      if (phase === 'TASK_FINAL') {
        if (decision === 'failed') throw new Error('TRIAL_CHECKPOINT_INPUT_FAILED')
        if (decision === 'missing') return undefined as unknown as 'APPROVE_CONTINUE'
        if (decision === 'reject') return 'ESCALATE'
      }
      return 'APPROVE_CONTINUE'
    })
    assert.deepEqual(phases, ['STEP_LOCAL', 'STEP_LOCAL', 'TASK_FINAL'])
    assert.deepEqual(settled, phases)
    assert.equal(result.status, decision === 'approve' ? 'TASK_COMPLETED' : 'NOT_COMPLETED')
    assert.equal(app.events.includes('TASK_COMPLETED'), decision === 'approve')
    if (decision === 'missing') assert.equal(result.reason, 'TRIAL_CHECKPOINT_DECISION_REQUIRED')
    if (decision === 'failed') assert.equal(result.reason, 'TRIAL_CHECKPOINT_INPUT_FAILED')
    assert.equal(app.execution.dispatches.length, 1)
    const dispatch = app.execution.dispatches[0]!
    assert.equal(dispatch.approvedCandidate?.candidateSha256, hash(candidateSource))
    assert.equal(dispatch.approvedCandidate?.runnerSha256, app.task.runnerSha256)
    assert.equal(dispatch.approvedCandidate?.purpose, 'OFFLINE_TEST_ONLY')
    assert.equal(dispatch.approvedCandidate?.snapshotSha256, hash(dispatch.environment.MINICODE_CODING_FILES!))
  })
}

for (const trailing of [false, true]) it('same-process application completion with OFFLINE_MOCK OS and exact wire URLs; trailing=' + trailing, async test => {
  const app = await setup(test, '', trailing)
  const result = await app.run(async preview => {
    assert.equal(preview.codingAuthorization, 'NOT_ISSUED')
    assert.equal(preview.provenance.kind, 'TEST_ONLY')
    assert.equal(preview.candidateSha256, hash(preview.after))
    assert.equal(preview.after, candidateSource)
    assert.ok(preview.diff.includes('+'))
    assert.ok(!app.events.includes('CODING_AUTHORIZATION_SIGNED'))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(app.wires.length, 2)
    assert.equal(await readFile(app.task.sourcePath, 'utf8'), TTL_STARTER)
    return confirm(preview)
  })
  assert.equal(result.status, 'TASK_COMPLETED', JSON.stringify(result))
  assert.equal('coordinatorStatus' in result && result.coordinatorStatus, 'completed')
  assert.equal('domainStatus' in result && result.domainStatus, 'COMPLETED')
  assert.equal('approval' in result && result.approval?.checkpoint, 'CHECKPOINT_APPROVED')
  assert.equal('approval' in result && result.approval?.validation.acceptance, 'VALIDATOR_ACCEPTED')
  assert.equal('artifacts' in result && result.artifacts?.find(item => item.kind === 'TEST_COMMAND')?.exitCode, 0)
  const artifact = 'artifacts' in result && result.artifacts?.find(item => item.kind === 'TEST_COMMAND')
  assert.ok(artifact && artifact.kind === 'TEST_COMMAND')
  assert.equal(artifact.candidateExecution?.proof, 'OFFLINE_MOCK')
  assert.equal(artifact.stdout, 'OFFLINE_MOCK_NO_CANDIDATE_EXECUTION')
  const [dispatch] = app.execution.dispatches
  assert.equal(app.execution.dispatches.length, 1)
  assert.equal(dispatch.binding.taskId, app.task.taskId)
  assert.equal(dispatch.binding.runId, app.task.runId)
  assert.equal(dispatch.binding.attemptId, `${app.task.runId}-attempt-B`)
  assert.deepEqual(dispatch.binding, artifact.binding)
  assert.ok(artifact.authorization?.authorizationId)
  assert.equal(dispatch.command, process.execPath)
  assert.equal(dispatch.timeoutMs, 5000)
  assert.equal(dispatch.maxOutputBytes, 32768)
  assert.equal(JSON.parse(dispatch.environment.MINICODE_CODING_FILES!)['src/ttl-cache.ts'], candidateSource)
  assert.deepEqual(app.execution.state, { starts: 1, cleanups: 1, confirmations: 1 })
  assert.equal(await readFile(app.task.sourcePath, 'utf8'), candidateSource)
  assert.deepEqual(app.wires.map(wire => wire.target), [CONFIRMED_TRIAL_PROVIDERS.SUPERVISOR.allowedEndpoint,
    CONFIRMED_TRIAL_PROVIDERS.EXECUTOR.allowedEndpoint])
  assert.deepEqual(app.wires.map(wire => wire.body.model), [TRIAL_MODELS.SUPERVISOR, TRIAL_MODELS.EXECUTOR])
  assert.deepEqual(app.wires.map(wire => wire.role), ['SUPERVISOR', 'EXECUTOR'])
  assert.ok(app.wires.every(wire => wire.redirect === 'error'))
  for (const wire of app.wires) {
    assert.equal(CONFIRMED_TRIAL_PROVIDERS[wire.role].providerId, wire.role === 'SUPERVISOR' ? 'trial-supervisor' : 'trial-executor')
    assert.equal(CONFIRMED_TRIAL_PROVIDERS[wire.role].protocol, 'openai-responses')
    assert.equal(wire.body.model, wire.role === 'SUPERVISOR' ? 'gpt-6.1-sol' : 'deepseek-v4-pro-0813')
    assert.equal(wire.method, 'POST')
    assert.equal(wire.body.stream, false)
    assert.ok(Array.isArray(wire.body.input))
    assert.equal(wire.body.max_output_tokens, 4096)
    for (const field of ['max_tokens', 'max_completion_tokens', 'messages']) assert.equal(Object.hasOwn(wire.body, field), false)
  }
  assert.ok(app.events.indexOf('HUMAN_CANDIDATE_APPROVED') < app.events.indexOf('CODING_AUTHORIZATION_SIGNED'))
  assert.ok(app.events.indexOf('HANDOFF_ADMITTED_NO_CODING_SIGNATURE') < app.events.indexOf('CANDIDATE_REVIEW_WAITING'))
  assert.ok(!JSON.stringify(app.wires.map(wire => wire.body)).includes(candidateSource))
  assert.equal(result.providerAccounting.usage.SUPERVISOR.physicalSends, 1)
  assert.equal(result.providerAccounting.usage.EXECUTOR.physicalSends, 1)
  assert.equal(await hash(await readFile(app.task.runnerPath, 'utf8')), app.task.runnerSha256)
  await writeFile(path.join(app.root, 'TEST_ONLY-launcher-result.json'), JSON.stringify(result, null, 2))
  test.diagnostic(`TEST_ONLY_EVIDENCE=${app.root}`)
})

for (const mode of ['reject', 'plain string', 'wrong hash', 'changed file']) it('human gate rejects without a Coding signature: ' + mode, async test => {
  const app = await setup(test)
  const result = await app.run(async preview => {
    if (mode === 'plain string') return 'APPROVE'
    if (mode === 'changed file') await writeFile(app.task.sourcePath, 'TAMPERED_BEFORE_APPROVAL')
    return { ...(await confirm(preview)), decision: mode === 'reject' ? 'REJECT' : 'APPROVE',
      candidateSha256: mode === 'wrong hash' ? '0'.repeat(64) : preview.candidateSha256 }
  })
  assert.equal(result.status, 'NOT_COMPLETED')
  assert.equal(result.codingAuthorizationIssued, false)
  assert.ok(!app.events.includes('CODING_AUTHORIZATION_SIGNED'))
  assert.equal(app.execution.dispatches.length, 0)
})

for (const mode of ['missing', 'missing adapter', 'forged', 'wrong mode']) it('trusted forwarding rejects ' + mode + ' before model requests or launch claim', async test => {
  const app = await setup(test)
  const candidateExecution = mode === 'missing' ? undefined : mode === 'missing adapter' ? { mode: 'TEST_ONLY_ISOLATED' }
    : mode === 'forged' ? { mode: 'TEST_ONLY_ISOLATED', adapter: { bind: app.execution.adapter.bind } }
      : { mode: 'UNTRUSTED', adapter: app.execution.adapter }
  const result = await runTestOnlySameProcessTrial({ root: app.root, authorization: app.authorization,
    nodeOptions: `--import=${guard}`, providers: app.providers, reviewCandidate: confirm,
    candidateExecution: candidateExecution as TrialLauncherOptions['candidateExecution'] })
  assert.equal(result.status, 'NOT_COMPLETED')
  assert.equal(result.reason, ['missing', 'wrong mode'].includes(mode)
    ? 'TRIAL_CANDIDATE_EXECUTION_REQUIRED' : 'CODING_TRUSTED_EXECUTION_ADAPTER_REQUIRED')
  assert.equal(result.codingAuthorizationIssued, false)
  assert.equal(app.wires.length, 0)
  assert.equal(app.execution.dispatches.length, 0)
  await assert.rejects(readFile(path.join(app.root, 'SAME_PROCESS_LAUNCH_CLAIM')), { code: 'ENOENT' })
})

it('trusted forwarding snapshots the adapter before asynchronous human review', async test => {
  const app = await setup(test)
  const execution = { mode: 'TEST_ONLY_ISOLATED' as const, adapter: app.execution.adapter }
  const result = await app.run(async preview => {
    execution.adapter = { bind: () => { throw new Error('UNTRUSTED_REPLACEMENT_CALLED') } }
    return confirm(preview)
  }, execution)
  assert.equal(result.status, 'TASK_COMPLETED')
  assert.equal(app.execution.dispatches.length, 1)
  assert.equal(result.kind, 'TEST_ONLY')
})

for (const attack of ['workspace mismatch', 'untrusted observation']) it('trusted forwarding preserves Host adapter rejection: ' + attack, async test => {
  const app = await setup(test)
  const execution = offlineCandidateExecution(attack === 'workspace mismatch' ? app.root : path.dirname(app.task.runnerPath),
    launched => attack === 'untrusted observation' ? { ...launched,
      observation: { ...launched.observation, bindingDigest: '0'.repeat(64) } } : launched)
  const result = await app.run(confirm, { mode: 'TEST_ONLY_ISOLATED', adapter: execution.adapter })
  assert.equal(result.status, 'NOT_COMPLETED')
  assert.equal(execution.state.starts, 0)
  assert.equal(app.execution.dispatches.length, 0)
  if (attack === 'workspace mismatch') assert.equal(execution.dispatches.length, 0)
  else assert.deepEqual(execution.state, { starts: 0, cleanups: 1, confirmations: 1 })
  if ('coordinatorStatus' in result) assert.notEqual(result.coordinatorStatus, 'completed')
  if ('domainStatus' in result) assert.notEqual(result.domainStatus, 'COMPLETED')
})

for (const mode of ['invalid plan', 'wrong response model', 'incomplete usage', 'redirect', 'test failure', 'validator rejection', 'checkpoint rejection']) {
  it('real control chain cannot complete on ' + mode, async test => {
    const app = await setup(test, mode)
    const result = await app.run(confirm)
    assert.equal(result.status, 'NOT_COMPLETED', JSON.stringify(result))
    if ('coordinatorStatus' in result) assert.notEqual(result.coordinatorStatus, 'completed')
    if ('domainStatus' in result) assert.notEqual(result.domainStatus, 'COMPLETED')
    if (mode === 'validator rejection') assert.equal('approval' in result && result.approval?.validation.acceptance, 'VALIDATOR_REJECTED')
    if (['invalid plan', 'redirect'].includes(mode)) assert.equal(app.wires.length, 1)
    if (['wrong response model', 'incomplete usage', 'invalid plan', 'redirect'].includes(mode)) assert.equal(result.codingAuthorizationIssued, false)
  })
}

it('LIVE launcher remains unreachable even with a test authorization or review callback', async test => {
  const app = await setup(test)
  let reviewed = false
  await assert.rejects(runSameProcessLiveTrial({ root: app.root, authorization: app.authorization, nodeOptions: `--import=${guard}`,
    reviewCandidate: async () => { reviewed = true; return {} } }), /LIVE_PROVIDER_READINESS_BLOCKED/)
  await assert.rejects(runSameProcessLiveTrial({ root: app.root, authorization: undefined, nodeOptions: `--import=${guard}`,
    reviewCandidate: confirm }), /EXPLICIT_LIVE_AUTHORIZATION_REQUIRED/)
  assert.equal(reviewed, false); assert.equal(app.wires.length, 0)
  app.authorization.expiresAt = new Date(0).toISOString()
  assert.equal((await app.run(confirm)).status, 'NOT_COMPLETED')
  assert.equal(app.wires.length, 0)
})

for (const patch of [{ kind: 'REAL_MODEL_CODING_TRIAL_V1_USER_AUTHORIZATION' }, { taskDigest: '0'.repeat(64) },
  { configurationDigest: '0'.repeat(64) }, { limits: { ...TRIAL_LIMITS, totalRequests: 3 } },
  { riskAcceptance: 'LIVE=true' }]) it('first-layer authorization fails before any model request: ' + JSON.stringify(patch), async test => {
  const app = await setup(test)
  Object.assign(app.authorization, patch)
  const result = await app.run(confirm)
  assert.equal(result.status, 'NOT_COMPLETED')
  assert.equal(result.codingAuthorizationIssued, false)
  assert.equal(app.wires.length, 0)
})

it('exact allowlist rejects changed scheme, hostname, port, path, query and fragment', () => {
  for (const target of ['http://yunbay.xyz/v1/responses', 'https://other.invalid/v1/responses',
    'https://yunbay.xyz:444/v1/responses', 'https://yunbay.xyz/v1/v1/responses',
    'https://yunbay.xyz/v1/responses?extra=1', 'https://yunbay.xyz/v1/responses#extra']) {
    assert.throws(() => assertTrialWireEndpoint('SUPERVISOR', target), /EXACT_ENDPOINT_DENIED/)
  }
  const env = confirmedTrialEnvironment({})
  assert.equal(inspectProviderReadiness(env).ready, false)
  assert.ok(inspectProviderReadiness(env).providers.every(provider => !provider.capabilityVerified))
})

for (const patch of [{ baseUrl: 'https://www.codex2api.com' }, { allowedEndpoint: 'https://www.codex2api.com/v1/chat/completions' },
  { model: TRIAL_MODELS.SUPERVISOR }, { providerId: 'trial-supervisor' }]) it('pinned Executor configuration rejects ' + JSON.stringify(patch), () => {
  assert.throws(() => createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: { ...CONFIRMED_TRIAL_PROVIDERS,
    EXECUTOR: { ...CONFIRMED_TRIAL_PROVIDERS.EXECUTOR, ...patch } }, transports: { SUPERVISOR: async () => new Response('{}'),
      EXECUTOR: async () => new Response('{}') }, readCredential: () => undefined, claimRequest: () => undefined }), /CONFIGURATION/)
})
