import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { before, it } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { writeFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createTrialProviders, TRIAL_MODELS, TRIAL_LIMITS, type TrialRole, type TrialTask } from '../src/multi-agent/real-model-coding-trial-v1.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { runTestOnlySameProcessTrial, type TrialHumanPreview } from '../src/multi-agent/same-process-trial-launcher.js'
import { type TrialControlEvent } from '../src/multi-agent/trial-coding-application-session.js'
import { createTTLRunner, TTL_REQUIREMENTS, TTL_STARTER } from '../src/multi-agent/real-model-coding-trial-task.js'
import { codingSha256 } from '../src/multi-agent/coding-execution-evidence.js'
import { HistoryStore } from '../src/web/history-store.js'
import { loadControlledFaultInput, parseShadowInput, type ControlledFaultInput } from '../src/web/controlled-fault-input.js'
import { freezeShadow, runShadowWorker, compareShadow, readSealedShadow } from '../src/multi-agent/shadow-diagnosis.js'
import { freezeDiagnosisInput, validateSupervisorDiagnosis } from '../src/multi-agent/supervisor-diagnosis-contract.js'
import { simulatedDiagnosisAnswer } from '../src/multi-agent/supervisor-diagnosis-offline.js'
import { DiagnosticCapture } from '../src/web/diagnostic-capture.js'
import { projectionHash } from '../src/web/diagnostic-reference-input.js'
import { captureTrialStep } from '../src/multi-agent/trial-step-diagnostics.js'
import type { FaultExecution } from '../src/web/fault-context.js'

