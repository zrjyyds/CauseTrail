import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { it } from 'node:test'
import path from 'node:path'
import { createCodingV2Admission, DOCKER_JOINT_E2E_PURPOSE, signFormalCodingV2,
  signOfflineCodingV2, validateCodingV2Request, type CodingV2Scope, type FormalCodingBinding } from '../src/multi-agent/coding-authorization-v2.js'
import { prepareDockerJointTTLTask } from '../src/multi-agent/trial-formal-live.js'
import { TTL_DEFECTIVE_STARTER, TTL_STARTER } from '../src/multi-agent/real-model-coding-trial-task.js'
import { sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { createOfflineCodingV2Host, createDockerJointCodingV2Host, assertDockerJointCodingV2Host } from '../src/multi-agent/coding-v2-trusted-host.js'
import { createDockerTTLDevelopmentRunner } from '../src/multi-agent/real-model-coding-trial-task.js'
import { spawnSync } from 'node:child_process'
import { runSameProcessLiveTrial } from '../src/multi-agent/same-process-trial-launcher.js'
import type { ProtectedDockerJointInstallationAuthority } from '../src/multi-agent/controller-installation.js'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { codingSha256, withCodingBinding } from '../src/multi-agent/coding-execution-evidence.js'

const hash = 'a'.repeat(64), runId = '62585f77c64f47d78ca047189b19dba6'
const scope: CodingV2Scope = { taskId: 'docker-joint-task', runId, planDigest: hash, planRevision: 1,
  workspace: { root: path.resolve('test-offline-unused-workspace'), identity: hash },
  files: [{ path: 'src/ttl-cache.ts', access: 'WRITE', sha256: hash }, { path: 'check.mjs', access: 'READ', sha256: hash }],
  tools: ['read_file', 'write_file', 'run_command'],
  command: { program: process.execPath, programSha256: hash, nodeOptionsSha256: hash, preloadSha256: hash,
    args: ['check.mjs'], cwd: '.', runnerSha256: hash, transport: 'PINNED_SCRIPT_AND_FILE_SNAPSHOTS', timeoutMs: 5000, maxOutputBytes: 8192 },
  budget: { maxOperations: 2, maxMutations: 1, maxExecutions: 1, maxTestRuns: 1, maxRepairs: 0, maxProviderRequests: 0,
    maxFileBytes: 65536, maxDurationMs: 60000 } }
const formal: FormalCodingBinding = { version: 1, executionMode: DOCKER_JOINT_E2E_PURPOSE, taskId: scope.taskId,
  runId, attemptId: runId + '-attempt-B', approvalId: 'offline-reviewed-candidate', candidateSha256: hash,
  runnerSha256: hash, snapshotSha256: hash, docker: { installationDigest: hash, runGrantDigest: hash,
    workerDeploymentDigest: hash, imageId: 'sha256:' + hash, testManifestDigest: hash } }
const keys = generateKeyPairSync('ed25519')
const create = (binding = formal) => createCodingV2Admission(scope, 'OFFLINE-ONLY-CONTENT-KEY', keys.publicKey, undefined, binding)

it('new Docker purpose binds full scope without reinterpreting a Windows grant', () => {
  const request = create().request
  assert.equal(request.purpose, DOCKER_JOINT_E2E_PURPOSE)
  assert.equal(request.formal?.executionMode, DOCKER_JOINT_E2E_PURPOSE)
  assert.equal(validateCodingV2Request(request).formal?.docker?.testManifestDigest, hash)
  const { docker: _docker, ...legacy } = formal
  const windows = create({ ...legacy, executionMode: 'WINDOWS_NATIVE' }).request
  assert.equal(windows.purpose, 'FORMAL_WINDOWS_JOINT_V1')
  for (const bad of [{ ...request, purpose: windows.purpose }, { ...windows, purpose: DOCKER_JOINT_E2E_PURPOSE }]) {
    const { digest: _digest, ...fields } = bad
    assert.throws(() => validateCodingV2Request({ ...fields, digest: sha256Canonical(fields) }), /PURPOSE_MODE_BINDING/)
  }
})

it('Docker mode requires fixed Docker pins and rejects their use in legacy modes', () => {
  const { docker: _docker, ...missing } = formal
  assert.throws(() => create(missing))
  assert.throws(() => create({ ...formal, executionMode: 'WINDOWS_NATIVE' }))
  assert.throws(() => create({ ...formal, docker: { ...formal.docker!, imageId: 'node:latest' } }))
  assert.throws(() => create({ ...formal, runId: 'different-run' }), /PURPOSE_MODE_BINDING/)
})

it('ephemeral signature validates request content only and cannot become an installed execution authority', () => {
  const admission = create()
  assert.throws(() => signOfflineCodingV2(admission.request, 'OFFLINE-ONLY-CONTENT-KEY', keys.privateKey,
    'APPROVED', 'not a production grant'), /OFFLINE_SIGNER_PURPOSE/)
  admission.authorize(signFormalCodingV2(admission.request, 'OFFLINE-ONLY-CONTENT-KEY', keys.privateKey,
    'EPHEMERAL_CONTENT_PROTOCOL_TEST_ONLY'))
  assert.equal(admission.readState().operations, 0)
  assert.equal('installationAuthority' in admission, false)
  assert.equal('dockerManagement' in admission, false)
  assert.throws(() => admission.authorize(signFormalCodingV2(admission.request, 'OFFLINE-ONLY-CONTENT-KEY', keys.privateKey,
    'EPHEMERAL_CONTENT_PROTOCOL_TEST_ONLY')), /STATE|REPLAY|ALREADY|PENDING/)
})

it('TTL repair task freezes a real exact-expiry defect, two-role proposal and no executable grant', () => {
  const task = prepareDockerJointTTLTask({ runId, runRoot: path.resolve('offline-uncreated-run'),
    testManifestDigest: hash, runnerSha256: hash })
  assert.equal(task.protocol, DOCKER_JOINT_E2E_PURPOSE)
  assert.notEqual(task.task.initialSource, TTL_STARTER)
  assert.equal(task.task.initialSource, TTL_DEFECTIVE_STARTER)
  assert.match(task.task.initialSource, /this\.clock\(\) > entry\.expires/)
  assert.equal(task.taskDigest, sha256Canonical(task.task))
  assert.equal(task.limits.maxSupervisorRequests + task.limits.maxExecutorRequests, 2)
  assert.equal(task.limits.maxAutomaticRetries, 0)
  assert.equal(task.signature, null)
  assert.equal(task.expiresAt, null)
  assert.equal(task.formalAcceptance, 'NOT_VERIFIED')
  assert.equal(task.baselineEvidence, 'REQUIRED_ACTUAL_TRUSTED_DOCKER_FAILURE_NOT_YET_EXECUTED')
})

it('ordinary offline host and a constructed host object cannot enable the Docker formal route', async () => {
  assert.throws(() => assertDockerJointCodingV2Host({ request: create().request }), /INSTALLED_HOST_REQUIRED/)
  const options = { taskId: scope.taskId, runId, planDigest: hash, planRevision: 1,
    workspaceRoot: scope.workspace.root, reviewerKeyId: 'OFFLINE-ONLY-CONTENT-KEY', reviewerPublicKey: keys.publicKey,
    files: scope.files, budget: scope.budget, command: { command: process.execPath, args: ['check.mjs'], cwd: '.' as const,
      timeoutMs: 5000, maxOutputBytes: 8192 } }
  await assert.rejects(createOfflineCodingV2Host({ ...options, formal }), /INSTALLED_HOST_REQUIRED/)
  const admission = create()
  admission.authorize(signFormalCodingV2(admission.request, options.reviewerKeyId, keys.privateKey, 'content only'))
  await assert.rejects(createDockerJointCodingV2Host({ ...options, admission,
    protectedAuthority: { kind: 'PROTECTED_DOCKER_JOINT_CONTROLLER_AUTHORITY', assertCurrent() {} } }),
  /CONTROLLER_DOCKER_PROTECTED_AUTHORITY_REQUIRED/)
})

it('small Linux-compatible development runner claims only a source check, not behavioral acceptance', () => {
  const runner = createDockerTTLDevelopmentRunner()
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', runner], { encoding: 'utf8', windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      MINICODE_CODING_FILES: JSON.stringify({ 'src/ttl-cache.ts': TTL_DEFECTIVE_STARTER }) } })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stderr, '')
  assert.equal(JSON.parse(child.stdout).behavioralAcceptance, false)
  assert.equal(JSON.parse(child.stdout).kind, 'DEVELOPMENT_SOURCE_CHECK_ONLY')
  assert.equal(runner.includes('ttl-compiler'), false)
})

it('Docker live entry refuses a claimed installation before credentials, models or candidate preparation', async () => {
  let prepared = false
  await assert.rejects(runSameProcessLiveTrial({ root: 'unused', nodeOptions: '', authorization: {},
    reviewCandidate: async () => { throw new Error('MUST_NOT_REACH_REVIEW') },
    dockerJoint: { installation: {} as ProtectedDockerJointInstallationAuthority,
      prepareExecution: async () => { prepared = true; throw new Error('MUST_NOT_PREPARE') } } }),
  /CONTROLLER_DOCKER_PROTECTED_INSTALLATION_REQUIRED/)
  assert.equal(prepared, false)
})

it('Host lifetime cancellation reaches the tool before mutation and closes its pins after settlement', async () => {
  const temp = await realpath(os.tmpdir()), root = await mkdtemp(path.join(temp, 'causetrail-host-lifetime-'))
  try {
    await writeFile(path.join(root, 'source.ts'), 'before\n', { flag: 'wx' })
    await writeFile(path.join(root, 'check.mjs'), 'throw Error("MUST_NOT_EXECUTE")\n', { flag: 'wx' })
    const host = await createOfflineCodingV2Host({ taskId: scope.taskId, runId, workspaceRoot: root, planDigest: hash, planRevision: 1,
      reviewerKeyId: 'offline-lifetime-only', reviewerPublicKey: keys.publicKey, budget: scope.budget,
      files: [{ path: 'source.ts', access: 'WRITE', sha256: codingSha256('before\n') },
        { path: 'check.mjs', access: 'READ', sha256: codingSha256('throw Error("MUST_NOT_EXECUTE")\n') }],
      command: { command: process.execPath, args: ['check.mjs'], cwd: '.', timeoutMs: 1000, maxOutputBytes: 4096 },
      nodeOptions: '--import=' + pathToFileURL(path.resolve('test/coding-v2-network-guard.mjs')).href })
    host.authorize(signOfflineCodingV2(host.request, 'offline-lifetime-only', keys.privateKey, 'APPROVED', 'offline local lifetime contract'))
    host.abort()
    const binding = { taskId: scope.taskId, runId, planDigest: hash, planRevision: 1, domainAttemptId: 'offline',
      handoffDigest: hash, stepId: 'A', attemptId: 'offline-A', approvalRef: 'offline' }
    await assert.rejects(withCodingBinding(binding, () => host.definitions.find(tool => tool.name === 'write_file')!
      .run({ path: 'source.ts', content: 'after\n' }, { cwd: root })), /CODING_HOST_CANCELLED/)
    assert.equal(await readFile(path.join(root, 'source.ts'), 'utf8'), 'before\n')
    await host.closeAsync()
    assert.equal(host.readState().state, 'CLOSED')
  } finally {
    assert.equal(path.dirname(root), temp); assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, force: false })
  }
})
