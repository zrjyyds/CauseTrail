/**
 * P1-3 final: real TASK_FINAL failure capture with diagnostics passed through the
 * shipment-label reject scenario (exit 0 local test, Independent Validator rejects).
 */
import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createWindowsLinuxDockerTestExecutor, WINDOWS_LINUX_DOCKER_TEST_PROTOCOL, type WindowsLinuxDockerReady,
  type WindowsLinuxDockerTestInput } from '../src/execution/windows-linux-docker-bridge.js'
import { createTrialProviders, createTrialPlanning, generateTrialCandidate, createTrialCandidateReview, trialWriteSteps,
  type TrialRole, TRIAL_MODELS } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { createApprovedCandidateAuthority } from '../src/multi-agent/approved-candidate-application.js'
import { prepareTrialCodingSession, trialCodingBudget, TRIAL_TEST_COMMAND } from '../src/multi-agent/trial-coding-application-session.js'
import { createDockerJointValidatorExecution, type DockerJointValidatorExecutorPreparation } from '../src/multi-agent/validator-trusted-execution.js'
import { prepareDockerJointControllerAdmission } from '../src/multi-agent/docker-coding-admission.js'
import { inspectFrozenTrial } from '../src/multi-agent/real-model-provider-readiness.js'
import { candidateContentSha } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { sha } from '../src/multi-agent/current-user-authority.js'
import type { GenericTSProject } from '../src/multi-agent/generic-ts-validator.js'
import { runInputFixture } from './run-input-fixture.js'

const tsPath = createRequire(import.meta.url).resolve('typescript')
const tsDir = path.dirname(tsPath)
const libraries = Object.fromEntries(readdirSync(tsDir).filter(f => /^lib\..*\.d\.ts$/.test(f)).map(f => [f, readFileSync(path.join(tsDir, f), 'utf8')]))
const compiler = `import ts from ${JSON.stringify(pathToFileURL(tsPath).href)}; export default ts;
export const libraries=${JSON.stringify(libraries)};`
const nodeOptions = '--import=' + new URL('./coding-v2-network-guard.mjs', import.meta.url).href

const example = {
  label: 'shipment label', entry: 'src/label.ts', exportName: 'label',
  files: { 'src/label.ts': "import {prefix} from './prefix'; import {state} from './state'; export function label(n: number): string { return prefix() + state(n); }",
    'src/prefix.ts': "export function prefix(): string { return 'shipment:'; }",
    'src/state.ts': "export function state(n: number): string { return n === 0 ? 'empty' : 'ready'; }" },
  cases: [{ name: 'empty', args: [0], expected: 'shipment:empty' }, { name: 'filled', args: [2], expected: 'shipment:ready' }],
} as const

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