const root = await mkdtemp(path.join(os.tmpdir(), 'trial-shadow-binding-'))
const captures = path.join(root, 'captures')
await mkdir(captures)
const guard = pathToFileURL(path.resolve('test/coding-v2-network-guard.mjs')).href
const source = `export class TTLCache<K,V>{
 private entries=new Map<K,{value:V,expires:number}>();constructor(private clock:()=>number=Date.now){}
 set(key:K,value:V,ttlMs:number):void{const now=this.clock(),expires=now+ttlMs;if(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now)||!Number.isFinite(expires))throw new RangeError('invalid');this.entries.set(key,{value,expires})}
 has(key:K):boolean{const entry=this.entries.get(key);if(!entry)return false;if(this.clock()>=entry.expires){this.entries.delete(key);return false}return true}
 get(key:K):V|undefined{return this.has(key)?this.entries.get(key)!.value:undefined}
 delete(key:K):boolean{const live=this.has(key);this.entries.delete(key);return live}
}`
type CaptureRecord = { captureId: string; execution: FaultExecution; requestId: string; outcome: string; available: boolean; hostRequestDigest: string }
async function runTrial(failure: boolean, diagnosticRoot = captures, changeBeforeObservation?: 'CHANGE' | 'REMOVE') {
  const trial = path.join(root, randomUUID()), workspace = path.join(trial, 'workspace')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  const runner = createTTLRunner(pathToFileURL(path.resolve('node_modules/typescript/lib/typescript.js')).href)
    + (failure ? '\nprocess.exitCode=1\n' : '')
  const task: TrialTask = { taskId: 'coding-shadow-task', runId: 'coding-shadow-run', objective: 'Implement generic TTLCache',
    requirements: TTL_REQUIREMENTS, initialSource: TTL_STARTER, sourcePath: path.join(workspace, 'src/ttl-cache.ts'),
    runnerPath: path.join(workspace, 'check.mjs'), runnerSha256: codingSha256(runner) }
  await writeFile(task.sourcePath, TTL_STARTER); await writeFile(task.runnerPath, runner)
  await writeFile(path.join(trial, 'task.json'), JSON.stringify(task))
  await writeFile(path.join(trial, 'freeze.json'), JSON.stringify({ taskDigest: sha256Canonical(task),
    sourceSha256: codingSha256(TTL_STARTER), runnerSha256: task.runnerSha256 }))
  let simulatedRequests = 0
  const wireLimits: { role: TrialRole; maxOutputTokens: number; legacyMaxTokensPresent: boolean }[] = []
  const transport = (role: TrialRole): typeof fetch => async (_target, init) => {
    simulatedRequests++
    const body = JSON.parse(String(init?.body))
    wireLimits.push({ role, maxOutputTokens: body.max_output_tokens, legacyMaxTokensPresent: Object.hasOwn(body, 'max_tokens') })
    const contract = role === 'SUPERVISOR' ? JSON.parse(body.input.find((entry: { role: string }) => entry.role === 'user').content) : undefined
    const plan = contract ? { schemaVersion: '1.0', planId: 'trial-shadow-plan', objective: contract.task.objective,
      assumptions: [], constraints: contract.task.requiredConstraints, successCriteria: contract.task.acceptanceBaseline,
      createdAt: new Date().toISOString(), revision: 1, steps: ['A', 'B'].map(stepId => ({ id: stepId, title: `TTL ${stepId}`,
        description: 'Controlled TEST_ONLY step', dependsOn: stepId === 'A' ? [] : ['A'], allowedTools: [stepId === 'A' ? 'write_file' : 'run_command'],
        expectedInputs: [], expectedOutputs: [], maxAttempts: 1, optional: false,
        successCriteria: [{ id: `criterion-${stepId}`, type: 'custom_evaluator', target: stepId === 'A' ? 'coding:file-changed' : 'coding:test-passed' }] })) } : undefined
    const answer = role === 'EXECUTOR' ? { source } : { binding: contract.binding, plan,
      stepResources: [{ stepId: 'A', resourceIds: ['file:source'] }, { stepId: 'B', resourceIds: ['file:source', 'file:tests'] }] }
    return new Response(JSON.stringify({ id: `${role}-TEST_ONLY-response`, model: TRIAL_MODELS[role], status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(answer) }] }],
      usage: { input_tokens: 100, output_tokens: 500, total_tokens: 600 } }))
  }
  const providers = createTrialProviders({ mode: 'MOCK_PREFLIGHT', configuration: CONFIRMED_TRIAL_PROVIDERS,
    transports: { SUPERVISOR: transport('SUPERVISOR'), EXECUTOR: transport('EXECUTOR') },
    readCredential: () => 'TEST_ONLY-fixture', claimRequest: () => undefined })
  const authorization = { kind: 'TEST_ONLY_TRIAL_AUTHORIZATION', taskDigest: sha256Canonical(task),
    configurationDigest: sha256Canonical(CONFIRMED_TRIAL_PROVIDERS), models: TRIAL_MODELS, limits: TRIAL_LIMITS,
    riskAcceptance: 'I_ACCEPT_UNVERIFIED_INPUT_TOKEN_BOUND_AND_UNKNOWN_MONETARY_COST', confirmedBy: 'TEST_ONLY-controller',
    expiresAt: new Date(Date.now() + 3600000).toISOString() }
  const events: TrialControlEvent[] = []
  let changed = false
  const reviewCandidate = async (preview: TrialHumanPreview) => ({ decision: 'APPROVE', reviewDigest: preview.reviewDigest,
    candidateSha256: preview.candidateSha256, confirmedBy: 'TEST_ONLY-controller' })
  const result = await runTestOnlySameProcessTrial({ root: trial, authorization, nodeOptions: `--import=${guard}`, providers,
    diagnostics: { outputsRoot: diagnosticRoot }, reviewCandidate, observe: event => events.push(event),
    checkpointDecision: phase => {
      if (!changed && phase === 'STEP_LOCAL' && changeBeforeObservation) {
        changed = true
        if (changeBeforeObservation === 'REMOVE') unlinkSync(task.sourcePath)
        else writeFileSync(task.sourcePath, 'export const changedBeforeObservation = true\n')
      }
      return 'APPROVE_CONTINUE'
    } })
  const records = events.filter(event => event.kind === 'TRIAL_STEP_CAPTURED').map(event => event.detail as CaptureRecord)
  const admitted = events.find(event => event.kind === 'HANDOFF_ADMITTED_NO_CODING_SIGNATURE')?.detail as
    Pick<FaultExecution, 'executionDomainId' | 'domainAttemptId'> & { taskId: string; runId: string }
  return { task, result, records, admitted, simulatedRequests, events, wireLimits }
}
let first: Awaited<ReturnType<typeof runTrial>>, second: Awaited<ReturnType<typeof runTrial>>, input: ControlledFaultInput
const shadow = path.join(root, 'shadow-first')
before(async () => {
  first = await runTrial(true)
  assert.equal(first.result.status, 'NOT_COMPLETED', first.result.reason)
  const failed = first.records.find(record => record.outcome === 'FAILED')
  assert.ok(failed, first.events.map(event => event.kind).join(','))
  input = await loadControlledFaultInput(new HistoryStore(captures, ''), failed.captureId, 'real-domain-controlled-failure')
  await freezeShadow(input, shadow, undefined, captures)
  assert.equal(await runShadowWorker(shadow), 0)
  assert.equal((await compareShadow(shadow)).status, 'PASS_OFFLINE_CONTRACT')
  second = await runTrial(false)
  assert.equal(second.result.status, 'TASK_COMPLETED', second.result.reason)
  assert.ok('artifacts' in second.result)
  await writeFile(path.join(root, 'actual-attempts.json'), JSON.stringify({ first: { status: first.result.status, reason: first.result.reason,
    admitted: first.admitted, captures: first.records, wireLimits: first.wireLimits }, second: { status: second.result.status, reason: second.result.reason,
    admitted: second.admitted, captures: second.records, wireLimits: second.wireLimits,
    artifactBindings: second.result.artifacts.map(artifact => ({ evidenceId: artifact.evidenceId, kind: artifact.kind, binding: artifact.binding })) },
    shadow, captureRoot: captures, realModelRequests: 0 }, null, 2))
})
it('two actual admitted Domain lifecycles have independent identities under one Task/Run', () => {
  assert.notEqual(first.admitted.domainAttemptId, second.admitted.domainAttemptId)
  assert.notEqual(first.admitted.executionDomainId, second.admitted.executionDomainId)
  assert.equal(first.admitted.taskId, second.admitted.taskId)
  assert.equal(first.admitted.runId, second.admitted.runId)
  assert.equal(first.simulatedRequests, 2); assert.equal(second.simulatedRequests, 2)
  for (const trial of [first, second]) {
    assert.deepEqual(trial.wireLimits, [{ role: 'SUPERVISOR', maxOutputTokens: 4096, legacyMaxTokensPresent: false },
      { role: 'EXECUTOR', maxOutputTokens: 4096, legacyMaxTokensPresent: false }])
    assert.equal(trial.records.length, 2)
    assert.equal(trial.records.every(record => record.execution.domainAttemptId === trial.admitted.domainAttemptId
      && record.execution.executionDomainId === trial.admitted.executionDomainId && record.available && record.requestId.length > 0), true)
    assert.deepEqual(trial.records.map(record => record.execution.stepId), ['A', 'B'])
    assert.deepEqual(trial.records.map(record => record.execution.attemptId), ['coding-shadow-run-attempt-A', 'coding-shadow-run-attempt-B'])
  }
  assert.ok('artifacts' in second.result)
  assert.ok(second.result.artifacts.length >= 2)
  for (const artifact of second.result.artifacts) {
    assert.equal(artifact.binding.domainAttemptId, second.admitted.domainAttemptId)
    const observed = second.records.find(record => record.execution.stepId === artifact.binding.stepId)!
    assert.equal(artifact.binding.attemptId, observed.execution.attemptId)
    assert.equal(artifact.binding.taskId, second.task.taskId); assert.equal(artifact.binding.runId, second.task.runId)
  }
})
it('approved Host scope automatically supplies precisely source and test; observation is not the pre-application image', () => {
  const scope = input.capture.manifest.versionScope!
  assert.equal(scope.source, 'APPROVED_TRIAL_HOST_REQUEST')
  assert.equal(scope.hostRequestDigest, first.records[1].hostRequestDigest)
  assert.deepEqual(scope.files.map(file => file.relative), ['src/ttl-cache.ts', 'check.mjs'])
  const witness = input.capture.versionObservation!
  assert.equal(witness.entries[0].sha256, codingSha256(source))
  assert.equal(scope.files[0].authorizedSha256, codingSha256(TTL_STARTER))
  assert.notEqual(witness.entries[0].sha256, scope.files[0].authorizedSha256)
  assert.equal(input.permittedSourceVersion, 'CAPTURED_AT_FAILURE_OBSERVATION')
  const frozen = freezeDiagnosisInput(input)
  assert.ok('authorizedVersionScope' in frozen.payload)
  assert.ok(frozen.payload.authorizedVersionScope)
  assert.equal(frozen.payload.authorizedVersionScope.hostRequestDigest, scope.hostRequestDigest)
})
for (const field of ['executionDomainId', 'domainAttemptId', 'stepId', 'attemptId'] as const) it(`actual ${field} cannot be crossed even with the same Task/Run`, () => {
  const altered = structuredClone(input)
  altered.capture.events[0].execution![field] = field === 'stepId' ? 'A' : field === 'attemptId' ? first.records[0].execution.attemptId : second.records[1].execution[field]
  assert.throws(() => parseShadowInput(altered), /FAULT_ATTEMPT_BINDING_REJECTED/)
})
it('relabeling the whole capture with a later Domain identity cannot pass authorized original source verification', async () => {
  const altered = structuredClone(input), binding = second.records[1].execution
  altered.capture.manifest.execution = binding
  for (const event of altered.capture.events) event.execution = binding
  altered.execution = binding
  for (const evidence of altered.evidence) evidence.execution = binding
  for (const event of altered.observedEvents) event.execution = binding
  altered.projectionSha256 = projectionHash({ summary: altered.summary, evidence: altered.evidence, observedEvents: altered.observedEvents })
  assert.doesNotThrow(() => parseShadowInput(altered))
  await assert.rejects(freezeShadow(altered, path.join(root, 'cross-domain'), undefined, captures), /FAULT_SOURCE_CHANGED_AFTER_CAPTURE/)
})
it('diagnosis binding and existing Web projection cannot attribute the first failure to the successful Domain', async () => {
  const frozen = freezeDiagnosisInput(input), answer = simulatedDiagnosisAnswer(frozen)
  answer.binding.execution = second.records[1].execution
  assert.deepEqual(validateSupervisorDiagnosis(answer, frozen), { ok: false, code: 'DIAGNOSIS_BINDING_REJECTED' })
  const view = await new HistoryStore(captures, '', shadow).load()
  const bound = view.details.find(detail => detail.summary.id === input.summary.id)!
  assert.equal(bound.supervisorDiagnoses?.[0].source, 'OFFLINE_SIMULATED_PROVIDER')
  assert.equal(bound.supervisorDiagnoses?.[0].evidence[0].fields.domainAttemptId, first.admitted.domainAttemptId)
  for (const record of second.records) {
    await assert.rejects(loadControlledFaultInput(new HistoryStore(captures, ''), record.captureId, 'success-is-not-a-fault'))
  }
  assert.equal(view.details.filter(detail => detail.supervisorDiagnoses?.length).length, 1)
})
it('later workspace bytes and successful second execution cannot change first frozen T0 or original task outcomes', async () => {
  const before = codingSha256(await readFile(path.join(shadow, 't0.json')))
  await writeFile(first.task.sourcePath, source + '\nexport const laterVersion = 2\n')
  await writeFile(second.task.sourcePath, source + '\nexport const laterVersion = 3\n')
  const sealed = await readSealedShadow(shadow)
  assert.equal(codingSha256(await readFile(path.join(shadow, 't0.json'))), before)
  assert.equal(sealed.input.t0.schemaVersion, 2)
  assert.equal(sealed.input.inputDigest, (await readSealedShadow(shadow)).input.inputDigest)
  assert.equal(first.result.status, 'NOT_COMPLETED'); assert.equal(second.result.status, 'TASK_COMPLETED')
  assert.equal(sealed.result.toolsExecuted, 0); assert.equal(sealed.result.realModelRequests, 0)
})
it('scope injection and observation range mismatch are rejected instead of expanding authorized reads', async () => {
  const altered = structuredClone(input)
  altered.capture.versionObservation!.entries[0].id = 'extra-source'
  assert.throws(() => parseShadowInput(altered), /FAULT_VERSION_SCOPE_REJECTED/)
  const pathChange = structuredClone(input)
  pathChange.capture.manifest.versionScope!.files[0].relative = 'src/../outside.ts'
  assert.throws(() => parseShadowInput(pathChange))
  const scope = input.capture.manifest.versionScope!
  assert.throws(() => new DiagnosticCapture(captures, input.summary, { mode: 'OFFLINE_SSE_FIXTURE', execution: input.execution,
    versionScope: scope, versionSources: { root, files: [{ id: 'source', kind: 'SOURCE', relative: 'outside.ts' }] } }), /DIAGNOSTIC_VERSION_SCOPE_MISMATCH/)
  const fullRelabel = structuredClone(input)
  fullRelabel.capture.manifest.versionScope!.files[0].relative = 'outside.ts'
  await assert.rejects(freezeShadow(fullRelabel, path.join(root, 'scope-relabel'), undefined, captures))
})
it('fabricated application receipts cannot supply a Domain or open a version source', () => {
  assert.throws(() => captureTrialStep({ outputsRoot: captures, application: { applicationId: 'fake', approvalId: 'fake' },
    domain: {} as never, hostRequest: {} as never, stepId: 'B' }), /APPROVED_APPLICATION_CAPABILITY_REQUIRED/)
})
it('unwritable capture destination leaves the real Coding completion and control decisions unchanged', async () => {
  const unavailable = path.join(root, 'not-a-directory')
  await writeFile(unavailable, 'not a directory')
  const trial = await runTrial(false, unavailable)
  assert.equal(trial.result.status, 'TASK_COMPLETED')
  assert.equal(trial.records.length, 0)
  assert.equal(trial.events.some(event => event.kind === 'TRIAL_STEP_CAPTURE_UNAVAILABLE'), true)
})
for (const change of ['CHANGE', 'REMOVE'] as const) it(`actual pre-observation source ${change} cannot claim the authorized original execution image`, async () => {
  const trial = await runTrial(false, captures, change)
  assert.equal(trial.result.status, 'NOT_COMPLETED')
  const failed = trial.records.find(record => record.outcome === 'FAILED')!
  const observed = await loadControlledFaultInput(new HistoryStore(captures, ''), failed.captureId, `observation-${change}`)
  const witness = observed.capture.versionObservation!.entries[0]
  if (change === 'REMOVE') {
    assert.equal(witness.status, 'NOT_VERIFIED'); assert.equal(witness.sha256, null)
    assert.equal(observed.permittedSourceVersion, 'NOT_VERIFIED_NO_PINNED_T0_CODE')
  } else {
    assert.equal(witness.sha256, codingSha256('export const changedBeforeObservation = true\n'))
    assert.notEqual(witness.sha256, observed.capture.manifest.versionScope!.files[0].authorizedSha256)
    assert.equal(witness.status, 'VERIFIED_AT_OBSERVATION')
  }
  await freezeShadow(observed, path.join(root, `observation-${change}`), undefined, captures)
})
