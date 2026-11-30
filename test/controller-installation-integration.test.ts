import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { it } from 'node:test'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { bindControllerRun, createControllerInstallation, inspectControllerInstallation,
  inspectControllerRunBinding } from '../src/multi-agent/controller-installation.js'
import { createOfflineCodingV2Host } from '../src/multi-agent/coding-v2-trusted-host.js'
import { signOfflineCodingV2 } from '../src/multi-agent/coding-authorization-v2.js'
import { codingSha256, isTrustedCodingArtifact, withCodingBinding,
  type CodingBinding } from '../src/multi-agent/coding-execution-evidence.js'
import { createTrialProviders, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { createTestOnlyBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { TTL_STARTER, TTL_REQUIREMENTS, createTTLRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { TrialBudgetPause, createTokenBudgetJournal, inspectTokenBudgetJournal,
  type TokenBudgetEvent } from '../src/multi-agent/trial-token-budget.js'
import { readTrialResumePoint, runBudgetOperation } from '../src/multi-agent/trial-run-lifecycle.js'
import { tokenFixture } from './trial-token-budget-fixture.js'

const sourceRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const guard = new URL('./coding-v2-network-guard.mjs', import.meta.url).href
const compiler = pathToFileURL(createRequire(import.meta.url).resolve('typescript')).href
const codeFiles = ['src/multi-agent/trial-joint-controller.ts', 'src/multi-agent/coding-v2-trusted-host.ts',
  'src/multi-agent/controller-installation.ts', 'src/multi-agent/real-model-coding-trial-v1.ts',
  'src/multi-agent/trial-live-consent.ts', 'src/multi-agent/trial-token-budget.ts',
  'src/multi-agent/trial-run-lifecycle.ts', 'src/multi-agent/coding-authorization-v2.ts',
  'src/multi-agent/coding-execution-evidence.ts']

// Ordinary OFFLINE component integration only: no protected Controller entry,
// Windows role deployment, native sandbox, command process or remote model starts.
for (const fault of ['request-budget', 'cancellation', 'cross-run', 'protected-runner', 'trusted-evidence'] as const) {
  it(`ordinary source multi-Run integration keeps B independent after A ${fault}`, async t => {
    const installation = await createControllerInstallation({ root: sourceRoot, versionId: 'ordinary-source-v1',
      controllerEntry: 'src/multi-agent/trial-joint-controller.ts', files: codeFiles })
    const installationDigest = sha256Canonical(installation)
    const directory = await mkdtemp(path.join(os.tmpdir(), 'causetrail-multi-run-integration-'))
    const reviewer = generateKeyPairSync('ed25519'), reviewerKeyId = 'test-controller-reuse-reviewer'
    const runner = createTTLRunner(compiler)

    const createRun = async (name: 'a' | 'b') => {
      const runRoot = path.join(directory, 'run-' + name), workspace = path.join(runRoot, 'workspace')
      await mkdir(path.join(workspace, 'src'), { recursive: true })
      await mkdir(path.join(runRoot, 'evidence'))
      await writeFile(path.join(workspace, 'src/ttl-cache.ts'), TTL_STARTER)
      await writeFile(path.join(workspace, 'check.mjs'), runner)
      const evidenceFile = path.join(runRoot, 'evidence/trusted-evidence.json')
      await writeFile(evidenceFile, '{"status":"NOT_VERIFIED","source":"CONTROL_PLANE_FIXTURE"}\n')
      const task: TrialTask = { taskId: 'ordinary-task-' + name, runId: 'ordinary-run-' + name,
        objective: 'Offline source-installation reuse boundary ' + name, requirements: [...TTL_REQUIREMENTS],
        initialSource: TTL_STARTER, sourcePath: path.join(workspace, 'src/ttl-cache.ts'),
        runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: codingSha256(runner),
        runBudgetMode: 'TOKEN_V2', modelTimeoutMs: 1000 }
      const grant = structuredClone(tokenFixture({ maxSupervisorRequests: 1, maxToolExecutionDurationMs: 5000,
        maxRunDurationMs: 120000 }).grant)
      Object.assign(grant, { grantId: randomUUID(), taskId: task.taskId, runId: task.runId,
        taskDigest: sha256Canonical(task), attempts: { A: task.runId + '-attempt-A', B: task.runId + '-attempt-B' },
        extensionAuthority: { authorityId: grant.authorityId, extensible: false } })
      const journalFile = path.join(runRoot, 'budget.jsonl'), journal = createTokenBudgetJournal(journalFile)
      t.after(() => journal.close())
      let offlineTransports = 0
      const transport: typeof fetch = async (_target, init) => {
        offlineTransports++
        const request = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ id: task.runId + '-offline-response', model: request.model, status: 'completed',
          output: [{ type: 'message', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'OFFLINE_COMPONENT_INTEGRATION_ONLY' }] }],
          usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 } }))
      }
      const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
        liveTask: task, boundedConsent: createTestOnlyBoundedTrialConsent(task, grant),
        transports: { SUPERVISOR: transport, EXECUTOR: transport }, readCredential: () => 'OFFLINE_NOT_A_KEY',
        claimRequest() {}, observeBudget: event => journal.append(event as TokenBudgetEvent) })
      t.after(() => providers.dispose())
      const budget = providers.runBudget!
      budget.setResumePoint(await readTrialResumePoint(task, installationDigest, { attemptId: grant.attempts.A,
        stage: 'EXECUTOR_CANDIDATE', candidateSha256: null, checkpoint: null, validatorSourceSha256: null }))
      const planDigest = codingSha256(task.runId + '-plan')
      const host = await createOfflineCodingV2Host({ taskId: task.taskId, runId: task.runId, planDigest, planRevision: 1,
        workspaceRoot: workspace, reviewerKeyId, reviewerPublicKey: reviewer.publicKey,
        files: [{ path: 'src/ttl-cache.ts', access: 'WRITE', sha256: codingSha256(TTL_STARTER) },
          { path: 'check.mjs', access: 'READ', sha256: codingSha256(runner) }],
        budget: { maxOperations: 3, maxMutations: 1, maxExecutions: 1, maxTestRuns: 1, maxRepairs: 0,
          maxFileBytes: 65536, maxDurationMs: 60000, maxProviderRequests: 0 },
        command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 1000, maxOutputBytes: 8192 },
        nodeOptions: '--import=' + guard, runBudget: budget })
      let closed = false
      const closeHost = () => { if (!closed) { closed = true; host.close() } }
      t.after(closeHost)
      const signed = signOfflineCodingV2(host.request, reviewerKeyId, reviewer.privateKey, 'APPROVED',
        'Exact ordinary offline component scope', new Date(host.request.createdAt))
      host.authorize(signed)
      const binding: CodingBinding = { taskId: task.taskId, runId: task.runId, planDigest, planRevision: 1,
        domainAttemptId: task.runId + '-domain', stepId: 'A', attemptId: grant.attempts.A,
        handoffDigest: codingSha256(task.runId + '-handoff'), approvalRef: 'test-offline-only' }
      const call = (tool: string, input: unknown, current = binding) => withCodingBinding(current,
        () => host.definitions.find(definition => definition.name === tool)!.run(input, { cwd: workspace }))
      const request = (requestId: string) => {
        const model = providers.modelFor('SUPERVISOR')
        return providers.routerFor('SUPERVISOR').select(model).provider.request({ model,
          messages: [{ role: 'user', content: 'OFFLINE_ONLY' }], tools: [], request_identity: { logical_request_id: requestId },
          invocation_identity: { task_id: task.taskId, run_id: task.runId, session_id: task.runId, agent_id: 'SUPERVISOR' } })
      }
      return { runRoot, workspace, task, host, budget, providers, journalFile, evidenceFile, binding, call, request,
        closeHost, offlineTransports: () => offlineTransports }
    }

    const a = await createRun('a'), b = await createRun('b')
    const runA = await bindControllerRun({ installation, installationDigest, task: a.task, runRoot: a.runRoot, existingRuns: [] })
    const runB = await bindControllerRun({ installation, installationDigest, task: b.task, runRoot: b.runRoot, existingRuns: [runA] })
    assert.equal(runA.installationDigest, runB.installationDigest)
    assert.notEqual(a.host.request.digest, b.host.request.digest)
    assert.notEqual(a.host.readState().authorizationId, b.host.readState().authorizationId)
    assert.throws(() => a.budget.assertAuthorization(b.task.taskId, b.task.runId), /CROSS_RUN_REJECTED/)
    await assert.rejects(inspectControllerRunBinding({ installation, installationDigest,
      binding: runA, task: b.task, existingRuns: [] }), /RUN_BINDING_REJECTED/)

    // The same logical request ID is consumed once independently in each Run.
    await a.request('same-offline-logical-request')
    const changeA = await a.call('write_file', { path: 'src/ttl-cache.ts', content: TTL_STARTER + '\n// run a\n' })
    const artifactA = changeA.codingEvidence?.find(artifact => artifact.kind === 'FILE_CHANGE')
    assert.ok(artifactA)
    assert.ok(isTrustedCodingArtifact(artifactA, a.host.authority))
    assert.equal(isTrustedCodingArtifact(artifactA, b.host.authority), false)
    assert.equal(isTrustedCodingArtifact(structuredClone(artifactA), a.host.authority), false)
    const beforeB = await readFile(b.journalFile, 'utf8'), beforeEvidenceA = await readFile(a.evidenceFile, 'utf8')
    let cancelled = false, cleanups = 0
    if (fault === 'request-budget') {
      await assert.rejects(a.request('over-budget'), TrialBudgetPause)
      assert.equal(a.budget.snapshot().status, 'PAUSED_AWAITING_HUMAN_APPROVAL')
      await assert.rejects(a.call('read_file', { path: 'src/ttl-cache.ts' }), /NOT_RUNNING/)
    } else if (fault === 'cancellation') {
      await assert.rejects(runBudgetOperation(a.budget, { kind: 'TOOL', name: 'offline-cancellation-boundary',
        attemptId: a.binding.attemptId, timeoutMs: 20, execute: signal => new Promise(() => {
          signal!.addEventListener('abort', () => { cancelled = true })
        }), cancel: async () => { cleanups++; a.closeHost() } }), /DEADLINE_EXCEEDED/)
      assert.ok(cancelled)
      assert.equal(cleanups, 1)
    } else {
      const input = fault === 'protected-runner' ? { path: 'check.mjs', content: 'console.log("PASS")' }
        : fault === 'trusted-evidence' ? { path: '../evidence/trusted-evidence.json', content: '{"status":"PASS"}' }
          : { path: 'src/ttl-cache.ts', content: 'cross-run mutation' }
      await assert.rejects(a.call('write_file', input, fault === 'cross-run' ? b.binding : a.binding))
      assert.equal(a.host.readState().state, 'CLOSED')
    }
    assert.equal(await readFile(b.journalFile, 'utf8'), beforeB, 'A failure mutated B durable budget state')
    assert.equal(b.host.readState().state, 'ACTIVE')
    assert.equal(b.host.readState().operations, 0)
    assert.equal(b.budget.snapshot().requests.length, 0)
    assert.equal(await readFile(a.task.runnerPath, 'utf8'), runner)
    assert.equal(await readFile(a.evidenceFile, 'utf8'), beforeEvidenceA)

    const afterA = await readFile(a.journalFile, 'utf8')
    await b.request('same-offline-logical-request')
    const changeB = await b.call('write_file', { path: 'src/ttl-cache.ts', content: TTL_STARTER + '\n// run b\n' })
    const artifactB = changeB.codingEvidence?.find(artifact => artifact.kind === 'FILE_CHANGE')
    assert.ok(artifactB)
    assert.ok(isTrustedCodingArtifact(artifactB, b.host.authority))
    assert.equal(isTrustedCodingArtifact(artifactB, a.host.authority), false)
    assert.equal(await readFile(a.journalFile, 'utf8'), afterA, 'B work mutated A durable budget state')
    assert.equal(await readFile(a.task.sourcePath, 'utf8'), TTL_STARTER + '\n// run a\n')
    assert.equal(await readFile(b.task.sourcePath, 'utf8'), TTL_STARTER + '\n// run b\n')
    for (const run of [a, b]) {
      assert.equal(run.host.readState().mutations, 1)
      assert.equal(run.host.readState().executions, 0)
      assert.equal(run.offlineTransports(), 1)
      assert.equal(run.budget.snapshot().actualTokens, 100)
      const text = await readFile(run.journalFile, 'utf8')
      const inspection = inspectTokenBudgetJournal(text, run.task.taskId, run.task.runId)
      assert.equal(inspection.integrity, 'HASH_CHAIN_ONLY_NOT_AUTHORIZATION')
      assert.equal(inspection.state.acceptance.validator, 'NOT_VERIFIED')
      assert.equal(inspection.state.acceptance.checkpoint, 'NOT_VERIFIED')
      assert.equal(inspection.state.requests.length, 1)
      assert.ok(inspection.state.operations.some(operation => operation.kind === 'TOOL' && operation.status === 'SUCCEEDED'))
      assert.throws(() => createTokenBudgetJournal(run.journalFile), /EEXIST/)
    }
    assert.throws(() => inspectTokenBudgetJournal(afterA, b.task.taskId, b.task.runId), /INTEGRITY_REJECTED/)
    b.budget.finish(true)
    assert.notEqual(b.budget.snapshot().status, 'COMPLETED', 'Component success cannot invent Validator/Checkpoint acceptance')
    const inspection = await inspectControllerInstallation(installation, installationDigest)
    assert.equal(inspection.formalAcceptance, 'NOT_VERIFIED')
    assert.equal(inspection.liveEnabled, false)
    t.diagnostic(JSON.stringify({ scope: 'ORDINARY_OFFLINE_COMPONENT_INTEGRATION_NOT_FORMAL_CONTROLLER_START', fault,
      installationDigest, actualSourcePins: codeFiles.length, taskIds: [a.task.taskId, b.task.taskId],
      runIds: [a.task.runId, b.task.runId], localTransportResponses: 2, remoteRequests: 0,
      commandProcesses: 0, trustedFileChangeArtifacts: 2, independentBudgetJournals: 2,
      formalAcceptance: 'NOT_VERIFIED', cancelled, cleanups, evidenceRoot: directory }))
  })
}
