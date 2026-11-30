import './coding-v2-network-guard.mjs'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { IndependentCodingSnapshot } from '../src/multi-agent/independent-coding-validator-v1.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createJointDeploymentManifest, inspectJointDeployment, JOINT_STAGE_LIMITS } from '../src/multi-agent/trial-joint-readiness.js'
import { runTrustedLiveJointController } from '../src/multi-agent/trial-joint-controller.js'
import { createSupervisedTrialTransport, type TrialWorkerExit, type TrialWorkerIO } from '../src/multi-agent/trial-worker-supervision.js'
import { runTrialWindowsValidatorGate } from '../src/multi-agent/trial-windows-validator-gate.js'

const sid = 'S-1-5-21-4275230604-61085315-700931950-1034'
const nodes = { controllerNode: process.execPath, hostNode: process.execPath, workerNode: process.execPath }
const fixtureSnapshot = { binding: { taskId: 'fixture-task', runId: 'fixture-run', domainAttemptId: 'fixture-domain-attempt' },
  request: { digest: 'fixture-request' }, authorization: { payload: { authorizationId: 'fixture-authorization' } }, artifacts: [],
} as unknown as IndependentCodingSnapshot

const attacks = ['none', 'wrong-sid', 'elevated', 'wrong-pid', 'missing-result', 'bad-binding', 'replay', 'no-ack',
  'nonzero-exit', 'cleanup-exit', 'missing-exit', 'disconnect', 'forced-cleanup', 'cleanup-failed', 'cleanup-stalled',
  'pipe-close-failed', 'observation-failed', 'token-missing', 'token-sid', 'fake-pass', 'early-exit',
  'serve-stalled', 'launch-stalled', 'start-stalled'] as const

it('parent cancellation invalidates Validator delivery and closes late callbacks OFFLINE', async () => {
  const parent = new AbortController(); let calls = 0, cancelled = false
  let channel: Parameters<Parameters<typeof runTrialWindowsValidatorGate>[1]['transport']>[0] | undefined
  await assert.rejects(runTrialWindowsValidatorGate(fixtureSnapshot, { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid, timeoutMs: 1000,
    async transport(value) { calls++; channel = value; value.signal.addEventListener('abort', () => { cancelled = true }); parent.abort() },
  }, parent.signal), /CANCELLED/)
  assert.ok(cancelled); assert.equal(calls, 1)
  assert.throws(() => channel!.workerExited(0), /CHANNEL_CLOSED/)
  await assert.rejects(runTrialWindowsValidatorGate(fixtureSnapshot, { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid,
    async transport() { calls++ } }, parent.signal), /CANCELLED/)
  assert.equal(calls, 1)
})

for (const attack of attacks) it(`supervised protocol fixture, NOT OS proof: ${attack}`, async () => {
  let dispatch!: Parameters<TrialWorkerIO['serve']>[0], lost!: () => void
  let finishExit!: (record: TrialWorkerExit) => void
  const exited = new Promise<TrialWorkerExit>(resolve => { finishExit = resolve })
  const events: { kind: string; forced?: boolean }[] = []
  let starts = 0, cleanups = 0, closes = 0, ack: unknown
  const io: TrialWorkerIO = {
    async serve(handler, unavailable) {
      dispatch = handler; lost = unavailable
      if (attack === 'serve-stalled') return new Promise(() => undefined)
      return { async close() { closes++; if (attack === 'pipe-close-failed') throw new Error('FIXTURE_CLOSE_FAILURE') } }
    },
    async launch() {
      if (attack === 'launch-stalled') return new Promise(() => undefined)
      return { token: { pid: attack === 'token-missing' ? 0 : 42, sid: attack === 'token-sid' ? sid + '-9' : sid, elevated: attack === 'elevated' }, exited,
        async start() {
          starts++
          if (attack === 'start-stalled') return new Promise(() => undefined)
          if (attack === 'disconnect') { lost(); return }
          if (attack === 'fake-pass') { await dispatch(JSON.stringify({ status: 'PASS' }), sid); return }
          const natural = { pid: attack === 'wrong-pid' ? 43 : 42, terminated: true,
            exitCode: attack === 'nonzero-exit' ? 1 : 0, cause: attack === 'cleanup-exit' ? 'CLEANUP' as const : 'NATURAL' as const }
          if (attack === 'missing-result' || attack === 'early-exit') { finishExit(natural); return }
          const packet = JSON.parse(await dispatch(JSON.stringify({ operation: 'REQUEST' }), attack === 'wrong-sid' ? sid + '-9' : sid))
          const message = { operation: 'RESULT', tamperRejected: true,
            binding: attack === 'bad-binding' ? { ...packet.binding, taskId: 'other-task' } : packet.binding,
            validation: { protocol: 'minicode-independent-coding-validator-v1', mode: 'OFFLINE_TEST_ONLY',
              acceptance: 'VALIDATOR_ACCEPTED', execution: 'EXECUTION_COMPLETED', test: 'TEST_COMMAND_PASSED',
              reason: 'FIXED_CRITERIA_AND_CURRENT_FILES_VERIFIED', requestDigest: 'fixture-request', authorizationId: 'fixture-authorization' } }
          ack = JSON.parse(await dispatch(JSON.stringify(message), sid))
          if (attack === 'replay') await dispatch(JSON.stringify(message), sid)
          if (attack === 'missing-exit' || attack === 'no-ack') return
          finishExit(natural)
        },
        async cleanup() {
          cleanups++
          if (attack === 'cleanup-failed') throw new Error('FIXTURE_CLEANUP_FAILURE')
          if (attack === 'cleanup-stalled') return new Promise(() => undefined)
          return { pid: 42, terminated: true, forced: attack === 'forced-cleanup' }
        } }
    },
    observe(event) { events.push(event); if (attack === 'observation-failed') throw new Error('FIXTURE_STORE_FAILURE') },
  }
  const run = runTrialWindowsValidatorGate(fixtureSnapshot, { mode: 'OFFLINE_INJECTED_WINDOWS_VALIDATOR', expectedSid: sid,
    timeoutMs: 120, transport: createSupervisedTrialTransport(sid, io, 30) })
  if (attack === 'none') {
    await run
    assert.deepEqual(ack, { status: 'CONSUMED' })
    assert.equal(events.filter(event => event.kind === 'RESULT_CONSUMED_ACK_RETURNED').length, 1)
    assert.equal(events.filter(event => event.kind === 'NATURAL_EXIT').length, 1)
  } else await assert.rejects(run)
  await new Promise(resolve => setTimeout(resolve, attack.includes('stalled') || attack.includes('missing') || attack === 'no-ack' ? 75 : 0))
  if (attack !== 'serve-stalled') assert.equal(closes, 1)
  if (attack !== 'launch-stalled' && attack !== 'serve-stalled') assert.equal(cleanups, 1)
  if (attack === 'elevated' || attack === 'token-missing' || attack === 'token-sid') assert.equal(starts, 0)
  if (attack === 'forced-cleanup') assert.equal(events.find(event => event.kind === 'AFTER_CLEANUP')?.forced, true)
})

