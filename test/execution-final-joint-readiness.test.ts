import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { inspectJointLiveReadiness, assertJointLiveReady } from '../src/multi-agent/trial-joint-readiness.js'
import { runTrustedLiveJointController } from '../src/multi-agent/trial-joint-controller.js'
import { runSameProcessLiveTrial, type TrialLauncherOptions } from '../src/multi-agent/same-process-trial-launcher.js'

it('formal joint readiness reports source-contract blockers, not Windows attestation', () => {
  const readiness = inspectJointLiveReadiness()
  assert.equal(readiness.ready, false)
  assert.equal(readiness.liveEnabled, false)
  assert.equal(readiness.status, 'NOT_VERIFIED')
  assert.equal(readiness.assessment, 'SOURCE_CONTRACT_ONLY_NOT_WINDOWS_ATTESTATION')
  assert.deepEqual(readiness.blockers.map(blocker => blocker.code), [
    'TRUSTED_JOINT_DEPLOYMENT_REQUIRED', 'CURRENT_TOKEN_V2_AUTHORIZATION_REQUIRED', 'CURRENT_TASK_HUMAN_AND_PROVIDER_AUTHORIZATION_REQUIRED',
  ])
  assert.ok(Object.isFrozen(readiness))
  assert.ok(Object.isFrozen(readiness.blockers))
  for (const blocker of readiness.blockers) assert.ok(Object.isFrozen(blocker))
})

it('formal joint readiness keeps pre-execution and completion obligations separate', () => {
  const readiness = inspectJointLiveReadiness()
  assert.ok(readiness.preExecution.every(blocker => blocker.boundary === 'BEFORE_MODEL_REQUEST'))
  assert.equal(readiness.completionObligations.find(item => item.code === 'CURRENT_AUTHENTICATED_VALIDATOR_AND_ACCEPTANCE')?.boundary, 'BEFORE_COMPLETION')
  assert.equal(readiness.completionObligations.find(item => item.code === 'CURRENT_CANDIDATE_EXTERNAL_TOKEN_AND_EXECUTION')?.boundary, 'AFTER_CANDIDATE_EXECUTION')
})

it('formal joint rejection retains the original stable error and supplies immutable blockers', async () => {
  assert.throws(assertJointLiveReady, error => {
    const failure = error as Error & { readiness: ReturnType<typeof inspectJointLiveReadiness> }
    assert.equal(failure.message, 'TRIAL_JOINT_TRUSTED_DEPLOYMENT_AND_SUPERVISOR_NOT_VERIFIED')
    assert.deepEqual(failure.readiness, inspectJointLiveReadiness())
    return true
  })
  await assert.rejects(runTrustedLiveJointController(), /JOINT_CODE_ROOT_REJECTED|PROTECTED_ENTRY_REQUIRED/)
})

it('formal-only LIVE request cannot omit Validator to reach the paid Provider path', async () => {
  const touched: string[] = []
  const options = new Proxy({}, { get(_target, name) {
    if (name === 'windowsValidatorPreparation') return undefined
    if (name === 'formal') return { executionMode: 'WINDOWS_NATIVE' }
    if (name === 'jointAdmission') return undefined
    touched.push(String(name)); throw new Error('PAID_PATH_MUST_NOT_BE_REACHED')
  } }) as TrialLauncherOptions
  await assert.rejects(runSameProcessLiveTrial(options), /TRUSTED_DEPLOYMENT_AND_SUPERVISOR_NOT_VERIFIED/)
  assert.deepEqual(touched, [])
})

it('forged admission is rejected before filesystem or Provider access', async () => {
  const options = new Proxy({}, { get(_target, property) {
    if (property === 'windowsValidatorPreparation') return { mode: 'WINDOWS_SUPERVISED_JOINT' }
    if (property === 'jointAdmission') return { kind: 'FORMAL_JOINT_LIVE_ADMISSION' }
    throw new Error('FILESYSTEM_OR_PROVIDER_ACCESS_FORBIDDEN')
  } }) as TrialLauncherOptions
  await assert.rejects(runSameProcessLiveTrial(options), /ADMISSION_CAPABILITY_REQUIRED/)
})

for (const proof of [
  { ready: true, deployment: 'VERIFIED', windowsIdentity: 'VERIFIED' },
  { status: 'PASS_TEST_ONLY', runId: '2ea4f98f43b64fa99ce3cbcf58b85ae8' },
  { status: 'PASS_TEST_ONLY', runId: '8692e7dcfd434c83afc82c40dead7269' },
  { ...JSON.parse(JSON.stringify(inspectJointLiveReadiness())), ready: true, liveEnabled: true, blockers: [] },
]) it('caller JSON and component PASS cannot unlock formal joint readiness: ' + JSON.stringify(proof), async () => {
  assert.throws(() => Reflect.apply(assertJointLiveReady, undefined, [proof]), /NOT_VERIFIED/)
  await assert.rejects(Reflect.apply(runTrustedLiveJointController, undefined, [proof]), /JOINT_CODE_ROOT_REJECTED|PROTECTED_ENTRY_REQUIRED/)
})

for (const preparation of [
  { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: 'S-1-5-21-1-2-3-1034' },
  { mode: 'WINDOWS_SUPERVISED_TEST_ONLY', expectedSid: 'S-1-5-21-4275230604-61085315-700931950-1034' },
  { mode: 'LIVE', expectedSid: 'S-1-5-21-4275230604-61085315-700931950-1034', authenticated: true },
  null,
]) it('formal joint launch rejects before consent, filesystem, Provider or native IO: ' + JSON.stringify(preparation), async () => {
  const touched: string[] = []
  const options = new Proxy({ windowsValidatorPreparation: preparation }, {
    get(target, property) {
      if (property === 'windowsValidatorPreparation') return target.windowsValidatorPreparation
      if (property === 'jointAdmission') return undefined
      touched.push(String(property))
      throw new Error('UNEXPECTED_PRE_READY_ACCESS')
    },
  }) as unknown as TrialLauncherOptions
  await assert.rejects(runSameProcessLiveTrial(options), error => {
    const failure = error as Error & { readiness: ReturnType<typeof inspectJointLiveReadiness> }
    assert.equal(failure.message, 'TRIAL_JOINT_TRUSTED_DEPLOYMENT_AND_SUPERVISOR_NOT_VERIFIED')
    assert.equal(failure.readiness.liveEnabled, false)
    return true
  })
  assert.deepEqual(touched, [])
})
