// Public-data validation only. This program never opens a signing key or grants authority.
import assert from 'node:assert/strict'
import { createHash, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { canonicalJson, sha256Canonical } from '../src/integration/supervisor-contract-v1/semantics.js'
import { delegatedTaskGrantSchema, inspectDockerJointDelegatedTaskBundle, type DockerJointTaskBundle } from '../src/multi-agent/docker-joint-delegated-issuer.js'
import { selfTestTaskGrantSchema, inspectDockerJointAdmissionSelfTestBundle, type DockerJointAdmissionSelfTestBundle } from '../src/multi-agent/docker-joint-admission-self-test.js'
import { inspectWindowsLinuxDockerWorkerDeployment } from '../src/execution/windows-linux-docker-bridge.js'
import { CONFIRMED_TRIAL_PROVIDERS } from '../src/multi-agent/trial-provider-endpoints.js'
import { parseStrictJson } from './docker-joint-bootstrap-policy.mjs'
import { inspectBootstrapFinalizationEvidence } from './prepare-docker-joint-bootstrap.mjs'
import { checkDockerJointBootstrapPins } from './check-docker-joint-bootstrap-pins.mjs'

export type FixedGrantKind = 'FINALIZE' | 'SELF_TEST' | 'CODING'
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
export const recovery = Object.freeze({
  root: 'D:\\MiniCode\\minicode-reproduction\\outputs\\causetrail-install-fixed-pins-recovery-20261110\\bootstrap-package-final',
  planSha256: 'dc89520cb9029a577f294414380f4925727bfb39e35533d82d9cea3fe38e6739',
  installationDigest: 'd211d457dc6a50d3db5ffa812c956d0e37d0b54a2f6730e549463922c3cbf54b',
  deploymentId: '66f7152f-1581-458a-b542-0696e53915a2',
})
export const taskFiles = ['task.json', 'token-grant.json', 'scope.json', 'binding.json', 'run-contract.json',
  'security.json', 'runtime.json', 'worker.json', 'validator-assets.json', 'tool-policy.json', 'budget.json'] as const
export const finalizeFiles = ['UNSIGNED_FINALIZE_GRANT_PAYLOAD.json', 'controller-reuse-policy.json', 'actual-ed-public.json',
  'actual-task.xml', 'actual-task.sddl', 'independent-task-readback.json', 'revocation-migration.json', 'FINALIZE_REVIEW_INDEX.json']
export const namesFor = (kind: FixedGrantKind) => kind === 'FINALIZE' ? finalizeFiles
  : ['UNSIGNED_TASK_GRANT_PAYLOAD.json', ...(kind === 'SELF_TEST' ? ['self-test.json', 'budget.json'] : taskFiles)]

export function assertFrozenWorkerPathCompatibility(worker: { nodePath: string; workerPath: string; accessContract: { runtimeDependencies: { path: string }[] } }) {
  const bytes = readFileSync(path.join(recovery.root, 'stable-review-package/code/runtime/linux-worker.mjs'))
  assert.equal(hash(bytes), 'a0efd898ed8b5a5993a1510960b83e1de608380643a75932919eeaea20233c84')
  // Read the fixed public consumer's regex as data; never import or run the Worker.
  const source = bytes.toString('utf8'), marker = 'var linuxPath = (value) => /', start = source.indexOf(marker)
  assert.ok(start >= 0 && source.lastIndexOf(marker) === start, 'FIXED_GRANT_FROZEN_WORKER_GRAMMAR_UNKNOWN')
  const end = source.indexOf('/.test(value)', start), pattern = source.slice(start + marker.length, end)
  assert.ok(end > start && !pattern.includes('\n'), 'FIXED_GRANT_FROZEN_WORKER_GRAMMAR_UNKNOWN')
  const accepted = new RegExp(pattern)
  for (const filename of [worker.nodePath, worker.workerPath, ...worker.accessContract.runtimeDependencies.map(p => p.path)]) {
    assert.ok(accepted.test(filename), 'FIXED_GRANT_FROZEN_WORKER_PATH_REJECTED:' + filename)
  }
}

export function validateFixedTaskData(kind: 'SELF_TEST' | 'CODING', payloadBytes: Buffer,
  documents: Record<string, Buffer>, context: { policy: Record<string, any>; installation: any; publicationDigest: string; plan: any },
  now = Date.now()) {
  const grant = (kind === 'SELF_TEST' ? selfTestTaskGrantSchema : delegatedTaskGrantSchema).parse(parseStrictJson(payloadBytes))
  const policy = context.policy, delegation = policy.dockerJointAdmission.delegation
  assert.equal(grant.installationDigest, sha256Canonical(context.installation), 'FIXED_GRANT_INSTALLATION')
  assert.equal(grant.hostId, policy.hostId); assert.equal(grant.keyId, policy.keyId)
  assert.equal(canonicalJson(grant.issuer), canonicalJson(delegation.issuer), 'FIXED_GRANT_ISSUER_DOUBLE_PIN')
  const issuer = createPublicKey(grant.issuer.publicKeySpki)
  assert.equal(issuer.asymmetricKeyType, 'ed25519')
  assert.equal(hash(issuer.export({ type: 'spki', format: 'der' })), grant.issuer.publicKeySha256)
  assert.ok(Date.parse(grant.issuedAt) <= now && now < Date.parse(grant.expiresAt)
    && Date.parse(grant.expiresAt) - Date.parse(grant.issuedAt) <= 8 * 3600000, 'FIXED_GRANT_WINDOW')
  const values: Record<string, any> = {}
  for (const [name, pin] of Object.entries(grant.pins)) {
    assert.equal(hash(documents[name]), pin, 'FIXED_GRANT_RAW_PIN:' + name)
    values[name] = parseStrictJson(documents[name])
    assert.equal(documents[name].toString('utf8'), canonicalJson(values[name]), 'FIXED_GRANT_CANONICAL_INPUT:' + name)
  }
  const base = { taskGrant: grant, taskGrantDigest: hash(payloadBytes), installation: context.installation,
    reviewerKeyId: grant.issuer.keyId, reviewerPublicKeySpki: grant.issuer.publicKeySpki }
  if (kind === 'SELF_TEST') {
    assert.equal(delegation.selfTestEnabled, true)
    const definition = values['self-test.json']
    assert.equal(definition.independentReadbackDigest, context.publicationDigest, 'FIXED_GRANT_READBACK')
    assert.ok(path.isAbsolute(definition.runRoot), 'FIXED_GRANT_RUN_ROOT')
    inspectDockerJointAdmissionSelfTestBundle({ ...base, selfTest: definition, budget: values['budget.json'],
      runRoot: definition.runRoot } as DockerJointAdmissionSelfTestBundle, now)
  } else {
    const token = values['token-grant.json'], security = values['security.json'], worker = values['worker.json']
    assert.equal(values['scope.json'].independentReadbackDigest, context.publicationDigest, 'FIXED_GRANT_READBACK')
    assert.equal(token.extensionAuthority.extensible, false)
    for (const role of ['SUPERVISOR', 'EXECUTOR'] as const) {
      const expected = CONFIRMED_TRIAL_PROVIDERS[role]
      assert.equal(token.roles[role].providerId, expected.providerId, 'FIXED_GRANT_MODEL')
      assert.equal(token.roles[role].model, expected.model, 'FIXED_GRANT_MODEL')
      assert.equal(token.roles[role].endpoint, expected.allowedEndpoint, 'FIXED_GRANT_MODEL')
    }
    for (const [key, ceiling] of Object.entries(context.plan.codingLimits)) {
      assert.ok(Number.isSafeInteger(token.limits[key]) && token.limits[key] >= 0
        && token.limits[key] <= Number(ceiling), 'FIXED_GRANT_BUDGET:' + key)
    }
    assert.equal(token.limits.maxAutomaticRetries, 0)
    assert.equal(values['runtime.json'].windows.sid, policy.dailySid)
    assert.equal(values['runtime.json'].windows.elevated, false)
    inspectWindowsLinuxDockerWorkerDeployment(worker)
    const linuxRoot = '/home/zrj/causetrail/docker-joint-dea3ba514524576e'
    assert.equal(worker.nodePath, linuxRoot + '/node'); assert.equal(worker.workerPath, linuxRoot + '/worker.mjs')
    assert.equal(worker.nodeSha256, '0adde40d1b7dfa57c8bc83cbc319758c3ec6ebba21363bb2fa752ea6b267ad1b')
    assert.equal(worker.workerSha256, context.plan.files.find((p: any) => p.path === 'stable-review-package/code/runtime/linux-worker.mjs').sha256)
    assert.equal(worker.accessContract.linuxUser, 'zrj'); assert.equal(worker.accessContract.uid, 1000); assert.equal(worker.accessContract.gid, 1000)
    assert.ok(worker.accessContract.requiredGroups.includes(986))
    assert.equal(worker.accessContract.imageId, 'sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413')
    const frozenAssets = context.plan.files.filter((p: any) => p.path.startsWith('stable-review-package/code/validator-assets/'))
      .map((p: any) => ({ path: p.path.slice('stable-review-package/code/validator-assets/'.length), bytes: p.bytes, sha256: p.sha256 }))
    assert.equal(canonicalJson(worker.validatorAssets.files), canonicalJson(frozenAssets), 'FIXED_GRANT_VALIDATOR_ASSETS')
    inspectDockerJointDelegatedTaskBundle({ ...base, task: values['task.json'], tokenGrant: token,
      runRoot: values['binding.json'].runRoot, scope: values['scope.json'], scopeBytes: documents['scope.json'].toString('utf8'),
      runGrantDigest: grant.pins['scope.json'], binding: values['binding.json'], contract: values['run-contract.json'], security,
      runtime: values['runtime.json'], workerDeployment: worker, validatorAssetManifest: values['validator-assets.json'],
      testManifestDigest: values['scope.json'].testManifestDigest, toolPolicy: values['tool-policy.json'], budget: values['budget.json'] } as DockerJointTaskBundle, now)
  }
  return grant
}

export function validateFixedGrantDirectory(kind: FixedGrantKind, root: string) {
  assert.ok(['FINALIZE', 'SELF_TEST', 'CODING'].includes(kind))
  const read = (name: string) => readFileSync(path.join(root, name)), json = (name: string) => parseStrictJson(read(name))
  const planBytes = readFileSync(path.join(recovery.root, 'BOOTSTRAP_PLAN.json'))
  assert.equal(hash(planBytes), recovery.planSha256)
  const plan = parseStrictJson(planBytes)
  assert.equal(plan.deploymentId, recovery.deploymentId)
  const finalRoot = kind === 'FINALIZE' ? root : path.join(recovery.root, 'finalize')
  const finalRead = (name: string) => readFileSync(path.join(finalRoot, name))
  const evidence = { publicBytes: finalRead('actual-ed-public.json'), xmlBytes: finalRead('actual-task.xml'),
    sddlBytes: finalRead('actual-task.sddl'), independentBytes: finalRead('independent-task-readback.json'), migrationBytes: finalRead('revocation-migration.json') }
  const observed = inspectBootstrapFinalizationEvidence(plan, recovery.planSha256, evidence)
  const policyBytes = finalRead('controller-reuse-policy.json'), policy = parseStrictJson(policyBytes)
  const transition = parseStrictJson(readFileSync(path.join(recovery.root, plan.policyStages.transitionReuse.path)))
  const admission = { ...plan.dockerAdmissionBase, enabled: true, taskXmlSha256: observed.xmlSha256,
    taskSecuritySha256: observed.sddlSha256, revocationPublication: { ...plan.dockerAdmissionBase.revocationPublication,
      enabled: true, migrationReadbackSha256: observed.migrationSha256 },
    delegation: { ...plan.dockerAdmissionBase.delegation, enabled: true, issuer: observed.publicKey } }
  assert.equal(policyBytes.toString('utf8'), canonicalJson({ ...transition, dockerJointAdmission: admission }), 'FIXED_GRANT_FINAL_POLICY')
  const raw = read(kind === 'FINALIZE' ? 'UNSIGNED_FINALIZE_GRANT_PAYLOAD.json' : 'UNSIGNED_TASK_GRANT_PAYLOAD.json')
  const payload = parseStrictJson(raw)
  if (kind === 'FINALIZE') {
    const old = parseStrictJson(readFileSync(path.join(recovery.root, 'inputs/old-maintenance-policy.raw.json')))
    const expected = { schema: 'causetrail.docker-joint.bootstrap-grant.v1', purpose: 'DOCKER_JOINT_BOOTSTRAP_ONCE_V1', phase: 'FINALIZE',
      environment: 'PRODUCTION', deploymentId: recovery.deploymentId, planSha256: recovery.planSha256, entrySha256: plan.entrySha256,
      hostId: old.hostId, keyId: old.keyId, maximumUses: 1, decision: 'APPROVE', approvalId: payload.approvalId,
      issuedAt: payload.issuedAt, expiresAt: payload.expiresAt, finalReusePolicySha256: hash(policyBytes),
      independentReadbackSha256: hash(evidence.independentBytes), taskXmlSha256: observed.xmlSha256,
      taskSecuritySha256: observed.sddlSha256, revocationMigrationSha256: observed.migrationSha256,
      actualEdPublicKeySha256: observed.publicKey.publicKeySha256 }
    assert.match(payload.approvalId, /^[a-f0-9]{32}$/)
    assert.equal(canonicalJson(payload), canonicalJson(expected), 'FIXED_GRANT_FINALIZE_FIELDS')
  } else {
    const installationBytes = readFileSync(path.join(recovery.root, 'stable-review-package/installation.json'))
    assert.equal(hash(installationBytes), recovery.installationDigest)
    const documents = Object.fromEntries(namesFor(kind).slice(1).map(name => [name, read(name)]))
    const publicationDigest = kind === 'SELF_TEST' ? json('self-test.json').independentReadbackDigest : json('scope.json').independentReadbackDigest
    validateFixedTaskData(kind, raw, documents, { policy, installation: parseStrictJson(installationBytes), publicationDigest, plan })
    if (kind === 'CODING') assertFrozenWorkerPathCompatibility(parseStrictJson(documents['worker.json']))
  }
  return { status: 'VALIDATED_PUBLIC_DATA_NOT_AUTHORITY', kind, policySha256: hash(policyBytes), payloadSha256: hash(raw), payload,
    files: namesFor(kind).map(name => ({ name, sha256: hash(read(name)) })),
    publicationDigest: kind === 'FINALIZE' ? null : kind === 'SELF_TEST' ? json('self-test.json').independentReadbackDigest : json('scope.json').independentReadbackDigest }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    assert.equal(process.argv.length, 4)
    await checkDockerJointBootstrapPins({ planRoot: recovery.root, planSha256: recovery.planSha256 })
    process.stdout.write(JSON.stringify(validateFixedGrantDirectory(process.argv[2] as FixedGrantKind, process.argv[3])) + '\n')
  } catch (error) {
    const code = error instanceof Error && error.message.startsWith('FIXED_GRANT_FROZEN_WORKER_PATH_REJECTED:')
      ? 'FIXED_GRANT_FROZEN_WORKER_PATH_REJECTED' : 'FIXED_GRANT_VALIDATION_REJECTED'
    process.stderr.write(code + '\n'); process.exitCode = 1
  }
}
