import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createWindowsLinuxDockerTestExecutor, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, type WindowsLinuxDockerReady,
  type WindowsLinuxDockerTestInput } from '../src/execution/windows-linux-docker-bridge.js'
import { createTrialProviders, createTrialPlanning, generateTrialCandidate, createTrialCandidateReview, trialWriteSteps,
  type TrialRole, TRIAL_MODELS } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CODEX2API_EXECUTOR_RESPONSE_CONTRACT, CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { createApprovedCandidateAuthority } from '../src/multi-agent/approved-candidate-application.js'
import { prepareTrialCodingSession, trialCodingBudget, TRIAL_TEST_COMMAND } from '../src/multi-agent/trial-coding-application-session.js'
import { createDockerJointValidatorExecution, type DockerJointValidatorExecutorPreparation } from '../src/multi-agent/validator-trusted-execution.js'
import { prepareDockerJointControllerAdmission } from '../src/multi-agent/docker-coding-admission.js'
import { inspectFrozenTrial } from '../src/multi-agent/real-model-provider-readiness.js'
import { candidateContentSha, validateTrialProjectPaths } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { queryUserTask } from '../src/multi-agent/unified-user-entry.js'
import { sha } from '../src/multi-agent/current-user-authority.js'
import type { GenericTSProject } from '../src/multi-agent/generic-ts-validator.js'
import { runInputFixture } from './run-input-fixture.js'
import { CURRENT_USER_TOKEN_LIMITS } from '../src/multi-agent/trial-token-contract.js'
import { createTestOnlyBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { inspectAutomaticBudget } from '../src/multi-agent/docker-joint-automation.js'
import { inspectTokenBudgetJournal, type TokenBudgetEvent } from '../src/multi-agent/trial-token-budget.js'
import { readTrialResumePoint } from '../src/multi-agent/trial-run-lifecycle.js'

// Real TypeScript, with the same sealed-lib import shape as the mounted compiler.
const tsPath = createRequire(import.meta.url).resolve('typescript')
const tsDir = path.dirname(tsPath)
const libraries = Object.fromEntries(readdirSync(tsDir).filter(file => /^lib\..*\.d\.ts$/.test(file))
  .map(file => [file, readFileSync(path.join(tsDir, file), 'utf8')]))
const compiler = `import ts from ${JSON.stringify(pathToFileURL(tsPath).href)}; export default ts;
export const libraries=${JSON.stringify(libraries)};`
const nodeOptions = '--import=' + new URL('./coding-v2-network-guard.mjs', import.meta.url).href

const examples = [
  { label: 'tiered discount', entry: 'src/discount.ts', exportName: 'discount',
    files: { 'src/discount.ts': "import {fee} from './fee'; export function discount(n: number): number { return n - fee(n); }",
      'src/fee.ts': 'export function fee(n: number): number { return n >= 100 ? 10 : 0; }' },
    cases: [{ name: 'below threshold', args: [99], expected: 99 }, { name: 'inclusive threshold', args: [100], expected: 90 }] },
  { label: 'shipment label', entry: 'src/label.ts', exportName: 'label',
    files: { 'src/label.ts': "import {prefix} from './prefix'; import {state} from './state'; export function label(n: number): string { return prefix() + state(n); }",
      'src/prefix.ts': "export function prefix(): string { return 'shipment:'; }",
      'src/state.ts': "export function state(n: number): string { return n === 0 ? 'empty' : 'ready'; }" },
    cases: [{ name: 'empty', args: [0], expected: 'shipment:empty' }, { name: 'filled', args: [2], expected: 'shipment:ready' }] },
] as const

function mockedDockerBoundary(preparation: DockerJointValidatorExecutorPreparation,
  assets: { compileRunner: string; contract: { files: readonly { path: string; bytes: number; sha256: string }[] } },
  deployment: ReturnType<typeof runInputFixture>['worker'], phaseLogs: { role: string; exit: number | null; stdout: string; stderr: string }[]) {
  const imageId = deployment.accessContract.imageId, role = preparation.binding.role
  return createWindowsLinuxDockerTestExecutor({ imageId, deployment: { distribution: 'OFFLINE_ONLY', nodePath: '/private/node',
    nodeSha256: deployment.nodeSha256, workerPath: '/private/worker.mjs', workerSha256: deployment.workerSha256 },
    commands: { '/usr/local/bin/node': '/usr/local/bin/node' }, files: preparation.files, executionBinding: preparation.binding,
    beforeCreate: preparation.beforeCreate, observeFailure: preparation.observeFailure, launch() {
      let input: WindowsLinuxDockerTestInput, ready: WindowsLinuxDockerReady
      const frames: unknown[] = [], waiters: ((frame: unknown) => void)[] = []
      const emit = (value: unknown) => { const waiter = waiters.shift(); if (waiter) waiter(value); else frames.push(value) }
      let settle!: (result: { exitCode: number }) => void
      const exited = new Promise<{ exitCode: number }>(resolve => { settle = resolve })
      return { exited, terminate() { settle({ exitCode: 1 }) },
        receive: () => frames.length ? Promise.resolve(frames.shift()) : new Promise(resolve => waiters.push(resolve)),
        send(raw) {
          const request = raw as { kind: string; request: WindowsLinuxDockerTestInput; requestDigest: string }
          if (request.kind === 'INPUT') {
            input = request.request
            ready = { kind: 'READY', requestDigest: request.requestDigest, deploymentDigest: input.deploymentDigest,
              taskId: input.taskId, runId: input.runId, imageId, workspacePath: preparation.workspacePath,
              containerId: (role === 'VALIDATOR_COMPILE' ? '1' : '2').repeat(64),
              createdReadbackDigest: '9'.repeat(64), physicalTransport: 'INJECTED_TEST_ONLY',
              executionBindingDigest: sha256Canonical(input.executionBinding) }
            emit(ready)
            return
          }
          if (request.kind !== 'GO') { settle({ exitCode: 1 }); return }
          let script = 'generic-candidate-worker.mjs'
          if (role === 'VALIDATOR_COMPILE') {
            const mount = path.join(preparation.workspacePath, 'causetrail-trusted-validator')
            mkdirSync(path.join(mount, 'trusted'), { recursive: true })
            script = path.join(mount, 'generic-compile.mjs')
            assert.equal(sha(assets.compileRunner), assets.contract.files.find(file => file.path === 'generic-compile.mjs')?.sha256)
            assert.equal(sha(compiler), assets.contract.files.find(file => file.path === 'trusted/ttl-compiler.mjs')?.sha256)
            writeFileSync(script, assets.compileRunner, { flag: 'wx' })
            writeFileSync(path.join(mount, 'trusted/ttl-compiler.mjs'), compiler, { flag: 'wx' })
          } else {
            const body = readFileSync(path.join(preparation.workspacePath, 'validator-candidate-input.json'), 'utf8')
            assert.ok(JSON.parse(body).cases.every((item: object) => !Object.hasOwn(item, 'expected')))
          }
          const child = spawnSync(process.execPath, ['--import', new URL('./coding-v2-network-guard.mjs', import.meta.url).href, script],
            { cwd: preparation.workspacePath, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
              timeout: 12000, maxBuffer: 262144, windowsHide: true })
          assert.equal(child.error, undefined)
          phaseLogs.push({ role, exit: child.status, stdout: child.stdout, stderr: child.stderr })
          const result = { backend: 'docker', containerId: ready.containerId, workspacePath: ready.workspacePath,
            exitCode: child.status, stdout: child.stdout, stderr: child.stderr, stdoutBytes: Buffer.byteLength(child.stdout),
            stderrBytes: Buffer.byteLength(child.stderr), stdoutTruncated: false, stderrTruncated: false, timedOut: false,
            durationMs: 1, cleanupStatus: 'success', sandbox: { profile: 'causetrail-linux-docker-candidate-v1',
              taskId: input.taskId, runId: input.runId, imageId, configurationDigest: 'f'.repeat(64),
              proof: 'OFFLINE_DOCKER_PROTOCOL', formalAcceptance: 'NOT_VERIFIED' } }
          emit({ kind: 'RESULT', result: { ...result, windowsLinuxBridge: {
            protocol: WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, scope: 'TEST_ONLY', proof: 'OFFLINE_BRIDGE_PROTOCOL',
            physicalTransport: 'INJECTED_TEST_ONLY', requestDigest: ready.requestDigest, deploymentDigest: input.deploymentDigest,
            taskId: input.taskId, runId: input.runId, imageId, resultDigest: sha256Canonical(result), readyDigest: sha256Canonical(ready),
            configurationDigest: result.sandbox.configurationDigest, privateWorkspace: ready.workspacePath,
            workspaceCleanup: 'REMOVED', containerCleanup: 'success', executionBindingDigest: sha256Canonical(input.executionBinding),
            formalAcceptance: 'NOT_VERIFIED', liveEnabled: false } } })
          settle({ exitCode: 0 })
        } }
    } })
}

for (const [index, fail] of [[0, false], [1, false], [1, true]] as const) test(
  `Run Input → Responses → Candidate → Host → Validator → Coordinator (${examples[index].label}, ${fail ? 'reject' : 'pass'})`, async t => {
    const example = examples[index]
    const project: GenericTSProject = { protocol: 'causetrail-generic-ts-validator-v1', entry: example.entry,
      exportName: example.exportName, cases: example.cases.map(item => ({ ...item, args: [...item.args] })) }
    const initialFiles = Object.fromEntries(Object.keys(example.files).map(file => [file, 'export function pending(): number { return 0; }']))
    const p23 = index === 1
    const f = runInputFixture({ project, initialFiles, compiler, objective: 'Implement the ' + example.label, executorCompatibility: p23 })
    if (p23) {
      const total = CURRENT_USER_TOKEN_LIMITS.warnOnRequestOverrun
      f.plan.limits.tokens = total
      f.manifest.tokenBudget = total
      f.grant.limits.maxRunTokens = total
      f.freeze()
      assert.throws(() => f.load(), /USER_RUN_INPUT_EXECUTOR_RESPONSE_CONTRACT_MISMATCH/)
      Object.assign(f.grant.limits, { usageOverrunPolicy: 'WARN_AND_CONTINUE' })
      Object.assign(f.grant.roles.EXECUTOR, { responseContract: CODEX2API_EXECUTOR_RESPONSE_CONTRACT })
      f.freeze()
    }
    const input = f.load(); t.after(input.close)
    const { task, runRoot, runner, assets } = input
    for (const file of trialWriteSteps(task)) f.put(path.join(path.dirname(task.runnerPath), file.path), file.initial)
    f.put(task.runnerPath, runner)
    f.save(path.join(runRoot, 'task.json'), task)
    f.save(path.join(runRoot, 'freeze.json'), { taskDigest: sha256Canonical(task), sourceSha256: candidateContentSha('', initialFiles), runnerSha256: task.runnerSha256 })
    assert.equal((await inspectFrozenTrial(runRoot)).filesVerified, Object.keys(initialFiles).length + 1)
    const modelCalls: TrialRole[] = []
    const budgetEvents: TokenBudgetEvent[] = []
    const files: Record<string, string> = { ...example.files }
    if (fail) files['src/state.ts'] = "export function state(n: number): string { return 'PASS'; }"
    const transport = (role: TrialRole): typeof fetch => async (_url, options) => {
      modelCalls.push(role)
      const body = JSON.parse(String(options?.body))
      assert.equal(String(_url), CONFIRMED_TRIAL_PROVIDERS[role].allowedEndpoint)
      assert.equal(body.model, TRIAL_MODELS[role])
      assert.equal(body.max_output_tokens, 4096)
      assert.equal(body.stream, false)
      assert.equal(body.tools.length, 0)
      const message = body.input.find((row: { role: string }) => row.role === 'user')
      const request = JSON.parse(typeof message.content === 'string' ? message.content : message.content[0].text)
      assert.ok(!JSON.stringify(body).includes('"expected":'))
      const write = trialWriteSteps(task), ids = [...write.map(file => file.id), 'B']
      const answer = role === 'EXECUTOR' ? { files } : { binding: request.binding,
        plan: { schemaVersion: '1.0', planId: 'offline-plan', objective: request.task.objective,
          assumptions: [], constraints: request.task.requiredConstraints, successCriteria: request.task.acceptanceBaseline,
          createdAt: new Date().toISOString(), revision: 1, steps: ids.map((id, i) => ({ id, title: id,
            description: 'Fixed project operation', dependsOn: i ? [ids[i - 1]] : [],
            allowedTools: [id === 'B' ? 'run_command' : 'write_file'], expectedInputs: [], expectedOutputs: [],
            successCriteria: [{ id: 'criterion-' + id, type: 'custom_evaluator', target: id === 'B' ? 'coding:test-passed' : 'coding:file-changed' }],
            maxAttempts: 1, optional: false })) },
        stepResources: ids.map((id, i) => ({ stepId: id, resourceIds: id === 'B'
          ? [...write.map(file => file.resourceId), 'file:tests'] : [write[i].resourceId] })) }
      const gatewayExecutor = p23 && role === 'EXECUTOR'
      return new Response(JSON.stringify({ id: 'resp-offline-' + role,
        model: gatewayExecutor ? CODEX2API_EXECUTOR_RESPONSE_CONTRACT.observedAlias : TRIAL_MODELS[role], status: 'completed',
        output: [...(gatewayExecutor ? [{ type: 'reasoning', summary: [] }] : []),
          { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
        usage: p23 && role === 'SUPERVISOR'
          ? { input_tokens: 2400, output_tokens: 4790, total_tokens: 7190, output_tokens_details: { reasoning_tokens: 2939 } }
          : gatewayExecutor ? { input_tokens: 1462, input_tokens_details: { cached_tokens: 0 }, output_tokens: 438,
            output_tokens_details: { reasoning_tokens: 290 }, total_tokens: 1900 }
            : { input_tokens: 100, output_tokens: 200, total_tokens: 300 } }))
    }
    const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
      transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
      readCredential: () => 'placeholder-p1-test-only', claimRequest: () => {},
      ...(p23 ? { liveTask: task, boundedConsent: createTestOnlyBoundedTrialConsent(task, input.grant),
        observeBudget: (event: unknown) => budgetEvents.push(event as TokenBudgetEvent) } : {}) })
    t.after(() => providers.dispose())
    const budget = providers.runBudget
    if (budget) budget.setResumePoint(await readTrialResumePoint(task, f.spec.installationDigest, {
      attemptId: input.grant.attempts.A, stage: 'SUPERVISOR_PLAN', candidateSha256: null, checkpoint: null, validatorSourceSha256: null,
    }))
    const planning = await createTrialPlanning(task, providers)
    const proposal = await planning.service.createPlan(planning.baseline)
    assert.ok(proposal.ok, JSON.stringify(proposal))
    const candidate = await generateTrialCandidate(task, proposal, {
      ...providers, recordCandidate(step, boundTask, boundPlan, content, revision) {
        assert.ok(typeof content !== 'string' && content.files)
        assert.throws(() => providers.recordCandidate(step, boundTask, boundPlan, {
          files: { ...content.files, [project.entry]: 'same path, wrong content' },
        }, revision), /CANDIDATE_PROVIDER_RESPONSE_REQUIRED/)
        return providers.recordCandidate(step, boundTask, boundPlan, content, revision)
      },
    })
    assert.deepEqual(modelCalls, ['SUPERVISOR', 'EXECUTOR'])
    if (budget) inspectAutomaticBudget(input.manifest.automationPolicy, budget.snapshot())
    assert.ok(Object.isFrozen(candidate.files))
    const review = createTrialCandidateReview(task, proposal, candidate)
    await review.approveAndCommit({ reviewDigest: review.reviewDigest, decision: 'APPROVE', reviewedBy: 'offline' }, async approved => {
      assert.throws(() => { (approved.files as Record<string, string>)[project.entry] = 'mutated' }, TypeError)
      assert.equal(approved.sha256, candidate.sha256)
    })
    const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const authority = createApprovedCandidateAuthority({ task, proposal, providers, kind: 'TEST_ONLY',
      budget: trialCodingBudget(task), command: TRIAL_TEST_COMMAND })
    const preview = authority.preview(candidate)
    const approval = authority.review(candidate, { decision: 'APPROVE', reviewedBy: 'offline', reviewDigest: preview.reviewDigest })!
    const admission = prepareDockerJointControllerAdmission({ task, candidate, planDigest: candidate.planDigest,
      planRevision: proposal.plan.revision, approvalId: approval.approvalId, reviewerKeyId: 'test', reviewerPublicKeySpki: key,
      nodeOptions, preloadSha256: sha('test-preload'), installationDigest: f.spec.installationDigest,
      runGrantDigest: sha256Canonical(f.plan), workerDeploymentDigest: sha256Canonical(f.worker),
      imageId: f.worker.accessContract.imageId, testManifestDigest: assets.testManifestDigest })
    assert.equal(admission.request.formal?.snapshotSha256, sha256Canonical({ ...files, 'check.mjs': runner }))
    assert.equal(admission.request.scope.budget.maxMutations, Object.keys(files).length)
    assert.throws(() => prepareDockerJointControllerAdmission({ task, candidate: { ...candidate, files: undefined },
      planDigest: candidate.planDigest, planRevision: 1, approvalId: approval.approvalId, reviewerKeyId: 'test', reviewerPublicKeySpki: key,
      nodeOptions, preloadSha256: sha('test-preload'), installationDigest: f.spec.installationDigest,
      runGrantDigest: sha256Canonical(f.plan), workerDeploymentDigest: sha256Canonical(f.worker),
      imageId: f.worker.accessContract.imageId, testManifestDigest: assets.testManifestDigest }), /TRIAL_CANDIDATE_SCHEMA/)
    const logs: { role: string; exit: number | null; stdout: string; stderr: string }[] = []
    const validator = createDockerJointValidatorExecution({ mode: 'OFFLINE_PROTOCOL', taskId: task.taskId, runId: task.runId,
      candidateRoot: path.dirname(task.runnerPath), candidatePath: task.sourcePath, candidateSha256: candidate.sha256,
      installationDigest: f.spec.installationDigest, runGrantDigest: sha256Canonical(f.plan), admissionRequestDigest: admission.request.digest,
      imageId: f.worker.accessContract.imageId, runtimeSha256: f.worker.nodeSha256, containerProgram: '/usr/local/bin/node', assets,
      createExecutor: prepared => mockedDockerBoundary(prepared, assets, f.worker, logs) })
    const events: string[] = []
    const session = await prepareTrialCodingSession({ task, proposal, planning, providers, nodeOptions: nodeOptions,
      approvalExpiresAt: new Date(Date.now() + 60000).toISOString(), emit: event => events.push(event.kind), offlineIndependentValidator: validator })
    const result = await session.apply(authority, approval, candidate)
    if (budget) {
      budget.finish(result.status === 'TASK_COMPLETED')
      const journal = budgetEvents.map(event => JSON.stringify(event)).join('\n') + '\n'
      f.put(path.join(runRoot, 'offline-budget.jsonl'), journal)
      const { state } = inspectTokenBudgetJournal(journal, task.taskId, task.runId)
      assert.equal(state.status, fail ? 'FAILED' : 'COMPLETED')
      assert.equal(state.firstError?.code, fail ? 'GENERIC_TS_BEHAVIOR_REJECTED' : undefined)
      assert.equal(state.acceptance.sourceSha256, candidate.sha256)
      assert.equal(state.requests[0].usage?.reasoningTokens, 2939)
      assert.equal(state.requests[1].usage?.reasoningTokens, 290)
      assert.equal(state.requests[1].responseModel?.observedModel, 'deepseek-v4-pro')
      assert.equal(state.requests[1].responseModel?.upstreamIdentity, 'NOT_VERIFIED')
      assert.equal(budget.snapshot().actualTokens, 9090)
      assert.equal(budgetEvents.filter(event => event.kind === 'MODEL_USAGE_OVERRUN_WARNING').length, 1)
      const reviewRoot = process.env.CAUSETRAIL_P2_HANDOFF_TEST_ROOT
      if (reviewRoot && !fail) {
        const readback = await import(pathToFileURL(path.join(reviewRoot, 'Run-Readback.mjs')).href)
        const inspected = readback.verifyBudgetJournal(Buffer.from(journal), {
          taskId: task.taskId, runId: task.runId, tokenGrantDigest: sha256Canonical(input.grant), accountingMode: undefined,
        })
        assert.equal(readback.assertCompletedAccounting(budget.snapshot(), inspected, input.grant.limits, undefined).length, 2)
        assert.equal(readback.assertExecutorResponseBinding(state.requests, inspected, input.grant.roles.EXECUTOR, preview.provenance)[0].observedModel,
          'deepseek-v4-pro')
        assert.throws(() => readback.assertExecutorResponseBinding(state.requests, { ...inspected, dispatches: new Map() },
          input.grant.roles.EXECUTOR, preview.provenance), /OWNER_E2E_EXECUTOR_RESPONSE_BINDING_REJECTED/)
        assert.throws(() => readback.assertExecutorResponseBinding(state.requests, inspected, input.grant.roles.EXECUTOR,
          { ...preview.provenance, responseId: 'resp-unrelated' }), /OWNER_E2E_EXECUTOR_CANDIDATE_BINDING_REJECTED/)
        assert.throws(() => readback.assertCompletedAccounting(budget.snapshot(), { ...inspected, overrunWarnings: new Map() },
          input.grant.limits, undefined), /OWNER_BUDGET_WARNING_REJECTED/)
      }
    }
    for (const [file, content] of Object.entries(files)) assert.equal(readFileSync(path.join(path.dirname(task.runnerPath), file), 'utf8'), content)
    f.save(path.join(runRoot, 'offline-test-evidence.json'), { result, logs, modelCalls, admission: admission.request, events })
    assert.deepEqual(logs.map(log => [log.role, log.exit]), [['VALIDATOR_COMPILE', 0], ['VALIDATOR_CANDIDATE', 0]],
      JSON.stringify(logs.map(log => ({ role: log.role, exit: log.exit, stderr: log.stderr }))))
    assert.equal(result.status, fail ? 'NOT_COMPLETED' : 'TASK_COMPLETED', JSON.stringify({ result, logs }))
    assert.ok('approval' in result && result.approval, 'Final independent validation must return a decision')
    assert.equal(result.approval.validation.acceptance, fail ? 'VALIDATOR_REJECTED' : 'VALIDATOR_ACCEPTED')
    assert.equal(result.approval.checkpoint === 'CHECKPOINT_APPROVED', !fail)
    assert.equal(result.coordinatorStatus === 'completed', !fail)
    if (!fail) {
      assert.equal(result.approval.validation.trustedTestExecution?.candidateSha256, candidate.sha256)
      assert.equal(result.approval.validation.trustedTestExecution?.testDefinitionDigest, assets.testManifestDigest)
    }
    t.diagnostic(JSON.stringify({ project: example.label, taskId: task.taskId, runId: task.runId, modelCalls,
      steps: proposal.plan.steps.map(step => step.id), candidateSha256: candidate.sha256, admissionDigest: admission.request.digest,
      testManifestDigest: assets.testManifestDigest, status: result.status, checkpoint: result.approval.checkpoint,
      validator: result.approval.validation.acceptance, coordinator: result.coordinatorStatus, phases: logs.map(item =>
        ({ role: item.role, exit: item.exit, stdoutSha256: sha(item.stdout) })), evidenceRoot: runRoot }))
  })

test('project paths reject case aliases, path aliases and collision with trusted assets', () => {
  for (const [paths, assets] of [
    [['src/a.ts', 'src/A.ts'], []], [['src//a.ts'], []], [['src/../a.ts'], []], [['src/COM1.ts'], []],
    [['src/a.ts'], ['src']], [['Check.mjs'], ['check.mjs']],
  ]) assert.throws(() => validateTrialProjectPaths(paths, assets))
})

test('QUERY reads persisted Controller and Attempt evidence by exact identity', async t => {
  const f = runInputFixture(), saved = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = f.localAppData
  t.after(() => { if (saved === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = saved })
  const { runId, taskId } = f.task, attemptId = 'test-only-observed'
  const taskRoot = path.join(f.dataRoot, 'runs', runId)
  f.save(path.join(taskRoot, 'task.json'), f.task)
  f.save(path.join(taskRoot, 'controller-result.json'), { result: { status: 'TASK_COMPLETED' } })
  f.save(path.join(f.dataRoot, 'config', 'execution-attempts', runId, attemptId + '.json'),
    { schema: 'causetrail.current-user.execution-attempt.v1', taskId, runId, attemptId })
  const observed = await queryUserTask(taskId, runId, attemptId)
  assert.equal(observed?.controllerStatus, 'TASK_COMPLETED')
  assert.equal(observed?.controllerEvidence, path.join(taskRoot, 'controller-result.json'))
  assert.equal((await queryUserTask(taskId, runId, 'other'))?.status, 'NOT_FOUND')
})