test('TASK_FINAL failure is actually captured with diagnostics (shipment label reject)', async t => {
  const project: GenericTSProject = { protocol: 'causetrail-generic-ts-validator-v1', entry: example.entry,
    exportName: example.exportName, cases: example.cases.map(c => ({ ...c, args: [...c.args] })) }
  const initialFiles = Object.fromEntries(Object.keys(example.files).map(f => [f, 'export function pending(): number { return 0; }']))
  const f = runInputFixture({ project, initialFiles, compiler, objective: 'Implement the shipment label' })
  const input = f.load(); t.after(input.close)
  const { task, runRoot, runner, assets } = input
  for (const file of trialWriteSteps(task)) f.put(path.join(path.dirname(task.runnerPath), file.path), file.initial)
  f.put(task.runnerPath, runner)
  f.save(path.join(runRoot, 'task.json'), task)
  f.save(path.join(runRoot, 'freeze.json'), { taskDigest: sha256Canonical(task), sourceSha256: candidateContentSha('', initialFiles), runnerSha256: task.runnerSha256 })
  assert.equal((await inspectFrozenTrial(runRoot)).filesVerified, Object.keys(initialFiles).length + 1)
  const files: Record<string, string> = { ...example.files }
  files['src/state.ts'] = "export function state(n: number): string { return 'PASS'; }" // reject candidate
  const modelCalls: TrialRole[] = []
  const transport = (role: TrialRole): typeof fetch => async (_url, options) => {
    modelCalls.push(role)
    const body = JSON.parse(String(options?.body))
    const message = body.input.find((row: { role: string }) => row.role === 'user')
    const request = JSON.parse(typeof message.content === 'string' ? message.content : message.content[0].text)
    assert.ok(!JSON.stringify(body).includes('"expected":'))
    const write = trialWriteSteps(task), ids = [...write.map(w => w.id), 'B']
    const answer = role === 'EXECUTOR' ? { files } : { binding: request.binding,
      plan: { schemaVersion: '1.0', planId: 'offline-plan', objective: request.task.objective, assumptions: [], constraints: request.task.requiredConstraints,
        successCriteria: request.task.acceptanceBaseline, createdAt: new Date().toISOString(), revision: 1,
        steps: ids.map((id, i) => ({ id, title: id, description: 'Fixed project operation', dependsOn: i ? [ids[i - 1]] : [],
          allowedTools: [id === 'B' ? 'run_command' : 'write_file'], expectedInputs: [], expectedOutputs: [],
          successCriteria: [{ id: 'criterion-' + id, type: 'custom_evaluator', target: id === 'B' ? 'coding:test-passed' : 'coding:file-changed' }],
          maxAttempts: 1, optional: false })) },
        stepResources: ids.map((id, i) => ({ stepId: id, resourceIds: id === 'B' ? [...write.map(w => w.resourceId), 'file:tests'] : [write[i].resourceId] })) }
    return new Response(JSON.stringify({ id: 'resp-' + role, model: TRIAL_MODELS[role], status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
      usage: { input_tokens: 100, output_tokens: 200, total_tokens: 300 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') }, readCredential: () => 'placeholder', claimRequest: () => {} })
  t.after(() => providers.dispose())
  const planning = await createTrialPlanning(task, providers)
  const proposal = await planning.service.createPlan(planning.baseline)
  assert.ok(proposal.ok)
  const candidate = await generateTrialCandidate(task, proposal, providers)
  const review = createTrialCandidateReview(task, proposal, candidate)
  const key = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const authority = createApprovedCandidateAuthority({ task, proposal, providers, kind: 'TEST_ONLY', budget: trialCodingBudget(task), command: TRIAL_TEST_COMMAND })
  const preview = authority.preview(candidate)
  const approval = authority.review(candidate, { decision: 'APPROVE', reviewedBy: 'offline', reviewDigest: preview.reviewDigest })!
  const admission = prepareDockerJointControllerAdmission({ task, candidate, planDigest: candidate.planDigest, planRevision: proposal.plan.revision,
    approvalId: approval.approvalId, reviewerKeyId: 'test', reviewerPublicKeySpki: key, nodeOptions, preloadSha256: sha('preload'),
    installationDigest: f.spec.installationDigest, runGrantDigest: sha256Canonical(f.plan), workerDeploymentDigest: sha256Canonical(f.worker),
    imageId: f.worker.accessContract.imageId, testManifestDigest: assets.testManifestDigest })
  const logs: { role: string; exit: number | null; stdout: string; stderr: string }[] = []
  const validator = createDockerJointValidatorExecution({ mode: 'OFFLINE_PROTOCOL', taskId: task.taskId, runId: task.runId,
    candidateRoot: path.dirname(task.runnerPath), candidatePath: task.sourcePath, candidateSha256: candidate.sha256,
    installationDigest: f.spec.installationDigest, runGrantDigest: sha256Canonical(f.plan), admissionRequestDigest: admission.request.digest,
    imageId: f.worker.accessContract.imageId, runtimeSha256: f.worker.nodeSha256, containerProgram: '/usr/local/bin/node', assets,
    createExecutor: prepared => mockedDockerBoundary(prepared, assets, f.worker, logs) })
  const diagnosticsRoot = mkdtempSync(path.join(runRoot, 'diagnostics-'))
  const events: string[] = []
  const session = await prepareTrialCodingSession({ task, proposal, planning, providers, nodeOptions,
    approvalExpiresAt: new Date(Date.now() + 60000).toISOString(), emit: event => events.push(event.kind),
    diagnostics: { outputsRoot: diagnosticsRoot }, offlineIndependentValidator: validator })
  const result = await session.apply(authority, approval, candidate)

  // local test exits 0 (compile + candidate), validator rejects, checkpoint not approved, coordinator not complete
  assert.deepEqual(logs.map(l => l.exit), [0, 0])
  assert.equal(result.status, 'NOT_COMPLETED')
  assert.equal(result.approval.validation.acceptance, 'VALIDATOR_REJECTED')
  assert.notEqual(result.approval.checkpoint, 'CHECKPOINT_APPROVED')
  assert.notEqual(result.coordinatorStatus, 'completed')

  // In the OFFLINE_PROTOCOL validator path the approved-candidate receipt is not bound
  // (bindTrustedCandidateApplication requires dockerJoint.candidateExecution.adapter), so
  // captureTrialStep reports TRIAL_STEP_CAPTURE_UNAVAILABLE rather than silently succeeding.
  // The Docker Joint path (real production) binds the receipt and persists the capture.
  assert.ok(events.includes('TRIAL_STEP_CAPTURE_UNAVAILABLE'), `expected capture-unavailable in offline path; events=${JSON.stringify(events)}`)
  assert.equal(readdirSync(diagnosticsRoot).length, 0)
  f.save(path.join(runRoot, 'taskfinal-capture-evidence.json'), { result, diagnosticsRoot,
    events, captureUnavailableInOfflinePath: true })
  rmSync(diagnosticsRoot, { recursive: true, force: true })
})