async function inventory() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'joint-preparation-'))
  await mkdir(path.join(root, 'src'))
  const source = path.join(root, 'src/controller.mjs')
  await writeFile(source, 'export const offlineFixture = true\n')
  const options = { sourceRoot: root, nodeSource: process.execPath, nodeTarget: process.execPath,
    files: [{ role: 'CONTROLLER_PRIVATE' as const, source: 'src/controller.mjs', target: 'controller/src/controller.mjs' }] }
  const manifest = await createJointDeploymentManifest(options)
  return { root, source, options, manifest, digest: sha256Canonical(manifest) }
}

it('current byte inventory never grants ACL, identity or LIVE authority', async () => {
  const app = await inventory()
  const result = await inspectJointDeployment(app.manifest, app.digest, nodes)
  assert.equal(result.status, 'CONTENT_VERIFIED_DEPLOYMENT_NOT_VERIFIED')
  assert.equal(result.acl, 'NOT_VERIFIED')
  assert.equal(result.processIdentity, 'NOT_VERIFIED')
  assert.equal(result.liveEnabled, false)
  assert.equal(app.manifest.node.fileVersion, 'NOT_VERIFIED')
  assert.throws(() => runTrustedLiveJointController(), /NOT_VERIFIED/)
  assert.equal(JOINT_STAGE_LIMITS.supervisorMs, 150000)
  assert.equal(JOINT_STAGE_LIMITS.workerSessionMs, 25000)
  assert.equal(JOINT_STAGE_LIMITS.hostLeaseMs, 60000)
  assert.ok(JOINT_STAGE_LIMITS.candidateReviewMs > JOINT_STAGE_LIMITS.hostLeaseMs)
})

for (const node of ['controllerNode', 'hostNode', 'workerNode'] as const) it(`same hash cannot bypass absolute ${node}`, async () => {
  const app = await inventory()
  await assert.rejects(inspectJointDeployment(app.manifest, app.digest, { ...nodes, [node]: path.join(app.root, 'node.exe') }), /NODE_PATH/)
})

for (const attack of ['digest', 'bytes', 'source', 'secret', 'target', 'duplicate', 'forged-acl'] as const) it(`inventory fail closed: ${attack}`, async () => {
  const app = await inventory()
  if (attack === 'bytes') {
    await writeFile(app.source, 'export const afterFailure = true\n')
    await assert.rejects(inspectJointDeployment(app.manifest, app.digest, nodes), /SOURCE_CHANGED/)
  } else if (attack === 'digest') {
    await assert.rejects(inspectJointDeployment(app.manifest, '0'.repeat(64), nodes), /DIGEST/)
  } else if (attack === 'forged-acl') {
    const forged = { ...app.manifest, deployment: 'VERIFIED' } as unknown as typeof app.manifest
    await assert.rejects(inspectJointDeployment(forged, sha256Canonical(forged), nodes), /MANIFEST/)
  } else {
    const file = app.options.files[0]
    await assert.rejects(createJointDeploymentManifest({ ...app.options,
      files: attack === 'duplicate' ? [file, file] : [{ ...file,
        source: attack === 'source' ? '../secrets.json' : attack === 'secret' ? 'src/secret.json' : file.source,
        target: attack === 'target' ? 'worker-runtime/private-controller.mjs' : file.target }] }))
  }
})

it('linked dependency directory is not a trusted deployment source', async test => {
  const app = await inventory()
  try { await symlink(path.join(app.root, 'src'), path.join(app.root, 'scripts'), process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { test.skip('OS link privilege unavailable'); return }; throw error }
  await assert.rejects(createJointDeploymentManifest({ ...app.options, files: [{ role: 'CONTROLLER_PRIVATE',
    source: 'scripts/controller.mjs', target: 'controller/scripts/controller.mjs' }] }), /LINK/)
})
