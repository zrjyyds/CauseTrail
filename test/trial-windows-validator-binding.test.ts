import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it, type TestContext } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTrialProviders, TRIAL_MODELS, TRIAL_LIMITS, type TrialRole, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { runTestOnlySameProcessTrial, runTestOnlyWindowsValidatorTrial, type TrialHumanPreview } from '../src/multi-agent/same-process-trial-launcher.js'
import type { TrialControlEvent } from '../src/multi-agent/trial-coding-application-session.js'
import { createTTLRunner, TTL_REQUIREMENTS, TTL_STARTER } from '../src/multi-agent/real-model-coding-trial-task.js'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import { inspectIndependentCodingSnapshotV1, type IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import type { TrialWindowsValidatorChannel, TrialWindowsValidatorLaunchRequest, TrialWindowsValidatorPreparation } from '../src/multi-agent/trial-windows-validator-gate.js'
import { runOfflineJointController, runLocalProcessJointController, runWindowsSupervisedTestOnlyJointController,
  runOfflineCurrentCandidatePreflight, runWindowsCurrentCandidateController } from '../src/multi-agent/trial-joint-controller.js'
import { prestart } from './t2-pre-processstart-fixture.js'
import { prepareNativeCandidateLaunch, type NativeCandidateDeployment, type NativeCandidateLaunchMessage } from '../src/multi-agent/trial-native-candidate.js'
import { TRIAL_CODING_BUDGET, TRIAL_TEST_COMMAND } from '../src/multi-agent/trial-coding-application-session.js'
import type { LocalProcessEvent } from '../src/multi-agent/trial-local-process.js'
import { createJointDeploymentManifest } from '../src/multi-agent/trial-joint-readiness.js'
import { offlineCandidateExecution } from './trusted-candidate-execution-fixture.js'
import { createSupervisedTrialTransport, type TrialWorkerIO, type TrialWorkerExit } from '../src/multi-agent/trial-worker-supervision.js'
import { assertNativeValidatorIdentity, assertNativeValidatorLaunch, JOINT_VALIDATOR_SID, NATIVE_VALIDATOR_FILES } from '../src/multi-agent/trial-native-validator.js'
import { createTestOnlyBoundedTrialConsent } from '../src/multi-agent/trial-live-consent.js'
import { offlineFeeGrant } from './trial-bounded-fee-fixture.js'

const sid = 'S-1-5-21-111-222-333-444'

for (const scenario of ['first candidate', 'second candidate', 'cross run', 'cross mode', 'wrong purpose', 'runner digest', 'input snapshot', 'expired authorization', 'bad signature',
  'changed evidence', 'repeated result', 'validator rejects', 'checkpoint rejects', 'checkpoint empty', 'checkpoint throws'] as const) {
  it(`formal production protocol OFFLINE: ${scenario}`, async test => {
    const candidate = scenario === 'second candidate' ? source.replace('private entries=', 'private entries = ') : source
    const app = await setup(test, candidate)
    let dispatch!: Parameters<TrialWorkerIO['serve']>[0], finish!: (exit: TrialWorkerExit) => void
    const exited = new Promise<TrialWorkerExit>(resolve => { finish = resolve })
    let snapshot: IndependentCodingSnapshot | undefined
    const io: TrialWorkerIO = {
      async serve(handler) { dispatch = handler; return { async close() {} } },
      async launch() {
        return { token: { pid: 42, sid, elevated: false }, exited,
          async start() {
            const packet = JSON.parse(await dispatch(JSON.stringify({ operation: 'REQUEST' }), sid))
            snapshot = packet.snapshot
            assert.equal(snapshot!.request.purpose, 'FORMAL_WINDOWS_JOINT_V1')
            assert.equal(snapshot!.request.formal!.candidateSha256, codingSha256(candidate))
            assert.equal(snapshot!.request.formal!.runId, app.task.runId)
            assert.equal(snapshot!.executionAttestation!.payload.evidenceDigest, sha256Canonical(snapshot!.artifacts))
            const altered = structuredClone(snapshot!)
            if (scenario === 'cross run') Object.assign(altered.executionAttestation!.payload.formal, { runId: 'another-run' })
            if (scenario === 'cross mode') Object.assign(altered.executionAttestation!.payload.formal, { executionMode: 'WINDOWS_NATIVE' })
            if (scenario === 'wrong purpose') Object.assign(altered.request, { purpose: 'OFFLINE_TEST_ONLY' })
            if (scenario === 'runner digest') Object.assign(altered.request.scope.command, { runnerSha256: 'c'.repeat(64) })
            if (scenario === 'input snapshot') Object.assign(altered.executionAttestation!.payload.formal, { snapshotSha256: 'd'.repeat(64) })
            if (scenario === 'expired authorization') Object.assign(altered.authorization.payload, { expiresAt: '2020-01-01T00:00:00.000Z' })
            if (scenario === 'bad signature') Object.assign(altered.executionAttestation!, { signature: 'A'.repeat(88) })
            if (scenario === 'changed evidence') Object.assign(altered.artifacts[0], { operationId: 'changed' })
            let validation: Awaited<ReturnType<typeof inspectIndependentCodingSnapshotV1>>
            try { validation = await inspectIndependentCodingSnapshotV1(altered) }
            catch (error) {
              assert.equal(scenario, 'wrong purpose')
              assert.match(String(error), /CODING_V2/)
              throw error
            }
            assert.equal(validation.mode, 'FORMAL_PROTOCOL_OFFLINE')
            const delivered = scenario === 'validator rejects' ? { ...validation, acceptance: 'VALIDATOR_REJECTED' } : validation
            const body = JSON.stringify({ operation: 'RESULT', binding: packet.binding, validation: delivered, tamperRejected: true })
            await dispatch(body, sid)
            if (scenario === 'repeated result') await assert.rejects(dispatch(body, sid))
            finish({ pid: 42, exitCode: 0, cause: 'NATURAL', terminated: true })
          }, async cleanup() { return { pid: 42, terminated: true, forced: false } } }
      }, observe() {},
    }
    const result = await runTestOnlySameProcessTrial({ ...app.options,
      formal: { executionMode: 'OFFLINE_PROTOCOL_TEST' },
      windowsValidatorPreparation: { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid,
        transport: createSupervisedTrialTransport(sid, io) },
      checkpointDecision: async phase => {
        if (phase === 'TASK_FINAL') {
          if (scenario === 'checkpoint throws') throw new Error('HUMAN_UNAVAILABLE')
          if (scenario === 'checkpoint empty') return undefined as never
          if (scenario === 'checkpoint rejects') return 'ESCALATE'
        }
        return 'APPROVE_CONTINUE'
      } })
    if (!['checkpoint empty', 'checkpoint throws'].includes(scenario)) assert.ok(snapshot, 'production Host must actually send the current evidence to the Worker: ' + result.reason)
    assert.equal(result.status, ['first candidate', 'second candidate'].includes(scenario) ? 'TASK_COMPLETED' : 'NOT_COMPLETED')
    assert.equal(app.sends.length, 2)
  })
}
const source = `export class TTLCache<K,V>{
 private entries=new Map<K,{value:V,expires:number}>();constructor(private clock:()=>number=Date.now){}
 set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
 has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
 get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
 delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
}`

async function setup(test: TestContext, candidateSource = source) {
  // Windows TEMP may use an 8.3 alias. Freeze the canonical fixture paths, as
  // production does, before testing the strict path boundary.
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'trial-windows-binding-'))), workspace = path.join(root, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  await mkdir(path.join(root, 'captures'))
  const runner = createTTLRunner(pathToFileURL(path.resolve('node_modules/typescript/lib/typescript.js')).href)
  const task: TrialTask = { taskId: `task-${path.basename(root)}`, runId: `run-${path.basename(root)}`,
    objective: 'Implement generic TTLCache', requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER,
    sourcePath: path.join(workspace, 'src/ttl-cache.ts'), runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: codingSha256(runner) }
  await writeFile(task.sourcePath, TTL_STARTER); await writeFile(task.runnerPath, runner)
  await writeFile(path.join(root, 'task.json'), JSON.stringify(task))
  await writeFile(path.join(root, 'freeze.json'), JSON.stringify({ taskDigest: sha256Canonical(task),
    sourceSha256: codingSha256(TTL_STARTER), runnerSha256: task.runnerSha256 }))
  const sends: TrialRole[] = []
  const transport = (role: TrialRole): typeof fetch => async (_target, init) => {
    sends.push(role)
    const body = JSON.parse(String(init?.body))
    const contract = role === 'SUPERVISOR' ? JSON.parse(body.input.find((item: { role: string }) => item.role === 'user').content) : undefined
    const plan = contract ? { schemaVersion: '1.0', planId: 'TEST_ONLY-joint-plan', objective: contract.task.objective,
      assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
      createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(stepId => ({ id: stepId, title: `TTL ${stepId}`,
        description: 'Controlled TEST_ONLY joint step', dependsOn: stepId === 'A' ? [] : ['A'], allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: [], expectedOutputs: [], maxAttempts: 1, optional: false,
        successCriteria: [{ id: `criterion-${stepId}`, type: 'custom_evaluator', target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) } : undefined
    const answer = role === 'EXECUTOR' ? { source: candidateSource } : { binding: contract.binding, plan,
      stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }
    return new Response(JSON.stringify({ id: `${role}-TEST_ONLY-joint`, model: TRIAL_MODELS[role], status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
      usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    boundedConsent: createTestOnlyBoundedTrialConsent(task, offlineFeeGrant(task)), liveTask: task, feePolicy: 'FORMAL_FINITE',
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
    readCredential: () => 'TEST_ONLY-fixture-credential-not-output', claimRequest: () => undefined })
  test.after(() => providers.dispose())
  const authorization = { kind: 'TEST_ONLY_TRIAL_AUTHORIZATION', taskDigest: sha256Canonical(task),
    configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS), models: TRIAL_MODELS, limits: TRIAL_LIMITS,
    riskAcceptance: 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST', confirmedBy: 'TEST_ONLY-controller',
    expiresAt: new Date(Date.now() + 3600000).toISOString() }
  const events: TrialControlEvent[] = []
  const reviewCandidate = async (preview: TrialHumanPreview) => ({ decision: 'APPROVE', reviewDigest: preview.reviewDigest,
    candidateSha256: preview.candidateSha256, confirmedBy: 'TEST_ONLY-controller' })
  const options = { root, authorization, providers, reviewCandidate, nodeOptions: `--import=${new URL('./coding-v2-network-guard.mjs', import.meta.url).href}`,
    candidateExecution: { mode: 'TEST_ONLY_ISOLATED' as const, adapter: offlineCandidateExecution(workspace).adapter },
    diagnostics: { outputsRoot: path.join(root, 'captures') }, observe: (event: TrialControlEvent) => events.push(event) }
  return { task, root, options, events, sends }
}

it('dynamic native production path: two approved Executor candidates reach exact Process.Start with no Token or execution receipt', async test => {
  const packets: { deployment: NativeCandidateDeployment; message: NativeCandidateLaunchMessage }[] = []
  for (const candidate of [source, source.replace('private entries=', 'private readonly entries=')]) {
    const app = await setup(test, candidate)
    await mkdir(path.join(app.root, 'code'))
    await writeFile(path.join(app.root, 'code/coding-v2-network-guard.mjs'), await readFile(new URL('./coding-v2-network-guard.mjs', import.meta.url)))
    const deployment: NativeCandidateDeployment = { executionMode: 'APPROVED_SESSION_TEST_ONLY', versionRoot: app.root,
      taskId: app.task.taskId, runId: app.task.runId, taskDigest: sha256Canonical(app.task), sourceFile: 'src/ttl-cache.ts',
      runnerSha256: app.task.runnerSha256, attempts: { A: `${app.task.runId}-attempt-A`, B: `${app.task.runId}-attempt-B` },
      command: TRIAL_TEST_COMMAND, budget: TRIAL_CODING_BUDGET, files: [] }
    let reached = false
    const result = await runOfflineCurrentCandidatePreflight({ trial: { ...app.options,
      nodeOptions: `--import=${pathToFileURL(path.join(app.root, 'code/coding-v2-network-guard.mjs')).href}` }, deployment, beforeProcessStart: async message => {
      assert.equal(message.dispatch.approvedCandidate?.candidateSha256, codingSha256(candidate))
      assert.equal(message.dispatch.approvedCandidate?.sourceFile, 'src/ttl-cache.ts')
      assert.equal(message.dispatch.binding.runId, app.task.runId)
      assert.equal(JSON.parse(message.dispatch.environment.MINICODE_CODING_FILES!)['src/ttl-cache.ts'], candidate)
      const currentApproval = message.dispatch.approvedCandidate
      for (const attack of ['candidate', 'runner', 'snapshot', 'scope', 'authorization'] as const) {
        const altered = { ...structuredClone(message) }
        if (attack === 'candidate' || attack === 'snapshot') {
          const files = JSON.parse(altered.dispatch.environment.MINICODE_CODING_FILES!)
          if (attack === 'candidate') files['src/ttl-cache.ts'] = 'UNAPPROVED_SOURCE'
          else delete files['check.mjs']
          altered.dispatch = { ...altered.dispatch, environment: { ...altered.dispatch.environment, MINICODE_CODING_FILES: canonicalJson(files) } }
        } else if (attack === 'runner') altered.dispatch = { ...altered.dispatch, args: ['--input-type=module', '--eval', 'UNAPPROVED_RUNNER'] }
        else if (attack === 'scope') altered.hostRequestCanonical = altered.hostRequestCanonical.replace('"maxExecutions":1', '"maxExecutions":2')
        else altered.dispatch = { ...altered.dispatch, approvedCandidate: { ...currentApproval!, authorizationId: 'FORGED_AUTHORIZATION' } }
        const { requestDigest: _digest, ...payload } = altered.dispatch
        const wire = { ...altered, dispatchCanonical: canonicalJson(payload), dispatch: { ...payload, requestDigest: sha256Canonical(payload) } }
        const rejected = prestart('valid', { message: wire, deployment, currentApproval })
        assert.equal(rejected.status, 1, attack + JSON.stringify(rejected.output))
        assert.notEqual(rejected.output.stage, 'CROSS_IDENTITY_PROCESS_START')
      }
      const checked = prestart('valid', { message, deployment })
      assert.equal(checked.status, 0, JSON.stringify(checked.output))
      assert.equal(checked.output.status, 'OFFLINE_STOP_AT_EXACT_PROCESS_START')
      assert.equal(checked.output.aclApplied, false)
      assert.equal(checked.output.nativeIdentity, 'NOT_VERIFIED')
      assert.equal(checked.output.pins.length, 3)
      console.log('DYNAMIC_NATIVE_PRESTART_PROOF', JSON.stringify({ mode: 'OFFLINE', taskId: app.task.taskId,
        runId: app.task.runId, attempts: deployment.attempts, sourceFile: deployment.sourceFile,
        candidateSha256: message.dispatch.approvedCandidate!.candidateSha256,
        snapshotSha256: message.dispatch.approvedCandidate!.snapshotSha256, runnerSha256: deployment.runnerSha256,
        approvalId: message.dispatch.approvedCandidate!.approvalId, dispatchDigest: message.dispatch.requestDigest,
        hostRequestDigest: message.dispatch.approvedCandidate!.hostRequestDigest,
        status: checked.output.status, stage: checked.output.stage, aclApplied: false,
        nativeIdentity: 'NOT_VERIFIED', executionReceipt: 'NOT_CREATED', candidateProcessStarted: false }))
      reached = true
      packets.push({ deployment, message })
      throw new Error('TRIAL_NATIVE_OFFLINE_PROCESS_START_DISABLED')
    } })
    assert.equal(reached, true, JSON.stringify(result))
    assert.equal(result.status, 'NOT_COMPLETED')
    assert.equal(app.events.some(event => event.kind === 'TASK_COMPLETED'), false)
    assert.equal('artifacts' in result, false)
  }
  assert.notEqual(packets[0]!.message.candidateSha256, packets[1]!.message.candidateSha256)
  assert.notEqual(packets[0]!.message.dispatch.approvedCandidate?.snapshotSha256, packets[1]!.message.dispatch.approvedCandidate?.snapshotSha256)
  assert.notEqual(packets[0]!.message.dispatch.binding.attemptId, packets[1]!.message.dispatch.binding.attemptId)
  assert.throws(() => prepareNativeCandidateLaunch(packets[0]!.deployment, packets[1]!.message.dispatch), /BINDING_REJECTED/)
})

it('dynamic native production path: undeployed native capability cannot fall back or request models', async test => {
  const app = await setup(test)
  const deployment: NativeCandidateDeployment = { executionMode: 'APPROVED_SESSION_TEST_ONLY', versionRoot: app.root,
    taskId: app.task.taskId, runId: app.task.runId, taskDigest: sha256Canonical(app.task), sourceFile: 'src/ttl-cache.ts', runnerSha256: app.task.runnerSha256,
    attempts: { A: `${app.task.runId}-attempt-A`, B: `${app.task.runId}-attempt-B` }, command: TRIAL_TEST_COMMAND, budget: TRIAL_CODING_BUDGET, files: [] }
  await assert.rejects(runWindowsCurrentCandidateController({ trial: app.options, deployment, deploymentDigest: sha256Canonical(deployment) }), /FIXED_CONTROLLER_REQUIRED/)
  assert.deepEqual(app.sends, [])
})

it('native assembly business OFFLINE: Controller preflight rejects undeployed runtime before Session and model', async test => {
  const app = await setup(test)
  const deployment = { root: 'C:\\Program Files\\MiniCodeJointController\\versions\\offline', taskId: app.task.taskId,
    runId: app.task.runId, attemptId: `${app.task.runId}-attempt-B`, taskDigest: sha256Canonical(app.task),
    assets: NATIVE_VALIDATOR_FILES.map(file => ({ file, bytes: 1, sha256: 'b'.repeat(64) })) }
  await assert.rejects(runWindowsSupervisedTestOnlyJointController({ trial: app.options,
    validator: { deployment, deploymentDigest: sha256Canonical(deployment) } }), /FIXED_CONTROLLER_REQUIRED/)
  assert.deepEqual(app.sends, [])
  await assert.rejects(readFile(path.join(app.root, 'SAME_PROCESS_LAUNCH_CLAIM')), { code: 'ENOENT' })
  await assert.rejects(runWindowsSupervisedTestOnlyJointController({ trial: app.options,
    validator: { deployment: { ...deployment, taskDigest: 'a'.repeat(64) }, deploymentDigest: sha256Canonical(deployment) } }), /CONTROLLER_TASK_REJECTED/)
})

it('native assembly business OFFLINE: forged native preparation rejected before model or candidate', async test => {
  const app = await setup(test)
  await assert.rejects(runTestOnlySameProcessTrial({ ...app.options, windowsValidatorPreparation: {
    mode: 'WINDOWS_SUPERVISED_TEST_ONLY', expectedSid: JOINT_VALIDATOR_SID, transport: async () => { throw new Error('MUST_NOT_CALL') },
  } }), /CAPABILITY_REQUIRED/)
  assert.deepEqual(app.sends, [])
  await assert.rejects(readFile(path.join(app.root, 'SAME_PROCESS_LAUNCH_CLAIM')), { code: 'ENOENT' })
})

for (const scenario of ['normal', 'historical identity', 'cleanup forced', 'checkpoint rejected',
  'async checkpoint approved', 'async checkpoint rejected'] as const) {
  it(`native assembly business OFFLINE: ${scenario}`, async test => {
    const app = await setup(test)
    let dispatch!: Parameters<TrialWorkerIO['serve']>[0], exit!: (value: TrialWorkerExit) => void
    const exited = new Promise<TrialWorkerExit>(resolve => { exit = resolve })
    let launches = 0, cleanups = 0, closes = 0
    const io: TrialWorkerIO = {
      async serve(handler) { dispatch = handler; return { async close() { closes++ } } },
      async launch(_signal, request) {
        launches++
        const token = { pid: 42, sid: scenario === 'historical identity' ? JOINT_VALIDATOR_SID.replace(/1034$/, '1001') : JOINT_VALIDATOR_SID,
          elevated: false, integrity: 'S-1-16-8192', startTicks: '639285000000000000', ownerPid: 41, jobMember: true }
        assertNativeValidatorIdentity(token, 41)
        assert.equal(request.binding.taskId, app.task.taskId)
        assert.equal(request.binding.runId, app.task.runId)
        assert.equal(request.snapshot.testBinding?.attemptId, `${app.task.runId}-attempt-B`)
        assert.equal(request.snapshot.request.scope.command.runnerSha256, app.task.runnerSha256)
        const scope = { root: 'C:\\Program Files\\MiniCodeJointController\\versions\\offline', taskId: app.task.taskId,
          runId: app.task.runId, attemptId: `${app.task.runId}-attempt-B`, taskDigest: sha256Canonical(app.task),
          assets: NATIVE_VALIDATOR_FILES.map(file => ({ file, bytes: 1, sha256: 'b'.repeat(64) })) }
        assertNativeValidatorLaunch(scope, request)
        assert.throws(() => assertNativeValidatorLaunch({ ...scope, attemptId: 'OLD_ATTEMPT' }, request), /LAUNCH_SCOPE_REJECTED/)
        assert.throws(() => assertNativeValidatorLaunch(scope, { ...request,
          binding: { ...request.binding, snapshotDigest: 'a'.repeat(64) } }), /LAUNCH_SCOPE_REJECTED/)
        return { token, exited, async start() {
          const packet = JSON.parse(await dispatch(JSON.stringify({ operation: 'REQUEST' }), JOINT_VALIDATOR_SID))
          assert.equal(sha256Canonical(request.snapshot), packet.binding.snapshotDigest)
          const validation = await inspectIndependentCodingSnapshotV1(packet.snapshot)
          await dispatch(JSON.stringify({ operation: 'RESULT', binding: packet.binding, validation, tamperRejected: true }), JOINT_VALIDATOR_SID)
          exit({ pid: 42, exitCode: 0, cause: 'NATURAL', terminated: true })
        }, async cleanup() { cleanups++; return { pid: 42, terminated: true, forced: scenario === 'cleanup forced' } } }
      }, observe() {},
    }
    const result = await runTestOnlySameProcessTrial({ ...app.options, windowsValidatorPreparation: {
      mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: JOINT_VALIDATOR_SID,
      transport: createSupervisedTrialTransport(JOINT_VALIDATOR_SID, io),
    }, checkpointDecision: async phase => {
      if (scenario.startsWith('async')) await new Promise(resolve => setTimeout(resolve, 10))
      return phase === 'TASK_FINAL' && (scenario === 'checkpoint rejected' || scenario === 'async checkpoint rejected')
        ? 'ESCALATE' : 'APPROVE_CONTINUE'
    } })
    const completed = scenario === 'normal' || scenario === 'async checkpoint approved'
    assert.equal(result.status, completed ? 'TASK_COMPLETED' : 'NOT_COMPLETED')
    assert.equal('validationMode' in result && result.validationMode, 'OFFLINE_INJECTED_WINDOWS_VALIDATOR')
    assert.equal(launches, 1); assert.equal(closes, 1)
    assert.equal(cleanups, scenario === 'historical identity' ? 0 : 1)
    if (!completed) assert.equal('approval' in result && result.approval?.checkpoint === 'CHECKPOINT_APPROVED', false)
  })
}

for (const attack of ['none', 'wrong peer', 'wrong token', 'launch snapshot mutation', 'fake validation', 'old request',
  'repeated result', 'rejected validation', 'approved dispatch mutation', 'missing result', 'nonzero exit', 'checkpoint rejection', 'repeated launch'] as const) {
  it(`joint launch contract OFFLINE: ${attack}`, async test => {
    const app = await setup(test)
    let dispatch!: Parameters<TrialWorkerIO['serve']>[0], exit!: (record: TrialWorkerExit) => void
    const exited = new Promise<TrialWorkerExit>(resolve => { exit = resolve })
    let launched: TrialWindowsValidatorLaunchRequest | undefined, starts = 0, cleanups = 0, closes = 0, consumed = false
    let savedChannel: TrialWindowsValidatorChannel | undefined
    const io: TrialWorkerIO = {
      async serve(handler) { dispatch = handler; return { async close() { closes++ } } },
      async launch(signal, request) {
        assert.equal(signal.aborted, false)
        launched = request
        if (attack === 'launch snapshot mutation') {
          const mutableSnapshot: { -readonly [Field in keyof IndependentCodingSnapshot]: IndependentCodingSnapshot[Field] } = request.snapshot
          mutableSnapshot.binding = { ...request.snapshot.binding, runId: 'OTHER_RUN' }
        }
        return { token: { pid: 42, sid: attack === 'wrong token' ? sid + '9' : sid, elevated: false }, exited,
          async start() {
            starts++
            const packet = JSON.parse(await dispatch(JSON.stringify({ operation: 'REQUEST' }), attack === 'wrong peer' ? sid + '9' : sid))
            assert.deepEqual(packet.binding, request.binding)
            assert.equal(sha256Canonical(request.snapshot), packet.binding.snapshotDigest)
            assert.equal(sha256Canonical(request.snapshot.artifacts), packet.binding.evidenceDigest)
            if (attack === 'missing result') { exit({ pid: 42, exitCode: 0, terminated: true, cause: 'NATURAL' }); return }
            let snapshot: IndependentCodingSnapshot = attack === 'rejected validation' ? { ...packet.snapshot,
              artifacts: packet.snapshot.artifacts.map((item: IndependentCodingSnapshot['artifacts'][number]) =>
                item.kind === 'TEST_COMMAND' ? { ...item, exitCode: 9 } : item) } : packet.snapshot
            if (attack === 'approved dispatch mutation') {
              const execution = snapshot.artifacts.find(item => item.kind === 'TEST_COMMAND')!
              assert.ok(execution.kind === 'TEST_COMMAND' && execution.candidateExecution?.approvedCandidate)
              snapshot = { ...snapshot, artifacts: snapshot.artifacts.map(item => item === execution
                ? { ...execution, candidateExecution: { ...execution.candidateExecution!,
                  approvedCandidate: { ...execution.candidateExecution!.approvedCandidate!, candidateSha256: '0'.repeat(64) } } } : item) }
            }
            const validation = await inspectIndependentCodingSnapshotV1(snapshot)
            if (attack === 'approved dispatch mutation') assert.equal(validation.reason, 'VALIDATOR_APPROVED_DISPATCH_MISMATCH')
            const response = { operation: 'RESULT', tamperRejected: true,
              binding: attack === 'old request' ? { ...packet.binding, requestId: 'OLD_REQUEST' } : packet.binding,
              validation: attack === 'fake validation' ? { ...validation, authorizationId: 'FORGED_AUTHORIZATION' } : validation }
            const ack = JSON.parse(await dispatch(JSON.stringify(response), sid))
            consumed = ack.status === 'CONSUMED'
            if (attack === 'repeated result') await dispatch(JSON.stringify(response), sid)
            exit({ pid: 42, exitCode: attack === 'nonzero exit' ? 1 : 0, terminated: true, cause: 'NATURAL' })
          },
          async cleanup() { cleanups++; return { pid: 42, terminated: true, forced: false } } }
      }, observe() {},
    }
    const transfer = createSupervisedTrialTransport(sid, io)
    const preparation = { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR' as const, expectedSid: sid,
      transport: async (channel: TrialWindowsValidatorChannel) => {
        savedChannel = channel
        if (attack === 'repeated launch') channel.prepareLaunch()
        await transfer(channel)
      } }
    const result = await runTestOnlySameProcessTrial({ ...app.options, windowsValidatorPreparation: preparation,
      reviewCandidate: async preview => {
        preparation.transport = async () => { throw new Error('UNTRUSTED_REPLACEMENT_CALLED') }
        preparation.expectedSid = 'S-1-5-21-999-999-999-999'
        return app.options.reviewCandidate(preview)
      }, checkpointDecision: phase => phase === 'TASK_FINAL' && attack === 'checkpoint rejection' ? 'ESCALATE' : 'APPROVE_CONTINUE' })
    assert.equal(result.status, attack === 'none' ? 'TASK_COMPLETED' : 'NOT_COMPLETED', JSON.stringify(result))
    assert.equal(result.kind, 'TEST_ONLY')
    assert.equal('validationMode' in result && result.validationMode, 'OFFLINE_INJECTED_WINDOWS_VALIDATOR')
    assert.equal(starts, ['wrong token', 'repeated launch'].includes(attack) ? 0 : 1)
    assert.equal(cleanups, attack === 'repeated launch' ? 0 : 1)
    assert.equal(closes, attack === 'repeated launch' ? 0 : 1)
    if (attack === 'none') {
      assert.ok(launched)
      const snapshot = launched.snapshot
      assert.equal(snapshot.binding.taskId, app.task.taskId)
      assert.equal(snapshot.binding.runId, app.task.runId)
      assert.equal(snapshot.testBinding?.attemptId, `${app.task.runId}-attempt-B`)
      assert.equal(snapshot.policy.expectedAfterSha256, codingSha256(source))
      assert.equal(snapshot.request.scope.command.runnerSha256, app.task.runnerSha256)
      assert.equal(snapshot.authorization.payload.requestDigest, snapshot.request.digest)
      assert.equal(snapshot.hostState.executions, 1)
      const artifact = snapshot.artifacts.find(item => item.kind === 'TEST_COMMAND')
      assert.ok(artifact && artifact.kind === 'TEST_COMMAND')
      assert.equal(artifact.candidateExecution?.proof, 'OFFLINE_MOCK')
      assert.equal(artifact.candidateExecution?.approvedCandidate?.candidateSha256, codingSha256(source))
      assert.equal(artifact.candidateExecution?.approvedCandidate?.hostRequestDigest, snapshot.request.digest)
      assert.equal(artifact.inputFileSnapshots?.find(file => file.path === 'src/ttl-cache.ts')?.sha256, codingSha256(source))
      assert.equal(consumed, true)
      assert.equal('approval' in result && result.approval?.checkpoint, 'CHECKPOINT_APPROVED')
    } else {
      if ('domainStatus' in result) assert.notEqual(result.domainStatus, 'COMPLETED')
      assert.equal('approval' in result && result.approval?.checkpoint === 'CHECKPOINT_APPROVED', false)
    }
    assert.ok(savedChannel)
    assert.throws(() => savedChannel!.prepareLaunch(), /CHANNEL_CLOSED/)
    await writeFile(path.join(app.root, 'joint-launch-contract-offline.json'), JSON.stringify({ attack, status: result.status,
      starts, cleanups, closes, consumed, windowsIdentity: 'NOT_VERIFIED', realModelRequests: 0 }))
  })
}

for (const mode of ['WINDOWS_REAL_VALIDATOR', 'WINDOWS_EXTERNAL_TOKEN', 'missing transport', 'null']) {
  it(`joint preparation rejects unsupported authority before requests: ${mode}`, async test => {
    const app = await setup(test)
    const preparation = mode === 'null' ? null : { mode: mode === 'missing transport' ? 'OFFLINE_INJECTED_WINDOWS_VALIDATOR' : mode,
      expectedSid: sid, ...(mode === 'missing transport' ? {} : { transport: async () => undefined }) }
    await assert.rejects(runTestOnlySameProcessTrial({ ...app.options,
      windowsValidatorPreparation: preparation as TrialWindowsValidatorPreparation }), /TRIAL_WINDOWS_VALIDATOR_PREPARATION_REQUIRED/)
    assert.equal(app.sends.length, 0)
    await assert.rejects(readFile(path.join(app.root, 'SAME_PROCESS_LAUNCH_CLAIM')), { code: 'ENOENT' })
  })
}

for (const attack of ['none', 'missing-api-consent', 'missing-candidate-approval', 'worker-exit-failed'] as const) {
  it(`joint Controller adapter OFFLINE fixture: ${attack}`, async test => {
    const app = await setup(test)
    await mkdir(path.join(app.root, 'scripts'))
    await writeFile(path.join(app.root, 'scripts/controller.mjs'), 'export const fixture = true\n')
    const manifest = await createJointDeploymentManifest({ sourceRoot: app.root, nodeSource: process.execPath,
      nodeTarget: process.execPath, files: [{ role: 'CONTROLLER_PRIVATE', source: 'scripts/controller.mjs',
        target: 'controller/scripts/controller.mjs' }] })
    let dispatch!: Parameters<TrialWorkerIO['serve']>[0], exit!: (record: TrialWorkerExit) => void
    const exited = new Promise<TrialWorkerExit>(resolve => { exit = resolve })
    let observedSnapshot: IndependentCodingSnapshot | undefined, consumed = false, cleanup = false
    const io: TrialWorkerIO = {
      async serve(handler) { dispatch = handler; return { async close() {} } },
      async launch() {
        return { token: { pid: 42, sid, elevated: false }, exited,
          async start() {
            const packet = JSON.parse(await dispatch(JSON.stringify({ operation: 'REQUEST' }), sid))
            observedSnapshot = packet.snapshot
            const validation = await inspectIndependentCodingSnapshotV1(packet.snapshot)
            const ack = JSON.parse(await dispatch(JSON.stringify({ operation: 'RESULT', tamperRejected: true,
              binding: packet.binding, validation }), sid))
            consumed = ack.status === 'CONSUMED'
            exit({ pid: 42, exitCode: attack === 'worker-exit-failed' ? 1 : 0, terminated: true, cause: 'NATURAL' })
          },
          async cleanup() { cleanup = true; return { pid: 42, terminated: true, forced: false } } }
      }, observe() {},
    }
    const result = await runOfflineJointController({ trial: { ...app.options,
      authorization: attack === 'missing-api-consent' ? null : app.options.authorization,
      reviewCandidate: attack === 'missing-candidate-approval' ? async () => null : app.options.reviewCandidate },
      manifest, manifestDigest: sha256Canonical(manifest), nodes: {
        controllerNode: process.execPath, hostNode: process.execPath, workerNode: process.execPath }, expectedSid: sid, io })
    assert.equal(result.status, attack === 'none' ? 'TASK_COMPLETED' : 'NOT_COMPLETED')
    assert.equal(result.realModelRequests, 0)
    assert.equal(result.controllerMode, 'OFFLINE_SUPERVISION_FIXTURE')
    assert.equal(result.windowsIdentity, 'NOT_VERIFIED')
    assert.equal(result.liveJointAcceptance, 'NOT_VERIFIED')
    if (observedSnapshot) {
      assert.equal(observedSnapshot.binding.taskId, app.task.taskId)
      assert.equal(observedSnapshot.binding.runId, app.task.runId)
      assert.ok(observedSnapshot.binding.domainAttemptId)
      assert.equal(consumed, true)
      assert.equal(cleanup, true)
    }
    if (attack === 'worker-exit-failed') {
      assert.ok(!app.events.some(event => event.kind === 'TASK_COMPLETED'))
      if ('domainStatus' in result) assert.notEqual(result.domainStatus, 'COMPLETED')
    }
    if (attack === 'missing-api-consent') assert.equal(app.sends.length, 0)
    if (attack === 'missing-candidate-approval') assert.ok(!app.events.some(event => event.kind === 'CODING_AUTHORIZATION_SIGNED'))
    await writeFile(path.join(app.root, 'supervised-controller-offline-result.json'), JSON.stringify({
      status: result.status, reason: result.reason, controllerMode: result.controllerMode,
      liveJointAcceptance: result.liveJointAcceptance, consumed, cleanup, realModelRequests: 0 }))
  })
}

for (const scenario of ['normal', 'nonzero', 'orphan', 'missing-api-consent', 'missing-candidate-approval'] as const) {
  it(`Controller owns actual local process, NOT Windows Validator: ${scenario}`, async test => {
    const app = await setup(test)
    await mkdir(path.join(app.root, 'scripts'))
    await writeFile(path.join(app.root, 'scripts/controller.mjs'), 'export const fixture = true\n')
    const manifest = await createJointDeploymentManifest({ sourceRoot: app.root, nodeSource: process.execPath,
      nodeTarget: process.execPath, files: [{ role: 'CONTROLLER_PRIVATE', source: 'scripts/controller.mjs',
        target: 'controller/scripts/controller.mjs' }] })
    const processEvents: LocalProcessEvent[] = []
    const missingApproval = scenario === 'missing-api-consent' || scenario === 'missing-candidate-approval'
    const result = await runLocalProcessJointController({ trial: { ...app.options,
      authorization: scenario === 'missing-api-consent' ? null : app.options.authorization,
      reviewCandidate: scenario === 'missing-candidate-approval' ? async () => null : app.options.reviewCandidate }, manifest,
      manifestDigest: sha256Canonical(manifest), nodes: { controllerNode: process.execPath,
        hostNode: process.execPath, workerNode: process.execPath }, expectedSid: sid, processMode: 'LOCAL_PROCESS_TEST_ONLY',
      tempRoot: app.root, scenario: missingApproval ? 'normal' : scenario, runtimeMs: 5000, observeProcess: event => processEvents.push(event) })
    assert.equal(result.status, scenario === 'normal' ? 'TASK_COMPLETED' : 'NOT_COMPLETED')
    assert.equal(result.controllerMode, 'REAL_LOCAL_PROCESS_TEST_ONLY')
    assert.equal(result.validationSource, 'CONTROLLER_OFFLINE_INSPECTOR_NOT_INDEPENDENT_WORKER')
    assert.equal(result.windowsIdentity, 'NOT_VERIFIED')
    assert.equal(result.liveJointAcceptance, 'NOT_VERIFIED')
    assert.equal(result.osSuspendedCreation, false)
    assert.equal(result.processState.ready, !missingApproval)
    assert.equal(result.processState.consumed, !missingApproval)
    if (!missingApproval) {
      assert.ok(result.processState.pid && result.processState.ownerPid)
      assert.equal(processEvents.find(event => event.kind === 'OS_CLEANUP_OBSERVED')?.terminated, true)
    } else {
      assert.equal(result.processState.pid, undefined)
      assert.equal(processEvents.length, 0)
      assert.ok(!app.events.some(event => event.kind === 'CODING_AUTHORIZATION_SIGNED'))
      if (scenario === 'missing-api-consent') assert.equal(app.sends.length, 0)
    }
    if (scenario !== 'normal') {
      assert.ok(!app.events.some(event => event.kind === 'TASK_COMPLETED'))
      if ('domainStatus' in result) assert.notEqual(result.domainStatus, 'COMPLETED')
      if ('coordinatorStatus' in result) assert.notEqual(result.coordinatorStatus, 'completed')
    }
    await writeFile(path.join(app.root, 'actual-process-controller-result.json'), JSON.stringify({ scenario, status: result.status,
      reason: result.reason, source: result.controllerMode, validationSource: result.validationSource,
      liveJointAcceptance: result.liveJointAcceptance, state: result.processState, processEvents }, null, 2))
  })
}

const attacks = ['none', 'task', 'run', 'attempt', 'step', 'plan', 'handoff', 'candidate', 'workspace', 'test artifact', 'request', 'authorization', 'worker rejected',
  'missing result', 'wrong sid', 'disconnect', 'worker exit', 'replay', 'timeout', 'missing exit', 'late disconnect', 'stalled cleanup', 'post-result mutation', 'final checkpoint'] as const
for (const attack of attacks) it(`Trial joint gate OFFLINE (no Windows isolation): ${attack}`, async test => {
  const app = await setup(test)
  let seen: IndependentCodingSnapshot | undefined, aborted = false, observedAcceptance: string | undefined, replayDenied = false
  const transport = async (channel: TrialWindowsValidatorChannel) => {
    channel.signal.addEventListener('abort', () => { aborted = true })
    const packet = channel.request(attack === 'wrong sid' ? 'S-1-5-21-999-999-999-999' : sid)
    seen = packet.snapshot
    if (attack === 'disconnect') { channel.fail(new Error('TEST_ONLY_IPC_DISCONNECTED')); return }
    if (attack === 'timeout') return
    if (attack === 'missing result') { channel.workerExited(0); return }
    const snapshot: { -readonly [Field in keyof IndependentCodingSnapshot]: IndependentCodingSnapshot[Field] } = structuredClone(packet.snapshot)
    if (attack === 'task') snapshot.binding = { ...snapshot.binding, taskId: 'other-task' }
    if (attack === 'run') snapshot.binding = { ...snapshot.binding, runId: 'other-run' }
    if (attack === 'attempt') snapshot.binding = { ...snapshot.binding, domainAttemptId: 'other-domain-attempt' }
    if (attack === 'step') snapshot.testBinding = { ...snapshot.binding, stepId: 'B', attemptId: 'other-step-attempt' }
    if (attack === 'plan') snapshot.binding = { ...snapshot.binding, planDigest: '0'.repeat(64) }
    if (attack === 'handoff') snapshot.binding = { ...snapshot.binding, handoffDigest: '0'.repeat(64) }
    if (attack === 'candidate') snapshot.policy = { ...snapshot.policy, expectedAfterSha256: '0'.repeat(64) }
    if (attack === 'workspace') snapshot.policy = { ...snapshot.policy, workspaceRoot: path.join(app.root, 'other-workspace') }
    if (attack === 'test artifact') snapshot.artifacts = snapshot.artifacts.map(item => item.kind === 'TEST_COMMAND' ? { ...item, exitCode: 1 } : item)
    const validation = await inspectIndependentCodingSnapshotV1(snapshot)
    observedAcceptance = validation.acceptance
    const message = { binding: packet.binding, validation }
    if (attack === 'request') message.binding = { ...packet.binding, requestId: '00000000-0000-4000-8000-000000000000' }
    if (attack === 'authorization') message.validation = { ...validation, authorizationId: 'other-authorization' }
    if (attack === 'worker rejected') message.validation = { ...validation, acceptance: 'VALIDATOR_REJECTED' }
    channel.consume(sid, message)
    if (attack === 'replay') {
      try { channel.consume(sid, message) } catch (error) { replayDenied = error instanceof Error && /REPLAY/.test(error.message) }
      channel.workerExited(0)
      return
    }
    if (attack === 'post-result mutation') await writeFile(app.task.sourcePath, source + '\nexport const tampered=true\n')
    if (attack === 'missing exit') return
    channel.workerExited(attack === 'worker exit' ? 1 : 0)
    if (attack === 'late disconnect') channel.fail(new Error('TEST_ONLY_DISCONNECT_DURING_CLEANUP'))
    if (attack === 'stalled cleanup') await new Promise<void>(resolve => channel.signal.addEventListener('abort', () => resolve()))
  }
  const windowsValidatorPreparation: TrialWindowsValidatorPreparation = { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid,
    transport, timeoutMs: ['timeout', 'missing exit', 'stalled cleanup'].includes(attack) ? 100 : 25000 }
  const result = await runTestOnlyWindowsValidatorTrial({ ...app.options, windowsValidatorPreparation,
    checkpointDecision: phase => attack === 'final checkpoint' && phase === 'TASK_FINAL' ? 'ESCALATE' : 'APPROVE_CONTINUE' })
  assert.equal(result.validationMode, 'OFFLINE_INJECTED_WINDOWS_VALIDATOR')
  assert.equal(result.status, attack === 'none' ? 'TASK_COMPLETED' : 'NOT_COMPLETED', JSON.stringify(result))
  assert.deepEqual(app.sends, ['SUPERVISOR', 'EXECUTOR'])
  assert.equal(result.providerAccounting.usage.EXECUTOR.physicalSends, 1)
  assert.equal(result.providerAccounting.usage.SUPERVISOR.physicalSends, 1)
  assert.equal(aborted, true)
  if (['wrong sid', 'disconnect', 'timeout', 'missing result'].includes(attack)) assert.equal(observedAcceptance, undefined)
  else assert.equal(observedAcceptance,
    ['task', 'run', 'attempt', 'step', 'plan', 'handoff', 'candidate', 'workspace', 'test artifact'].includes(attack)
      ? 'VALIDATOR_REJECTED' : 'VALIDATOR_ACCEPTED')
  if (attack === 'replay') assert.equal(replayDenied, true)
  if (['timeout', 'missing exit', 'stalled cleanup'].includes(attack)) assert.equal(result.reason, 'TRIAL_WINDOWS_VALIDATOR_RESULT_TIMEOUT')
  if (['missing result', 'worker exit'].includes(attack)) assert.equal(result.reason, 'WINDOWS_VALIDATOR_EXITED_WITHOUT_RESULT')
  if (attack === 'disconnect') assert.equal(result.reason, 'TEST_ONLY_IPC_DISCONNECTED')
  if (attack === 'late disconnect') assert.equal(result.reason, 'TEST_ONLY_DISCONNECT_DURING_CLEANUP')
  if (attack === 'request') assert.equal(result.reason, 'WINDOWS_VALIDATOR_RESULT_BINDING_REJECTED')
  if (attack === 'wrong sid' || attack === 'replay') assert.equal(result.reason, 'WINDOWS_VALIDATOR_IDENTITY_OR_REPLAY_REJECTED')
  if (['task', 'run', 'attempt', 'step', 'plan', 'handoff', 'candidate', 'workspace', 'test artifact', 'authorization', 'worker rejected'].includes(attack)) {
    assert.equal(result.reason, 'WINDOWS_VALIDATOR_RESULT_REJECTED')
  }
  if (attack !== 'none') {
    assert.notEqual('coordinatorStatus' in result && result.coordinatorStatus, 'completed')
    assert.notEqual('domainStatus' in result && result.domainStatus, 'COMPLETED')
  } else {
    assert.ok(seen)
    assert.equal(seen.binding.taskId, app.task.taskId); assert.equal(seen.binding.runId, app.task.runId)
    assert.equal(seen.policy.workspaceRoot, path.dirname(app.task.runnerPath))
    assert.equal(seen.policy.expectedAfterSha256, codingSha256(source))
    assert.equal(seen.policy.testFiles?.[0].sha256, app.task.runnerSha256)
    assert.ok(seen.artifacts.every(item => item.binding.domainAttemptId === seen!.binding.domainAttemptId))
    const captures = app.events.filter(event => event.kind === 'TRIAL_STEP_CAPTURED').map(event => event.detail as {
      execution: { domainAttemptId: string; stepId: string; attemptId: string }; requestId: string })
    assert.equal(captures.length, 2)
    assert.ok(captures.every(item => item.execution.domainAttemptId === seen!.binding.domainAttemptId))
    assert.equal(captures[0].execution.attemptId, seen.binding.attemptId)
    assert.equal(captures[1].execution.attemptId, seen.testBinding?.attemptId)
    assert.equal(captures[0].requestId, 'provenance' in result && result.provenance.logicalRequestId)
    assert.equal(await readFile(app.task.sourcePath, 'utf8'), source)
  }
  await writeFile(path.join(app.root, 'joint-offline-result.json'), JSON.stringify({ attack, status: result.status, reason: result.reason,
    mode: result.validationMode, taskId: app.task.taskId, runId: app.task.runId, binding: seen?.binding,
    coordinatorStatus: 'coordinatorStatus' in result ? result.coordinatorStatus : undefined,
    domainStatus: 'domainStatus' in result ? result.domainStatus : undefined, mockSends: app.sends, realModelRequests: 0 }, null, 2))
  test.diagnostic(`TEST_ONLY_EVIDENCE=${app.root}`)
})

it('joint entry requires explicit preparation before any model or tool request', async test => {
  const app = await setup(test)
  for (const preparation of [undefined, { mode: 'LIVE' }, { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid },
    { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid, timeoutMs: 25001, transport: async () => undefined }]) {
    await assert.rejects(runTestOnlyWindowsValidatorTrial({ ...app.options,
      windowsValidatorPreparation: preparation as TrialWindowsValidatorPreparation }), /PREPARATION_REQUIRED/)
  }
  assert.equal(app.sends.length, 0)
  await assert.rejects(runTestOnlyWindowsValidatorTrial({ ...app.options,
    providers: { ...app.options.providers, snapshot: () => ({ ...app.options.providers.snapshot(), mode: 'EXPLICITLY_AUTHORIZED_LIVE' as const }) },
    windowsValidatorPreparation: { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid, transport: async () => undefined } }),
  /TEST_ONLY_PROVIDER_ROOT_REQUIRED/)
  assert.equal(app.sends.length, 0)
})

it('candidate file mutation after human approval is rejected before Host authorization', async test => {
  const app = await setup(test)
  let dispatched = false
  const result = await runTestOnlyWindowsValidatorTrial({ ...app.options,
    reviewCandidate: async preview => {
      await writeFile(app.task.sourcePath, 'CHANGED_AFTER_REVIEW')
      return app.options.reviewCandidate(preview)
    }, windowsValidatorPreparation: { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid,
      transport: async () => { dispatched = true } } })
  assert.equal(result.status, 'NOT_COMPLETED')
  assert.equal(result.codingAuthorizationIssued, false)
  assert.equal(dispatched, false)
  assert.deepEqual(app.sends, ['SUPERVISOR', 'EXECUTOR'])
})
